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
    transaction(db, () => {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(m.version, m.name, new Date().toISOString());
    });
    ran.push(m.version);
  }
  return ran;
}

/** Run `fn` in one transaction: all of it is written, or none. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
