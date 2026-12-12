/**
 * Retrying model calls on Google's rate limits, and only on those.
 *
 * - 429 per-minute quota (e.g. input tokens per minute): wait for Google's retry delay
 *   (`Retry-After` header, or RetryInfo.retryDelay / "retry in Ns" in the body), else bounded
 *   exponential backoff, then try again. A delay above `maxDelayMs` is not waited out.
 * - 429 daily quota (quota id with "PerDay"): not retried; reported as exhausted.
 * - 500 / 502 / 503 / 504, and network failures the SDK marks retryable (e.g. a timeout before
 *   any response): transient, bounded exponential backoff.
 * - Anything else (400 schema errors, 401/403 key problems, bad JSON, our own request timeout
 *   in extract.ts): never retried.
 */
import { APICallError, RetryError } from "ai";

export interface RetryPolicy {
  /** Total attempts, including the first. Default 4. */
  maxAttempts?: number;
  /** First backoff when Google gives no delay. Default 2 s, doubling each time. */
  baseDelayMs?: number;
  /** Longest single wait. Default 65 s (a per-minute window plus a margin). */
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Called before each wait (rate limit or transient error). */
  onRetry?: (info: { attempt: number; delayMs: number; reason: string }) => void;
}

export type CallFailure =
  | { kind: "quota_exhausted"; message: string; quotaIds: string[]; attempts: number }
  | { kind: "rate_limited"; message: string; quotaIds: string[]; attempts: number; retryAfterMs?: number }
  | { kind: "error"; message: string; statusCode?: number; attempts: number; error: unknown };

export class ModelCallError extends Error {
  constructor(readonly failure: CallFailure) {
    super(failure.message);
  }
}

interface Classified {
  retry: boolean;
  daily: boolean;
  statusCode?: number;
  quotaIds: string[];
  retryAfterMs?: number;
  message: string;
}

export function classify(error: unknown): Classified {
  const e = RetryError.isInstance(error) ? error.lastError : error;
  if (!APICallError.isInstance(e)) return { retry: false, daily: false, quotaIds: [], message: messageOf(e) };
  const body = parseBody(e.responseBody);
  const googleMessage = body?.error?.message ?? e.message;
  const quotaIds: string[] = [];
  let retryAfterMs = headerDelay(e.responseHeaders);
  for (const d of body?.error?.details ?? []) {
    for (const v of d.violations ?? []) if (v.quotaId) quotaIds.push(v.quotaId);
    if (retryAfterMs === undefined && typeof d.retryDelay === "string") retryAfterMs = seconds(d.retryDelay);
  }
  retryAfterMs ??= seconds(/retry in ([\d.]+)\s*s/i.exec(googleMessage)?.[1]);
  const status = e.statusCode;
  const message = status === undefined ? `Google API unreachable: ${googleMessage}` : `Google API ${status}: ${googleMessage}`;
  if (status === 429) {
    const daily = quotaIds.some((q) => /PerDay/i.test(q));
    return { retry: !daily, daily, statusCode: status, quotaIds, retryAfterMs, message };
  }
  const transient = status === undefined ? e.isRetryable : status === 500 || status === 502 || status === 503 || status === 504;
  return { retry: transient, daily: false, statusCode: status, quotaIds, retryAfterMs, message };
}

export async function withRetry<T>(call: () => Promise<T>, policy: RetryPolicy = {}): Promise<T> {
  const maxAttempts = policy.maxAttempts ?? 4;
  const base = policy.baseDelayMs ?? 2_000;
  const maxDelay = policy.maxDelayMs ?? 65_000;
  const sleep = policy.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const c = classify(error);
      if (c.statusCode === 429 && c.daily) {
        throw new ModelCallError({ kind: "quota_exhausted", message: `Daily quota exhausted. ${c.message}`, quotaIds: c.quotaIds, attempts: attempt });
      }
      const delay = Math.min(c.retryAfterMs ?? base * 2 ** (attempt - 1), Number.MAX_SAFE_INTEGER);
      const tooLong = delay > maxDelay;
      if (!c.retry || attempt >= maxAttempts || tooLong) {
        if (c.statusCode === 429) {
          const why = tooLong ? `Google asks to wait ${Math.round(delay / 1000)} s, longer than the ${maxDelay / 1000} s limit` : `still limited after ${attempt} attempts`;
          throw new ModelCallError({ kind: "rate_limited", message: `Rate limited (${why}). ${c.message}`, quotaIds: c.quotaIds, attempts: attempt, retryAfterMs: c.retryAfterMs });
        }
        if (c.statusCode !== undefined || c.retry) {
          const message = c.retry ? `${c.message} (gave up after ${attempt} attempts)` : c.message;
          throw new ModelCallError({ kind: "error", message, statusCode: c.statusCode, attempts: attempt, error });
        }
        throw error; // not an HTTP error (e.g. unparseable JSON): the caller describes it
      }
      policy.onRetry?.({ attempt, delayMs: delay, reason: c.message });
      await sleep(delay);
    }
  }
}

function parseBody(body: string | undefined): GoogleErrorBody | undefined {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body);
    return Array.isArray(parsed) ? parsed[0] : parsed;
  } catch {
    return undefined;
  }
}

function headerDelay(headers: Record<string, string> | undefined): number | undefined {
  const v = headers?.["retry-after"] ?? headers?.["Retry-After"];
  if (!v) return undefined;
  const s = Number(v);
  if (Number.isFinite(s)) return s * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

function seconds(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? Math.ceil(n * 1000) : undefined;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface GoogleErrorBody {
  error?: {
    message?: string;
    status?: string;
    details?: { "@type"?: string; retryDelay?: string; violations?: { quotaId?: string; quotaMetric?: string }[] }[];
  };
}
