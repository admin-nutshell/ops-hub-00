import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { createLazyPool } from "./utils";

/**
 * ADR-0012 PR 2 — in-process AI cost capture.
 *
 * After each LiteLLM chat-completion in ticket-triage / ticket-respond /
 * kb-learn, record ONE agent_cost_events row synchronously using the per-request
 * cost LiteLLM itself returns (`x-litellm-response-cost`) and its call id
 * (`x-litellm-call-id`).
 *
 * Security Lead conditions implemented here (ADR-0012 "Security Lead conditions"):
 *  1. Scope comes ONLY from the caller's tenantId/projectId (the ones that scoped
 *     the ticket read). Nothing from the response (headers/body/model) is scope.
 *  2. Idempotency key = litellm_request_id (own unique index), ON CONFLICT DO
 *     NOTHING, never DO UPDATE. Id validated, else a local UUID.
 *  4. Strict cost parsing (decimal, optionally a bounded negative exponent such as 8.1e-05; the string is passed to Postgres as-is); absent/invalid/over-ceiling => NULL cost + cost_source
 *     marker + one log line + counter. Never a silent 0. Headers never dumped.
 *  5. Failure isolation: own pool, own connection, own transaction, hard time
 *     bounds, try/catch that cannot rethrow. recordLlmCost NEVER throws.
 *
 * No usage-times-price fallback is implemented (ADR allows one only with an
 * allowlist keyed by OUR alias; absent cost is recorded as 'absent' instead).
 */

export type TraceName = "ticket-triage" | "ticket-respond" | "kb-learn";

/** Raw, UNTRUSTED header strings as received (undefined when the header is absent). */
export type LlmCostRaw = { rawCost?: string; rawCallId?: string };

export type CostSource = "litellm_header" | "absent" | "invalid";

export const COST_HEADER = "x-litellm-response-cost";
export const CALL_ID_HEADER = "x-litellm-call-id";

/** Per-call ceiling in USD (ADR: well under numeric(12,6)). */
export const COST_CEILING_USD = 5;
// Fractional part up to 25 digits: LiteLLM sends Python float reprs (e.g.
// 0.00028529999999999997, 20 fractional digits). Exponent: negative only, at most 2 digits.
// Postgres numeric accepts both forms as a text parameter and rounds to numeric(12,6); the
// cap keeps the worst-case scale (25 + 99 = 124) far below numeric's display-scale limit
// (1000), so no accepted string can make the INSERT error on exponent range.
const COST_RE = /^\d{1,6}(\.\d{1,25})?([eE]-\d{1,2})?$/;
const CALL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Overall wall-clock bound on the whole cost write (connect + queries). */
export const COST_WRITE_TIMEOUT_MS = 5_000;
const COST_CONNECT_TIMEOUT_MS = 2_000;
const COST_DB_TIMEOUT_MS = 2_000;

export const costCaptureCounters = {
  recorded: 0,
  duplicates: 0,
  costAbsent: 0,
  costInvalid: 0,
  writeFailures: 0,
};

export function _resetCostCaptureCounters(): void {
  costCaptureCounters.recorded = 0;
  costCaptureCounters.duplicates = 0;
  costCaptureCounters.costAbsent = 0;
  costCaptureCounters.costInvalid = 0;
  costCaptureCounters.writeFailures = 0;
}

/**
 * Pull the two cost headers off a fetch Response. Tolerates a Response-like
 * object without `headers` (unit-test stubs). Returns {} when neither is present
 * so existing return shapes are unchanged for current callers.
 */
export function readLlmCostHeaders(resp: unknown): { llmCost?: LlmCostRaw } {
  const headers = (resp as { headers?: { get?: (n: string) => string | null } } | null)?.headers;
  if (!headers || typeof headers.get !== "function") return {};
  const rawCost = headers.get(COST_HEADER) ?? undefined;
  const rawCallId = headers.get(CALL_ID_HEADER) ?? undefined;
  if (rawCost === undefined && rawCallId === undefined) return {};
  return { llmCost: { rawCost, rawCallId } };
}

export function parseCostHeader(raw: string | undefined | null): {
  cost: string | null;
  source: CostSource;
} {
  if (raw === undefined || raw === null || raw === "") return { cost: null, source: "absent" };
  if (!COST_RE.test(raw)) return { cost: null, source: "invalid" };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > COST_CEILING_USD) {
    return { cost: null, source: "invalid" };
  }
  return { cost: raw, source: "litellm_header" };
}

/**
 * Diagnostic SHAPE of a rejected cost string. Contains only counts/booleans/a class label,
 * never any character of the raw value (it is untrusted and must not be logged).
 */
export function describeCostShape(raw: string): string {
  const intDigits = /^\d*/.exec(raw)![0].length;
  const dot = raw.indexOf(".");
  const fracDigits = dot < 0 ? 0 : /^\d*/.exec(raw.slice(dot + 1))![0].length;
  const hasExponent = /[eE]/.test(raw);
  const firstClass = /^\d/.test(raw) ? "digit" : "other";
  return `len=${raw.length} int_digits=${intDigits} frac_digits=${fracDigits} has_exponent=${hasExponent} first_char=${firstClass}`;
}

