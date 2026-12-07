-- 0011_bootstrap_dashboard_owner.sql
-- ADR-0011 §2 "Bootstrap template" / §6: founder-run, NOT a migration.
--
-- Gives ONE existing Supabase Auth user an `owner` membership of ONE environment
-- project's dashboard. Run once per (person, environment project): e.g. once for
-- the staging project and once for the prod project for the founder; staging
-- ONLY for QA accounts (QA accounts are never members of the prod project).
--
-- *** FOUNDER-RUN ONLY (Supabase SQL Editor, signed in as the project owner) ***
-- Never from CI or an agent session. No email address or uuid is committed:
-- you type the email and the project name into the two placeholders below,
-- in the SQL Editor only.
--
-- PRE-REQUISITES (ADR-0011 §6 "Order and gates"):
--   * both PR 2 migration files applied and verified;
--   * the person was invited ("Invite user" in the Supabase dashboard) and has
--     set their password from the link (so the auth.users row exists).
--
-- WHICH PROJECT NAME: the `projects.name` of the project that the dashboard app
-- for that environment is pinned to (that app's DASHBOARD_PROJECT_ID). To list
-- the names and ids, run on its own:
--     select id, name from public.projects order by name;
--
-- SAFETY:
--   * Refuses to run while a placeholder is still in place.
--   * Requires exactly one matching auth user and exactly one matching project.
--   * `on conflict do nothing`: re-running never changes an existing row
--     (it does NOT re-enable a disabled membership; see the bottom section).
--   * Prints only counts, never the email or ids.

do $$
declare
  -- >>> EDIT THESE TWO VALUES (keep the single quotes) >>>
  v_email        text := 'REPLACE_WITH_LOGIN_EMAIL';
  v_project_name text := 'REPLACE_WITH_PROJECT_NAME';
  -- <<< ------------------------------------------------- <<<
  v_user_ids    uuid[];
  v_project_ids uuid[];
  v_inserted    int;
begin
  if v_email like 'REPLACE_WITH_%' or v_project_name like 'REPLACE_WITH_%' then
    raise exception 'Edit the two placeholder values at the top first. Nothing was changed.';
  end if;

  select array_agg(u.id) into v_user_ids
  from auth.users u
  where lower(u.email) = lower(trim(v_email));

  if coalesce(array_length(v_user_ids, 1), 0) <> 1 then
    raise exception 'Expected exactly 1 auth user for that email, found %. Nothing was changed.',
      coalesce(array_length(v_user_ids, 1), 0);
  end if;

  select array_agg(p.id) into v_project_ids
  from public.projects p
  where p.name = trim(v_project_name);

  if coalesce(array_length(v_project_ids, 1), 0) <> 1 then
    raise exception 'Expected exactly 1 project with that name, found %. Nothing was changed.',
      coalesce(array_length(v_project_ids, 1), 0);
  end if;

  insert into public.dashboard_members (user_id, project_id, role)
  values (v_user_ids[1], v_project_ids[1], 'owner')
  on conflict (user_id, project_id) do nothing;
  get diagnostics v_inserted = row_count;

  raise notice 'dashboard_members rows inserted: % (0 means the membership already existed)', v_inserted;
end
$$;

-- ---------------------------------------------------------------------------
-- Disable / re-enable a membership (ADR-0011 §6: QA accounts are disabled when
-- unused). Run on its own, after replacing the same two placeholders.
-- Disable:
--   update public.dashboard_members m set disabled_at = now()
--   from auth.users u, public.projects p
--   where m.user_id = u.id and m.project_id = p.id
--     and lower(u.email) = lower('REPLACE_WITH_LOGIN_EMAIL')
--     and p.name = 'REPLACE_WITH_PROJECT_NAME'
--     and m.disabled_at is null;
-- Re-enable: same statement with `set disabled_at = null` and
--   `and m.disabled_at is not null`.
-- ---------------------------------------------------------------------------
