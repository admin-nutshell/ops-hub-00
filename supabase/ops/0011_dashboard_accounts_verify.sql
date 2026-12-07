-- 0011_dashboard_accounts_verify.sql
-- ADR-0011 PR 2: founder-run, READ-ONLY verification for the dashboard-accounts
-- migration pair. NOT a migration: nothing here changes the database.
--
-- HOW TO RUN (Supabase SQL Editor):
--   Run each query ON ITS OWN (select only that query, then Run) and record the
--   result. Running the whole file at once shows only the last result.
--
-- WHEN:
--   * BEFORE applying PR 2: run the pre-checks (pre-1) to (pre-4) right after
--     the Appendix block; (pre-1) to (pre-3): any unexpected result = STOP;
--     (pre-4) is information only. Then run
--     (a), (b), (e), (f) and save the output (the ADR baseline deliberately
--     left these for PR 2). Re-run (c2) and (d).
--   * AFTER applying both migration files: run every query and compare with
--     the "Expected after PR 2" column of the ADR-0011 Appendix table:
--       (a), (b)  no rows
--       (c)       only LiteLLM tables (LiteLLM_% and _prisma_migrations)
--       (c2)      66 / 0 / 0
--       (d)       more than zero rows, ALL false (any true = STOP, PIPEDA incident)
--       (e)       zero rows
--       (f)       no rows where for_role is anything other than supabase_admin
--       (f2)      no rows
--       (g)       no rows
--       (h)       information only
--       (j)       exactly the accounts the founder created
--     plus the PR 2-specific checks at the end of this file.
--
-- The block between the two marker lines below is copied VERBATIM from the
-- ADR-0011 Appendix (docs/adr/0011-dashboard-user-accounts.md). A unit test
-- (src/db/adr0011DashboardAccountsMigration.test.ts) fails if it drifts.

-- >>> BEGIN ADR-0011 APPENDIX (verbatim) >>>
-- (a) effective table/view privileges for anon/authenticated in public (catches grants by ANY role), excluding FreeScout
select n.nspname as schema, c.relname, c.relkind, pg_get_userbyid(c.relowner) as owner, r.role
from pg_class c join pg_namespace n on n.oid = c.relnamespace
cross join (values ('anon'::name), ('authenticated'::name)) as r(role)
where n.nspname = 'public' and c.relkind in ('r','p','v','m','f')
  and pg_get_userbyid(c.relowner) <> 'freescout_user'
  and (has_table_privilege(r.role, c.oid, 'select,insert,update,delete,truncate,references,trigger')
       or has_any_column_privilege(r.role, c.oid, 'select,insert,update,references'))
order by 1,2,5;

-- (b) effective sequence privileges for anon/authenticated in public, excluding FreeScout
select n.nspname as schema, c.relname, pg_get_userbyid(c.relowner) as owner, r.role
from pg_class c join pg_namespace n on n.oid = c.relnamespace
cross join (values ('anon'::name), ('authenticated'::name)) as r(role)
where n.nspname = 'public' and c.relkind = 'S'
  and pg_get_userbyid(c.relowner) <> 'freescout_user'
  and has_sequence_privilege(r.role, c.oid, 'usage,select,update')
order by 1,2,4;

-- (c) tables with RLS OFF in public, excluding FreeScout (judged in (d))
select c.relname as table_name, pg_get_userbyid(c.relowner) as owner
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind in ('r','p') and n.nspname = 'public' and not c.relrowsecurity
  and pg_get_userbyid(c.relowner) <> 'freescout_user'
order by 1;

-- (c2) of the RLS-off tables in (c), how many can anon / authenticated touch (expect 0 / 0)
select count(*) as rls_off_tables,
       count(*) filter (where has_table_privilege('anon', c.oid, 'select,insert,update,delete')
                        or has_any_column_privilege('anon', c.oid, 'select,insert,update,references')) as anon_can_touch,
       count(*) filter (where has_table_privilege('authenticated', c.oid, 'select,insert,update,delete')
                        or has_any_column_privilege('authenticated', c.oid, 'select,insert,update,references')) as authenticated_can_touch
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind in ('r','p') and n.nspname = 'public' and not c.relrowsecurity
  and pg_get_userbyid(c.relowner) <> 'freescout_user';

-- (d) all objects owned by freescout_user (incl. conversations, threads, customers): full privilege list per role (>0 rows, all false)
select n.nspname as schema, c.relname as table_name, c.relrowsecurity as rls_on,
       (has_table_privilege('anon', c.oid, 'select,insert,update,delete,truncate,references,trigger')
        or has_any_column_privilege('anon', c.oid, 'select,insert,update,references')) as anon_any,
       (has_table_privilege('authenticated', c.oid, 'select,insert,update,delete,truncate,references,trigger')
        or has_any_column_privilege('authenticated', c.oid, 'select,insert,update,references')) as authenticated_any
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind in ('r','p','v','m') and pg_get_userbyid(c.relowner) = 'freescout_user'
order by 1,2;

-- (e) policies that still name anon/authenticated/public, in public
select tablename, policyname, roles, cmd
from pg_policies
where schemaname = 'public' and roles && array['anon','authenticated','public']::name[]
order by 1,2;

-- (f) default privileges that still grant anything to anon, authenticated or PUBLIC (empty grantee), in public or globally
select pg_get_userbyid(d.defaclrole) as for_role, coalesce(n.nspname, '<all schemas>') as schema,
       d.defaclobjtype, d.defaclacl::text
from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace
where (n.nspname = 'public' or d.defaclnamespace = 0)
  and d.defaclacl::text ~ '[{,](anon|authenticated)?='
order by 1,2,3;

