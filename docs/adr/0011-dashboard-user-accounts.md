# ADR-0011 — Dashboard User Accounts (Supabase Auth) + Profile Page

- **Status:** Proposed.
  - Security Lead (Fable) review: Approve with conditions, at head 999129d. Conditions C1–C6 and F7–F11 are applied below.
  - Founder sign-off for this new capability class was given directly on 2026-12-06 (Option A, plus the decisions in §9).
- **Date:** 2026-12-06
- **Author:** Tech Lead
- **Deciders:** Founder (Supabase Auth, founder-only audience, §9 answers); Security Lead (auth, RLS, secrets); Production Manager (env provisioning, deploy path); QA Manager (staging e2e)
- **Supersedes:**
  - DECISIONS.md 2026-07-04 T-57: basic auth as the *only* gate. It stays as an outer lock.
  - DECISIONS.md 2026-07-08 FQ-66 Option B: `audit_log.actor = "dashboard"`. Option A, the per-user actor, is now chosen.
- **Related:** ADR-0005 (one shared Supabase project), ADR-0006 (dashboard write surface, server-pinned scope), `apply-dashboard-basic-auth.yml`, `src/http/dashboardWriteGuards.ts`, `web/lib/writeQueries.ts`, `web/lib/project.ts`

## Context (verified against `main` @ e17cd76)

- **The `web/` dashboard has no user concept.** It has no login, no session handling (no `proxy.ts` or `middleware.ts`), and no users table. It reads and writes through one server-side `pg` pool as `ops_hub_app`. Scope is server-pinned from env and set as transaction-local GUCs. Writes pass the fail-closed origin check and `resolveWriteScope`. `audit_log.actor` is always `"dashboard"`.
- **The only gate is Traefik basic auth.** It is one shared `opsadmin` credential, applied as a Coolify label. The app cannot change it (that needs the Coolify token, which must never be in the app).
- **Staging and prod share one Supabase project (ADR-0005).** That means one `auth.users` pool, one Auth config, one SMTP config, one Site URL and one redirect list. A migration lands in both environments at once.
- **12 existing RLS policies name the `authenticated` role.** Their scope helpers read top-level JWT claims (`tenant_id`, `project_id`, `product_id`) first, then fall back to the GUC. Supabase Auth JWTs carry none of these claims, so 11 policies deny. **One does not:** `eval_gate_runs_select` (`20260704010000_t58_agent_cost_eval_health.sql` L148–150) allows `project_id is null`. Every `project_id IS NULL` row of `eval_gate_runs` is therefore readable today by *any* Supabase user through the Data API (C1). Supabase's default grants also give `anon` and `authenticated` broad table privileges, so RLS is the only barrier.
- **No Supabase Auth SMTP config is in the repo.** The built-in mailer is test-only. Company mail is now Hostinger, and FreeScout ingests the `info@` and `support@` mailboxes.
- **Build and stack facts:**
  - The dashboard image is built in **public** GitHub Actions and pushed to ghcr, so any `NEXT_PUBLIC_*` value would be public.
  - `web/` has no test runner; testable logic lives in `src/` under root vitest.
  - Next 16.5 renames `middleware.ts` to `proxy.ts` (confirmed in the package docs).
  - `@supabase/ssr` 0.12.x needs `supabase-js` ^2.114; the repo has ^2.120.

## Options considered

| Option | Verdict |
|---|---|
| 0. Do nothing (basic auth only) | Rejected. No per-person identity or sign-out, and the founder can't change their own password. FQ-66 named this upgrade's trigger. |
| **A. Supabase Auth, server-side only** | **Chosen (founder).** Vendor we already use. Hashing, reset tokens and refresh rotation are handled by Supabase. Free tier. |
| B. Self-built (Auth.js credentials + our own users table) | Rejected. We would own password storage, reset tokens and email ourselves: more security surface for no gain. |
| C. External gate (oauth2-proxy / Cloudflare Access) | Rejected. New infra or vendor, and no in-app profile. |

## Decision

### 1. Architecture

