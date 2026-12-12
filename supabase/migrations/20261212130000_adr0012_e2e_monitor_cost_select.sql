-- Migration: 20261212130000_adr0012_e2e_monitor_cost_select
-- ADR-0012 PR 3 (FQ-83), Security Lead condition 7: let the T-98 synthetic E2E
-- monitor's DB role (e2e_monitor) READ agent_cost_events for ITS OWN synthetic
-- tenant/project ONLY, so monitor-e2e-pipeline.yml can assert that the run
-- produced real in-process cost rows (it no longer reads LangFuse).
-- Additive and idempotent (safe to re-run). Applied by the founder via the Supabase
-- SQL Editor (service_role is migrations-only; no agent applies this).
--
-- Requires: 20260712000000_t98_e2e_monitor_role.sql (the e2e_monitor role) and
-- 20261212120000_adr0012_agent_cost_inprocess_capture.sql (cost_source,
-- litellm_request_id) applied first.
--
-- Privilege surface added: SELECT on agent_cost_events. Nothing else. NO INSERT,
-- UPDATE, DELETE or TRUNCATE (the monitor never writes cost rows; the app does).
-- The REVOKE ALL first makes the final privilege set provably exactly {SELECT}
-- regardless of any prior/default grant. The agent_cost_daily view is NOT granted.
--
-- RLS: agent_cost_events already has RLS enabled (T-58). Its existing policies
-- are scoped TO ops_hub_app / authenticated, so they do not apply to e2e_monitor
-- (NOBYPASSRLS, NOINHERIT): without its own policy, every read is default-denied.
-- This policy is HARDCODED to the synthetic tenant/project (no GUC), same shape as
-- tickets_select_e2e_monitor, so the role cannot see any other tenant's cost rows
-- no matter what the calling workflow asserts.

revoke all on agent_cost_events from e2e_monitor;
grant select on agent_cost_events to e2e_monitor;

drop policy if exists agent_cost_events_select_e2e_monitor on agent_cost_events;
create policy agent_cost_events_select_e2e_monitor on agent_cost_events
  for select to e2e_monitor
  using (
    tenant_id  = '00000000-0000-0000-0000-000000000010'::uuid
    and project_id = '00000000-0000-0000-0000-000000000001'::uuid
  );

comment on policy agent_cost_events_select_e2e_monitor on agent_cost_events is
  'ADR-0012 PR 3: role-scoped SELECT for e2e_monitor, hardcoded to the synthetic '
  'test tenant/project (00...0010 / 00...0001). Structurally cannot see any other '
  'tenant''s cost rows regardless of GUC state. No write policy exists for this role.';

-- ===========================================================================
-- POST-APPLY VERIFICATION (also proven live by verify-e2e-monitor-role.yml
-- checks (e)-(h) once this is applied):
--
--   select grantee, privilege_type from information_schema.role_table_grants
--     where table_name = 'agent_cost_events' and grantee = 'e2e_monitor';
--     -- expect exactly 1 row: SELECT
--
--   select polname from pg_policy
--     where polrelid = 'agent_cost_events'::regclass and polname like '%_e2e_monitor';
--     -- expect 1 row: agent_cost_events_select_e2e_monitor
-- ===========================================================================
