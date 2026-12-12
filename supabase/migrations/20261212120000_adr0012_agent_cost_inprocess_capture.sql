-- Migration: 20261212120000_adr0012_agent_cost_inprocess_capture
-- ADR-0012 PR 2 (FQ-83): in-process AI cost capture schema.
-- Additive and idempotent (safe to re-run). Applied by the founder via the Supabase
-- SQL Editor (service_role is migrations-only; no agent holds it at runtime).
-- Requires 20260704010000_t58_agent_cost_eval_health.sql.
--
-- What changes on agent_cost_events:
--   1. litellm_request_id text (nullable) + its OWN unique index. This is the
--      idempotency key for in-process rows (ON CONFLICT (litellm_request_id) DO
--      NOTHING). langfuse_trace_id is NOT overloaded (Security Lead condition 2).
--   2. langfuse_trace_id becomes nullable (in-process rows have no LangFuse trace).
--      The existing unique(langfuse_trace_id) is kept; Postgres treats NULLs as
--      distinct, so many NULL rows are allowed. A CHECK guarantees every row still
--      has at least one idempotency key.
--   3. total_cost_usd becomes nullable and loses its DEFAULT 0, so "cost absent or
--      rejected" is distinguishable from a true zero (condition 4). cost_source
--      records provenance; legacy rows backfill to 'langfuse_sync' via the column
--      default (which is also what a re-enabled legacy sync would write).
--      A CHECK forbids a NULL cost unless cost_source marks it absent/invalid.
--
-- Unchanged: trace_name CHECK (ticket-triage / ticket-respond / kb-learn), RLS
-- policies (agent_cost_events_select / agent_cost_events_write). The write policy's
-- WITH CHECK is (project_id = current_project_id() AND tenant_id =
-- current_tenant_id()); the in-process insert sets both GUCs to the same values it
-- inserts, so it passes. A mismatched GUC is rejected (see the T-60 integration test).
-- No new grants are needed (ops_hub_app already has table-level INSERT).
--
-- agent_cost_daily (view) is recreated below with ONE appended column,
-- unknown_cost_count, so readers can tell "all rows unknown" from a real $0.
-- Existing columns, security_invoker, comment and grant are unchanged.

alter table agent_cost_events
  add column if not exists litellm_request_id text;

alter table agent_cost_events
  add column if not exists cost_source text not null default 'langfuse_sync';

create unique index if not exists agent_cost_events_litellm_request_id_uq
  on agent_cost_events (litellm_request_id);

alter table agent_cost_events alter column langfuse_trace_id drop not null;
alter table agent_cost_events alter column total_cost_usd drop not null;
alter table agent_cost_events alter column total_cost_usd drop default;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'agent_cost_events'::regclass and conname = 'agent_cost_events_cost_source_check') then
    alter table agent_cost_events
      add constraint agent_cost_events_cost_source_check
      check (cost_source in ('litellm_header', 'absent', 'invalid', 'langfuse_sync'));
  end if;

  if not exists (select 1 from pg_constraint where conrelid = 'agent_cost_events'::regclass and conname = 'agent_cost_events_cost_null_requires_marker_check') then
    alter table agent_cost_events
      add constraint agent_cost_events_cost_null_requires_marker_check
      check (total_cost_usd is not null or cost_source in ('absent', 'invalid'));
  end if;

  if not exists (select 1 from pg_constraint where conrelid = 'agent_cost_events'::regclass and conname = 'agent_cost_events_has_idempotency_key_check') then
    alter table agent_cost_events
      add constraint agent_cost_events_has_idempotency_key_check
      check (langfuse_trace_id is not null or litellm_request_id is not null);
  end if;

  if not exists (select 1 from pg_constraint where conrelid = 'agent_cost_events'::regclass and conname = 'agent_cost_events_litellm_request_id_format_check') then
    alter table agent_cost_events
      add constraint agent_cost_events_litellm_request_id_format_check
      check (litellm_request_id is null or litellm_request_id ~ '^[A-Za-z0-9_-]{1,128}$');
  end if;
end
$$;

-- Keep security_invoker = true: LOAD-BEARING (see T-58 / T-60). New column appended LAST
-- (CREATE OR REPLACE VIEW only permits appending columns).
create or replace view agent_cost_daily
  with (security_invoker = true) as
select
  project_id,
  tenant_id,
  trace_name,
  date_trunc('day', trace_timestamp) as day,
  count(*)            as event_count,
  sum(total_cost_usd) as total_cost_usd,
  count(*) filter (where total_cost_usd is null) as unknown_cost_count
from agent_cost_events
group by project_id, tenant_id, trace_name, date_trunc('day', trace_timestamp);

grant select on agent_cost_daily to ops_hub_app;

comment on column agent_cost_events.litellm_request_id is
  'ADR-0012: LiteLLM x-litellm-call-id (validated) or a locally generated UUID. Idempotency key for in-process rows.';
comment on column agent_cost_events.cost_source is
  'ADR-0012: provenance of total_cost_usd (numeric(12,6): costs below $0.0000005 round to 0, so a sub-micro-dollar call stores a genuine-looking 0 with cost_source litellm_header). litellm_header = parsed from x-litellm-response-cost; absent/invalid = header missing or rejected (cost is NULL, never 0); langfuse_sync = legacy poller rows.';