/** Returns the id if well-formed, else a locally generated UUID. */
export function validateCallId(raw: string | undefined | null): string {
  if (typeof raw === "string" && CALL_ID_RE.test(raw)) return raw;
  return randomUUID();
}

// Dedicated pool: same credential/env var as the ops pool but a separate Pool
// instance (never shares a connection with the state/audit transactions), with
// a connect timeout so a saturated/unreachable DB cannot stall the pipeline.
const _costPool = createLazyPool("OPS_HUB_APP_LOGIN_URL", 2, {
  connectionTimeoutMillis: COST_CONNECT_TIMEOUT_MS,
});
export function getCostPool(): Pool {
  return _costPool.get();
}
export function _resetCostPool(mock?: Pool): void {
  _costPool.reset(mock);
}

type ConnState = {
  timedOut: boolean;
  destroyOnRelease: boolean;
  released: boolean;
  client?: PoolClient;
};

function releaseConn(c: ConnState): void {
  if (c.released || !c.client) return;
  c.released = true;
  c.client.release(c.destroyOnRelease || c.timedOut ? true : undefined);
}

/** Called by the timeout: destroy (release(true)) a connection that may be mid-query. */
function destroyConn(c: ConnState): void {
  c.destroyOnRelease = true;
  releaseConn(c);
}

async function writeCostRow(p: {
  traceName: TraceName;
  tenantId: string;
  projectId: string;
  ticketId: string;
  requestId: string;
  cost: string | null;
  source: CostSource;
  /** Shared with the caller's timeout so a stuck connection is destroyed, never reused. */
  conn: ConnState;
}): Promise<"inserted" | "duplicate"> {
  const client = await getCostPool().connect();
  p.conn.client = client;
  if (p.conn.timedOut) {
    // connect() resolved after the caller gave up: discard the connection untouched.
    destroyConn(p.conn);
    throw new Error("cost write abandoned before connect completed");
  }
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL statement_timeout = ${COST_DB_TIMEOUT_MS}`);
    await client.query(`SET LOCAL lock_timeout = ${COST_DB_TIMEOUT_MS}`);
    await client.query("SELECT set_config('app.current_tenant', $1, true)", [p.tenantId]);
    await client.query("SELECT set_config('app.current_project', $1, true)", [p.projectId]);
    const res = await client.query(
      `INSERT INTO agent_cost_events
         (project_id, tenant_id, ticket_id, litellm_request_id, trace_name,
          total_cost_usd, cost_source, trace_timestamp)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now())
       ON CONFLICT (litellm_request_id) DO NOTHING`,
      [p.projectId, p.tenantId, p.ticketId, p.requestId, p.traceName, p.cost, p.source]
    );
    await client.query("COMMIT");
    return res.rowCount === 0 ? "duplicate" : "inserted";
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      p.conn.destroyOnRelease = true; // connection broken: discard it
    }
    throw err;
  } finally {
    releaseConn(p.conn);
  }
}

/**
 * Record one cost row. NEVER throws and is bounded by COST_WRITE_TIMEOUT_MS.
 * Call immediately after the LLM call returns, before deliver()/state writes.
 */
export async function recordLlmCost(args: {
  traceName: TraceName;
  tenantId: string;
  projectId: string;
  ticketId: string;
  llmCost?: LlmCostRaw;
}): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { cost, source } = parseCostHeader(args.llmCost?.rawCost);
    if (source === "absent") costCaptureCounters.costAbsent++;
    if (source === "invalid") costCaptureCounters.costInvalid++;
    if (source === "invalid") {
      console.warn(
        `[cost-capture] cost invalid for ${args.traceName}; stored as NULL; shape: ${describeCostShape(args.llmCost?.rawCost ?? "")}`
      );
    } else if (source !== "litellm_header") {
      console.warn(`[cost-capture] cost ${source} for ${args.traceName}; stored as NULL`);
    }
    const requestId = validateCallId(args.llmCost?.rawCallId);

    const conn: ConnState = { timedOut: false, destroyOnRelease: false, released: false };
    const work = writeCostRow({
      conn,
      traceName: args.traceName,
      tenantId: args.tenantId,
      projectId: args.projectId,
      ticketId: args.ticketId,
      requestId,
      cost,
      source,
    });
    work.catch(() => {}); // a late rejection after the timeout won must not be unhandled
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        conn.timedOut = true;
        destroyConn(conn);
        reject(new Error(`cost write exceeded ${COST_WRITE_TIMEOUT_MS}ms`));
      }, COST_WRITE_TIMEOUT_MS);
    });
    const outcome = await Promise.race([work, timeout]);
    if (outcome === "duplicate") costCaptureCounters.duplicates++;
    else costCaptureCounters.recorded++;
  } catch (err) {
    costCaptureCounters.writeFailures++;
    console.warn(`[cost-capture] write failed for ${args.traceName}: ${String(err).slice(0, 200)}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