- **Auth runs server-side only.** Login, sign-out, set/reset password and change password are Server Actions or route handlers using `@supabase/ssr` `createServerClient`. There is **no browser Supabase client**, which gives these properties:
  - Cookies are **HttpOnly and Secure**.
  - The cookie name is a per-environment `__Host-ops-dash-<env>-auth`. The prefix forces Secure, `Path=/` and no `Domain` attribute.
  - Cookies are SameSite=Lax.
  - The key is a runtime server env var, never `NEXT_PUBLIC_*`.
- **Where sessions live:** that cookie (access + refresh token, chunked) in the browser, plus Supabase's own session and refresh-token records. We keep no session table.
- **Route protection fails closed, at two layers:**
  - **`web/proxy.ts`** refreshes tokens. It redirects any non-public path to `/login?next=…` (API routes get a 401 instead).
  - **`requireMember()`** runs again in the root layout, every route handler and the `writeQueries.ts` binding (proxy/middleware can be bypassed; the CVE-2025-29927 class).
  - Identity comes only from `supabase.auth.getUser()`, a server round-trip. Token age and `amr` are read only from the access token that `getUser()` just validated (F8).
  - Any error, missing config or outage means **deny**.
- **Public auth pages** are `/login`, `/auth/confirm` and `/forgot-password`. They are served only when `DASHBOARD_PUBLIC_URL` is set for that app; it is set on staging in PR 3 and on prod only in PR 7, so prod shows no login pages before go-live (C6). They work under `DASHBOARD_AUTH=off`; the flag gates only the rest of the app.
- **Mapping to pg/RLS (no privilege change):**
  - `ops_hub_app` is **unchanged**. No new role, no BYPASSRLS, the user JWT is never sent to Postgres, and no `service_role` at runtime.
  - After `getUser()`, the app sets one more transaction-local GUC, **`app.current_dashboard_user`**, next to the scope GUCs.
  - Scope stays server-pinned; a user never chooses or widens it.
- **Authenticated is not authorized.** Access needs an active `dashboard_members` row for this environment's project. `requireMember()` takes that project id from the **no-fallback** resolver (`resolveWriteScope` semantics), never from `web/lib/project.ts`'s placeholder-UUID fallback (C5).
- **Invariants:**
  - No Supabase custom access-token hook may ever add `tenant_id`, `project_id`, `product_id` or role claims.
  - Authorization is never read from `user_metadata`, which users can edit.
  - `redirectTo`/`emailRedirectTo` is built only from the server constant `DASHBOARD_PUBLIC_URL`, never from the `Host`, `X-Forwarded-Host` or `Origin` headers (C4).

### 2. Data model and privilege cleanup (PR 2: `_schema.sql` + `_rls_policies.sql`; idempotent, Security Lead reviewed, applied by the founder)

```
profiles          user_id uuid PK -> auth.users(id) on delete cascade,
                  display_name text not null default '' check (char_length(display_name) <= 80),
                  created_at, updated_at timestamptz (updated_at via trigger)
dashboard_members user_id uuid -> auth.users(id) on delete cascade,
                  project_id uuid -> projects(id) on delete cascade,
                  role text not null check (role in ('owner')),   -- widened later by migration
                  created_at timestamptz, disabled_at timestamptz null,
                  PRIMARY KEY (user_id, project_id)
fn current_dashboard_user_id() returns uuid  LANGUAGE sql STABLE  SET search_path = ''
   -> nullif(current_setting('app.current_dashboard_user', true), '')::uuid
```

- **Privilege cleanup (C1).** The same PR:
  - drops `authenticated` from all 12 existing policies that name it, recreating each `to ops_hub_app` only;
  - runs `revoke all on all tables, sequences, functions in schema public from anon, authenticated`;
  - runs `alter default privileges in schema public revoke all … from anon, authenticated`.

  `service_role` is unaffected. Nothing in the repo uses `anon`/`authenticated` (verified: no `@supabase/*` client in `web/`, no Auth users).
