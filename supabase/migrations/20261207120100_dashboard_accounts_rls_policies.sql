-- Migration: 20261207120100_dashboard_accounts_rls_policies
-- ADR-0011 PR 2 (dashboard user accounts): grants + RLS for the new tables, and
-- the C1 privilege cleanup of the existing schema (anon / authenticated).
-- Author: Tech Lead  Date: 2026-12-07
-- *** SECURITY LEAD REVIEW REQUIRED (ADR-0011 §6, PR 2) ***
-- *** FOUNDER-APPLIED (Supabase SQL Editor, signed in as the project owner, so
--     the session runs as `postgres`), AFTER 20261207120000_dashboard_accounts_schema.sql ***
-- Forward-only. Requires the companion schema file applied first.
--
-- SECTIONS
--   1. New-table grants (ops_hub_app only) + policies          (ADR-0011 §2)
--   2. C1: drop `authenticated` from the 12 existing policies   (ADR-0011 §2, C1)
--   3. C1: revoke anon/authenticated on existing objects        (ADR-0011 §2, C1, N3)
--   4. C1: revoke default privileges (per-schema AND global,
--      anon / authenticated / PUBLIC), for role postgres        (ADR-0011 §2, Appendix (f))
--   5. In-transaction self-check: any failure rolls EVERYTHING back
--
-- RE-RUN: every statement here is safe to repeat (GRANT/REVOKE, ALTER DEFAULT
-- PRIVILEGES, ALTER POLICY ... TO; new policies use `drop policy if exists`
-- first). NOTE: re-running the SCHEMA file re-revokes all grants on the new
-- tables, so if file 1 is ever re-run, re-run THIS file immediately after.
-- TRANSACTION-SAFE: one transaction. If the self-check in section 5 fails, or
-- a lock cannot be taken within lock_timeout (5s), the whole file is rolled
-- back and nothing has changed; just retry in a quieter moment.
--
-- ROLE-AGNOSTIC WITH RESPECT TO LITELLM: nothing here grants to, revokes from,
-- or alters any LiteLLM role (repo records: litellm_db_user on staging,
-- litellm_db_user_prod on prod, ADR-0004 / T-61 / T-62), or touches the
-- `litellm` / `litellm_prod` schemas. Revokes target only anon, authenticated
-- and (for default privileges) PUBLIC. The 66 orphaned LiteLLM tables in
-- `public` (owned by postgres, RLS off) already show 0 / 0 for anon /
-- authenticated (baseline (c2)); the revoke loop below is a no-op for them.
--
-- FREESCOUT IS NEVER TOUCHED: every loop excludes objects owned by
-- `freescout_user` (`postgres` cannot GRANT/REVOKE on them, and they are
-- judged only by Appendix (d), which must stay "more than zero rows, all false").

begin;

-- ALTER/DROP/CREATE POLICY and ENABLE ROW LEVEL SECURITY take ACCESS EXCLUSIVE
-- locks on live tables (REVOKE takes no table-level lock). Do not queue behind
-- a long-running query (and block everyone behind us): give up after 5s; the
-- transaction then rolls back cleanly and can be retried.
set local lock_timeout = '5s';

-- ===========================================================================
-- 1. New tables: grants (ops_hub_app only) + RLS policies
-- ===========================================================================
-- The schema file already ran `revoke all ... from anon, authenticated,
-- ops_hub_app` on both tables (cancelling the default-privilege auto-grant).
-- Re-assert it here so this file is correct on its own and on re-run.
revoke all on public.profiles          from anon, authenticated, ops_hub_app;
revoke all on public.dashboard_members from anon, authenticated, ops_hub_app;

-- profiles: read, create own row (user_id + display_name only), edit display_name only.
-- No DELETE grant (ADR-0011 §2).
grant select, insert (user_id, display_name), update (display_name)
  on public.profiles to ops_hub_app;

-- dashboard_members: read only. No INSERT/UPDATE/DELETE grant => no
-- self-promotion path; membership changes only via founder-run reviewed SQL.
grant select on public.dashboard_members to ops_hub_app;

