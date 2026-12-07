# ADR-0011 — Dashboard User Accounts (Supabase Auth) + Profile Page

- **Status:** Proposed. Security Lead review is required before any code PR merges. Founder sign-off for this new capability class was given directly on 2026-12-07 (Option A).
- **Date:** 2026-12-07
- **Author:** Tech Lead
- **Deciders:** Founder (chose Supabase Auth and founder-only audience); Security Lead (required: auth, RLS, secrets); Production Manager (env provisioning, deploy path); QA Manager (staging e2e)
- **Supersedes:** two earlier decisions. (1) DECISIONS.md 2026-07-04 T-57, which made basic auth the only gate; basic auth now stays only as an outer lock. (2) DECISIONS.md 2026-07-08 FQ-66 Option B, which recorded `audit_log.actor = "dashboard"`; Option A, a per-user actor, is now chosen.
- **Related:** ADR-0005 (staging and prod share one Supabase project), ADR-0006 (dashboard write surface, server-pinned scope), `.github/workflows/apply-dashboard-basic-auth.yml`, `src/http/dashboardWriteGuards.ts`, `web/lib/writeQueries.ts`

## Context (verified against `main` @ e17cd76)

- **The `web/` dashboard has no user concept.** It has no login page, no session handling (`web/proxy.ts` and `web/middleware.ts` do not exist), and no users table. It reads and writes through one server-side `pg` pool as `ops_hub_app` (`OPS_HUB_APP_LOGIN_URL`). Scope is server-pinned from env (`POLLING_PROJECT_ID`/`POLLING_TENANT_ID`/`DASHBOARD_PRODUCT_ID`) and set as transaction-local GUCs. Writes pass the fail-closed origin check (`isTrustedOrigin`) and `resolveWriteScope`. `audit_log.actor` is always `"dashboard"`.
- **The only gate is Traefik basic auth.** It is one shared credential, `opsadmin`, applied as a Coolify label by `apply-dashboard-basic-auth.yml`. The app cannot change that password, because doing so needs the Coolify API token, which must never be in the app.
- **Staging and prod share one Supabase project (ADR-0005).** That means one `auth.users` pool, one Auth config, one SMTP config, one Site URL and one redirect allowlist. A migration lands in both environments at once.
- **Existing RLS policies already name `authenticated`.** For example, `tickets_select/insert/update` are `to ops_hub_app, authenticated`. They are scoped by `current_tenant_id()`, `current_project_id()` and `current_product_id()`, which read **top-level JWT claims first** (`tenant_id`, `project_id`, `product_id`) and fall back to the GUC. Supabase Auth JWTs do not carry those claims today, so the policies deny. That denial is an invariant this ADR must keep.
- **No Supabase Auth email/SMTP config is in the repo.** There is no `supabase/config.toml`, and the only SMTP references are FreeScout's old Google OAuth. The live setting is not discoverable from code. Supabase's built-in mailer is test-only: low rate limit, team addresses only. Company mail is now Hostinger.
- **The dashboard image is built in public GitHub Actions and pushed to ghcr.** Any `NEXT_PUBLIC_*` value would be baked into a public image and logs. `web/` has no test runner; testable logic lives in `src/` under root vitest. Next is 16.5, where `middleware.ts` is renamed to `proxy.ts` (confirmed in the package's own docs). `@supabase/ssr` 0.12.x needs `@supabase/supabase-js` ^2.114, which the repo already has at ^2.120.

## Options considered

| Option | Verdict |
|---|---|
| 0. Do nothing (basic auth only) | Rejected. No per-person identity, no sign-out, and the founder cannot change their own password (it needs the Coolify token). FQ-66 named a second user or SOC 2 as the trigger for this upgrade. |
| **A. Supabase Auth, server-side only** | **Chosen (founder, 2026-12-07).** Uses a vendor we already have. Password hashing, reset tokens and refresh rotation are handled by Supabase. Free tier. |
| B. Self-built (Auth.js credentials + our own users table) | Rejected. We would own password storage, reset tokens and email ourselves, which is more security surface for no gain. |
| C. External gate (oauth2-proxy / Cloudflare Access) | Rejected. New infra or vendor, no in-app profile, and it doesn't fit the Google→Hostinger move. |

## Decision

### 1. Architecture

- **Auth runs server-side only.** Login, sign-out, forgot/reset password and change password run as Server Actions or route handlers using `@supabase/ssr` `createServerClient`. There is **no browser Supabase client**, which gives three properties:
  - Session cookies are set **HttpOnly, Secure, SameSite=Lax, Path=/**, host-only (no `Domain`), so staging and prod cookies never mix.
  - The key is a **runtime server env var**, never `NEXT_PUBLIC_*`.
  - The browser never talks to PostgREST.
- **Where sessions live:** the `sb-<ref>-auth-token` cookie in the browser (access + refresh token, chunked). Supabase holds the session and refresh-token records. We keep no session table.
- **Route protection fails closed, at two layers:**
  - **`web/proxy.ts`** refreshes tokens. It redirects any non-public path to `/login?next=…`; API routes get a 401 JSON response instead. Public paths are only `/login`, `/forgot-password`, `/auth/confirm` and static assets. Those public auth pages work whenever Supabase config is present, even under `DASHBOARD_AUTH=off`; the flag gates only the rest of the app.
  - **`requireMember()`** runs again in the root layout, in every route handler, and inside the `writeQueries.ts` binding, because proxy/middleware can be bypassed (the CVE-2025-29927 class).
  - Identity always comes from `supabase.auth.getUser()`, a server round-trip. The contents of `getSession()` or the cookie are never trusted.
  - Any error, missing config, or Supabase outage means **deny** (pages show a 503 or the login page; nothing is shown unauthenticated).
- **Mapping to the existing pg/RLS model (no privilege change):**
  - `ops_hub_app` is **unchanged**. There is no new role, no BYPASSRLS, the user's JWT is never forwarded to Postgres, and there is no `service_role` at runtime.
  - After `getUser()`, the app sets one more transaction-local GUC, `app.current_user = <auth uid>`, next to the existing scope GUCs.
  - **Scope stays server-pinned.** A user never chooses or widens project, tenant or product.
  - **Authenticated is not the same as authorized.** Access needs an active `dashboard_members` row for *this environment's pinned* `project_id`. This blocks a staging account from being used on prod in the shared project, and it is the hook for roles later.
- **Invariants:**
  - No Supabase "custom access token hook" may ever add `tenant_id`, `project_id`, `product_id` or role claims. That would silently turn the existing `authenticated` policies on.
  - Authorization is never read from `user_metadata`, which users can edit themselves.

### 2. Data model (one migration pair, repo convention: `_schema.sql` + `_rls_policies.sql`, idempotent, Security Lead reviewed, applied by the founder in the SQL Editor)

```
profiles          user_id uuid PK -> auth.users(id) on delete cascade,
                  display_name text not null default '' check (char_length(display_name) <= 80),
                  created_at, updated_at timestamptz (updated_at via trigger)
dashboard_members user_id uuid -> auth.users(id) on delete cascade,
                  project_id uuid -> projects(id) on delete cascade,
                  role text not null check (role in ('owner')),   -- widened later by migration
                  created_at timestamptz, disabled_at timestamptz null,
                  PRIMARY KEY (user_id, project_id)
fn current_dashboard_user_id() -> nullif(current_setting('app.current_user', true), '')::uuid
```

- **Grants.** First `revoke all on profiles, dashboard_members from anon, authenticated, ops_hub_app`; this cancels the default-privilege auto-grant from `20260618120100`. Then:
  - `profiles`: `grant select, insert (user_id, display_name), update (display_name) … to ops_hub_app`. Only `display_name` can ever change. **No DELETE** for anyone except the owner/service channel.
  - `dashboard_members`: `grant select … to ops_hub_app` only. Membership and roles change only by reviewed SQL run by the founder; there is no app write path, which removes the self-promotion risk.
- **RLS policies** (enabled on both tables, naming `ops_hub_app` only):
  - `profiles` select, insert and update: `user_id = current_dashboard_user_id()` in both `using` and `with check`, so each user reads and updates only their own row.
  - `dashboard_members` select: `user_id = current_dashboard_user_id() and project_id = current_project_id()`.
  - If the GUC is unset, the helper returns NULL and every policy denies.
- **Profile row lifecycle.** The app creates the profile lazily on first sign-in with `insert … on conflict do nothing`, so there is no trigger on the `auth` schema. Email and last-sign-in come from Supabase Auth (`getUser()`) and are not duplicated. **Roles never live in `profiles`.**
- **Bootstrap script.** `supabase/ops/0011_bootstrap_dashboard_owner.sql` is a founder-run template, not a migration. It inserts the owner membership row per environment project by looking up `auth.users` by an email the founder types into the SQL Editor. No email or uuid is committed.
- **Rollout.** Because the project is shared, the migration exists in both environments as soon as it is applied. It is harmless until the env flag turns auth on.

### 3. Security controls

| Control | Decision |
|---|---|
| Sign-up | **Turned off** in Supabase Auth ("Allow new users to sign up" off; project-wide, and no other app in this project uses Auth sign-up). Before go-live, the founder checks the Users list for unexpected accounts. Even a stray account gets no membership row, so it is refused (403). |
| First account | The founder sets up SMTP, then uses **Invite user** in the Supabase dashboard. The founder sets the password from the emailed link, and no one else ever sees it. Fallback: "Create user" with auto-confirm, password typed only in the Supabase dashboard. Then run the bootstrap SQL. No secret goes into chat, the repo, CI inputs or logs. |
| Password policy | Supabase minimum length **14**; the app also rejects more than 72 bytes (the bcrypt limit). No composition rules (NIST 800-63B). Turn on leaked-password protection *if the plan offers it*. |
| Rate limit / lockout | Sign-in runs on our server, so Supabase's per-IP limits see only **our** IP. So the app adds a throttle keyed on (client IP, email). The client IP is the **rightmost** `X-Forwarded-For` entry (the one Traefik appended); the leftmost entry is client-controlled and could be rotated to dodge the throttle. The throttle allows 5 failures per 15 min gives a 15-min cooldown. It is in-memory for the single replica, and must move to the DB before scaling out. Supabase's own limits stay on as a backstop. Basic auth already blocks anonymous internet access. |
| Email verification | "Confirm email" on. An invite counts as verification. "Secure email change" (confirm on both addresses) on. Changing email in the app is out of scope for v1. |
| Session lifetime | Keep the JWT expiry at 1 h, with refresh-token rotation and reuse detection on (the defaults). The app enforces an **absolute max age** of 7 days (see Q3) from the JWT `amr` sign-in timestamp. Supabase "time-box"/"inactivity timeout" may be paid-plan only: verify, and use them too if available. |
| CSRF | Server Actions' built-in Origin/Host check, plus SameSite=Lax, plus the existing `isTrustedOrigin` on route handlers. The same applies to login and sign-out (this also covers login CSRF). `DASHBOARD_ALLOWED_ORIGINS` is set explicitly per environment. |
| Open redirect | `next`/`redirectTo` must be a relative path: starts with `/`, not `//` or `/\`, and contains no scheme. Otherwise the user goes to `/`. |
| Change password | Requires the **current password**, re-verified server-side with a non-persisting `signInWithPassword` before `updateUser({ password })`. After the change, `signOut({ scope: 'others' })` signs out every other session. |
| Reset / invite flow | `/forgot-password` always replies "if that account exists, we sent a link" (no account enumeration). The Reset template links to `{{ .RedirectTo }}`. The Invite template links to `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=invite`, because a dashboard invite carries no `redirectTo`. `/auth/confirm` accepts only `type=recovery` and `type=invite`. It calls `verifyOtp` and then shows the same set-password form. The link is single-use with ≤ 1 h expiry. Other sessions are revoked afterwards, and the membership check still applies. |
| MFA | **Not in v1** (see Q1), because the basic-auth password acts as a second factor for now. TOTP MFA (free in Supabase), enforced at `aal2`, is a **hard precondition for retiring basic auth**. |
| Sign-out | "Sign out" (this device) and "Sign out everywhere" (`scope: 'global'`). |
| Audit | Each event is one `audit_log` row: `project_id` = pinned project, `tenant_id` NULL, `actor = 'user:<uuid>'`, or `'anonymous'` for failed or throttled attempts, which have no uuid. Throttled attempts write one row per cooldown window, not one per request, so unauthenticated traffic cannot flood the table. Actions: `auth.sign_in`, `auth.sign_in_failed`, `auth.sign_in_denied` (no membership), `auth.throttled`, `auth.sign_out`, `auth.password_change`, `auth.password_reset_requested`, `auth.password_reset_completed`, and `profile.update` with `{before, after}` of `display_name` only. These rows do not show in the incidents panel, which filters on an action allowlist. Existing settings writes switch their actor from `"dashboard"` to the user (PR 6). |
| Never log | Passwords (current or new), access/refresh tokens, cookies, `token_hash`/reset links, the `Authorization` header (it carries the basic-auth credential), raw auth form bodies, the email typed into a *failed* sign-in, and any key. Supabase client debug logging stays off. A unit test asserts that audit payload builders drop these fields. |

### 4. Config and secrets

| Var (per dashboard Coolify app) | Sensitivity | Notes |
|---|---|---|
| `SUPABASE_URL` | Not secret (the project ref is already public) | Runtime only |
| `SUPABASE_PUBLISHABLE_KEY` (or the legacy anon key) | Low by design, but **treated as secret in CI** | Server-only, never `NEXT_PUBLIC_*` |
| `DASHBOARD_AUTH` | Config | `enforce` (default when unset) or `off`. Only the exact value `off` disables auth. When enforcing with missing or invalid Supabase config, everything is denied with a 503. This is a **Coolify env var, never a `feature_flags` row**, because the dashboard can toggle `feature_flags` and could otherwise switch off its own lock. |
| `DASHBOARD_SESSION_MAX_AGE_HOURS` | Config | Default 168 |
| `DASHBOARD_ALLOWED_ORIGINS` | Config | Set explicitly |

- **Not needed: the service_role/secret key or the JWT secret.** Nothing in this design needs elevated Auth admin; invites and membership are founder actions.
- **Where values are set.** A new provisioning workflow is `workflow_dispatch` only, with no `pull_request` trigger (lesson from PR #570). It mirrors `provision-dashboard-inngest-and-product-id.yml`:
  - Values come from GitHub secrets the founder sets with `gh secret set`, which prompts for the value. Never from dispatch inputs, which are unmasked.
  - It deletes then sets each key (no duplicate rows).
  - It applies `::add-mask::`, prints only key counts and value lengths, never uses `set -x`, and never `cat`s a Coolify env/app JSON body on error (prints the HTTP code only).
  - Staging and prod are separate jobs, with the app pinned by UUID.

### 5. Email (founder-side)

Supabase Auth needs custom SMTP for invites and resets. The Hostinger settings are host `smtp.hostinger.com`, port 465 (SSL), user = full mailbox address, password = that mailbox's password, **typed only into Supabase → Authentication → SMTP**. Recommended: a dedicated `no-reply@` mailbox (see Q2). The founder also confirms Hostinger's SPF, DKIM and DMARC DNS records are in place, then sends a test invite. In Supabase URL config:
- Site URL = the **staging** dashboard URL during the staging phase; PR 7 switches it to prod. The invite link is built from the Site URL. The user pool is shared, so one invite serves both environments.
- Redirect URLs = `https://<staging-fqdn>/auth/confirm` and `https://<prod-fqdn>/auth/confirm`. Staging is already on TLS (`ops-dashboard-staging.inatechshell.ca`).

### 6. Rollout: small PRs in order

| # | PR | Size | Required review |
|---|---|---|---|
| 1 | This ADR (docs only) | done | Security Lead, Tech Lead |
| 2 | Migration pair + RLS tests + bootstrap template | ~½ day | Security Lead. Founder applies. |
| 3 | Provisioning workflow. Sets the keys, and sets `DASHBOARD_AUTH=off` on **both** apps up front, with no redeploy. Otherwise any prod redeploy after PR 4 would ship an image that enforces auth with no config and returns 503 everywhere. | ~½ day | Security Lead, Production Manager |
| 4 | Auth core: `@supabase/ssr`, `proxy.ts`, `requireMember()`, login/sign-out/`/auth/confirm`, throttle, audit. Pure logic goes in `src/http/` with vitest. | ~2 days | Security Lead, QA |
| 5 | Profile page: display name, email and last sign-in (read-only), change password, sign out / sign out everywhere, forgot/reset | ~1–1.5 days | Security Lead, QA |
| 6 | Existing write routes record the user as audit actor | ~½ day | Security Lead, QA |
| 7 | Prod: env + bootstrap row + switch Site URL to prod + redeploy + verify | ~½ day | Production Manager. Founder authorizes the prod change. |
| later | TOTP MFA; then remove the `off` value (auth unconditional); then decide on basic-auth retirement | | |

- **Staging first.** The DB is shared, so staging-first works through the per-app flag:
  1. Deploy with `off`.
  2. The founder invites themselves and sets a password.
  3. Flip staging to `enforce`.
  4. QA e2e.
  5. After ≥ 7 days with no issue, run PR 7.
- **Redeploys.** `web/` changes do not auto-deploy, so each deploy is an explicit, already-authorized redeploy.
- **Rollback:** set `DASHBOARD_AUTH=off` and restart. Basic auth still protects everything, so this goes back to exactly today's posture. The DB tables are additive and can stay.
- **Founder verifies** staging, then prod:
  - A private window shows the opsadmin prompt, then the login page.
  - Wrong password → error. Right password → dashboard.
  - Profile name change persists.
  - Change password works and the old password fails.
  - The reset email arrives from the company domain and its link works once.
  - "Sign out everywhere" logs out a second browser.
  - Email links opened in a fresh browser show the opsadmin prompt first, so keep that password at hand.

**Basic-auth retirement.** Not in this plan. It could be retired only when *all* of these hold:
- TOTP MFA is enforced for every member.
- The throttle is verified live.
- The `off` switch has been removed.
- The e2e suite has been green on prod for ≥ 14 days.
- Security Lead signs off and the founder decides.

The natural trigger is adding a second person, because sharing `opsadmin` with them would undercut per-person accounts. Removal reuses the existing label-workflow pattern, dispatched by the founder.

### 7. Threat model and non-goals

| Threat | Mitigation |
|---|---|
| Password guessing / stuffing | Outer basic auth, app throttle (IP + email), Supabase limits, 14-character minimum, MFA before basic auth is retired |
| Stranger signs up using the public project ref | Sign-up off. No membership → 403. Claimless JWT → RLS denies. |
| User JWT used directly against the Data API | Tokens are HttpOnly and server-only; new tables are revoked from `anon`/`authenticated`; claimless-JWT RLS test; no access-token-hook invariant |
| Privilege escalation through profile or metadata | Roles only in `dashboard_members` (no app write grant); `UPDATE (display_name)` only; `user_metadata` never trusted |
| Staging session replayed on prod (shared project) | Membership keyed to the pinned `project_id`; host-only cookies |
| Proxy bypass | `requireMember()` in the layout, route handlers and write bindings |
| CSRF / login CSRF | Server Action origin check, SameSite=Lax, `isTrustedOrigin` |
| Session theft | HttpOnly/Secure cookies, rotation, 7-day max age, sign out everywhere, never-log list |
| Reset abuse (enumeration, open redirect, link reuse) | Generic reply, redirect allowlist + relative `next`, single-use short-lived `token_hash`, other sessions revoked |
| Secret leak in public CI | No `NEXT_PUBLIC_*`, secrets not inputs, masking, lengths-only output |
| Founder locked out (SMTP down, lost password) | `DASHBOARD_AUTH=off` rollback behind basic auth; founder resets via the Supabase dashboard |

**Non-goals (v1):** public sign-up; social or SSO login; changing email in the app; an admin UI for invites or roles (SQL only for now); MFA; per-user data scoping or a project switcher; machine API tokens; querying Postgres as the user (`authenticated`) instead of `ops_hub_app`; customer/tenant portal accounts.

### 8. Test plan

- **Unit (root vitest, `src/http/`):**
  - Strict `DASHBOARD_AUTH` parsing.
  - Safe-redirect validator (`//`, `/\`, schemes, encoded variants).
  - Throttle windows.
  - `amr` max-age check.
  - Membership/scope resolution.
  - Password-change input rules (14–72).
  - Audit payload builder never emits password, token or email-on-failure fields.
- **RLS integration (pattern of `src/integration/rls-isolation.test.ts`):**
  - With GUC = user A, `ops_hub_app` reads and updates only A's profile.
  - Updating `user_id` or any non-`display_name` column fails, and DELETE fails.
  - The membership row is visible only for the matching (user, project); with the GUC unset, zero rows.
  - `anon`/`authenticated` are denied on both new tables.
  - **A claimless `authenticated` JWT reads and writes zero rows on every existing table.**
- **E2E on staging (QA, behind basic auth):**
  - Unauthenticated page → `/login`; unauthenticated `/api/*` → 401.
  - Login success, failure, then throttle.
  - A non-member account → 403.
  - Profile edit persists and writes an audit row.
  - Password change needs the current password and kills other sessions.
  - The reset email arrives; the link works once; an expired or reused link fails.
  - `next=//evil.example` is ignored.
  - `DASHBOARD_AUTH=off` gives today's behavior; `enforce` with no key gives a 503.
  - A grep of the provisioning run log for key and password patterns is clean.

### 9. Open questions for the founder (each has a recommended default)

1. **Should the 6-digit phone-app code (MFA) be part of the first version?** Recommended: no. Add it right after, while the opsadmin password still acts as a second lock. Make it mandatory before that outer lock is ever removed.
2. **Which mailbox sends the password-reset emails?** Recommended: a new `no-reply@inatechshell.ca` mailbox on Hostinger, so the sending password isn't your main inbox's. You log in with your own work address.
3. **How long should you stay signed in on a device?** Recommended: up to 7 days, then sign in again. "Sign out everywhere" is available at any time.

## Consequences

- **Positive:**
  - Real per-person identity and audit (closes FQ-66 Option A).
  - The founder controls their own password.
  - Room for more people and roles through `dashboard_members` with no rewrite.
  - Zero change to the DB role model.
- **Negative / accepted:**
  - New dependency (`@supabase/ssr`) and one more vendor-config surface (Supabase Auth settings live in its dashboard, not in the repo).
  - The in-memory throttle limits us to a single replica.
  - The shared-project Auth config couples staging and prod: one SMTP, one Site URL.
  - Two locks (basic auth + login) mean slightly more friction until basic auth is retired.
  - Supabase Auth availability now gates dashboard availability. `DASHBOARD_AUTH=off` is the escape hatch.