- **New-table grants.** First `revoke all … from anon, authenticated, ops_hub_app` (this cancels the default-privilege auto-grant). Then:
  - `profiles`: `grant select, insert (user_id, display_name), update (display_name) … to ops_hub_app`.
  - `dashboard_members`: `grant select … to ops_hub_app` only.
  - **No DELETE grant.** Membership and roles change only through reviewed SQL run by the founder, so there is no self-promotion path.
- **RLS policies** (`ops_hub_app` only):
  - `profiles` select, insert and update: `user_id = current_dashboard_user_id()` in both `using` and `with check`.
  - `dashboard_members` select: `user_id = current_dashboard_user_id() and project_id = current_project_id() and disabled_at is null`. The `disabled_at` check is in the policy, not only in app code (C5).
  - With the GUC unset, everything denies.
- **Profile lifecycle.** The profile row is created lazily, **only after the membership check passes** (F11), with `insert … on conflict do nothing`. Email and last sign-in come from `getUser()`. Roles never live in `profiles`.
- **Bootstrap template.** `supabase/ops/0011_bootstrap_dashboard_owner.sql` is founder-run, not a migration. It inserts the owner row per environment project by looking up `auth.users` by an email the founder types into the SQL Editor. No email or uuid is committed.

### 3. Security controls

**The direct path to Supabase is the real perimeter (C2).** The publishable key and project ref are public by design. Anyone can call Supabase Auth (`/auth/v1/*`) and the Data API directly. Neither basic auth nor the app throttle sits on that path. Basic auth is a second lock on *the dashboard*, not a second factor on *the Supabase account*. The controls that actually cover that path are Supabase-side settings. The founder sets them, and §5 and the Appendix verify them:

- Sign-up **off**, **now**, before any account exists (C3).
- Anonymous sign-ins off.
- Every non-email provider off.
- **Secure password change on**.
- Auth rate limits reviewed.
- Unused email templates (confirm signup, magic link, email change) neutralised: no link in the body.

