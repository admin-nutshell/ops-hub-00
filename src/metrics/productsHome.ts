import type { Pool, PoolClient } from "pg";

// Read-only data layer for the dashboard's "Products home" (dashboard redesign
// step 1, docs/planning/dashboard-redesign.md). Same discipline as
// repoInspect.ts / vulnDetect.ts: all SQL for this feature lives here, `web/`
// holds none; every function takes an already-resolved scope, never raw
// request input.
//
// SCOPE MODEL (important). The product tables are RLS-scoped by one GUC,
// app.current_product, and `products_select` is `id = current_product_id()` —
// there is deliberately NO "list all products" path for ops_hub_app. So this
// module cannot enumerate products itself. The caller (web/lib/queries.ts)
// passes the list of product ids the SERVER already pins as visible
// (today: just DASHBOARD_PRODUCT_ID). For each id we open a short
// transaction, set the GUC to that id, and read. A client-supplied product id
// (the switcher's ?product=) is only ever matched against that server list by
// resolveSelectedProduct() and never reaches SQL as request input — the value
// bound into a query is always an element of the server's own list.
//
// Every section degrades independently: a table that is not migrated in this
// environment (42P01) reads as `{ available: false }`, never a crash and
// never an invented zero.

const UNDEFINED_TABLE = "42P01";

function isUndefinedTable(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === UNDEFINED_TABLE;
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested without a database)
// ---------------------------------------------------------------------------

/** findings.state values that still need a human or an agent (not terminal). */
export const OPEN_FINDING_STATES = [
  "detected",
  "triaged",
  "fix_in_progress",
  "pr_open",
  "reopened",
] as const;

export type FindingCounts = {
  /** All findings for the product, any state. */
  total: number;
  /** Findings in a non-terminal state (see OPEN_FINDING_STATES). */
  open: number;
  /** Open findings with severity = 'critical'. */
  openCritical: number;
  /** Open findings with severity = 'high'. */
  openHigh: number;
  /** Count per findings.state (only states that occur are present). */
  byState: Record<string, number>;
  /** max(updated_at) across all findings, ISO-8601, or null if none. */
  latestUpdatedAt: string | null;
};

export type FixAttemptCounts = {
  total: number;
  /** status = 'pending' or 'running'. */
  inFlight: number;
  failed: number;
  completed: number;
};

export type PullRequestCounts = {
  total: number;
  /** state = 'draft' — opened by the platform, waiting for a human. */
  draft: number;
};

type FindingAggRow = {
  state: string;
  severity: string;
  n: number | string;
  latest: Date | string | null;
};

function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function shapeFindingCounts(rows: FindingAggRow[]): FindingCounts {
  const open = new Set<string>(OPEN_FINDING_STATES);
  const out: FindingCounts = {
    total: 0,
    open: 0,
    openCritical: 0,
    openHigh: 0,
    byState: {},
    latestUpdatedAt: null,
  };
  let latestMs = -Infinity;
  for (const row of rows) {
    const n = Number(row.n);
    if (!Number.isFinite(n)) continue;
    out.total += n;
    out.byState[row.state] = (out.byState[row.state] ?? 0) + n;
    if (open.has(row.state)) {
      out.open += n;
      if (row.severity === "critical") out.openCritical += n;
      if (row.severity === "high") out.openHigh += n;
    }
    const iso = toIso(row.latest);
    if (iso !== null && Date.parse(iso) > latestMs) {
      latestMs = Date.parse(iso);
      out.latestUpdatedAt = iso;
    }
  }
  return out;
}

export function shapeFixAttemptCounts(
  rows: { status: string; n: number | string }[]
): FixAttemptCounts {
  const out: FixAttemptCounts = { total: 0, inFlight: 0, failed: 0, completed: 0 };
  for (const row of rows) {
    const n = Number(row.n);
    if (!Number.isFinite(n)) continue;
    out.total += n;
    if (row.status === "pending" || row.status === "running") out.inFlight += n;
    else if (row.status === "failed") out.failed += n;
    else if (row.status === "completed") out.completed += n;
  }
  return out;
}

