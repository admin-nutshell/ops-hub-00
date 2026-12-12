# ADR-0012 — Capture AI cost in-process (replace the LangFuse polling cost sync and the monitor's LangFuse check)

- **Status:** Proposed. Security Lead (Fable) review 2026-12-12: **Approve with conditions**; all 12 conditions are applied below (section "Security Lead conditions") and bind PR 2 and PR 3. One live verification is still required before build (see Open questions).
- **Date:** 2026-12-12
- **Author:** Tech Lead
- **Deciders:** Founder (direction: "go ahead", 2026-12-12); Security Lead (review); Data Engineer (cost accounting, `agent_cost_events`); Production Manager (monitor T-98).
- **Related:** FQ-83; `src/inngest/agent-cost-sync.ts`; `.github/workflows/monitor-e2e-pipeline.yml` ("Assert a LangFuse trace exists"); T-58 (`agent_cost_events`); ADR-0007 (eval gate, unaffected); ADR-0010 (SC7).

## Context (verified 2026-12-12)

- LangFuse Cloud removed `GET /api/public/traces` on **2026-11-16** (HTTP 410, reconfirmed by a one-off read-only probe on 2026-12-12). `agent-cost-sync` (hourly) and the T-98 monitor's trace assertion both read it. Result: `agent_cost_events` has not updated since mid-November, and the monitor cannot pass, so it was disabled again on 2026-12-12 to avoid a false customer-facing incident (it would open a status-page incident after two consecutive failures).
- The replacement `GET /api/public/v2/observations` authenticates with the same Basic keys (HTTP 200), but in the probe it returned **no `ticket-triage` / `ticket-respond` observations at all** (not even for the monitor's own successful test ticket), and recent-window results were inconsistent with the Metrics API's hourly counts. Per-trace tenant/ticket metadata could not be confirmed. A port would risk silently wrong cost rows or a false "pipeline broken" alarm.
- Every cost-bearing call already goes through our own code with the tenant, project and ticket in hand (`ticket-triage.ts` attaches `{ticket_id, project_id, tenant_id}` to the LangFuse trace), and through LiteLLM, which computes the per-request cost itself.
- The poller design costs ~720 Inngest executions a month and adds a second moving part (LangFuse's API) whose contract just changed under us.

## Options

| Option | Verdict |
|---|---|
| A. Port the sync to LangFuse v2 observations | Rejected for now: the data we need was not returned; high risk of silent wrong numbers; still a polling job and a vendor API we do not control. |
| B. Read per-trace cost from LangFuse Metrics API v2 | Rejected: grouping by trace is documented as high-cardinality/top-N only, and tenant/ticket metadata is not a documented dimension. |
| **C. Record cost at call time from LiteLLM's own per-request cost, write `agent_cost_events` synchronously** | **Recommended.** No polling job, no LangFuse dependency for cost, exact tenant/project/ticket scope already in hand, fewer Inngest executions. |
| D. Read LiteLLM's spend-log API on a schedule | Fallback only if C's per-request cost is unavailable. Needs an admin-scope credential in the app (the app already holds `LITELLM_MASTER_KEY`, which is itself a standing concern, not widened by this ADR). |

## Decision (proposed)

1. After each LiteLLM completion in `ticket-triage`, `ticket-respond` and `kb-learn`  (`fix-author` is excluded: it is product-scoped with no tenant, `tenant_id` is NOT NULL here and `trace_name` is CHECK-limited; it needs a separate product-scoped schema decision), read the per-request cost LiteLLM returns for that call (expected: the `x-litellm-response-cost` response header; fall back to computing from `usage` + the model's registered price only if absent) and insert one `agent_cost_events` row inside the same tenant-scoped transaction pattern the existing code uses (`set_config('app.current_tenant', ...)`, `app.current_project`). `langfuse_trace_id` stays populated when a trace exists, so existing views keep working; the unique key becomes the LiteLLM request id when there is no trace.
2. Failure to record cost **never fails the ticket pipeline** (best-effort, logged, counted); cost accounting must not become a new outage path.
3. Remove `agent-cost-sync` (and its Inngest registration) once C is proven; until then keep it disabled by `AGENT_COST_SYNC_ENABLED=false` so it stops spending executions on a known-410 call.
4. Replace the monitor's "Assert a LangFuse trace exists" step with "assert an `agent_cost_events` row exists for the sentinel ticket created during this run" (the monitor already has database access). Re-enable the T-98 schedule only after a green manual run.
5. LangFuse tracing itself (observability) is unchanged and out of scope.

## Security and data considerations (for the Security Lead)

- Cost rows carry only ids, a model alias and a decimal cost. No prompt or response content, no ticket text.
- All writes keep the existing RLS pattern (tenant/project GUC inside a transaction). No new credential. No new service reachable from the app.
- The header value is treated as untrusted numeric input: parse, bound-check (non-negative, finite, sane ceiling), otherwise record 0 and log.
- Monitor change reads one row by exact ids; it prints nothing from the row except existence.

## Open questions (must be answered by a live probe before build)

1. Does the production LiteLLM actually return a per-request cost header on our completion calls (version, config)? If not, option D.
2. What is the stable request id to use as the idempotency key (for retried steps)?
3. Does LiteLLM's reported cost match LangFuse's historical numbers for the same model closely enough for continuity of the dashboard series?

## Rollout

PR 1: read-only probe of (1) and (2) via a one-off workflow. PR 2: capture code + tests + dual-write alongside the (disabled) sync. PR 3: monitor assertion swap, manual run, re-enable schedule. PR 4: delete `agent-cost-sync`. **PR 4 done (2026-12-12):** `src/inngest/agent-cost-sync.ts`, its tests, its registration in `src/index.ts` and the one-shot `provision-agent-cost-sync-env.yml` workflow are deleted. The `agent_cost_events` table, the `agent_cost_daily` view, the `unique(langfuse_trace_id)` column and the historical `langfuse_sync` rows are untouched (no migration). Inngest will show the old function as removed on its next sync. The `AGENT_COST_SYNC_ENABLED` env var is now unused and can be deleted from Coolify later. The failed-and-paid under-count below remains open. Each PR independently security-reviewed; none touches a prompt, so the eval gate is unaffected.

## Known under-count (accepted by Security Lead, PR 2 review 2026-12-12)

PR 2 records cost only for the completion whose result is USED. A call that was paid for but whose output is then rejected (empty draft in `ticket-respond`, parse failure or PII rejection in `kb-learn`, a failed primary before a successful fallback) is not recorded, so totals under-count slightly; it never mis-attributes. Closing it means recording each completion before content validation can throw, one row per call under the same rules (own connection, own transaction, never rethrows, strict header parse). Tracked as a follow-up (CodeRabbit findings on PR #629); not a blocker for PR 3.

## Consequences

Cost data becomes synchronous and exact per call; ~720 executions/month saved; the monitor stops depending on LangFuse. Cost: a small write on each LLM call path, and the dashboard's historical cost series has a gap from 2026-11-16 until C ships (backfill from LiteLLM spend logs is possible if its retention allows; not promised).

## Security Lead conditions (binding; supersede any looser wording above)

**Before PR 2 (capture code)**
1. **Scope source.** The cost insert uses exactly the `tenantId`/`projectId` that scoped the ticket read in the same invocation, with `set_config(..., true)` inside an explicit transaction. Nothing from the LiteLLM response (headers, body, `model`) may influence scope.
2. **Idempotency.** New nullable column (e.g. `litellm_request_id`) with its own unique index; do NOT overload `langfuse_trace_id`. Insert with `ON CONFLICT DO NOTHING`, never `DO UPDATE`. Validate the id (bounded length, `[A-Za-z0-9_-]`), else generate a UUID locally. One key per LLM call: a retried step that makes a new call is a new row (real spend). The old sync stays OFF while in-process capture is live (different keys for one call would double-count).
3. **Migrations are part of this ADR** and are applied by the founder via the SQL editor (service_role is migrations only): the new key column + unique index; `langfuse_trace_id` nullability (or an "always populated" rule); a model column only if wanted (the table has none today, so "a model alias" in the data is a new column, not existing data); the `e2e_monitor` grant in condition 7.
4. **Header parsing.** Strict decimal regex `^\d{1,6}(\.\d{1,25})?([eE]-\d{1,2})?$` (amended after the first live run: LiteLLM sends Python float reprs with up to ~20 fractional digits and sometimes a negative exponent, which the original `\.\d{1,12}` form rejected; Postgres rounds to `numeric(12,6)`); explicit per-call ceiling (suggest $5, well under `numeric(12,6)`); an absent/rejected value must be distinguishable from a true zero (nullable cost or a `cost_source` column, plus a log line and a counter), never silently `0`. Any usage-times-price fallback uses a fixed allowlist keyed by OUR alias, never the response's `model` string. Never log full response headers.
5. **Failure isolation.** The cost write runs in its OWN transaction on its OWN connection (never the state/audit transaction, whose abort would retry the step and duplicate the LLM call and the FreeScout note), inside a try/catch that cannot rethrow, awaited with hard bounds (`connectionTimeoutMillis`, `SET LOCAL statement_timeout`/`lock_timeout` about 2s), immediately after the LLM call returns and before `deliver()`. Unit tests must prove a throwing cost insert, and a hanging one, still leave the ticket at `triaged`/`responded` with exactly one FreeScout note.
6. **PR 1 probe.** Must not put a new copy of any production LiteLLM key into CI (follow the established in-container pattern). Prints only: header present yes/no, the cost value, request-id shape; no Authorization header, no header dump. Checks every production alias including fallbacks and confirms cost is NON-ZERO (an unpriced alias returns 0). The health probe (`healthLitellmInternal.ts`) also spends and is documented as uncounted, by design.

**Before PR 3 (monitor swap)**
7. **Monitor credential.** Keep `e2e_monitor` (do not use `OPS_HUB_APP_LOGIN_URL`; rejected in T-98 SC1/A2). New migration: `grant select on agent_cost_events to e2e_monitor` + a SELECT-only policy hardcoded to the synthetic tenant/project (same shape as `tickets_select_e2e_monitor`). Extend `verify-e2e-monitor-role.yml` with a negative test (cannot read another tenant's cost rows, cannot write) and pass it before the swap. (The earlier wording "the monitor already has database access" was wrong for this table.)
8. **Run-bound assertion.** The sentinel is ONE permanent ticket reset each run, so "a row exists" would be true forever. Require, for the sentinel ticket, a `ticket-triage` row and a `ticket-respond` row with a DB-set timestamp later than a `now()` captured from the database in the reset step (not the app-supplied `trace_timestamp`), and a real cost (not the "absent" marker). Print only pass/fail and the row count.
9. **Incident behaviour.** A cost-row assertion failure fails the Actions run (team-facing red) but must NOT feed the customer-facing incident-open condition; only reset/dispatch/poll failures may. "Resolve open incident" keys off the poll step succeeding. If the founder wants cost failures on the public status page, that is a business decision for FOUNDER_QUEUE.md, not a default. Because `scripts/t98-gate.sh` judges the latest scheduled run by its overall conclusion, it now treats a run whose only failed steps match "Assert run-bound AI cost*" as a warning, not a failure (landed; fails closed on any other failure, an unreadable step list or an API error), so a cost-only red does not block prod promotion.
10. **Re-prove the wiring.** Four `if:` expressions reference `steps.langfuse.outcome`; a renamed step id evaluates to empty silently (the BC1 bug class). After the rename: a manual `simulate-failure` run and a green live run before re-enabling the schedule. Remove `LANGFUSE_PUBLIC_KEY`/`LANGFUSE_SECRET_KEY` from this workflow's env.

**Standing**
11. Option D is not pre-approved and needs its own review if chosen. No backfill may infer or guess a tenant (spend logs carry no tenant attribution because we never sent any); unattributable history stays a documented gap.
12. Extend the T-60 RLS integration test: an in-process insert with a mismatched GUC is rejected, and a second tenant cannot read the row.
