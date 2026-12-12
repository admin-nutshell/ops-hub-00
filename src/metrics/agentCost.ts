import type { Pool } from "pg";

// Query layer for the ops dashboard's "agent cost" pillar (T-58 → T-59).
// Reads from `agent_cost_daily` (a security_invoker view over
// agent_cost_events — see migration 20260704010000_t58_agent_cost_eval_health.sql),
// populated by in-process cost capture (src/inngest/cost-capture.ts, ADR-0012);
// historical rows (to 2026-11-16) came from the removed LangFuse polling sync.
//
// Every query here is tenant/project-scoped via the same transaction-local RLS
// GUC pattern used everywhere else in this codebase (ticket-triage.ts,
// sla-monitor.ts): the caller MUST supply the tenant/project it is authorized
// to see, and RLS enforces that no row outside that scope is returned even if
// the query itself has a bug — T-60 verifies this holds.

export type DailyCostRow = {
  day: string;
  traceName: "ticket-triage" | "ticket-respond" | "kb-learn";
  eventCount: number;
  // ADR-0012: null when EVERY row in the group has an unknown (absent/invalid) cost �
  // never presented as a known $0. Otherwise the sum of the known costs.
  totalCostUsd: number | null;
  // Rows in the group whose cost is unknown (NULL). Their spend is NOT in totalCostUsd.
  unknownCostCount: number;
};

type RawDailyCostRow = {
  day: string;
  trace_name: string;
  event_count: string; // count(*) comes back as a string from `pg`
  total_cost_usd: string | null; // numeric as string from `pg`; NULL when all rows unknown
  unknown_cost_count: string; // count(*) filter (...) comes back as a string
};

// Returns per-day, per-agent cost for one tenant over the last `days` days
// (default 30 — enough for a monthly reconciliation view without an unbounded
// scan). Sets both GUCs transaction-local (is_local=true) for pooler safety,
// exactly like every other tenant-scoped read in this codebase.
export async function getDailyCostForTenant(
  pool: Pool,
  projectId: string,
  tenantId: string,
  days = 30
): Promise<DailyCostRow[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.current_tenant', $1, true)", [tenantId]);
    await client.query("SELECT set_config('app.current_project', $1, true)", [projectId]);
    const { rows } = await client.query<RawDailyCostRow>(
      `SELECT day, trace_name, event_count, total_cost_usd, unknown_cost_count
         FROM agent_cost_daily
        WHERE project_id = $1
          AND tenant_id = $2
          AND day >= now() - ($3 || ' days')::interval
        ORDER BY day DESC, trace_name`,
      [projectId, tenantId, days]
    );
    await client.query("COMMIT");
    return rows.map((r) => {
      const eventCount = Number(r.event_count);
      const unknownCostCount = Number(r.unknown_cost_count ?? 0);
      const allUnknown =
        r.total_cost_usd === null || (eventCount > 0 && unknownCostCount >= eventCount);
      return {
        day: r.day,
        traceName: r.trace_name as DailyCostRow["traceName"],
        eventCount,
        totalCostUsd: allUnknown ? null : Number(r.total_cost_usd),
        unknownCostCount,
      };
    });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// Rollup for the headline tile. `knownUsd` sums only rows with a known cost;
// `unknownCostCount` is how many rows had none (their spend is not included);
// `allUnknown` is true when there is data but none of it has a known cost, so the
// caller must show "unknown", not $0.
export async function getTotalCostSummary(
  pool: Pool,
  projectId: string,
  tenantId: string,
  days = 30
): Promise<{ knownUsd: number; unknownCostCount: number; allUnknown: boolean }> {
  const rows = await getDailyCostForTenant(pool, projectId, tenantId, days);
  const knownUsd = rows.reduce((sum, r) => sum + (r.totalCostUsd ?? 0), 0);
  const unknownCostCount = rows.reduce((sum, r) => sum + r.unknownCostCount, 0);
  const allUnknown = rows.length > 0 && rows.every((r) => r.totalCostUsd === null);
  return { knownUsd, unknownCostCount, allUnknown };
}

// Convenience rollup: total KNOWN cost for one tenant over the window (sum across
// agents/days). Unknown-cost rows contribute nothing here; use getTotalCostSummary
// when the caller must distinguish "$0" from "unknown".
export async function getTotalCostForTenant(
  pool: Pool,
  projectId: string,
  tenantId: string,
  days = 30
): Promise<number> {
  return (await getTotalCostSummary(pool, projectId, tenantId, days)).knownUsd;
}