export function shapePullRequestCounts(
  rows: { state: string; n: number | string }[]
): PullRequestCounts {
  const out: PullRequestCounts = { total: 0, draft: 0 };
  for (const row of rows) {
    const n = Number(row.n);
    if (!Number.isFinite(n)) continue;
    out.total += n;
    if (row.state === "draft") out.draft += n;
  }
  return out;
}

export type Tone = "good" | "warn" | "critical" | "neutral";

/** Tone for the findings chip: never "good" unless the data is real and zero. */
export function findingsTone(counts: FindingCounts | null): Tone {
  if (counts === null) return "neutral";
  if (counts.openCritical > 0) return "critical";
  if (counts.open > 0) return "warn";
  return "good";
}

export type SelectedProduct =
  { kind: "all" } | { kind: "product"; productId: string } | { kind: "invalid" };

/**
 * Resolve the switcher's requested product against the server-pinned visible
 * list. Fail closed: anything that is not exactly (case-insensitively) one of
 * the visible ids is `invalid` — it is never widened to "all" and never used
 * as a query value. The returned `productId` is the SERVER's own list element,
 * not the request string.
 */
export function resolveSelectedProduct(
  visibleProductIds: readonly string[],
  requested: string | string[] | undefined
): SelectedProduct {
  if (requested === undefined) return { kind: "all" };
  if (Array.isArray(requested)) return { kind: "invalid" };
  const wanted = requested.trim().toLowerCase();
  if (wanted === "") return { kind: "all" };
  const match = visibleProductIds.find((id) => id.toLowerCase() === wanted);
  return match === undefined ? { kind: "invalid" } : { kind: "product", productId: match };
}

export type CostSummaryInput = { knownUsd: number; unknownCostCount: number; allUnknown: boolean };

export type CostDisplay = { value: string; caption: string; tone: Tone };

/**
 * Same honesty rules as the ticket dashboard's AgentCostCard (ADR-0012): all
 * calls unknown -> "unknown", never $0; a known $0 is flagged as possibly an
 * unpriced model rather than celebrated.
 */
export function describeCostSummary(cost: CostSummaryInput, windowDays: number): CostDisplay {
  const unknown = cost.unknownCostCount;
  if (cost.allUnknown) {
    return {
      value: "unknown",
      caption: `Cost was not reported for ${unknown} call(s) in the last ${windowDays} days. Shown as unknown, never as $0.`,
      tone: "warn",
    };
  }
  if (cost.knownUsd === 0) {
    return {
      value: "$0.00",
      caption:
        `No cost recorded in the last ${windowDays} days. This may be an unpriced model, not zero real usage.` +
        (unknown > 0 ? ` ${unknown} call(s) have unknown cost.` : ""),
      tone: "warn",
    };
  }
  return {
    value: `$${cost.knownUsd.toFixed(2)}`,
    caption:
      `Recorded per call from LiteLLM, last ${windowDays} days.` +
      (unknown > 0 ? ` ${unknown} call(s) with unknown cost are not included.` : ""),
    tone: "neutral",
  };
}

/**
 * Run the project-wide cost read, mapping a missing agent_cost_daily view
 * (42P01) to `{ available: false }` so the tile can say "not available yet"
 * instead of surfacing a database error. Every other error is rethrown.
 * agentCost.ts itself is unchanged for its other callers.
 */