alter table public.profiles          enable row level security;
alter table public.dashboard_members enable row level security;

drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to ops_hub_app
  using (user_id = public.current_dashboard_user_id());

drop policy if exists profiles_insert on public.profiles;
create policy profiles_insert on public.profiles
  for insert to ops_hub_app
  with check (user_id = public.current_dashboard_user_id());

drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles
  for update to ops_hub_app
  using (user_id = public.current_dashboard_user_id())
  with check (user_id = public.current_dashboard_user_id());

-- The disabled_at check lives in the policy, not only in app code (C5).
drop policy if exists dashboard_members_select on public.dashboard_members;
create policy dashboard_members_select on public.dashboard_members
  for select to ops_hub_app
  using (
    user_id = public.current_dashboard_user_id()
    and project_id = public.current_project_id()
    and disabled_at is null
  );

-- ===========================================================================
-- 2. C1: drop `authenticated` from the 12 existing policies that name it
-- ===========================================================================
-- ADR-0011 says "recreating each `to ops_hub_app` only". ALTER POLICY ... TO
-- produces exactly that end state (roles = {ops_hub_app}) while leaving each
-- policy's USING / WITH CHECK expression untouched — including the
-- `project_id is null or ...` branch of eval_gate_runs_select. No predicate is
-- re-typed here, so none can drift from what is live. Idempotent.
--
-- Source of each policy (verified on main @ e877899; no later migration redefines them):
--   20260618120100_enable_rls_policies.sql      (8)
--   20260704010000_t58_agent_cost_eval_health.sql (2)
--   20260708000000_t72_agent_model_routing_sla_grant.sql (1)
--   20260717120100_s1_product_domain_rls_policies.sql (1)
alter policy projects_select          on public.projects            to ops_hub_app;
alter policy tenants_select           on public.tenants             to ops_hub_app;
alter policy tickets_select           on public.tickets             to ops_hub_app;
alter policy tickets_insert           on public.tickets             to ops_hub_app;
alter policy tickets_update           on public.tickets             to ops_hub_app;
alter policy audit_log_select         on public.audit_log           to ops_hub_app;
alter policy feature_flags_select     on public.feature_flags       to ops_hub_app;
alter policy kb_articles_select       on public.kb_articles         to ops_hub_app;
alter policy agent_cost_events_select on public.agent_cost_events   to ops_hub_app;
alter policy eval_gate_runs_select    on public.eval_gate_runs      to ops_hub_app;
alter policy amr_select               on public.agent_model_routing to ops_hub_app;
alter policy products_select          on public.products            to ops_hub_app;

-- ===========================================================================
-- 3. C1: revoke anon / authenticated on existing objects in `public`
-- ===========================================================================
-- ADR-0011 writes this as `revoke all on all tables, sequences, functions in
-- schema public from anon, authenticated`. That bulk form is NOT used, on
-- purpose: when the role running REVOKE holds no privilege at all on an
-- object, PostgreSQL raises "permission denied" instead of skipping it, and
-- `postgres` holds nothing on freescout_user's tables/sequences — one such
-- object would abort the whole transaction. Same meaning, explicit filter:
--   * objects owned by freescout_user are excluded (judged by Appendix (d));
--   * objects owned by a role whose privileges the current user does not have
--     (pg_has_role ... 'USAGE') are skipped with a NOTICE (cannot be revoked
--     as postgres; Appendix (a)/(b) would show any grant left on them);
--   * extension member objects are excluded (platform-managed).
-- Object kinds match Appendix (a) (r,p,v,m,f) and (b) (S).
do $$
declare
  obj record;
