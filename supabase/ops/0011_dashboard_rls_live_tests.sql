-- 0011_dashboard_rls_live_tests.sql
-- ADR-0011 §8 "RLS integration", PR 4b-ii-b. Run ONLY by the dispatch-only
-- workflow .github/workflows/dashboard-auth-live-rls-tests.yml, as the
-- ops_hub_app login (never service_role, never postgres):
--
--   psql -X -q -v ON_ERROR_STOP=1 -v qa_user=<uuid or empty> -v project=<uuid> -f <this file>
--
-- NOT a migration. Everything runs inside ONE transaction that is ROLLED BACK
-- at the end, and every write probe is expected to be REFUSED (each in its own
-- sub-block), so nothing is ever left behind.
--
-- Output: only fixed "PASS"/"SKIP"/"INCONCLUSIVE" notices. No row contents,
-- no user ids.
-- Any failure raises an exception whose message is "rlstest_fail <ID> : <text>".
-- The ID is fixed (T1a, P3-sqlstate-23503, T7a-n=2, ...): letters, digits,
-- '-' and '=' only, never a name. The workflow prints ONLY "FAIL <ID>" to the
-- public log; the text after " : " is for someone reading this file.
-- (psql exits non-zero, the transaction is aborted and rolled back.)
--
-- Denials are asserted by SQLSTATE, not by "it errored": 42501 is both
-- "permission denied" and "new row violates row-level security policy". A
-- foreign-key error (23503) or anything else is a FAILURE, because it would
-- hide a broken policy.

\set ON_ERROR_STOP 1
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Pass the psql variables into the transaction without echoing them.
\o /dev/null
select set_config('rlstest.qa_user', :'qa_user', true),
       set_config('rlstest.project', :'project', true);
\o

-- T1: GUC unset -> zero rows on both new tables.
do $$
begin
  perform set_config('app.current_dashboard_user', '', true);
  if (select count(*) from public.profiles) <> 0 then
    raise exception 'rlstest_fail T1a : profiles visible with the dashboard-user GUC unset';
  end if;
  if (select count(*) from public.dashboard_members) <> 0 then
    raise exception 'rlstest_fail T1b : dashboard_members visible with the dashboard-user GUC unset';
  end if;
  raise notice 'PASS T1 GUC unset: zero rows (negative control)';
end $$;

-- T2: GUC = a random user -> zero rows; an UPDATE matches nothing.
do $$
declare n bigint;
begin
  perform set_config('app.current_dashboard_user', gen_random_uuid()::text, true);
  perform set_config('app.current_project', current_setting('rlstest.project'), true);
  if (select count(*) from public.profiles) <> 0
     or (select count(*) from public.dashboard_members) <> 0 then
    raise exception 'rlstest_fail T2a : rows visible to a random dashboard user';
  end if;
  update public.profiles set display_name = display_name;
  get diagnostics n = row_count;
  if n <> 0 then
    raise exception 'rlstest_fail T2b-n=% : a random dashboard user updated profile rows', n;
  end if;
  raise notice 'PASS T2 random user: zero rows, update matches nothing (negative control)';
end $$;

-- T3..T7: refused writes, each asserted by SQLSTATE 42501.
do $$
declare
  probes text[] := array[
    -- T3 RLS WITH CHECK: a profile for a user other than the GUC
    'insert into public.profiles (user_id, display_name) values (gen_random_uuid(), ''rlstest'')',
    -- T4 column privilege: only display_name may be updated
    'update public.profiles set created_at = now()',
    'update public.profiles set user_id = gen_random_uuid()',
    -- T5 no DELETE on profiles
    'delete from public.profiles',
    -- T6 dashboard_members is read-only for ops_hub_app
    'insert into public.dashboard_members (user_id, project_id, role) values (gen_random_uuid(), gen_random_uuid(), ''owner'')',
    'update public.dashboard_members set disabled_at = null',
    'delete from public.dashboard_members'
  ];
  p text;
  i int := 0;
  refused boolean;
begin
  perform set_config('app.current_dashboard_user', gen_random_uuid()::text, true);
  foreach p in array probes loop
    i := i + 1;
    refused := false;
    begin
      execute p;
    exception when others then
      if sqlstate <> '42501' then
        raise exception 'rlstest_fail P%-sqlstate-% : write probe expected SQLSTATE 42501', i, sqlstate;
      end if;
      refused := true;
    end;
    if not refused then
      raise exception 'rlstest_fail P%-not-refused : write probe was NOT refused', i;
    end if;
  end loop;
  raise notice 'PASS T3-T6 % write probes refused with 42501', i;
end $$;

-- T7: positive controls with the QA account (skipped until it exists).
-- Without them, T1/T2 prove little on an empty table: the workflow reports
-- the run as INCONCLUSIVE until these pass.
do $$
declare
  qa text := current_setting('rlstest.qa_user');
  n bigint;
  prof bigint;
begin
  if qa = '' then
    raise notice 'SKIP T7 positive controls: no QA account configured';
    return;
  end if;
  perform set_config('app.current_dashboard_user', qa, true);
  perform set_config('app.current_project', current_setting('rlstest.project'), true);
  select count(*) into n from public.dashboard_members;
  if n <> 1 then
    raise exception 'rlstest_fail T7a-n=% : the QA member sees this many membership rows for the staging project (expected 1)', n;
  end if;
  select count(*) into prof from public.profiles;
  if prof > 1 then
    raise exception 'rlstest_fail T7b-n=% : the QA user sees this many profile rows (expected at most 1)', prof;
  end if;
  if prof = 1 then
    update public.profiles set display_name = display_name;
    get diagnostics n = row_count;
    if n <> 1 then
      raise exception 'rlstest_fail T7c : the QA user could not update its own display_name';
    end if;
  end if;
  -- Same user, another project: no membership.
  perform set_config('app.current_project', gen_random_uuid()::text, true);
  if (select count(*) from public.dashboard_members) <> 0 then
    raise exception 'rlstest_fail T7d : membership visible for a project the QA user is not in';
  end if;
  -- Another user: the QA rows disappear.
  perform set_config('app.current_dashboard_user', gen_random_uuid()::text, true);
  if (select count(*) from public.profiles) <> 0 then
    raise exception 'rlstest_fail T7e : the QA profile is visible to another dashboard user';
  end if;
  -- With no profile row yet, the "own profile is updatable" control never
  -- ran, so T7 is INCONCLUSIVE, never PASS. The workflow's Verdict step
  -- greps for this exact "INCONCLUSIVE T7" prefix.
  if prof = 0 then
    raise notice 'INCONCLUSIVE T7 positive controls: membership 1, cross-user/project 0, but the QA profile does not exist yet (sign the QA account in to the dashboard once, then re-run)';
  else
    raise notice 'PASS T7 positive controls (membership 1, own profile updatable, cross-user/project 0)';
  end if;
end $$;

rollback;
