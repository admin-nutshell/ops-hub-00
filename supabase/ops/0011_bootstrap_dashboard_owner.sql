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
--     set their password from the link (so the auth.users row exists and the
--     email is confirmed).
--
-- WHICH PROJECT NAME: the `projects.name` of the project that the dashboard app
-- for that environment is pinned to (that app's DASHBOARD_PROJECT_ID). To list
-- the names and ids, run on its own:
--     select id, name from public.projects order by name;
--
-- SAFETY:
--   * Refuses to run while a placeholder is still in place.
--   * Requires exactly one matching CONFIRMED, NOT DELETED, NOT BANNED auth user and exactly
--     one matching project.
--   * `on conflict do nothing`: re-running never changes an existing row
--     (it does NOT re-enable a disabled membership; see the bottom section).
--   * Writes one audit_log row ONLY when a membership row was actually inserted.
--   * Shows only a count, never the email or ids.
--
-- HOW TO RUN: select the `do $$ ... $$;` block AND the final `select` together
-- and click Run. The SQL Editor does not show RAISE NOTICE output, so the
-- final `select` (active memberships) is how you see the result.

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
  where lower(u.email) = lower(trim(v_email))
    and u.email_confirmed_at is not null
    and u.deleted_at is null
    and (u.banned_until is null or u.banned_until < now());

  if coalesce(array_length(v_user_ids, 1), 0) <> 1 then
    raise exception 'Expected exactly 1 confirmed, active auth user for that email, found %. Nothing was changed.',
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

  if v_inserted = 1 then
    insert into public.audit_log (project_id, tenant_id, actor, action, resource_type, resource_id, payload)
    values (v_project_ids[1], null, 'founder:sql-editor', 'dashboard_member.granted',
            'dashboard_member', v_user_ids[1], jsonb_build_object('role', 'owner'));
  end if;

  raise notice 'dashboard_members rows inserted: % (0 means the membership already existed)', v_inserted;
end
$$;

select count(*) as active_memberships from public.dashboard_members where disabled_at is null;

-- ---------------------------------------------------------------------------
-- Disable / re-enable a membership (ADR-0011 §6: QA accounts are disabled when
-- unused). Run the block below on its own, after replacing the two
-- placeholders and choosing the action. It changes at most one row, and
-- writes one audit_log row only if a row actually changed.
--
-- do $$
-- declare
--   v_email        text := 'REPLACE_WITH_LOGIN_EMAIL';
--   v_project_name text := 'REPLACE_WITH_PROJECT_NAME';
--   v_disable      boolean := true;   -- true = disable, false = re-enable
--   v_user_id      uuid;
--   v_project_id   uuid;
--   v_role         text;
-- begin
--   if v_email like 'REPLACE_WITH_%' or v_project_name like 'REPLACE_WITH_%' then
--     raise exception 'Edit the placeholder values first. Nothing was changed.';
--   end if;
--   update public.dashboard_members m
--      set disabled_at = case when v_disable then now() else null end
--     from auth.users u, public.projects p
--    where m.user_id = u.id and m.project_id = p.id
--      and lower(u.email) = lower(trim(v_email))
--      -- a soft-deleted user can still be DISABLED; only re-enable requires an active user
--      and (v_disable or u.deleted_at is null)
--      and p.name = trim(v_project_name)
--      and (m.disabled_at is null) = v_disable
--   returning m.user_id, m.project_id, m.role into v_user_id, v_project_id, v_role;
--   if v_user_id is not null then
--     insert into public.audit_log (project_id, tenant_id, actor, action, resource_type, resource_id, payload)
--     values (v_project_id, null, 'founder:sql-editor',
--             case when v_disable then 'dashboard_member.disabled' else 'dashboard_member.reenabled' end,
--             'dashboard_member', v_user_id, jsonb_build_object('role', v_role));
--   end if;
-- end
-- $$;
-- select count(*) as active_memberships from public.dashboard_members where disabled_at is null;
-- ---------------------------------------------------------------------------
