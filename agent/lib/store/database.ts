/**
 * The QuoteWise database: SQLite through Node's built-in `node:sqlite` (Node ≥ 24, no
 * dependency). Opening a database applies any migrations it has not had yet, in order, each in
 * its own transaction, and records them in `schema_migrations`.
 *
 * This module knows tables, not procurement: it never imports the calculator, the comparison
 * or the eve tools.
 */
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Where the database lives unless a path is given: $QUOTEWISE_DB_PATH, else .quotewise/quotewise.db. */
export function defaultDatabasePath(): string {
  return resolve(process.env.QUOTEWISE_DB_PATH || ".quotewise/quotewise.db");
}

export interface Migration {
  version: number;
  name: string;
  sql: string;
  /**
   * The migration rebuilds a table that others reference (SQLite cannot drop a constraint in
   * place). Foreign-key enforcement is switched off around its transaction, as SQLite's
   * documented table-rebuild procedure requires, and `foreign_key_check` must pass before it
   * commits.
   */
  rebuildsTables?: boolean;
}

/**
 * Append-only: never edit a migration that has shipped; add the next version.
 *
 * `quotations.quotation_json` is the stored structured quotation, exactly as validated. The
 * other tables are projections of it, written in the same transaction, for querying and
 * auditing; reading a quotation back uses the JSON. A NULL in a value column means the quote
 * did not say: it is never filled with a default.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "suppliers, quotations, facts, offers, notes",
    sql: `
      CREATE TABLE suppliers (
        id         INTEGER PRIMARY KEY,
        name       TEXT NOT NULL,
        name_key   TEXT NOT NULL UNIQUE,  -- lower-case, single spaces: one supplier per name
        created_at TEXT NOT NULL
      );

      CREATE TABLE quotations (
        id              INTEGER PRIMARY KEY,
        supplier_id     INTEGER NOT NULL REFERENCES suppliers(id),
        channel         TEXT,
        source_text     TEXT NOT NULL,     -- the supplier's message, unchanged
        status          TEXT NOT NULL CHECK (status IN ('extracted', 'failed')),
        failure_stage   TEXT,
        failure_message TEXT,
        failure_json    TEXT,              -- model reply and schema issues, when there were any
        quotation_json  TEXT,              -- the structured quotation; NULL when extraction failed
        issues_json     TEXT NOT NULL,     -- what validation changed or dropped
        revision        INTEGER NOT NULL DEFAULT 1,
        -- Price summary. A value column is NULL when that part is unknown; *_status always says which.
        price_amount_inr          REAL,
        price_amount_status       TEXT,
        price_basis               TEXT,
        price_basis_status        TEXT,
        price_for_quantity        INTEGER,
        price_weight_per_box_kg   REAL,
        price_condition           TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK ((status = 'extracted') = (quotation_json IS NOT NULL)),
        CHECK ((status = 'failed') = (failure_stage IS NOT NULL))
      );
      CREATE INDEX quotations_supplier ON quotations(supplier_id, id);

      -- Every fact of a quotation, with its evidence and uncertainty: price parts, spec,
      -- quantity, GST, freight, MOQ, delivery, payment, validity, and each offer's price parts.
      CREATE TABLE quotation_facts (
        quotation_id   INTEGER NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
        path           TEXT NOT NULL,      -- e.g. 'pricing.basis', 'gst', 'otherOffers.0.price.amountInr'
        status         TEXT NOT NULL CHECK (status IN ('confirmed', 'estimated', 'unknown')),
        value_json     TEXT,
        estimate_basis TEXT CHECK (estimate_basis IN ('approximate', 'interpretation')),
        source         TEXT,               -- the supplier's words
        note           TEXT,               -- why estimated, or what is missing
        PRIMARY KEY (quotation_id, path),
        CHECK ((status = 'unknown') = (value_json IS NULL)),
        CHECK ((status = 'estimated') = (estimate_basis IS NOT NULL))
      );

      -- Alternative and conditional offers. Never part of the main price.
      CREATE TABLE quotation_offers (
        quotation_id        INTEGER NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
        position            INTEGER NOT NULL,
        wording             TEXT NOT NULL,
        condition           TEXT,
        price_amount_inr    REAL,
        price_amount_status TEXT,
        price_basis         TEXT,
        price_basis_status  TEXT,
        PRIMARY KEY (quotation_id, position)
      );

      -- Ambiguities and conflicts in the supplier's wording, with the question to ask.
      CREATE TABLE quotation_notes (
        quotation_id    INTEGER NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
        position        INTEGER NOT NULL,
        kind            TEXT NOT NULL CHECK (kind IN ('ambiguity', 'conflict')),
        field           TEXT NOT NULL,
        ambiguity_kind  TEXT,
        wording_json    TEXT NOT NULL,     -- the supplier's words: one string, or the conflicting statements
        question        TEXT NOT NULL,
        PRIMARY KEY (quotation_id, position)
      );
    `,
  },
  {
    version: 2,
    name: "supplier identity, procurements, effective quotations, message history",
    rebuildsTables: true,
    sql: `
      -- Suppliers: a name is no longer an identity (two businesses can share one), so the UNIQUE
      -- name_key constraint goes. Identity comes from GSTIN, verified contacts, or a verified
      -- address with the name (see identity.ts). Ids are kept; nothing is merged or split.
      CREATE TABLE suppliers_v2 (
        id          INTEGER PRIMARY KEY,
        name        TEXT NOT NULL,
        name_key    TEXT NOT NULL,         -- to find same-named candidates; never decides identity alone
        gstin       TEXT UNIQUE,           -- upper case, checksum-valid
        address     TEXT,                  -- verified business address, as given
        address_key TEXT,                  -- lower case, punctuation and spacing ignored
        created_at  TEXT NOT NULL
      );
      INSERT INTO suppliers_v2 (id, name, name_key, created_at) SELECT id, name, name_key, created_at FROM suppliers ORDER BY id;
      DROP TABLE suppliers;
      ALTER TABLE suppliers_v2 RENAME TO suppliers;
      CREATE INDEX suppliers_name ON suppliers(name_key);

      -- Verified phone numbers and email addresses. One owner each.
      CREATE TABLE supplier_contacts (
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
        kind        TEXT NOT NULL CHECK (kind IN ('phone', 'email')),
        value       TEXT NOT NULL,         -- as given
        value_key   TEXT NOT NULL,         -- phone: last 10 digits; email: lower case
        created_at  TEXT NOT NULL,
        PRIMARY KEY (kind, value_key)
      );
      CREATE INDEX supplier_contacts_supplier ON supplier_contacts(supplier_id);

      -- One buying need (a requirement). Each supplier has at most one effective quotation per
      -- procurement. Legacy quotations have none (NULL): a context of their own.
      CREATE TABLE procurements (
        id               INTEGER PRIMARY KEY,
        requirement_json TEXT NOT NULL,
        requirement_key  TEXT NOT NULL,    -- canonical JSON, to find the same requirement again
        created_at       TEXT NOT NULL
      );
      CREATE INDEX procurements_requirement ON procurements(requirement_key, id);

      ALTER TABLE quotations ADD COLUMN procurement_id INTEGER REFERENCES procurements(id);
      CREATE INDEX quotations_effective ON quotations(supplier_id, procurement_id, status, id);

      -- Every incoming supplier message, append-only: what it said, what extraction made of it,
      -- and what it did to the quotation (created, updated, replaced, unchanged, or not applied
      -- because extraction failed).
      CREATE TABLE quotation_messages (
        id              INTEGER PRIMARY KEY,
        quotation_id    INTEGER NOT NULL REFERENCES quotations(id),
        supplier_id     INTEGER NOT NULL REFERENCES suppliers(id),
        procurement_id  INTEGER REFERENCES procurements(id),
        source_text     TEXT NOT NULL,     -- the supplier's message, unchanged
        channel         TEXT,
        received_at     TEXT NOT NULL,
        outcome         TEXT NOT NULL CHECK (outcome IN ('extracted', 'failed')),
        action          TEXT NOT NULL CHECK (action IN ('created', 'updated', 'replaced', 'unchanged', 'not_applied')),
        failure_stage   TEXT,
        failure_message TEXT,
        failure_json    TEXT,
        extracted_json  TEXT,              -- this message's own extraction, before merging
        issues_json     TEXT NOT NULL DEFAULT '[]',
        changes_json    TEXT,              -- {"changed": [...], "withdrawn": [...]} for an update
        eve_session_id  TEXT,
        eve_turn_id     TEXT,
        eve_call_id     TEXT,
        legacy          INTEGER NOT NULL DEFAULT 0,  -- 1: back-filled from a quotation saved before version 2
        CHECK ((outcome = 'extracted') = (extracted_json IS NOT NULL)),
        CHECK ((outcome = 'failed') = (failure_stage IS NOT NULL))
      );
      CREATE INDEX quotation_messages_quotation ON quotation_messages(quotation_id, id);
      CREATE INDEX quotation_messages_supplier ON quotation_messages(supplier_id, id);
      CREATE TRIGGER quotation_messages_no_update BEFORE UPDATE ON quotation_messages
        BEGIN SELECT RAISE(ABORT, 'quotation_messages is append-only'); END;
      CREATE TRIGGER quotation_messages_no_delete BEFORE DELETE ON quotation_messages
        BEGIN SELECT RAISE(ABORT, 'quotation_messages is append-only'); END;

      -- Each quotation saved before version 2 was one message: record it as such.
      INSERT INTO quotation_messages (quotation_id, supplier_id, procurement_id, source_text, channel, received_at, outcome, action,
          failure_stage, failure_message, failure_json, extracted_json, issues_json, legacy)
        SELECT id, supplier_id, NULL, source_text, channel, created_at, status, 'created',
          failure_stage, failure_message, failure_json, quotation_json, issues_json, 1
        FROM quotations ORDER BY id;

      -- The current quotation of each supplier in each procurement: its latest extracted one.
      -- Failed attempts are never effective; superseded legacy rows stay, but are not effective.
      CREATE VIEW effective_quotations AS
        SELECT q.* FROM quotations q
        WHERE q.status = 'extracted'
          AND q.id = (SELECT MAX(e.id) FROM quotations e
                      WHERE e.supplier_id = q.supplier_id AND e.procurement_id IS q.procurement_id AND e.status = 'extracted');
    `,
  },
];

/** Open (creating if needed) and migrate a database. ":memory:" for one that lasts as long as the handle. */
export function openDatabase(path: string = defaultDatabasePath()): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function migrate(db: DatabaseSync, migrations: Migration[] = MIGRATIONS): number[] {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  const applied = new Set((db.prepare("SELECT version FROM schema_migrations").all() as { version: number }[]).map((r) => r.version));
  const known = Math.max(0, ...migrations.map((m) => m.version));
  const newest = Math.max(0, ...applied);
  if (newest > known) throw new Error(`Database schema version ${newest} is newer than this code knows (${known}).`);
  const ran: number[] = [];
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (applied.has(m.version)) continue;
    const enforced = (db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys === 1;
    if (m.rebuildsTables && enforced) db.exec("PRAGMA foreign_keys = OFF"); // only possible outside a transaction
    try {
      transaction(db, () => {
        db.exec(m.sql);
        if (m.rebuildsTables) {
          const broken = db.prepare("PRAGMA foreign_key_check").all();
          if (broken.length) throw new Error(`Migration ${m.version} would break ${broken.length} foreign key(s).`);
        }
        db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(m.version, m.name, new Date().toISOString());
      });
    } finally {
      if (m.rebuildsTables && enforced) db.exec("PRAGMA foreign_keys = ON");
    }
    ran.push(m.version);
  }
  return ran;
}

const depth = new WeakMap<DatabaseSync, number>();

/**
 * Run `fn` in one transaction: all of it is written, or none. Nested calls (a store operation
 * inside a larger one) become savepoints of the outer transaction.
 */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  const level = depth.get(db) ?? 0;
  const savepoint = `sp_${level}`;
  db.exec(level === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
  depth.set(db, level + 1);
  try {
    const out = fn();
    db.exec(level === 0 ? "COMMIT" : `RELEASE ${savepoint}`);
    return out;
  } catch (error) {
    db.exec(level === 0 ? "ROLLBACK" : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
    throw error;
  } finally {
    depth.set(db, level);
  }
}
