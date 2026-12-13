# ADR-0011 — Dashboard User Accounts (Supabase Auth) + Profile Page

- **Status:** Proposed.
  - Security Lead (Fable) review: Approve with conditions twice. The first review was at 999129d; C1–C6 and F7–F11 are applied below. The delta review was at c1c755b; N1–N11 are applied below, and items N4 and N1–N3 must be done before PR 2 starts. A second delta review was at 4a82661; its Appendix and wording fixes are applied.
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
- **No Supabase Auth SMTP config is in the repo.** The built-in mailer is test-only. Company mail is now Hostinger. FreeScout ingests `info@`; customer tickets go to `helpdesk@inatechshell.ca`, **not** `support@` (founder, 2026-12-07).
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
  - **`requireMember()`** runs again in the root layout of the protected route group, every route handler and the `writeQueries.ts` binding (proxy/middleware can be bypassed; the CVE-2025-29927 class).
  - The public auth pages (below) live in a **separate route group with no membership gate**, because an invited user has no membership row until after setting a password.
  - Identity comes only from `supabase.auth.getUser()`, a server round-trip. Token age and `amr` are read only from the access token that `getUser()` just validated (F8).
  - Any error, missing config or outage means **deny**.
- **Public auth pages** are `/login`, `/auth/confirm`, `/auth/set-password` and `/forgot-password`. `/auth/set-password` accepts only a session just created from a verified invite or recovery link (the PR 4 N9 gate); everything else there is refused. They are served only when `DASHBOARD_PUBLIC_URL` is set for that app; it is set on staging in PR 3 and on prod only in PR 7, so prod shows no login pages before go-live (C6). They work under `DASHBOARD_AUTH=off`; the flag gates only the rest of the app.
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
  - runs `alter default privileges for role postgres in schema public revoke all … from anon, authenticated`. The role is named explicitly.

  `service_role` is unaffected. Nothing in the repo uses `anon`/`authenticated` (verified: no `@supabase/*` client in `web/`, no Auth users).
- **Limits of that cleanup (N3).** Three things the PR 2 revoke cannot do on its own:
  - **FreeScout tables are skipped.** The revoke runs as `postgres`, and `postgres` cannot GRANT or REVOKE on tables owned by `freescout_user`. This means all tables owned by `freescout_user` in `public`, including `conversations`, `threads` and `customers` (t21 migration L35–37). If the Appendix (d) shows a grant there, it must be removed *as `freescout_user`*, via the FQ-34 path.
  - **Functions keep EXECUTE through `PUBLIC`.** PostgreSQL's built-in defaults give `PUBLIC` EXECUTE on functions and USAGE on types; these are not stored in `pg_default_acl`. So revoking EXECUTE from `anon`/`authenticated` is a no-op. That is acceptable only while no `SECURITY DEFINER` function exists in `public`. `main` has four helper functions, none of them SECURITY DEFINER. Appendix (g) checks this.
  - **Default privileges need proof.** Appendix (f) proves no default grant to anon/authenticated remains.
  - **LiteLLM shares this database (found in the 2026-12-07 baseline).** There are 66 LiteLLM tables (`LiteLLM_*`, `_prisma_migrations`) in `public`. They are owned by `postgres`, have RLS off, and are not in `supabase/migrations`. Today anon and authenticated can touch none of them (Appendix (c2)).
    - PR 2's revoke must not break LiteLLM. LiteLLM connects as its own database role; PR 2 confirms which role.
    - Future LiteLLM schema upgrades can create new tables that inherit default privileges, so the (f) default-privilege revoke protects those too.
  - **FreeScout tables have no row policies.** RLS is off on all 24 `freescout_user` tables, so they are protected *only* by having no anon/authenticated grants (Appendix (d)). PR 2 must not regress that, and its test asserts it.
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

**The direct path to Supabase is the real perimeter (C2).** The publishable key and project ref are public by design. Anyone can call Supabase Auth (`/auth/v1/*`) and the Data API directly. Neither basic auth nor the app throttle sits on that path. Basic auth is a second lock on *the dashboard*, not a second factor on *the Supabase account*. The controls that actually cover that path are Supabase-side settings. The founder sets them, and §4 (monthly checklist and scheduled settings check) and the Appendix verify them:

- Sign-up **off**, **today** (not at merge), before any account exists (C3).
- **Now:** 2-step login on the founder's **Supabase account**, because whoever holds that account controls every Auth setting (N6; its second part is the SMTP-password note in §5). It is also on the monthly checklist.
- **Now:** 2-step login on **whichever provider hosts the founder's personal mailbox** (N7). If that provider is Hostinger, confirm that 2-step also covers IMAP/mail-app access; if it doesn't, require a strong, unique mailbox password.
- Anonymous sign-ins off.
- Every non-email provider off.
- **Secure password change on**.
- Auth rate limits reviewed.
- Unused email templates (confirm signup, magic link, email change) neutralised: no link in the body.