begin
  for obj in
    select c.oid, c.relkind, n.nspname, c.relname, pg_get_userbyid(c.relowner) as owner_name,
           pg_has_role(current_user, c.relowner, 'USAGE') as can_revoke
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
      and pg_get_userbyid(c.relowner) <> 'freescout_user'
      and not exists (
        select 1 from pg_depend d
        where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e'
      )
    order by c.relname
  loop
    if not obj.can_revoke then
      raise notice 'ADR-0011 C1: skipped %.% (owner %, not revocable as %)',
        obj.nspname, obj.relname, obj.owner_name, current_user;
    elsif obj.relkind = 'S' then
      execute format('revoke all on sequence %I.%I from anon, authenticated',
                     obj.nspname, obj.relname);
    else
      execute format('revoke all on table %I.%I from anon, authenticated',
                     obj.nspname, obj.relname);
    end if;
  end loop;
end
$$;

-- Functions / procedures / aggregates in `public`. Note (ADR-0011 N3): existing
-- functions keep EXECUTE through PUBLIC (PostgreSQL built-in), so this is
-- belt-and-braces only; it is acceptable while no SECURITY DEFINER function
-- exists in `public` (asserted in section 5).
do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as sig, pg_get_userbyid(p.proowner) as owner_name,
           pg_has_role(current_user, p.proowner, 'USAGE') as can_revoke
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and pg_get_userbyid(p.proowner) <> 'freescout_user'
      and not exists (
        select 1 from pg_depend d
        where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'
      )
  loop
    if not fn.can_revoke then
      raise notice 'ADR-0011 C1: skipped routine % (owner %, not revocable as %)',
        fn.sig, fn.owner_name, current_user;
    else
      execute format('revoke all on routine %s from anon, authenticated', fn.sig);
    end if;
  end loop;
end
$$;

-- ===========================================================================
-- 4. C1: default privileges for role postgres — per-schema AND global
-- ===========================================================================
-- The role is named explicitly (ADR-0011 §2). PostgreSQL applies per-schema
-- and global default ACLs separately (per-schema entries are ADDED to the
-- global ones), so both are revoked. PUBLIC is included so Appendix (f) shows
-- no PUBLIC (empty-grantee) entry for postgres either. This protects objects
-- created LATER by postgres — including any new table a future LiteLLM
-- schema upgrade might create in `public` while it still runs as postgres.
--
-- Not changeable here: `supabase_admin` default ACLs (platform-owned); they
-- are recorded, and any real object they produce is caught by (a)/(b).

-- Per-schema: public
alter default privileges for role postgres in schema public
  revoke all on tables    from anon, authenticated, public;
alter default privileges for role postgres in schema public
  revoke all on sequences from anon, authenticated, public;
alter default privileges for role postgres in schema public
  revoke all on functions from anon, authenticated, public;
alter default privileges for role postgres in schema public
  revoke all on types     from anon, authenticated, public;

-- Global (all schemas)
alter default privileges for role postgres
  revoke all on tables    from anon, authenticated, public;
alter default privileges for role postgres
  revoke all on sequences from anon, authenticated, public;
alter default privileges for role postgres
  revoke all on functions from anon, authenticated, public;
alter default privileges for role postgres
  revoke all on types     from anon, authenticated, public;
alter default privileges for role postgres
  revoke all on schemas   from anon, authenticated, public;

-- Compensation, ops_hub_app only, schema public only: the global revoke above
-- removes PUBLIC's built-in EXECUTE on functions and USAGE on types for
-- objects postgres creates from now on. RLS policy expressions run with the
-- querying role's privileges, so a future helper like current_product_id()
-- would otherwise fail for ops_hub_app with "permission denied for function".
-- This keeps exactly today's behaviour for ops_hub_app (no widening: it has
-- this today via PUBLIC). FUTURE MIGRATIONS: any other role (e2e_monitor,
-- eval_gate_ci_writer, ...) that needs a NEW function or type must be granted
-- it explicitly.
alter default privileges for role postgres in schema public
  grant execute on functions to ops_hub_app;
alter default privileges for role postgres in schema public
  grant usage on types to ops_hub_app;

-- ===========================================================================
-- 5. Self-check (raises => the whole file rolls back)
-- ===========================================================================
do $$
declare
  n int;