| Control | Decision |
|---|---|
| First account | Only after the Appendix check passes. The founder invites themself in the Supabase dashboard. The invite goes to a **personal mailbox, never `info@` or `support@`**, because FreeScout ingests those, so a reset or invite link would become a support ticket. The founder sets the password from the link. Then run the bootstrap SQL. No secret goes into chat, the repo, CI inputs or logs. |
| Password policy | Supabase minimum length 14, plus an app-side 72-byte cap (the bcrypt limit). No composition rules. Turn on leaked-password protection if the plan offers it. |
| Throttle (app path only) | Applies to sign-in, `/forgot-password` and the current-password re-check. There is a per-email cap with exponential backoff and a per-IP cap. The IP is the rightmost `X-Forwarded-For` entry, *only after PR 4 confirms Traefik is the sole hop*. If the header is missing, the request goes into one shared bucket (fail closed). The throttle is in-memory for the single replica and must move to the DB before scaling out. Supabase's own limits are the control on the direct path (F7). |
| Email verification | "Confirm email" on, and an invite counts as verification. Secure email change on. Changing email in the app is a non-goal for v1. |
| Session lifetime | Founder decision: a **7-day** absolute max, measured from `amr`. JWT expiry is 1 h; refresh rotation and reuse detection are on. **At expiry the app revokes the session server-side** (`signOut`, scope local) as well as clearing the cookie. Without that, the refresh token stays valid at Supabase. If the plan offers Supabase time-box, enable it too. Residual risk: a refresh token stolen *before* expiry can be used directly against Supabase until revoked. "Sign out everywhere" is always available. |
| CSRF / origin | Server Actions' Origin/Host check, plus SameSite=Lax, plus `isTrustedOrigin` on route handlers, including login and sign-out. `DASHBOARD_ALLOWED_ORIGINS` is **mandatory under `enforce`**: there is no same-host fallback, and if it is unset everything is denied (C5). |
| Email-link flow (C4) | **GET `/auth/confirm` never consumes the token.** It renders a "Continue" button. An origin-checked **POST** calls `verifyOtp` (types `invite`/`recovery` only), then redirects 303 to a clean URL (`/auth/set-password`, no query string). This stops link scanners and previews from burning the link, and stops login CSRF. Headers: `Referrer-Policy: no-referrer`, `Cache-Control: no-store`. Proxy rule: a request carrying `token_hash` on any other path (for example the Site-URL root) is redirected to a clean `/login` without being logged. |
| Email templates | Recovery: `{{ .RedirectTo }}?token_hash={{ .TokenHash }}&type=recovery`, where `RedirectTo` = `DASHBOARD_PUBLIC_URL` + `/auth/confirm`. Invite: `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=invite`, because a dashboard invite carries no `redirectTo`. Supabase's Redirect URL list is **exactly** the staging and prod `/auth/confirm` URLs: no wildcards, no localhost, no previews. |
| Open redirect | `next` must be a relative path (starts with `/`, not `//` or `/\`, no scheme, including encoded variants). Otherwise the user goes to `/`. |
| Change password | The app re-verifies the current password (throttled), then calls `updateUser`, then `signOut({ scope: 'others' })`. This check is **app-only**. On the direct path, Supabase's *Secure password change* setting (recent login or a reauthentication nonce) is the control. |
| Forgot password | The page always replies "if that account exists, we sent a link". After a reset, other sessions are revoked and the membership check still applies. |
| MFA | Founder decision: **not in v1, added right after**. It becomes mandatory before a second user *or* before the opsadmin gate is retired, whichever comes first, with a target of ≤ 30 days after prod go-live. TOTP (free in Supabase), enforced at `aal2`. Until then, the password plus Supabase's own limits are the only controls on the direct path. That is an accepted, time-boxed risk. **Now:** the founder's personal login mailbox must have 2-step login at Hostinger, because whoever controls that mailbox controls password resets. |
| Audit | One `audit_log` row per event: pinned `project_id`, `tenant_id` NULL. Actor is `user:<uuid>`, or `anonymous` for failed or throttled attempts (one row per cooldown window, not per request). Events: `auth.sign_in` / `_failed` / `_denied` / `throttled`, `auth.sign_out`, `auth.password_change`, `auth.password_reset_requested` / `_completed`, `auth.session_expired_revoked`, and `profile.update` (with `{before, after}` of `display_name`). The incidents panel filters on an action allowlist, so these rows don't appear there. Note: `audit_log_insert` is `with check (true)`, so the actor is **asserted by the app, not proven by the database** (F11). |
| Never log | Passwords, tokens, cookies, `token_hash` and reset links, the `Authorization` header (it carries the basic-auth credential), raw auth form bodies, the email typed into a failed sign-in, and any key. **Traefik access logs** must drop or redact query strings on `/auth/*`, because they carry `token_hash`. **Framework error output** (Next error pages, server-action error digests, stack traces) must not echo auth inputs (F10). Supabase debug stays off. A unit test asserts that the audit payload builder drops these fields. |

### 4. Config and secrets

| Var (per dashboard Coolify app) | Notes |
|---|---|
| `SUPABASE_URL` | Not secret (the project ref is already public). Runtime only. |
| `SUPABASE_PUBLISHABLE_KEY` (or legacy anon) | Public by design but **treated as secret in CI**. Server-only, never `NEXT_PUBLIC_*`. |
| `DASHBOARD_AUTH` | `enforce` (default when unset) or `off`. Only the exact value `off` disables auth. Under `enforce`, missing config gives a 503 everywhere. This is a **Coolify env var, never a `feature_flags` row**, because the dashboard can toggle `feature_flags`. When `off`, the app logs a startup line `AUTH NOT ENFORCED`. |
| `DASHBOARD_PUBLIC_URL` | The per-environment base URL used for `redirectTo`, and the switch that turns on the auth pages (staging in PR 3, prod in PR 7). |
| `DASHBOARD_ALLOWED_ORIGINS` | Mandatory under `enforce`. |
| `DASHBOARD_SESSION_MAX_AGE_HOURS` | Default 168. |

- **Not needed: the service_role/secret key or the JWT secret.**
- **Provisioning workflow** (PR 3):
  - `workflow_dispatch` only, with no `pull_request` trigger (the PR #570 lesson).
  - Values come from GitHub secrets the founder sets with `gh secret set`, which prompts for the value. Never from dispatch inputs.
  - It deletes then sets each key, pinned by app UUID.
  - It applies `::add-mask::`, prints only counts and value lengths, never uses `set -x`, and never prints a Coolify JSON body (HTTP code only).
- **Config drift (F10, settle in PR 3 review).** A scheduled pass/fail check of the Supabase Auth settings would need a Supabase Management API token. Those tokens are account-wide today, and holding one in public CI may be a bigger risk than the drift it detects. The default is therefore a founder-run monthly checklist (the §3 settings plus the Appendix SQL). Switch to automation only if a narrowly scoped token exists.

### 5. Email (founder-side)

**Sender: `support@inatechshell.ca`** (founder decision, overriding the `no-reply@` recommendation). The trade-offs, accepted:
- That mailbox's password lives in Supabase → Authentication → SMTP. The founder types it there only; it never goes in chat, the repo or CI.
- Anyone with Supabase dashboard access can use that mailbox to send mail.
- Replies to reset emails land in the support inbox, so FreeScout will ingest them.

Hostinger settings: host `smtp.hostinger.com`, port 465 (SSL), user = the full mailbox address. The founder confirms SPF, DKIM and DMARC are in place.

URL config:
- Site URL = staging during the staging phase, switched to prod (`ops-dashboard-prod.inatechshell.ca`) in PR 7.
- Redirect URLs = exactly the two `/auth/confirm` URLs.

### 6. Rollout: small PRs in order

| # | PR | Size | Required review |
|---|---|---|---|
| 1 | This ADR | done | Security Lead, Tech Lead |
| 2 | Migration pair (new tables + C1 privilege cleanup) + RLS tests + bootstrap template | ~½–1 day | Security Lead. Founder applies. |
| 3 | Provisioning workflow. Sets keys, `DASHBOARD_AUTH=off` on **both** apps, and `DASHBOARD_PUBLIC_URL` on staging only; no redeploy. | ~½ day | Security Lead, Production Manager |
| 4 | Auth core: `@supabase/ssr`, `proxy.ts`, `requireMember()`, login, sign-out, `/auth/confirm` + set-password form (used by both invite and reset), session expiry and revoke, throttle, audit. Pure logic in `src/http/`. | ~2 days | Security Lead, QA |
| 5 | Profile page: display name, email and last sign-in (read-only), change password, sign out / sign out everywhere, **and the `/forgot-password` request page (only here)** | ~1 day | Security Lead, QA |
| 6 | Existing write routes record the user as audit actor | ~½ day | Security Lead, QA |
| 7 | Prod: env (`DASHBOARD_PUBLIC_URL`, `enforce`), bootstrap row, Site URL switched to prod, rewrite `verify-dashboard-settings-prod.yml`, redeploy, verify | ~½ day | Production Manager. Founder authorizes. |
| 8 | TOTP MFA (≤ 30 days after PR 7) | ~1 day | Security Lead, QA |
| later | Remove the `off` value; decide on retiring basic auth | | |

- **Order and gates:**
  1. **Now:** turn sign-up off and check the Users list.
  2. PR 2 applied.
  3. **Appendix check passes** (the gate before the first invite).
  4. PR 3, then PR 4, then deploy staging with `off`.
  5. Founder invite.
  6. Staging set to `enforce`.
  7. QA e2e.
  8. After ≥ 7 days clean, PR 7.

  `web/` changes don't auto-deploy, so each deploy is an explicit, already-authorized redeploy.
- **QA accounts (C6).** The founder creates them. They are **never members of the prod project**. Their passwords live only in GitHub secrets, and the accounts are disabled (`disabled_at`) when unused.
- **CI verification workflows:**
  - `verify-dashboard-settings-staging.yml` signs in with the staging QA account.
  - `verify-dashboard-settings-prod.yml` **never holds a prod user password**. Under `enforce` it asserts: no credentials gives 401; basic auth alone gives a redirect to `/login` (this also detects `off` left on prod); `/api/*` gives 401.
- **Rollback:** set `DASHBOARD_AUTH=off` and restart. Basic auth still covers everything, so this returns exactly today's posture. The tables are additive and can stay.
- **Staging and prod: honest wording (C5).** For auth, **staging is inside prod's trust boundary**. They share one user pool, the founder's one password, one key and one SMTP config. The founder is a member of both projects. Membership stops a *staging-only* account from entering prod. It does not make staging a lower-trust zone, because compromising staging's auth means compromising the founder's account. This is accepted for a single-founder dashboard.
- **Founder checks** (staging, then prod):
  - A private window shows the opsadmin prompt, then the login page.
  - A wrong password fails.
  - Profile name changes persist.
  - Change password works.
  - The reset email from `support@` arrives at the personal mailbox; its link works once and asks for "Continue".
  - "Sign out everywhere" logs out a second browser.
- **Basic-auth retirement.** Not in this plan. It requires all of:
  - MFA enforced for every member;
  - the throttle verified live;
  - the `off` value removed;
  - the e2e suite green on prod for ≥ 14 days;
  - Security Lead sign-off and a founder decision.

### 7. Threat model and non-goals

| Threat | Mitigation |
|---|---|
| **Direct calls to Supabase Auth / Data API with the public key** (bypass basic auth and the throttle) | Supabase-side settings (§3), Supabase rate limits, 14-character password, MFA ≤ 30 days, C1 revokes, monthly drift checklist |
| Password guessing on the app path | Basic auth, app throttle (email + IP + `/forgot-password`) |
| Stranger signs up | Sign-up off now. Even with an account: no membership gives 403, and after C1 the Data API gives zero rows. |
| `authenticated` JWT reads data (live today on `eval_gate_runs`) | C1: drop `authenticated` from all 12 policies, revoke anon/authenticated, test that a claimless JWT gets zero rows |
| Privilege escalation (profile, metadata) | Roles only in `dashboard_members` (no app write grant); `UPDATE (display_name)` only; `user_metadata` ignored |
| Staging compromise → prod | Accepted: same account and trust boundary (§6). Per-environment `__Host-` cookies and membership limit only *staging-only* accounts. |
| Proxy bypass | `requireMember()` in the layout, route handlers and write bindings, using the no-fallback project id |
| CSRF / login CSRF / origin spoofing | Server Action origin check, mandatory allowlist, POST-only token use, `redirectTo` from a server constant |
| Email link burned or leaked (scanner, Referer, logs, FreeScout) | GET does not consume; `no-referrer`; clean redirect; Traefik query strings redacted; personal recipient mailbox |
| Session theft | HttpOnly cookies, rotation, 7-day max with server-side revoke, sign out everywhere |
| Mailbox takeover → reset | 2-step login at Hostinger on the personal mailbox (now) |
| Secret leak in public CI | No `NEXT_PUBLIC_*`, secrets never dispatch inputs, masking, no prod user password in CI |
| `off` left on prod | Startup log line; the prod verify workflow expects a redirect to `/login` |
| Founder locked out | `off` rollback behind basic auth; the founder resets through the Supabase dashboard |

**Non-goals (v1):** public sign-up; social or SSO login; changing email in the app; an admin UI for invites or roles; per-user data scoping; machine API tokens; querying Postgres as `authenticated`; customer portal accounts.

### 8. Test plan

- **Unit (root vitest, `src/http/`):**
  - Strict `DASHBOARD_AUTH` parsing, and mandatory allowlist under `enforce`.
  - Safe-redirect validator (`//`, `/\`, schemes, encoded variants).
  - `redirectTo` ignores request headers.
  - Throttle buckets, including a missing `X-Forwarded-For` going to the shared bucket.
  - Max age from validated `amr`.
  - Membership uses the no-fallback project id.
  - Audit payload builder never emits secret fields.
- **RLS integration:**
  - With the GUC set to user A, `ops_hub_app` reads and updates only A's profile.
  - Updates to non-`display_name` columns, and any DELETE, fail.
  - Membership is visible only for the matching user and project, and not when `disabled_at` is set.
  - With the GUC unset, zero rows.
  - `anon`/`authenticated` are denied on the new tables.
  - **A claimless `authenticated` JWT reads and writes zero rows on every existing table, including `eval_gate_runs`.**
  - No public-schema grant to `anon`/`authenticated` remains (reuse the Appendix query).
- **E2E on staging (QA account):**
  - Unauthenticated: pages redirect to `/login`, and `/api/*` gives 401.
  - Login success, failure and throttle.
  - A non-member and a disabled member get 403.
  - Profile edit writes an audit row.
  - Change password needs the current password and kills other sessions.
  - A reset link opened by GET does not consume the token; "Continue" works once; a reused or expired link fails.
  - `token_hash` on `/` redirects clean.
  - `next=//evil.example` is ignored.
  - `off` behaves like today, and `enforce` with no key or no allowlist gives a 503.
  - The provisioning log contains no secrets.

### 9. Founder decisions (2026-12-06, direct)

1. **MFA:** not in v1, added right after (PR 8). It becomes mandatory before a second user or before retiring opsadmin, whichever comes first, with a target of ≤ 30 days after prod go-live. The founder's login mailbox gets 2-step login at Hostinger **now**.
2. **Reset-email sender:** `support@inatechshell.ca`, with the trade-offs in §5. The founder's *account* email, where links are received, is a personal mailbox, not `info@` or `support@`.
3. **Session:** up to 7 days; sign out everywhere is always available; the server revokes the session at expiry.

## Consequences

- **Positive:**
  - Per-person identity and audit.
  - The founder owns their own password.
  - Room for people and roles without a rewrite.
  - `ops_hub_app` is unchanged.
  - C1 also closes today's latent `eval_gate_runs` exposure and shrinks the Data API surface overall.
- **Negative / accepted:**
  - The Supabase direct path is protected only by the password and Supabase limits until MFA ships.
  - Staging shares prod's auth trust boundary.
  - In-memory throttle, so a single replica only.
  - Supabase settings live outside the repo; drift is checked by a monthly checklist.
  - Supabase availability now gates the dashboard (`off` is the escape hatch).
  - Two locks add some friction until basic auth is retired.

## Appendix: founder-run read-only check (gate before the first invite; also the monthly checklist)

Run in the Supabase SQL Editor. It is SELECT-only on `pg_catalog`/`information_schema`. Expected results after PR 2:
- (a) and (b) return no rows.
- (c) lists only intended tables.
- (d) shows no FreeScout table reachable by `anon`/`authenticated`; this matters for PIPEDA, because it holds customer messages.
- (e) shows sign-ups are off by having no unexpected users.

```sql
-- (a) table/view/sequence privileges granted to anon, authenticated or PUBLIC in Data-API schemas
select table_schema, table_name, grantee, string_agg(privilege_type, ',' order by privilege_type) as privs
from information_schema.role_table_grants
where grantee in ('anon','authenticated','PUBLIC')
  and table_schema in ('public','graphql_public','storage')
group by 1,2,3 order by 1,2,3;

-- (b) tables with RLS OFF in exposed schemas
select n.nspname as schema, c.relname as table_name, pg_get_userbyid(c.relowner) as owner
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind in ('r','p') and n.nspname in ('public','storage') and not c.relrowsecurity
order by 1,2;

-- (c) policies that still name anon/authenticated/public
select schemaname, tablename, policyname, roles, cmd
from pg_policies
where roles && array['anon','authenticated','public']::name[]
order by 1,2,3;

-- (d) FreeScout-owned tables (e.g. conversations, threads): schema, RLS state, and any anon/authenticated grant
select n.nspname as schema, c.relname as table_name, c.relrowsecurity as rls_on,
       has_table_privilege('anon', c.oid, 'select') as anon_select,
       has_table_privilege('authenticated', c.oid, 'select') as authenticated_select
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind in ('r','p') and pg_get_userbyid(c.relowner) = 'freescout_user'
order by 1,2;

-- (e) existing Auth users (expect none before the first invite)
select count(*) as auth_users from auth.users;
```