| Control | Decision |
|---|---|
| First account | Only after the Appendix check passes. The founder invites themself in the Supabase dashboard. The founder's login email must **not be a mailbox FreeScout ingests (`helpdesk@`, `info@`)**, because a reset or invite link sent there would become a support ticket. The founder sets the password from the link. Then run the bootstrap SQL. No secret goes into chat, the repo, CI inputs or logs. |
| Password policy | Supabase minimum length 14, plus an app-side 72-byte cap (the bcrypt limit). No composition rules. Turn on leaked-password protection if the plan offers it. |
| Throttle (app path only) | Applies to sign-in, `/forgot-password` and the current-password re-check. There is a per-email cap with exponential backoff and a per-IP cap. The IP is the rightmost `X-Forwarded-For` entry, **only if PR 4 proves two facts**: (1) the app container is reachable only through Traefik (no published port); and (2) no CDN or other proxy sits in front of Traefik. If either can't be proven, the throttle falls back to one shared bucket plus the per-email cap. A missing header also goes into the shared bucket (fail closed). This is Fable's ruling (b). The throttle is in-memory for the single replica and must move to the DB before scaling out. Supabase's own limits are the control on the direct path (F7). |
| Email verification | "Confirm email" on, and an invite counts as verification. Secure email change on. Changing email in the app is a non-goal for v1. |
| Session lifetime | Founder decision: a **7-day** absolute max, measured from `amr`. JWT expiry is 1 h; refresh rotation and reuse detection are on. **At expiry the app revokes the session server-side** (`signOut`, scope local) as well as clearing the cookie. The app only runs when a request arrives, so it cannot revoke an *idle* session; an expiry mechanism that runs without user activity is also **required**. The mechanism is Supabase's session **time-box set to 7 days**, which is a **required setting**. **Decision (PR 4b): the founder confirmed on 2026-12-07 that the plan offers it; time-box = 7 days (168 h), set by the founder 2026-12-08 (scheduled; not yet verified — confirmed at §6 step 5).** It is on the monthly checklist (§4) and the go-live steps (§6 step 5). The `pg_cron` fallback (an hourly in-database job deleting `auth.sessions` rows older than 7 days) is therefore **not built**; it stays the documented plan B only if the setting is ever lost. The app-side 7-day check from PR 4a stays as defence in depth. PR 4 includes a test that a session with **no requests** past the max age can no longer be refreshed. On staging this runs with a shortened max age. Residual risk: a refresh token stolen *before* expiry can be used directly against Supabase until revoked. "Sign out everywhere" is always available. |
| CSRF / origin | Server Actions' Origin/Host check, plus SameSite=Lax, plus `isTrustedOrigin` on route handlers, including login and sign-out. `DASHBOARD_ALLOWED_ORIGINS` is **mandatory under `enforce`**: there is no same-host fallback, and if it is unset everything is denied (C5). |
| Email-link flow (C4) | **GET `/auth/confirm` never consumes the token.** It renders a "Continue" button. An origin-checked **POST** calls `verifyOtp` (types `invite`/`recovery` only), then redirects 303 to a clean URL (`/auth/set-password`, no query string). This stops link scanners and previews from burning the link, and stops login CSRF. Headers: `Referrer-Policy: strict-origin` on `/auth/confirm` (PR 4b: the POST must carry a real `Origin`, and any `Referer` that leaves is the bare origin, never the token URL), `no-referrer` on redirects, `Cache-Control: no-store`. Proxy rule: a request carrying `token_hash` on any other path (for example the Site-URL root) is redirected to a clean `/login` without being logged. |
| Email templates | Recovery: `{{ .RedirectTo }}?token_hash={{ .TokenHash }}&type=recovery`, where `RedirectTo` = `DASHBOARD_PUBLIC_URL` + `/auth/confirm`. Invite: `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=invite`, because a dashboard invite carries no `redirectTo`. Supabase's Redirect URL list is **exactly** the staging and prod `/auth/confirm` URLs: no wildcards, no localhost, no previews. |
| Open redirect | `next` must be a relative path (starts with `/`, not `//` or `/\`, no scheme, including encoded variants). Otherwise the user goes to `/`. |
| Change password | The app re-verifies the current password (throttled), then calls `updateUser`, then `signOut({ scope: 'others' })`. This check is **app-only**. On the direct path, Supabase's *Secure password change* setting (recent login or a reauthentication nonce) is the control. |
| Forgot password | The page always replies "if that account exists, we sent a link". After a reset, other sessions are revoked and the membership check still applies. |
| MFA | Founder decision: **not in v1, added right after** (PR 8, TOTP, enforced at `aal2`). **Hard deadline: within 30 days of prod go-live**, and in any case before a second user or before the opsadmin gate is retired, whichever comes first. **If the deadline is missed:** a FOUNDER_QUEUE entry is filed, and no second user is added until MFA ships (N5). Until then, the password plus Supabase's own limits are the only controls on the direct path; that is an accepted, time-boxed risk. Mailbox and Supabase-account 2-step login: see the "now" list above. |
| Audit | One `audit_log` row per event: pinned `project_id`, `tenant_id` NULL. Actor is `user:<uuid>`, or `anonymous` for failed or throttled attempts (one row per cooldown window, not per request). Events: `auth.sign_in` / `_failed` / `_denied` / `throttled`, `auth.sign_out`, `auth.password_change`, `auth.password_reset_requested` / `_completed`, `auth.session_expired_revoked`, and `profile.update` (with `{before, after}` of `display_name`). The incidents panel filters on an action allowlist, so these rows don't appear there. Note: `audit_log_insert` is `with check (true)`, so the actor is **asserted by the app, not proven by the database** (F11). |
| Never log | Passwords, tokens, cookies, `token_hash` and reset links, the `Authorization` header (it carries the basic-auth credential), raw auth form bodies, the email typed into a failed sign-in, and any key. **Traefik access logs** must drop or redact query strings on **every path** of the dashboard hosts, including the root (`/?token_hash=…`) fallback, because any of them can receive a `token_hash` before the app redirects. **Framework error output** (Next error pages, server-action error digests, stack traces) must not echo auth inputs (F10). Supabase debug stays off. A unit test asserts that the audit payload builder drops these fields. |

### 4. Config and secrets

| Var (per dashboard Coolify app) | Notes |
|---|---|
| `SUPABASE_URL` | Not secret (the project ref is already public). Runtime only. |
| `SUPABASE_PUBLISHABLE_KEY` (or legacy anon) | Public by design but **treated as secret in CI**. Server-only, never `NEXT_PUBLIC_*`. |
| `DASHBOARD_AUTH` | `enforce` (default when unset) or `off`. Only the exact value `off` disables auth. Under `enforce`, missing config gives a 503 everywhere. This is a **Coolify env var, never a `feature_flags` row**, because the dashboard can toggle `feature_flags`. When `off`, the app logs a startup line `AUTH NOT ENFORCED`. |
| `DASHBOARD_PUBLIC_URL` | The per-environment base URL used for `redirectTo`, and the switch that turns on the auth pages (staging in PR 3, prod in PR 7). |
| `DASHBOARD_ALLOWED_ORIGINS` | Mandatory under `enforce`. |
| `DASHBOARD_SESSION_MAX_AGE_HOURS` | Default 168. |
| `DASHBOARD_TRUST_XFF` | Added in PR 4a. Unset by default, which means the throttle uses one shared bucket. Set it to exactly `rightmost` only after the two §3 throttle facts are proven and recorded (see "PR 4 notes"). |

- **Not needed: the service_role/secret key or the JWT secret.**
- **Provisioning workflow** (PR 3):
  - `workflow_dispatch` only, with no `pull_request` trigger (the PR #570 lesson).
  - Values come from GitHub secrets the founder sets with `gh secret set`, which prompts for the value. Never from dispatch inputs.
  - It deletes then sets each key, pinned by app UUID.
  - It applies `::add-mask::`, prints only counts and value lengths, never uses `set -x`, and never prints a Coolify JSON body (HTTP code only).
- **Config drift (F10; Fable ruling (a)).**
  - **No Management-API drift check.** That token is account-wide and would sit in public CI.
  - **Monthly founder checklist instead:** the §3 settings (including **Time-box user sessions = 7 days / 168 h**), Supabase-account 2-step login, the Traefik access-log setting (`docs/runbooks/dashboard-auth.md`), and the Appendix SQL. Each run is kept as a dated evidence file under `docs/security/compliance/`.
  - **PR 3 also adds a scheduled pass/fail check** using only the public `GET <SUPABASE_URL>/auth/v1/settings` with the publishable key. It asserts sign-up disabled, only the email provider on, and anonymous sign-ins off. PR 3 confirms the exact response shape.

### 5. Email (founder-side)

**Sender: `support@inatechshell.ca`** (founder decision, overriding the `no-reply@` recommendation). The trade-offs, accepted:
- That mailbox's password lives in Supabase → Authentication → SMTP. The founder types it there only; it never goes in chat, the repo or CI.
- **Confirm with Hostinger what the `support@` mailbox password unlocks.** A Hostinger mailbox password is normally the same for sending and reading. Anyone with Supabase dashboard access, or a leak of that setting, would get whatever it opens. The founder may accept this; the decision stands.
- Replies to reset emails land in the `support@` mailbox. That is not the customer-ticket inbox (`helpdesk@`), so they do not become FreeScout tickets.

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

- **Order and gates (N4, N8):**
  1. **Today:** turn sign-up off; check the Users list; turn on 2-step login on the Supabase account and the personal mailbox.
  2. **Today:** run the Appendix as a **baseline**. It is read-only, and it answers a question that exists independently of this ADR: is any FreeScout customer-message table reachable with the public key? **If any (d) column shows true, treat it as a PIPEDA incident and stop.**
  3. PR 2 applied; Appendix re-run (expected results below).
  4. PR 3, then PR 4, then deploy staging with `off`.
  5. Founder invite (Site URL = staging). Before it: Supabase **Time-box user sessions = 7 days (168 h)** is set, all of PR 4b is merged, the Traefik access-log step in `docs/runbooks/dashboard-auth.md` is done and verified, and the `DASHBOARD_TRUST_XFF=rightmost` proof (PR 4 notes, precondition 1) has been run and its result recorded (if it fails, `DASHBOARD_TRUST_XFF` stays unset and the throttle stays on the shared buckets). The founder also creates the QA account(s) and the staging-only membership row now, while the Site URL is still staging, before step 8.
  6. Staging set to `enforce`.
  7. PR 5 and PR 6 merged and deployed to staging.
  8. QA e2e and founder checks, including the reset email and profile.
  9. **The 7-day clean clock starts only once steps 7–8 are done.** Then PR 7.
  10. After PR 7 the Site URL, and so the invite template's link, points at **prod**.
  11. PR 8 (MFA) within 30 days of PR 7.

  `web/` changes don't auto-deploy, so each deploy is an explicit, already-authorized redeploy.
- **QA accounts (C6/F9).**
  - The founder creates them by "Invite user" (or "Create user") in the Supabase dashboard, using a mailbox the founder controls.
  - The founder then inserts a membership row for the **staging project only**, using the bootstrap template with role `owner` (the only role in v1). They are **never members of the prod project**.
  - The founder stores each password in a GitHub secret by `gh secret set`, and only there.
  - The account is disabled (`disabled_at`) when unused.
- **CI verification workflows (F9 applied here; this is N11):**
  - `verify-dashboard-settings-staging.yml` signs in with the staging QA account.
  - `verify-dashboard-settings-prod.yml` **never holds a prod user password**. Under `enforce` it asserts: no credentials gives 401; basic auth alone gives a redirect to `/login` (this detects `off` left on prod); `/api/*` gives 401.
- **Review gates recorded for later PRs:**
  - **PR 4 (N9):** `/auth/set-password` accepts only a session *just* created from an invite or recovery link. The app verifies this from the validated token's `amr` method and timestamp. Otherwise the page would bypass the current-password check. **PR 4 also** proves the two `X-Forwarded-For` facts in §3.
  - **PR 7 (N10):** the prod verify workflow runs **on a schedule** after go-live, because a startup log line is not an alert. It fails loudly if `off` is left on.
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
| Email link burned or leaked (scanner, Referer, logs, FreeScout) | GET does not consume; `strict-origin` on `/auth/confirm` (origin only), `no-referrer` on redirects; clean redirect; Traefik query strings and `Referer` dropped from access logs; personal recipient mailbox |
| Session theft | HttpOnly cookies, rotation, 7-day max with server-side revoke, sign out everywhere |
| Mailbox or Supabase-account takeover | 2-step login on the personal mailbox's provider and on the Supabase account (now) |
| Secret leak in public CI | No `NEXT_PUBLIC_*`, secrets never dispatch inputs, masking, no prod user password in CI |
| `off` left on prod | Scheduled prod verify workflow expects a redirect to `/login` (N10); startup log line |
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
  - No effective privilege for `anon`/`authenticated` remains on any `public` table, view or sequence not owned by `freescout_user`. The test reuses Appendix queries (a) and (b) verbatim (N2).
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

1. **MFA:** not in v1, added right after (PR 8), **within 30 days of prod go-live** (hard deadline). It is also required before a second user or before retiring opsadmin, if either comes sooner. If the deadline is missed: a FOUNDER_QUEUE entry is filed and no second user is added. **Now:** turn on 2-step login on the founder's Supabase account and on whichever provider hosts the personal mailbox.
2. **Reset-email sender:** `support@inatechshell.ca`, with the trade-offs in §5. The founder's *account* (login) email must not be a mailbox FreeScout ingests (`helpdesk@`, `info@`).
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
  - Supabase settings live outside the repo. Drift is caught by a monthly founder checklist (dated evidence files) plus the public `/auth/v1/settings` scheduled check.
  - Supabase availability now gates the dashboard (`off` is the escape hatch).
  - Two locks add some friction until basic auth is retired.

## Appendix: founder-run read-only check (baseline TODAY; gate before the first invite; monthly checklist)

Run in the Supabase SQL Editor. **Run each query on its own (select only that query, then Run) and record each result. Running the whole block shows only the last result.** All queries are SELECT-only; (j) reads `auth.users` as a count only. All tables owned by `freescout_user` in `public` (including `conversations`, `threads`, `customers`) are judged only by (d). There is no (i).

| Query | Expected TODAY (baseline) | Expected after PR 2 |
|---|---|---|
| (a), (b) | Rows expected: Supabase default grants. Known; fixed by PR 2. Save the output. | **No rows** (FreeScout tables excluded; judged in (d)) |
| (c) | LiteLLM tables (names matching `LiteLLM_%` and `_prisma_migrations`) are a known, listed exception. **ANY other row: STOP.** | Same |
| (c2) | **0 / 0**: anon and authenticated can touch none of the tables (c) lists, at table *or* column level (re-run the corrected query before PR 2) | **0 / 0** |
| (d) | **More than zero rows, all false.** Any `true` means a PIPEDA incident: **STOP**, and fix it as `freescout_user` (FQ-34 path). | Same: more than zero rows (proves the FreeScout tables were found), all false |
| (e) | Rows expected: the 12 policies naming `authenticated`. Known; fixed by PR 2. Save the output. | **Zero rows in `public`** |
| (f) | Rows expected: default grants. Known; fixed by PR 2. Save the output. | **No rows where `for_role` is anything other than `supabase_admin`.** This also covers `PUBLIC` entries (empty grantee) and global entries; PR 2 revokes global defaults too, not only the per-schema ones, because PostgreSQL applies them separately. `supabase_admin` rows are platform-owned and we cannot change them, so record them. Any real object they produce is caught by (a)/(b). |
| (f2) | Not yet run | **No rows** (anon/authenticated inherit from no other role) |
| (g) | **No rows** | **No rows** |
| (h) | Information only: Supabase platform grants exist in `storage` | Information only |
| (j) | **Exactly 1**: the founder-created `support@` account, which has no membership | Exactly the accounts the founder created (that one, plus the founder login and QA accounts if separate). Any other number: **STOP**. |

```sql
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
```

### Baseline results (2026-12-07)

The founder ran these in the Supabase SQL Editor. Only counts and table names were recorded.

- **Supabase settings:** sign-up was switched **off** by the founder on 2026-12-07, and 2-step login on the founder's Supabase account was set up the same day.
- **(c):** 66 tables with RLS off, all owned by `postgres`, all LiteLLM (`LiteLLM_*` plus `_prisma_migrations`). This is the listed exception above; no other rows.
- **(c2):** 66 / 0 / 0, for **table-level privileges only**. That run used the earlier query without the column-level check.
  - **Corrected (c2), re-run by the founder on 2026-12-07: 66 / 0 / 0, at table AND column level.** anon and authenticated can touch none of the 66 RLS-off tables. This clears the "re-run before PR 2" condition.
- **(d):** 24 `freescout_user`-owned tables. Every `anon_any` and `authenticated_any` is false, and `rls_on` is false on all of them. The customer tables are protected only by having no grants (a locked door with no row policies). PR 2 must not regress this, and its test asserts it.
- **(g):** no rows. There are no SECURITY DEFINER functions in `public`.
- **(j):** 1 user: `support@inatechshell.ca`. The founder created it on 2026-12-04 and confirmed this. It has never signed in and has no membership.
- **Not run on purpose:** (a), (b), (e) and (f). PR 2 runs them before and after applying.

### Results after PR 2 was applied (2026-12-07)

PR 2 (#604) was merged. The founder applied both migration files in the Supabase SQL Editor on 2026-12-07; the in-transaction self-check passed (no error). The founder then ran these checks from `supabase/ops/0011_dashboard_accounts_verify.sql`, one at a time. Only counts and role lists were recorded.

**Pre-checks (before applying)**
- **(pre-1)** Owners of `public` tables, views and sequences: only `postgres` and `freescout_user`.
- **(pre-2)** `to_regclass` for `profiles` and `dashboard_members`: both NULL (no name collision).
- **(pre-3)** 12 policies named `authenticated`, each with roles `{authenticated,ops_hub_app}`.

**After applying**
- **(a):** no rows. anon and authenticated hold no table or view privilege in `public` outside FreeScout.
- **(c2):** 66 / 0 / 0.
- **(d):** 24 rows, all false (`rls_on` false on all). FreeScout is not regressed.
- **(e):** no rows. No policy in `public` names anon, authenticated or public.
- **(f):** no rows.
- **(pr2-3):** only `ops_hub_app` SELECT on `profiles` and on `dashboard_members` at table level.
- **(pr2-5):** all 12 former `authenticated` policies now show roles `{ops_hub_app}`.
- **Dashboard:** in a private window it still shows the opsadmin basic-auth prompt, and the page loaded after signing in.

**Not run yet (not a pass):** (b), (g), (j), (f2), (pre-4), and (pr2-1), (pr2-2), (pr2-4), (pr2-6). The Appendix is the gate before the first invite, so (b), (g), (j) and (f2) must be run and pass before §6 step 5.

### PR 3 notes (2026-12-07)

- **Settings response shape (§4).** The field names that the scheduled check reads were confirmed from the `supabase/auth` source (`internal/api/settings.go`, master branch): `disable_signup`, `mailer_autoconfirm`, `saml_enabled`, `passkeys_enabled`, and `external.{email, anonymous_users, phone, <each OAuth provider>}`. The hosted version could differ, so the first run after merge is the live confirmation. The check fails closed, so a different shape shows up as a failure, not as a false pass.
- **Settings check rules (Security Lead review of PR 3).** `passkeys_enabled` is newer than some hosted Auth versions, so it is checked only when present: if present it must be `false`, and if absent the check does not fail. Any other top-level `*_enabled` flag that is not exactly `false` fails the check, so a sign-in feature added upstream later cannot be switched on unnoticed. A failed run opens or updates one GitHub issue, found by the repo label `adr-0011-auth-check` (outsiders cannot apply it). GitHub turns off scheduled workflows after 60 days with no repo activity; the monthly checklist re-enables the check if that happens.
- **Legacy anon key.** A legacy anon JWT is accepted only if its `ref` claim is present and equals the project ref in `SUPABASE_URL`.
- **Live auth mode is never overwritten.** The provisioning workflow refuses to run (nothing changed) if any existing `DASHBOARD_AUTH` row has a value other than `off`. A GitHub `environment:` with a required reviewer will be added to the workflow before the prod UUID is pinned.
- **Prod dashboard app UUID.** It is not recorded in the repo; the T-70 app was deleted. The provisioning workflow has a placeholder for it and refuses prod until a reviewed follow-up PR pins the UUID. Before writing, the workflow also checks that each app's domain matches.
- **`DASHBOARD_ALLOWED_ORIGINS`** is not set by PR 3, because the write guards already read it today. It must be set before staging moves to `enforce` (§6 step 6).

### PR 4 notes (2026-12-07)

**PR 4 is split into two PRs** so each is reviewable:
- **PR 4a (this one):** the `DASHBOARD_AUTH` flag, `web/proxy.ts`, the `(protected)`/`(auth)` route groups, sign-in and sign-out, the `__Host-` cookies, `requireMember()` with the `app.current_dashboard_user` GUC and the lazy profile row, the throttle, auth audit rows, and the 7-day check with server-side revoke on the next request.
- **PR 4b (next):**
  - `GET`/`POST /auth/confirm` (POST-to-confirm);
  - `/auth/set-password` with the N9 gate;
  - the idle-session expiry proof (the founder chose the Supabase time-box, so the pg_cron fallback is not built; see PR 4b notes);
  - the §8 live RLS tests (GUC positive/negative controls; a claimless `authenticated` JWT reads zero rows);
  - the Traefik query-string redaction step.

  All of 4b must be merged before the first invite (§6 step 5).
- **`/forgot-password` is not built in PR 4.** §6 puts that page in PR 5 ("only here"). PR 4a reserves the path as public and gives the throttle a bucket for it.

**Facts confirmed from source, not memory:**
- **`amr` survives refresh.** The 7-day start is taken from GoTrue's `amr`. That claim is built from the session's stored claims (`mfa_amr_claims`), and a refresh grant does not add or move a claim (`supabase/auth` `internal/tokens/service.go` → `GenerateAccessToken` → `CalculateAALAndAMR`), so the start does not reset on refresh. The app uses the earliest non-`token_refresh` timestamp and treats a missing or malformed `amr` as expired.
- **N9 detail for PR 4b.** `verifyOtp` with type `invite` or `recovery` issues the session with amr method **`otp`**, not `invite`/`recovery` (`internal/api/verify.go`, `verifyPost` → `issueRefreshToken(..., models.OTP, ...)`). The amr method alone cannot tell invite, recovery and email OTP apart. PR 4b's gate therefore combines three checks:
  - amr is `otp` only;
  - the `otp` timestamp is recent;
  - a short-lived, HttpOnly marker cookie, set by our own origin-checked `POST /auth/confirm`, is bound to the new session's `session_id`.
- **`@supabase/ssr` 0.12.7 cookies.**
  - `cookieOptions.name` becomes the storage key.
  - Chunks are named `<name>.0`, `<name>.1`, …, so they keep the `__Host-` prefix.
  - The library would otherwise write `httpOnly: false` and a 400-day `maxAge`. Every write therefore passes through `hardenCookieOptions`, which forces HttpOnly, Secure, SameSite=Lax, `Path=/`, no `Domain`, and a lifetime capped at the session max age.
- **The cookie's `<env>` segment** comes from the `DASHBOARD_PUBLIC_URL` host (for example `ops-dashboard-staging` gives `__Host-ops-dash-staging-auth`). It is never taken from the request.
- **Next 16.5 `proxy.ts`** runs in the Node.js runtime (the runtime option is not allowed there). Server Functions are POSTs to their page's route, so the proxy covers them; each action still re-checks on its own.

**Behaviour under `DASHBOARD_AUTH=off` (the rollback state):**
- Every non-auth path is passed through before any Supabase client exists: no network call, no cookie, no query.
- `requireMember()` returns at once.
- The write routes' origin check is exactly today's rule.
- The audit actor for existing writes stays `"dashboard"` (PR 6 changed it only for a signed-in member under `enforce`; see PR 6 notes).

Where `DASHBOARD_PUBLIC_URL` is set (staging), `/login` is served. A request carrying `token_hash` on any other path is sent to a clean `/login`. Unit tests and static tests pin all of this.

**Preconditions before `enforce` on any app (owner: Production Manager, read-only checks):**
1. **Throttle IP source.** `DASHBOARD_TRUST_XFF=rightmost` may be set only after two facts are proven and recorded:
   - (1) the dashboard container publishes no host port, so it is reachable only through Traefik;
   - (2) no CDN or other proxy sits in front of Traefik. A public DNS lookup should show the host resolving straight to the Coolify server.

   Until both are recorded, the variable stays unset and the throttle uses one shared bucket plus the per-email cap (Fable ruling (b)).
2. **Prod.** Prod has no `DASHBOARD_AUTH` row, because PR 3 refused prod over the UUID placeholder, and an unset flag means `enforce`. **Before any prod dashboard rebuild or redeploy after PR 4a is merged**, prod must get `DASHBOARD_AUTH=off` through the PR 3 workflow, once the prod UUID is pinned and the `environment:` reviewer is added. Otherwise prod returns 503 everywhere. Nothing redeploys the dashboard automatically (`main-deploy.yml` does not cover `web/**`), so this is a manual gate, not a race.
3. **Staging `enforce` (§6 step 6)** also needs `DASHBOARD_ALLOWED_ORIGINS` set. Without it, everything is refused under `enforce`.
4. **Traefik access logs** on both dashboard hosts must drop or redact query strings on every path, including `/` (§3 "Never log"), and drop the `Referer` request header field too. PR 4b adds the step and its read-only verification (`docs/runbooks/dashboard-auth.md`). This must be done before the first invite.
5. **Prod pre-flight (hard gate, F2).** The PR that pins the prod UUID also adds a pre-flight step to `provision-ops-dashboard-prod.yml`. It fails unless the prod app has **exactly one** `DASHBOARD_AUTH` row, checking the count only and never printing the value. No prod dashboard dispatch happens before that PR is merged. PR 4a does not edit that workflow.

**Changes from the Security Lead review of PR 4a (Fable, 1e92368):**
- **Node 22 for the dashboard image (F1).** `@supabase/supabase-js` 2.120 declares `engines: node >=22`. `web/Dockerfile` moves from `node:20-slim` to `node:22-slim`, and `web/package.json` declares `>=22`. The backend's root `Dockerfile`, the root `engines` (`>=20`) and the CI Node version are unchanged; CI never builds `web/`.
- **A client that cannot be built is a 503, not a 500 (F1).** `createAuthClient(...)` is wrapped in `proxy.ts`, `signIn` and `signOut`. A failure gives 503 (`proxy`), "not available" (`signIn`) or a redirect to `/login` (`signOut`).
- **Four-mode smoke (F1).** `scripts/smoke-dashboard-auth.mjs` runs the built standalone server once per mode (`off` today, `off` with staging config, flag unset, `enforce` with full config) and checks status codes, redirect targets and that no `Set-Cookie` is sent. It needs no database and no reachable Supabase.
- **Referrer-Policy (F5).** Auth pages send `same-origin`; redirects and errors send `no-referrer`. Under `no-referrer` a form POST carries `Origin: null` (Fetch spec), which the Server Action origin check would refuse, so `no-referrer` on the login page would break sign-in. `same-origin` still sends nothing to another origin.
- **Failure classification (F6).** Only HTTP 400 with `invalid_credentials` (or, with no code, GoTrue's fixed "Invalid login credentials" message) counts toward the throttle and is audited as `invalid_credentials`. Rate limits, server errors, network errors and unconfirmed email show "not available", are not counted and are not audited as a bad password.
- **IPv6 keyed on the /64 (F6).** One client usually holds a whole /64, so a per-address key would be trivially rotated. An IPv4-mapped address is keyed as its IPv4 address. Pruning now bounds the IP windows and the audit markers too, never dropping the shared bucket.
- **Profile row at sign-in only (F8).** The per-request gate (`requireMember`) is now read-only (`ensureProfile: false`); the lazy `profiles` insert runs only in `signIn` after the membership check passes. A connection whose `ROLLBACK` fails is destroyed (`release(err)`), not returned to the pool.
- **Static checks (F7)** now also pin: `if (blocked) return blocked;` and `export const dynamic = "force-dynamic"` on every protected page; every page extension (`.js`/`.jsx`/`.mdx` too); no `pages/` directory; any `default.*`/`template.*` inside `(protected)`; an import allowlist for API routes (`next/server`, `lib/writeQueries`, `lib/apiRoute`); `"use server"` only in `lib/authActions.ts`.
- **Rollback wording (F2).** Since PR 4a the code reads the auth rows, and an unset `DASHBOARD_AUTH` means `enforce`. Rollback is to keep or set `off`, never to delete the row (deleting it gives 503 everywhere). The note in `provision-dashboard-auth-env.yml` now says so.

**Changes from the CodeRabbit review of PR 4a (91ca988):**
- **Atomic reserve (F3, brought forward from 4b).** Sign-in now calls `reserve()`, which counts the attempt as in flight before the Supabase call; `settle()` then records a failure, clears the email on success, or counts nothing (`void`: Supabase unavailable, not a member). In-flight attempts count against the per-IP cap, and per email at most the free failures left (one at a time once backoff has started), so concurrent requests cannot overshoot either cap. `settle()` runs in a `finally`, so a redirect or an error cannot leak a slot. Unit tests cover parallel bursts.
- **Revocation outcomes (tightened after the CodeRabbit re-review of 19cd4a4 and Fable's delta).** `revokeSessionStrict()` (`src/http/dashboardRevoke.ts`, unit-tested with a fake client) returns true **only** when GoTrue confirmed: `POST /logout?scope=local` with the user's access token answered without an error, or with `session_not_found` / `user_not_found`. No access token, `bad_jwt`, any other status or a thrown error is false. The call is `auth.admin.signOut(accessToken, "local")`, which in auth-js 2.120 is that user-level endpoint with the publishable key as `apikey` (no service key). It is retried once, strictly classified again. The cookies are then cleared locally through the cookie jar, whatever the answer. A failure is audited as `auth.sign_out_failed` / `auth.session_revoke_failed`, never as completed; a sign-out with no validated session that is not confirmed is audited anonymously, once per throttle window. For an expired session a kept refresh token cannot get back in, since the same 7-day check denies it again.
- **Supabase call timeout (Fable F2 on 19cd4a4).** Each call the auth client makes through `fetch` aborts after 10 s, so a hung Supabase call cannot hold a throttle slot or a proxy request indefinitely.
- **Encoded `token_hash`.** The stray-token scrub also compares decoded query keys (`%74oken_hash`, `token%5Fhash`).
- **Audit never replaces the result.** A pool that cannot be created is handled like any other audit write failure.

**Added to PR 4b's scope by the Security Lead review:**
- **Break-glass runbook (F4).** The throttle is in memory, so restarting the dashboard clears it. Document that as the founder's unlock path. Consider an `(email, IP)` key once `DASHBOARD_TRUST_XFF=rightmost` is proven, so one attacker cannot lock the founder's email out from everywhere.
- **`/auth/confirm` must be a hydrated Server Action (F5).** Its "Continue" button posts through a client-hydrated form, so the request carries a real `Origin` header under the auth pages' `same-origin` policy.

### PR 4b notes (2026-12-07)

**PR 4b is split in two.** **4b-i (this one):** `/auth/confirm`, `/auth/set-password` with the N9 gate, the third header kind, the error classes, the break-glass and Traefik runbook, Fable's fast-follows, and the session time-box decision. **4b-ii (next):** the §8 live RLS tests as a dispatch-only workflow; the idle-session expiry test; **F3** a server-side consumed-session record so one email-link session can set a password once; **F9** behavioural tests of the confirm and set-password actions through an orchestration function with an injected Supabase client (4b-i pins them with pure-function unit tests and static tests). Both must be merged before the first invite (§6 step 5).

**Session time-box decision.** The founder confirmed on 2026-12-07 that the plan offers Supabase's **Time-box user sessions**. Decision: **time-box = 7 days (168 h), set by the founder 2026-12-08** (scheduled; not yet verified — confirmed at §6 step 5). It is the idle-expiry mechanism. Time-box is an **absolute** lifetime counted from sign-in, not an inactivity timeout (Supabase's separate "Inactivity timeout" setting is not used): any session older than 7 days cannot refresh, used or not, so an idle session dies too, without the app having to run. The `pg_cron` fallback file is **not built**. The app-side 7-day check from PR 4a (`amr`-based, revoke on the next request) stays as defence in depth, and `DASHBOARD_SESSION_MAX_AGE_HOURS` stays 168 so the two agree. The setting is on the monthly checklist (§4) and is a precondition of §6 step 5. 4b-ii's idle-session test asserts the time-box behaviour: a session past the max age (shortened on staging) cannot refresh.

**Email-link flow as built.**
- `GET /auth/confirm` (`web/app/(auth)/auth/confirm/page.tsx`) only shape-checks `token_hash` (`[A-Za-z0-9_-]{16,256}`) and `type` (`invite` or `recovery` only) and renders a "Continue" button. It never calls Supabase, so a link scanner or mail preview cannot burn the link.
- The button is a hydrated Server Action (`confirmEmailLink`): origin check, `verifyOtp`, then the new session's `session_id` is read from its access token and bound into a marker cookie `__Host-ops-dash-<env>-setpw` = `<type>.<session_id>` (HttpOnly, Secure, SameSite=Lax, `Path=/`, 15-minute max age). Then a 303 to a clean `/auth/set-password`. A failure shows one fixed "invalid or expired" message and is audited anonymously (`auth.email_link_failed`, once per throttle window).
- **Headers.** `/auth/confirm` gets `Referrer-Policy: strict-origin` (third header kind `confirm-page`): the POST carries a real `Origin`, and any `Referer` that leaves is the bare origin, never the URL with the token. Other auth pages stay `same-origin`, redirects `no-referrer`. The four-mode smoke pins all three.

**N9 gate (`checkSetPasswordGate`, `src/http/dashboardEmailLink.ts`).** It runs on the page **and** in the `setPassword` action (the action is callable directly). All of these must hold, on claims from an access token `getUser()` has just validated:
- a `session_id`, and a marker cookie naming exactly that session;
- every `amr` entry is `otp` (a password sign-in or a mixed history is refused);
- the newest `otp` timestamp is at most 15 minutes old and not more than 60 s in the future.

**True strength of the gate (corrected after Fable's review, F3).** The marker is not signed. Another site or a sibling domain cannot plant a `__Host-` cookie, and a third party does not know the session's `session_id`. But the marker is **not** proof against the session's own holder: they can read their own `session_id` and set the cookie themselves, and deleting it after use does not stop them setting it again. So the gate's real strength today is **`amr` = `otp` only plus the 15-minute window**: someone who has just proved control of the mailbox, by our link or by an email OTP. Magic link / email-OTP sign-in is not offered by the dashboard, sign-ups are disabled, and membership is still checked. A server-side consumed-session record (F3) is in 4b-ii.

**After the password is set:** the marker is deleted; the user's **other** sessions are revoked (`POST /logout?scope=others`, strictly classified; a failure is audited as `others_revoke_failed`, not hidden); the event is audited as `auth.invite_password_set` or `auth.password_reset_completed`; then `checkMembershipAndEnsureProfile(..., { ensureProfile: true })`. A member goes to `/`. A non-member's new session is revoked (`denyAndRevoke`) and the page says the password is set but there is no access yet. Password rule: at least 14 characters, at most 72 bytes (bcrypt), both fields equal; Supabase's own rules still apply and their refusal shows one fixed message.

**Sign-in error classes (PR 4a F6, widened).** `classifySignInError` now returns three classes:
- `invalid_credentials` (400 + `invalid_credentials`, or no code with GoTrue's fixed message): counted by the throttle, audited as `invalid_credentials`;
- `rejected` (any other 4xx except 429, for example `email_not_confirmed` or a validation error): counted and audited with its own reason `rejected`, and shown the same generic failure message, so the class does not leak account state;
- `unavailable` (429, 5xx, no status, a thrown error): "not available", not counted, not audited as a failure. Only this class is logged, as the HTTP status and error code (never the email, the message or the body).

**Fable's fast-follows from PR 4a.**
- (a) The revoke adapter maps auth-js's `AuthSessionMissingError` (what `admin.signOut` returns for a 404 / already-revoked session) to `session_not_found`, so an already-revoked session counts as confirmed (`revokeErrorFrom`, unit-tested with a realistic fixture). A static test pins the adapter.
- (b) The timeout wording above now reads "each call ... aborts after 10 s".
- (c) A sign-out with no validated session whose revoke **was** confirmed is now audited anonymously as `auth.sign_out` (reason `no_valid_session`), under the same once-per-window gate as the unconfirmed case.
- (d) The proxy no longer deletes the auth cookies itself after a 7-day expiry; `deny()` already does it through the cookie jar.

**Static tests added.** The confirm page never calls `verifyOtp` or the action; `verifyOtp` appears once and only after the origin check and the input parse; the N9 gate runs on the page and before `updateUser` in the action; `ensureProfile: true` after the password is set; the gate lives in server-only code, not in the `"use server"` file (whose every export becomes a public action); the route import allowlist now also catches single-quote, side-effect and `export ... from` imports.

**Ops (owner: Production Manager, before the first invite).** `docs/runbooks/dashboard-auth.md`: the break-glass unlock (restart clears the in-memory throttle), and the Traefik access-log change (drop query strings and the `Referer` header on both dashboard hosts) with its read-only verification.

**Not verified here (needs staging, §6 steps 5–8):** `verifyOtp` and `updateUser` against the real project (if Supabase's "Secure password change" / reauthentication is on, `updateUser` answers `reauthentication_needed`, which shows as the generic refusal); the exact Traefik version, labels and log format on the Coolify host.

**Changes from the Security Lead review of 4b-i (Fable, 379ab3d: approve with conditions).**
- **F1** Runbook Traefik step: option 2 also drops `RequestLine` and sets `--accesslog.format=json` (field filtering is JSON-only); `headers.defaultmode=drop` is noted as Traefik's default; the per-router label is "v3.2 or later, confirm against the installed docs"; Step C reads the real log file path and buffering from the proxy configuration and needs a positive control before a count of 0 counts.
- **F2** If `verifyOtp` created a session that then fails our check, that session is revoked strictly (cookies cleared) and audited as `auth.email_link_failed` with the user id and reason `session_check_failed` (plus `auth.session_revoke_failed` if not confirmed). Closes the earlier known gap.
- **F4** `verifyOtp` errors are classified: `unavailable` shows "not available" and is not audited as a failed link. The confirm POST is behind the per-IP / shared throttle bucket (`reserveIp` / `settleIp`; only a link Supabase refused counts).
- **F5** `updateUser` errors are logged as status and code only. `weak_password` / `same_password` let the user try another password; anything else (`reauthentication_needed`, `session_not_found`, …) shows the "needs a fresh link" message and is audited as `auth.set_password_refused` with the user id. A refused but validated session is audited and keyed by its user id.
- **F6** Runbook and founder checklist: magic link / email OTP is not used (GoTrue accepts `type=recovery` for a magic-link token and `type=invite` for a sign-up token; sign-ups disabled and membership are the real controls); "Secure password change" stays on.
- **F7** `rejected` sign-in errors are logged as status and code too.
- **F8** Revoking the other sessions gets two attempts and, on failure, its own `auth.session_revoke_failed` row (`scope: others`).
- Fast-follow (d) is not pinned by a static test.

### PR 4b-ii notes (2026-12-08)

**Merge-order fix found first.** PR #607 was merged at `379ab3d`: GitHub had not yet attached the follow-up commit `9c17c72` (Fable's 4b-i conditions F1–F8) when it was merged, so `main` lacked them. PR #608 restores that commit unchanged; this PR is stacked on it.

**4b-ii is split in two** (separate review surfaces): **4b-ii-a (this one)** is auth logic and runbook wording; **4b-ii-b (next)** is the §8 live RLS dispatch-only workflow and the idle-session (time-box) evidence check.

**F9: the flows are now plain functions over injected dependencies** (`src/http/dashboardEmailLinkFlow.ts`: `runConfirmEmailLink`, `runSetPassword`). `web/lib/authActions.ts` only wires the real Supabase client, cookie jar, throttle, audit writer and membership check, and maps results to messages; `redirect()` stays in the action. Behaviour is unit-tested with fakes (`dashboardEmailLinkFlow.test.ts`), including ordering, concurrency and the lost-response case; static tests pin the wiring and that the flow has no I/O of its own.

**F3: one password set per email-link session.** `ConsumedSessions` (in memory, single replica, entries live the 15-minute window plus 120 s, size-capped) is checked by the N9 gate on the page and in the action (`consumed` reason). The action claims the session id **synchronously** before calling `updateUser`, so a second concurrent POST is refused; the claim is released when the attempt failed (weak password, Supabase unavailable, other refusals) and consumed once the password is known to be set. A release is not proof that nothing changed: see "Lost-response limit" below. Entries exist only for sessions that already passed N9, so an outsider cannot fill the map.

**Throttle (N1/N2).** The confirm POST has its own keyspace (`link|<ipKey>`) that counts **every** admitted attempt, so it bounds `verifyOtp` calls upstream; sign-in and link confirmation can no longer starve each other. The shared-bucket cap applies in every keyspace (`link|shared` gets the shared cap, 50 per 15 minutes) and pruning never drops a shared bucket. Audits use a separate dedupe kind (`link_throttled`).

**Other fixes from Fable's delta review of `9c17c72`.**
- **N3:** if `verifyOtp` throws, the auth cookies are cleared locally, best effort, in their own try/catch.
- **N5:** the set-password log line reads "credential update failed: status … code …".
- **N6:** `same_password` inside a gated session (for example our first request succeeded but its response was lost) follows the success path: the session is consumed, other sessions revoked, and the event audited with `mode: password_unchanged`.
- **N7:** the `update_refused` audit is written once per window per user (`set_password_update_refused`).
- **N2/N4:** runbook §1 (two keyspaces; corrected file name `src/http/authThrottle.ts`) and §2 (grep both the file and `docker logs`; single-quoted URLs; option 2 is server-wide; the common log format writes `Referer`; positive control via `tail -n 3`; Coolify may regenerate router labels).

**Supabase settings (runbook §3; founder-reported through the coordinator, not repo-verified):** time-box 7 days and minimum password length 14 set 2026-12-08; Secure password change ON. Still to decide on staging: magic link / email OTP OFF only after invite and reset both pass (back ON if either breaks); Supabase's "Require current password" OFF until tested (distinct from the app's own PR 5 rule); leaked-password protection ON if offered; Email OTP length at the maximum; invite-link validity equals the Email OTP expiration (3600 s), to confirm on staging.

**Time-box mechanism, from source (`supabase/auth`).** The time-box is not stored per session: GoTrue compares `session.created_at + timebox` with the current time when the session is used (`internal/models/sessions.go`, `SessionPastTimebox`), and a cleanup job deletes sessions more than 24 h past it (`internal/models/cleanup.go`). So no session should exist more than 8 days after creation once the setting is on; 4b-ii-b turns that into a founder-run, counts-only evidence query. The staging app-side max age (`DASHBOARD_SESSION_MAX_AGE_HOURS`) may be shortened for testing; the Supabase time-box is **never** shortened, since staging shares the production auth project.

**4b-ii-b (live checks).**
- `.github/workflows/dashboard-auth-live-rls-tests.yml`: dispatch-only, `contents: read`, no inputs. It runs as the staging dashboard's `ops_hub_app` login (it checks the login is a member of `ops_hub_app` with no superuser, BYPASSRLS or CREATEROLE attribute). Steps:
  - `supabase/ops/0011_dashboard_rls_live_tests.sql` in one rolled-back transaction: GUC unset and random-user negative controls; seven write probes (RLS `WITH CHECK`, column privileges, no DELETE, `dashboard_members` read-only) each asserted by SQLSTATE **42501** (a foreign-key error would be a failure); QA-account positive controls (T7) when configured.
  - Appendix (a) and (b), extracted verbatim from this ADR at run time: they cover writes for anon/authenticated through `has_table_privilege`.
  - The Data API with the publishable key alone and with a claimless `authenticated` QA JWT: every public table and view must be **denied by PostgREST itself**: code 42501 (anon: 401 or 403; the QA JWT: 403 only, since a 401 there means the JWT was rejected and the role never tested), or 404 with PGRST205 (not exposed); at least one 42501 must be seen. A `200`, or any answer without a PostgREST error code (a wrong URL, a gateway page), is a failure. The login check uses `pg_has_role(..., 'USAGE')`, so a NOINHERIT login cannot pass.
  - Without the QA account the run reports **INCONCLUSIVE**, not pass: negative controls on an empty table prove little. With the QA account but no QA profile row yet, T7 prints `INCONCLUSIVE T7` and the verdict is INCONCLUSIVE too, never PASS. The QA session is signed out at the end, always.
  - Public-log hygiene: masked DSN, key, URL, token and user id, and the DB password masked on its own (raw and URL-decoded); only fixed PASS/FAIL/SKIP/INCONCLUSIVE lines, counts and HTTP codes, **never table or object names** (on a FAIL the founder identifies the objects privately by running the Appendix query in the SQL Editor); every psql call discards stderr or passes it through a fixed-message filter; the GUC filter prints only PASS/SKIP/INCONCLUSIVE notices and `FAIL <test id>` (the SQL raises `rlstest_fail <ID> : <text>`, and only the ID reaches the log); the Appendix and table-listing queries run inside `begin read only` ... `rollback`; the QA sign-out must answer 200/204 or the run fails; `actions/checkout` is SHA-pinned like the rest of the repo.
- **Idle-session (time-box) evidence:** `supabase/ops/0011_session_timebox_evidence.sql`, a founder-run counts-only SELECT over `auth.sessions` (pass: sessions exist and none is older than 8 days once the time-box has been on that long). A direct "refresh is refused after 7 days" test would need a live refresh token stored outside Supabase for a week, which a public repo cannot do safely; the GoTrue source (above) shows the refusal and the cleanup that this query observes.

**Landing on `main` (2026-12-08).** #609 (4b-ii-a) and #610 (4b-ii-b) were merged into their stacked side branches, not `main`. One new PR off `main` carries both (tree-identical to their combined head `2384943`) plus Fable's review fixes below.

**Fable's review fixes in that PR.**
- **B1:** the DB password is parsed out of the DSN and masked on its own, raw and URL-decoded (the run refuses a DSN it cannot parse); the role check, Appendix and table-listing psql calls discard stderr (the GUC file already goes through the fixed-message filter).
- **B2:** T7 with no QA profile row prints `INCONCLUSIVE T7`, which the Verdict step greps for; it is never PASS.
- **B3 (decided):** on a FAIL the log prints counts only, never table or object names; the founder identifies objects privately by running Appendix (a)/(b) in the SQL Editor (runbook §4).
- **B4:** the login must also have `rolbypassrls = false` and `rolcreaterole = false`.
- **B5:** the authenticated Data API leg accepts only 403/42501 or 404/PGRST205.
- **B6:** the Appendix and table-listing psql calls run inside `-c "begin read only" -c "<query>" -c "rollback"` with `ON_ERROR_STOP` (not the probe file, whose write probes must reach the policies). First done with `PGOPTIONS=-c default_transaction_read_only=on`, then switched (coordinator decision): the login goes through the Supabase pooler, which may not pass startup options through, and with stderr discarded that failure would be undiagnosable. `begin read only` is an ordinary statement, so it works through any pooler mode.
- **B7:** `actions/checkout` is SHA-pinned.
- **#609 finding 1:** `ConsumedSessions` entries live `SET_PASSWORD_WINDOW_SECONDS + 120` s (`CONSUMED_SESSION_TTL_SECONDS`): the gate accepts an `otp` timestamp up to 60 s ahead (clock skew), so the record must outlive `now + 60 s + window`.
- **#609 finding 4:** the release comment said "nothing changed", which is false on `unavailable`; it now says the attempt failed, and the stale "consumed-session record is planned" header is corrected.

**CodeRabbit fixes in the same PR.**
- **(a)** The GUC output filter no longer copies `rlstest_fail` text (which named tables) into the public log: every failure has a fixed ID (`T1a`, `P3-sqlstate-23503`, `T7a-n=2`, ...) and only `FAIL <ID>` is printed; notices are printed only when they start with PASS, SKIP or INCONCLUSIVE. A write probe that is not refused is now reported as `P<n>-not-refused` (before, its own exception was caught and re-raised as "got P0001").
- **(b)** The QA sign-out step fails the run unless the logout answers 200 or 204.
- **(c)** `DECISIONS.md` no longer calls the workflow "read-only": the probe transaction writes (refused probes, T7's no-op UPDATE) and is always rolled back; only the Appendix and table-listing queries are read-only.
- **(d)** Runbook §2 Step C again has a positive control for a proxy that logs to the container output (no access-log file path).
- **(e)** The wiring test slices exactly one function per action, so `setPassword`'s throttle cannot satisfy the `confirmEmailLink` assertion.
- **(f)** If writing the marker fails after `verifyOtp` created a session, the flow revokes that session, audits `auth.email_link_failed` (`marker_write_failed`, plus `auth.session_revoke_failed` if not confirmed) and returns `unavailable`. The production adapter re-reads the jar after writing and throws if the marker did not land, since the cookie jar otherwise swallows write errors.

**Lost-response limit (#609 finding 2, accepted).** A release does not prove nothing changed. If `updateUser` succeeds but its response is lost, the action sees `unavailable`, releases the claim, and the same session may set a password again within its window: the same password is recognised (`same_password`, N6) and consumes the session; a different password is set and is the one that counts. Both are the same mailbox holder in the same 15 minutes. Consuming on `unavailable` instead was rejected: it would strand a user with a used link after an ordinary outage. Runbook §5 explains this for support.

### PR 5 notes (2026-12-12): Profile page and `/forgot-password`

**Built.** `/profile` (protected group): email and last sign-in (read-only, from `getUser()`), display name (editable), change password, "Sign out of this device" (the PR 4 action) and "Sign out of every device". `/forgot-password` (public auth group; the only place it is built). Pure logic is in `src/http/dashboardProfile.ts` and `src/http/dashboardProfileFlow.ts` (unit-tested with fakes); `web/` only wires it.

**How each piece works.**
- **Display name.** `POST /api/profile/display-name` → `writeDisplayName` in `web/lib/writeQueries.ts` (gate, origin check, server-pinned project, then the write). The user id is the validated session's, never the body's. One transaction: GUCs, membership re-check, `SELECT … FOR UPDATE`, `UPDATE`, and the `profile.update` audit row with `{before, after}`. If the audit insert fails, the change is rolled back. An unchanged name writes and audits nothing.
- **Change password (ADR §3 "Change password").** The current password is re-verified with `signInWithPassword` on a **detached** supabase-js client (no cookies), because doing it on the normal client would rewrite the session cookies and restart the 7-day clock. The throwaway session that check creates is revoked at once (strictly classified, two attempts; a failure is audited as `auth.session_revoke_failed`, reason `password_check`). The address checked is the session's own, never the form's. Order: shape checks (no throttle slot spent) → throttle `reserve` (the sign-in per-email key plus the per-IP / shared bucket) → re-check → `updateUser` → revoke other sessions → `auth.password_change` audit. Failure rows are `auth.password_change_refused`. A wrong current password shows one fixed message.
- **Sign out everywhere.** `POST /logout?scope=global` through `revokeSessionStrict` (two attempts). Only a clean answer counts: for the global scope `session_not_found` describes this session, not the others, so it is not accepted. Cookies are cleared only after a confirmed revoke; on failure the member stays signed in, sees the failure and can retry (audited `auth.sign_out_failed`, scope `global`). Success is `auth.sign_out`, scope `global`.
- **`/forgot-password`.** The page answers the same for a known address, an unknown one, a malformed one and **any** Supabase answer (including 429 and 5xx: Supabase answers 429 for a known address requested twice within its cooldown and 200 for an unknown one, so surfacing it would be an oracle). Every answered request takes the same fixed 1.5 s: the Supabase call, its log line, the audit write and the throttle settle run **after** the answer is decided (Next `after()`), so the response time does not depend on how long Supabase or SMTP takes. `redirectTo` is `buildRedirectTo(DASHBOARD_PUBLIC_URL, "/auth/confirm")`, never a request header. The mail is requested from a detached supabase-js client (implicit flow, so the recovery token stays a plain hash that `/auth/confirm` accepts; there is no code-verifier cookie). On our side a known and an unknown address do the same work (one Supabase call and one anonymous `auth.password_reset_requested` audit row), and none of it is on the response path.
- **Throttle.** PR 4a had reserved only the public path, not a bucket. PR 5 adds two keyspaces in `authThrottle.ts`: `reset|<ipKey>` (per-IP / shared caps) and `rst:<hash>` (per-address backoff, to stop mail-bombing a victim). Every admitted request counts (each is a Supabase call and maybe a mail). The address key is **not** the sign-in `em:` key, so a reset flood cannot put an address into sign-in backoff. A malformed address takes no slot (it costs nothing). Throttled answers depend only on the caller's own volume.
- **Audit.** New actions: `auth.password_change`, `auth.password_change_refused`, `auth.password_reset_requested` (anonymous, no address, written for every admitted request whatever the answer), and `profile.update` (its own builder, because `buildAuthAuditRow` deliberately strips free text).

**Stricter readings chosen (the ADR is silent or loose).**
1. The display name is NFC-normalised, trimmed, collapses runs of spaces, allows letters, marks, numbers, punctuation, symbols and the ASCII space only (no control, format, bidi or exotic-space characters, no `<` or `>`), at most 80 code points (the DB check). An empty name is allowed.
2. Change password: the audit/limit key for the re-check is the sign-in per-email key, so wrong-password guessing through the profile page and through `/login` share one backoff.
3. A password re-check never touches the browser's cookies (see above), and its throwaway session is revoked.
4. "Sign out everywhere" does not clear the cookies unless the server confirmed the revoke, and does not accept `session_not_found` as confirmation.
5. `/forgot-password` swallows every Supabase error into the generic answer, answers every request after the same fixed time (the work runs in the background), and keeps its throttle keyspaces separate from sign-in's.
6. `DASHBOARD_AUTH=off`: there is no user, so `/profile` shows a notice and `/api/profile/display-name` refuses (403). `/forgot-password` works under `off` where `DASHBOARD_PUBLIC_URL` is set, like the other auth pages.
7. The membership is re-checked inside the display-name write transaction, not only at the gate.

**Not verified offline (needs staging, §6 step 8).**
- The real recovery email: that `resetPasswordForEmail` with the detached client produces the §3 recovery template link, that `/auth/confirm` then accepts it, and that the Redirect URL list allows `DASHBOARD_PUBLIC_URL/auth/confirm`.
- **Secure password change (ON).** For a session that is not "recent", `updateUser` can answer `reauthentication_needed`; the page then says to sign out, sign in again and retry (audited `reauth_needed`). No nonce flow is built. Whether GoTrue counts the PR 5 re-check as a recent login is not known; staging will show.
- **"Last sign-in" moves.** The re-check is a real `signInWithPassword`, so Supabase's `last_sign_in_at` (shown on the profile) can move to the time of a password change.
- Timing independence is proven in a unit test with a fake clock (Supabase taking 0 s, 3 s and 9 s gives the same answer and the same wait). The real behaviour of `after()` on the standalone server, and the real 1.5 s answer time, are not exercised offline. The throttle count is recorded **at admission**, before any Supabase call (R1): if it were recorded when the background task finished, an email lock's `lockedUntil` and an IP window's start would carry Supabase's answer time, and the moment a lock lifted would reveal whether the address has an account. A fake-clock test asserts the lock and the IP window are identical for Supabase taking 0 s, 3 s or 9 s and for every outcome. No in-flight slot is held across the background task.
- `auth.password_reset_requested` is written once per **admitted** request (up to 50 per 15 minutes across the shared bucket), a deliberate deviation from "one row per window": it is an event, not a failure, and the throttle bounds it. A `change password` whose `updateUser` fails or is unavailable is audited as `auth.password_change_refused` (reason `update_unavailable`, `update_refused` or `reauth_needed`), since a lost response may still have changed the password.
- Behaviour of `signOut(scope: global)` against the real project, and that the second browser is logged out.

### PR 6 notes (2026-12-13): existing write routes record the signed-in user as audit actor

- **Actor value.** `user:<uuid>`, the same shape the `auth.*` and `profile.update` rows already use. It is not an email and not a display name: audit rows stay free of personal data, and a display name is user-editable so it is not an identity. (The ADR never specified a separate "handle"; `user:<uuid>` is the identity, and the display name can be joined from `profiles` when a human-readable view is built.)
- **Source.** Only the server-verified session. `assertMember()` in `web/lib/writeQueries.ts` now returns the actor, decided by the pure `resolveWriteActor(gate)` in `src/http/dashboardAuditActor.ts`. Nothing from the request body, headers or origin info can reach it. A malformed user id fails closed (503) instead of becoming an actor.
- **Under `DASHBOARD_AUTH=off`** the actor is exactly `"dashboard"` (unchanged, byte for byte).
- **Routes changed (3):** `POST /api/settings/sla` (`sla_config.update`), `POST /api/settings/model-routing` (`agent_model_routing` upsert; `updated_by` carries the same actor), `POST /api/settings/feature-flags` (`feature_flag.toggle`). The actor goes into the existing same-transaction `audit_log` INSERT, so atomicity is unchanged.
- **Not changed.** `/api/profile/display-name` already used `user:<uuid>`. The three trigger routes (`repo-inspect`, `vuln-detect`, `fix-author`) write no `audit_log` row from `web/`; they only dispatch an Inngest event, so there is nothing to stamp there. Attributing the user on those events would change the event contracts and the Inngest handlers and is left for a separate decision.
- **Still asserted, not proven.** `audit_log_insert` is `with check (true)`, so the actor is asserted by the app, not proven by the database (F11, unchanged).