export async function readCostOrUnavailable(
  read: () => Promise<CostSummaryInput>
): Promise<{ available: true; cost: CostSummaryInput } | { available: false }> {
  try {
    return { available: true, cost: await read() };
  } catch (err) {
    if (isUndefinedTable(err)) return { available: false };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Read: one summary per visible product
// ---------------------------------------------------------------------------

export type Section<T> = { available: true; value: T } | { available: false };

export type ProductRepo = { repoFullName: string; defaultBranch: string; status: string };

export type ProductSummary = {
  productId: string;
  name: string;
  slug: string;
  /** products.autonomy_default — the seed level for new change types. */
  autonomyDefault: string;
  repos: Section<ProductRepo[]>;
  findings: Section<FindingCounts>;
  fixAttempts: Section<FixAttemptCounts>;
  pullRequests: Section<PullRequestCounts>;
  /** repo_snapshots.fetched_at (latest, ISO) — last time the repo was inspected. */
  lastRepoInspection: Section<string | null>;
};

export type ProductHomeEntry =
  | { status: "ready"; product: ProductSummary }
  // The id is pinned as visible but the products row cannot be read under RLS
  // (not created in this environment, or the table is not migrated yet).
  | { status: "unavailable"; productId: string };

// One short transaction per section so one missing table (which aborts a
// Postgres transaction) cannot poison the others.
async function scoped<T>(
  client: PoolClient,
  productId: string,
  run: () => Promise<T>
): Promise<Section<T>> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.current_product', $1, true)", [productId]);
    const value = await run();
    await client.query("COMMIT");
    return { available: true, value };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (isUndefinedTable(err)) return { available: false };
    throw err;
  }
}

async function readOneProduct(client: PoolClient, productId: string): Promise<ProductHomeEntry> {
  const productRow = await scoped(client, productId, async () => {
    const { rows } = await client.query<{ name: string; slug: string; autonomy_default: string }>(
      `SELECT name, slug, autonomy_default FROM products WHERE id = $1`,
      [productId]
    );
    return rows[0] ?? null;
  });
  if (!productRow.available || productRow.value === null) {
    return { status: "unavailable", productId };
  }
  const p = productRow.value;

  const repos = await scoped(client, productId, async () => {
    const { rows } = await client.query<{
      repo_full_name: string;
      default_branch: string;
      status: string;
    }>(
      `SELECT repo_full_name, default_branch, status
         FROM repo_connections
        WHERE product_id = $1
        ORDER BY connected_at`,
      [productId]
    );
    return rows.map((r) => ({
      repoFullName: r.repo_full_name,
      defaultBranch: r.default_branch,
      status: r.status,
    }));
  });

  const findings = await scoped(client, productId, async () => {
    const { rows } = await client.query<FindingAggRow>(
      `SELECT state, severity, count(*)::int AS n, max(updated_at) AS latest
         FROM findings
        WHERE product_id = $1
        GROUP BY state, severity`,
      [productId]
    );
    return shapeFindingCounts(rows);
  });

  const fixAttempts = await scoped(client, productId, async () => {
    const { rows } = await client.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n
         FROM fix_attempts
        WHERE product_id = $1
        GROUP BY status`,
      [productId]
    );
    return shapeFixAttemptCounts(rows);
  });

  const pullRequests = await scoped(client, productId, async () => {
    const { rows } = await client.query<{ state: string; n: number }>(
      `SELECT state, count(*)::int AS n
         FROM pull_requests
        WHERE product_id = $1
        GROUP BY state`,
      [productId]
    );
    return shapePullRequestCounts(rows);
  });

  const lastRepoInspection = await scoped(client, productId, async () => {
    const { rows } = await client.query<{ latest: Date | string | null }>(
      `SELECT max(fetched_at) AS latest FROM repo_snapshots WHERE product_id = $1`,
      [productId]
    );
    return toIso(rows[0]?.latest ?? null);
  });

  return {
    status: "ready",
    product: {
      productId,
      name: p.name,
      slug: p.slug,
      autonomyDefault: p.autonomy_default,
      repos,
      findings,
      fixAttempts,
      pullRequests,
      lastRepoInspection,
    },
  };
}

/**
 * Read a summary for each product id the server has pinned as visible. Order
 * follows `visibleProductIds`. Read-only: SELECTs only, parameterized, product
 * GUC set per transaction (so RLS independently bounds every query to that
 * product even if a WHERE clause here were wrong).
 */
export async function getProductsHome(
  pool: Pool,
  visibleProductIds: readonly string[]
): Promise<ProductHomeEntry[]> {
  const client = await pool.connect();
  try {
    const out: ProductHomeEntry[] = [];
    for (const id of visibleProductIds) {
      out.push(await readOneProduct(client, id));
    }
    return out;
  } finally {
    client.release();
  }
}