-- (f2) roles that anon/authenticated inherit privileges from (expect no rows)
select r.rolname as member, g.rolname as inherits_from
from pg_auth_members m join pg_roles r on r.oid = m.member join pg_roles g on g.oid = m.roleid
where r.rolname in ('anon','authenticated')
order by 1,2;

-- (g) SECURITY DEFINER functions in public (EXECUTE flows through PUBLIC, so these must not exist)
select p.proname, pg_get_userbyid(p.proowner) as owner
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.prosecdef
order by 1;

-- (h) information only: storage schema grants (Supabase platform-managed)
select c.relname, r.role
from pg_class c join pg_namespace n on n.oid = c.relnamespace
cross join (values ('anon'::name), ('authenticated'::name)) as r(role)
where n.nspname = 'storage' and c.relkind in ('r','p','v')
  and has_table_privilege(r.role, c.oid, 'select,insert,update,delete')
order by 1,2;

-- (j) existing Auth users (1 today: the founder-created support@ account; afterwards exactly the founder-created accounts)
select count(*) as auth_users from auth.users;
-- <<< END ADR-0011 APPENDIX (verbatim) <<<

-- ===========================================================================
-- PR 2 PRE-CHECKS: run BEFORE applying (read-only). Any unexpected result = STOP.
-- ===========================================================================

-- (pre-1) owner inventory of public tables/views/sequences. Expected owners:
-- ONLY postgres and freescout_user. Any other owner = STOP (the revoke loop
-- would skip those objects).
select pg_get_userbyid(c.relowner) as owner, c.relkind, count(*)
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind in ('r','p','v','m','f','S')
group by 1, 2 order by 1, 2;

-- (pre-2) name collision: both values must be NULL (the new tables must not
-- already exist in some other shape; `create table if not exists` would skip them).
select to_regclass('public.profiles') as profiles, to_regclass('public.dashboard_members') as dashboard_members;

-- (pre-3) the policies naming authenticated: expect EXACTLY these 12 rows, and
-- roles = exactly these two roles, in any order, on every row:
-- {ops_hub_app,authenticated} (ALTER POLICY ... TO replaces
-- the whole role list, so any other role there would be dropped):
--   agent_cost_events_select, amr_select, audit_log_select, eval_gate_runs_select,
--   feature_flags_select, kb_articles_select, products_select, projects_select,
--   tenants_select, tickets_insert, tickets_select, tickets_update
select tablename, policyname, roles, cmd
from pg_policies
where schemaname = 'public' and roles && array['anon','authenticated','public']::name[]
order by 2;

-- (pre-4) owners of functions in public. Expected: postgres only. Any other
-- owner is INFORMATION ONLY, NOT a stop: the revoke loop skips routines whose
-- owner's privileges postgres cannot use (with a NOTICE), and anon /
-- authenticated keep EXECUTE on every existing function through PUBLIC anyway
-- (ADR-0011 N3); what matters is that none is SECURITY DEFINER, which (g)
-- and the migration's self-check assert. Record the output.
select pg_get_userbyid(p.proowner) as owner, count(*)
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
group by 1 order by 1;

-- ===========================================================================
-- PR 2-specific checks: run AFTER applying (read-only)
-- ===========================================================================

-- (pr2-1) new tables exist with RLS on (expect 2 rows, rls_on = true)
select c.relname, c.relrowsecurity as rls_on
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relname in ('profiles', 'dashboard_members')
order by 1;

-- (pr2-2) policies on the new tables (expect 4 rows, roles = {ops_hub_app}):
--   dashboard_members_select (SELECT), profiles_insert (INSERT),
--   profiles_select (SELECT), profiles_update (UPDATE)
select tablename, policyname, roles, cmd
from pg_policies
where schemaname = 'public' and tablename in ('profiles', 'dashboard_members')
order by 1, 2;

-- (pr2-3) table-level grants on the new tables (expect ONLY ops_hub_app SELECT on
-- both; profiles' INSERT/UPDATE are column-level, see pr2-4; never DELETE)
select table_name, grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public' and table_name in ('profiles', 'dashboard_members')
  and grantee not in ('postgres', 'service_role', 'supabase_admin')
order by 1, 2, 3;

-- (pr2-4) column-level grants on profiles for ops_hub_app (expect: INSERT on
-- user_id and display_name, UPDATE on display_name only, SELECT on all columns)
select column_name, privilege_type
from information_schema.column_privileges
where table_schema = 'public' and table_name = 'profiles' and grantee = 'ops_hub_app'
order by 2, 1;

-- (pr2-5) the 12 formerly-authenticated policies now name only ops_hub_app (expect 12 rows,
-- every roles = {ops_hub_app})
select tablename, policyname, roles
from pg_policies
where schemaname = 'public'
  and policyname in ('projects_select', 'tenants_select', 'tickets_select', 'tickets_insert',
                     'tickets_update', 'audit_log_select', 'feature_flags_select',
                     'kb_articles_select', 'agent_cost_events_select', 'eval_gate_runs_select',
                     'amr_select', 'products_select')
order by 1, 2;

-- (pr2-6) helper function: not SECURITY DEFINER, search_path pinned, EXECUTE for
-- ops_hub_app only (expect 1 row: prosecdef false, proconfig {search_path=""},
-- ops_hub_app_exec true, anon_exec false, authenticated_exec false)
select p.proname, p.prosecdef, p.proconfig,
       has_function_privilege('ops_hub_app', p.oid, 'execute')   as ops_hub_app_exec,
       has_function_privilege('anon', p.oid, 'execute')          as anon_exec,
       has_function_privilege('authenticated', p.oid, 'execute') as authenticated_exec
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname = 'current_dashboard_user_id';
