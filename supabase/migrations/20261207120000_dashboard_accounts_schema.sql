-- Migration: 20261207120000_dashboard_accounts_schema
-- ADR-0011 PR 2 (dashboard user accounts): new tables + dashboard-user GUC helper
-- Author: Tech Lead  Date: 2026-12-07
-- *** SECURITY LEAD REVIEW REQUIRED (ADR-0011 §6, PR 2) ***
-- *** FOUNDER-APPLIED (Supabase SQL Editor), BEFORE the companion file ***
-- Forward-only, additive only. Companion:
--   20261207120100_dashboard_accounts_rls_policies.sql (grants, policies, and the
--   C1 privilege cleanup of the existing schema). Apply THIS file first.
--
-- WHAT THIS FILE DOES (ADR-0011 §2 "Data model"):
--   * public.current_dashboard_user_id(): reads the transaction-local GUC
--     `app.current_dashboard_user` that the dashboard sets after
--     supabase.auth.getUser(). Unset/empty GUC => NULL => every policy denies.
--   * public.profiles: one row per Supabase Auth user (display name only).
--     Roles NEVER live here.
--   * public.dashboard_members: authorization table, one row per
--     (user, project). Role/membership change only through reviewed,
--     founder-run SQL (supabase/ops/0011_bootstrap_dashboard_owner.sql).
--
-- WHY RLS IS ENABLED AND GRANTS ARE REVOKED *HERE*, NOT ONLY IN THE RLS FILE:
--   Supabase's default privileges auto-grant anon/authenticated (and, via
--   20260618120100, ops_hub_app) full table privileges on every new table in
--   `public`. If this file were applied and the companion file were delayed or
--   failed, dashboard_members (the authorization table) would sit writable by
--   any Supabase JWT with no RLS. So each table is locked (RLS on, zero
--   policies, all grants revoked) in the SAME transaction that creates it.
--   RLS on + no policy = deny everything. The companion file then grants
--   exactly what ADR-0011 §2 allows and adds the policies.
--
-- RE-RUN: statements are safe to repeat (`create or replace function`,
-- `create table if not exists`, `create index if not exists`, `drop trigger
-- if exists` first), BUT this file revokes every grant on the new tables, so
-- if this file is ever re-run, re-run the companion RLS file IMMEDIATELY after
-- (otherwise ops_hub_app loses its grants on profiles/dashboard_members).
-- TRANSACTION-SAFE: the whole file is one transaction; any error rolls it all
-- back, so there is no half-applied state.
--
-- NOT IN THIS PR (per ADR-0011): the pg_cron session-cleanup job is a PR 4
-- decision (§3 "Session lifetime": only if the project's plan lacks the
-- Supabase session time-box, which the founder confirms before PR 4).

begin;

-- Creating the FKs locks auth.users and public.projects. Do not queue behind a
-- long-running query (and block everyone behind us): give up after 5s; the
-- transaction then rolls back cleanly and can simply be retried.
set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Helper: current dashboard user from the transaction-local GUC
-- ---------------------------------------------------------------------------
-- SECURITY INVOKER (the default; NOT security definer — Appendix (g) must stay
-- empty). search_path pinned to '' per ADR-0011 §2. A malformed (non-uuid)
-- GUC value raises an error, which fails closed.
create or replace function public.current_dashboard_user_id()
returns uuid
language sql
stable
set search_path = ''
as $$
  select nullif(current_setting('app.current_dashboard_user', true), '')::uuid;
$$;

-- Only ops_hub_app evaluates the policies that call this. Policy expressions
-- run with the querying role's privileges, so ops_hub_app needs EXECUTE
-- explicitly (the companion file stops future functions inheriting PUBLIC
-- EXECUTE by default, so nothing here relies on PUBLIC).
revoke all on function public.current_dashboard_user_id() from public, anon, authenticated;
grant execute on function public.current_dashboard_user_id() to ops_hub_app;

comment on function public.current_dashboard_user_id() is
  'ADR-0011: the dashboard user (auth.users.id) for this transaction, from the '
  'transaction-local GUC app.current_dashboard_user. NULL when unset => RLS denies.';

-- ---------------------------------------------------------------------------
-- profiles
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
  user_id       uuid primary key references auth.users(id) on delete cascade,
  display_name  text not null default '' check (char_length(display_name) <= 80),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

drop trigger if exists profiles_set_updated_at on public.profiles;
create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

alter table public.profiles enable row level security;
-- Cancels the default-privilege auto-grant (ADR-0011 §2 "New-table grants").
revoke all on public.profiles from anon, authenticated, ops_hub_app;

comment on table public.profiles is
  'ADR-0011: dashboard user profile (display name only). Created lazily by the app '
  'only after the membership check passes. Roles never live here.';

-- ---------------------------------------------------------------------------
-- dashboard_members  (authorization: who may use the dashboard of which project)
-- ---------------------------------------------------------------------------
create table if not exists public.dashboard_members (
  user_id      uuid not null references auth.users(id) on delete cascade,
  project_id   uuid not null references public.projects(id) on delete cascade,
  role         text not null check (role in ('owner')),   -- widened later by migration
  created_at   timestamptz not null default now(),
  disabled_at  timestamptz null,
  primary key (user_id, project_id)
);

-- Supports the project_id FK (cascade on project delete) and per-project lookups.
create index if not exists dashboard_members_project_id_idx
  on public.dashboard_members (project_id);

alter table public.dashboard_members enable row level security;
-- Cancels the default-privilege auto-grant (ADR-0011 §2 "New-table grants").
revoke all on public.dashboard_members from anon, authenticated, ops_hub_app;

comment on table public.dashboard_members is
  'ADR-0011: dashboard authorization, one row per (user, project), per environment '
  'project. Written ONLY by founder-run reviewed SQL (no app write grant). '
  'disabled_at set => membership inactive (enforced in the RLS policy).';

commit;

-- ===========================================================================
-- POST-APPLY CHECK (run after this file; read-only):
--   select relname, relrowsecurity from pg_class
--     where oid in ('public.profiles'::regclass, 'public.dashboard_members'::regclass);
--     -- both rows: relrowsecurity = true
-- Full verification after BOTH files: supabase/ops/0011_dashboard_accounts_verify.sql
-- ===========================================================================