begin
  -- (e) no policy in `public` may still name anon / authenticated / public.
  select count(*) into n
  from pg_policies
  where schemaname = 'public'
    and roles && array['anon', 'authenticated', 'public']::name[];
  if n > 0 then
    raise exception 'ADR-0011 C1 self-check: % policy(ies) in public still name anon/authenticated/public (Appendix (e)). Rolled back.', n;
  end if;

  -- New tables: RLS on, and no privilege at all for anon / authenticated.
  select count(*) into n
  from pg_class c
  where c.oid in ('public.profiles'::regclass, 'public.dashboard_members'::regclass)
    and not c.relrowsecurity;
  if n > 0 then
    raise exception 'ADR-0011 self-check: RLS is off on a new table. Rolled back.';
  end if;

  select count(*) into n
  from pg_class c
  cross join (values ('anon'::name), ('authenticated'::name)) as r(role)
  where c.oid in ('public.profiles'::regclass, 'public.dashboard_members'::regclass)
    and (has_table_privilege(r.role, c.oid, 'select,insert,update,delete,truncate,references,trigger')
         or has_any_column_privilege(r.role, c.oid, 'select,insert,update,references'));
  if n > 0 then
    raise exception 'ADR-0011 self-check: anon/authenticated still hold a privilege on a new table. Rolled back.';
  end if;

  -- (a)/(b) restricted to objects this session can revoke on (owner's privileges
  -- usable by current_user; extension members excluded, as in the loop).
  -- Anything else is reported by the NOTICEs above (the SQL Editor may not
  -- show NOTICEs) and by running Appendix (a)/(b) after apply.
  select count(*) into n
  from pg_class c
  join pg_namespace ns on ns.oid = c.relnamespace
  cross join (values ('anon'::name), ('authenticated'::name)) as r(role)
  where ns.nspname = 'public'
    and pg_get_userbyid(c.relowner) <> 'freescout_user'
    and pg_has_role(current_user, c.relowner, 'USAGE')
    and not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e'
    )
    and (
      (c.relkind in ('r', 'p', 'v', 'm', 'f')
        and (has_table_privilege(r.role, c.oid, 'select,insert,update,delete,truncate,references,trigger')
             or has_any_column_privilege(r.role, c.oid, 'select,insert,update,references')))
      or (c.relkind = 'S' and has_sequence_privilege(r.role, c.oid, 'usage,select,update'))
    );
  if n > 0 then
    raise exception 'ADR-0011 C1 self-check: % anon/authenticated privilege(s) remain on revocable public objects (Appendix (a)/(b)). Rolled back.', n;
  end if;

  -- (f) for role postgres: no default ACL may still grant to anon,
  -- authenticated or PUBLIC, in public or globally.
  select count(*) into n
  from pg_default_acl d
  left join pg_namespace ns on ns.oid = d.defaclnamespace
  where pg_get_userbyid(d.defaclrole) = 'postgres'
    and (ns.nspname = 'public' or d.defaclnamespace = 0)
    and d.defaclacl::text ~ '[{,](anon|authenticated)?=';
  if n > 0 then
    raise exception 'ADR-0011 C1 self-check: % default-privilege entr(ies) for postgres still grant to anon/authenticated/PUBLIC (Appendix (f)). Rolled back.', n;
  end if;

  -- (g) no SECURITY DEFINER function in public (PUBLIC still holds EXECUTE on
  -- existing functions, ADR-0011 N3).
  select count(*) into n
  from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname = 'public' and p.prosecdef;
  if n > 0 then
    raise exception 'ADR-0011 self-check: % SECURITY DEFINER function(s) in public (Appendix (g)). Rolled back.', n;
  end if;
end
$$;

commit;

-- ===========================================================================
-- POST-APPLY VERIFICATION (founder, read-only): run each query in
-- supabase/ops/0011_dashboard_accounts_verify.sql ON ITS OWN and compare with
-- the "Expected after PR 2" column of the ADR-0011 Appendix table.
-- ===========================================================================
