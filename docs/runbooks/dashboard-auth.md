# Runbook: dashboard sign-in (ADR-0011)

Owner: Production Manager (ops steps), founder (Supabase settings).
Applies to: `ops-dashboard-staging` now, `ops-dashboard` (prod) from PR 7.
Background: `docs/adr/0011-dashboard-user-accounts.md` (§3, §4, PR 4 and PR 4b notes).

Nothing in this runbook needs a secret in chat, a file or a workflow input.

---

## 1. Break-glass: "I'm locked out of the dashboard sign-in"

**Why it happens.** The throttle (`src/http/authThrottle.ts`) is in memory. After repeated wrong passwords for an email, that email backs off; a burst from one network can also fill the per-IP or shared bucket (`DASHBOARD_TRUST_XFF` unset = one shared bucket for everyone). Someone else typing wrong passwords for the founder's email can therefore lock the founder out for a while.

**The profile password check shares that budget (accepted trade-off, ADR-0011 PR 5).** Wrong-password guessing through `/login` and the "current password" check on the Profile page use the same per-email backoff. An attacker who holds the basic-auth credential can therefore keep the owner from changing their password for as long as the attack lasts. The unlock is the same restart as below; signing out of every device and the reset email are unaffected.

**Two separate keyspaces (PR 4b-ii, N1/N2).**
- **Sign-in** (`/login`): per-email backoff plus the per-IP / shared bucket. Counts failed sign-ins.
- **Email links** (`POST /auth/confirm`, the "Continue" button): its own `link|<ip>` / `link|shared` bucket. It counts **every** attempt (each one calls Supabase), so it caps how often we call `verifyOtp`. With `DASHBOARD_TRUST_XFF` unset that is 50 link confirmations per 15 minutes for everyone together.

A flood in one keyspace cannot lock out the other: a burst of fake "Continue" clicks does not block sign-in, and a password-guessing burst does not block invite or reset links. A restart clears both.

**Unlock (founder, or Production Manager with founder approval):**
1. In Coolify, open the dashboard app (confirm it by UUID, not by name: staging and prod can look alike).
2. Click **Restart**. A restart clears the whole in-memory throttle. It changes no setting and no data.
3. Sign in again.

If it happens again soon, someone is guessing: leave the lockout in place, check the `auth.sign_in_failed` / `auth.sign_in_throttled` rows in `audit_log`, and post to `FOUNDER_QUEUE.md`.

**Other ways in while locked out** (no restart needed):
- The password-reset email (`/forgot-password`, ADR-0011 PR 5) is a separate path with its own throttle keyspaces (`reset|<ip>` and a per-address `rst:` key), so a sign-in lockout does not block it and a reset flood does not lock sign-in. A restart clears them too. The page always answers the same way, so it cannot tell you whether an address has an account: check Supabase → Authentication → Users instead.
- `DASHBOARD_AUTH=off` through the PR 3 provisioning workflow is the full rollback (Traefik basic auth still protects the dashboard). Never delete the `DASHBOARD_AUTH` row: unset means `enforce`.

**Planned improvement (not built).** Once `DASHBOARD_TRUST_XFF=rightmost` is proven safe (ADR-0011 PR 4 notes, preconditions 1(1) and 1(2); the proof is run and recorded before the first invite, §6 step 5), key the per-email backoff on `(email, IP)` so one attacker cannot lock an email out from every network; each client then also gets its own link bucket. Until then the per-email cap and the link bucket stay global on purpose.

---

## 2. Traefik access logs: drop query strings and `Referer`

**Why.** Email links carry a one-time `token_hash` in the query string. The app never logs it, but the reverse proxy might: an access log line holds the request path **with its query string**, and the `Referer` header of the next request can repeat the same URL. Both must stay out of logs on **both** dashboard hosts, on every path, including `/` (§3 "Never log"). Required before the first invite (ADR-0011 §6 step 5).

**Step A — find out whether access logs are on, and where they go (read-only).**
On the Coolify server, look at the proxy configuration (Coolify → Servers → Proxy → configuration, or the `coolify-proxy` container's command line). Write down:
- whether access logging is on: `--accesslog=true` (or an `accessLog:` block);
- **the access-log file path** (`--accesslog.filepath=…`). Coolify proxies usually log to a file inside the container, not to `docker logs`;
- **the buffering** (`--accesslog.bufferingsize=…`): with buffering, lines reach the file only after that many requests;
- the format (`--accesslog.format=…`; unset means the common log format);
- the Traefik version: `docker exec coolify-proxy traefik version`.

If access logs are off, nothing is logged. Record "access logs off, Traefik vX.Y, date" in the go-live evidence and still run Step C. If they are on, do Step B.

**Step B — change (needs founder approval; a proxy restart is a brief outage for every app on the server).** Choose one:
1. **Preferred: turn access logs off for the dashboard routers only.** Traefik v3.2 or later; confirm against the installed version's docs before relying on it. Add a label to each dashboard app in Coolify:
   `traefik.http.routers.<router-name>.observability.accessLogs=false`
   (one label per router of that app, both the http and https routers). This leaves logging of every other app unchanged.
   Coolify generates the router names and may regenerate the labels on a redeploy or a domain change: after **every** dashboard redeploy, re-check that the label is still there with the current router names, and re-run Step C.
2. **Keep access logs, drop the fields that can hold the token,** in the proxy's static configuration:
   ```
   --accesslog.format=json
   --accesslog.fields.names.RequestPath=drop
   --accesslog.fields.names.RequestLine=drop
   --accesslog.fields.headers.defaultmode=drop
   ```
   - Field filtering works **only with the JSON format**; the common log format always writes the full request line, query string included. `--accesslog.format=json` is therefore required.
   - `RequestPath` and `RequestLine` both carry the query string (Traefik has no query-only redaction).
   - `headers.defaultmode=drop` is already Traefik's default for the JSON header fields; it is listed so that nobody switches it to `keep`. If some headers must be kept, use `defaultmode=keep` **and** `--accesslog.fields.headers.names.Referer=drop`.
   - The common log format also writes the `Referer` (it is part of that format), another reason the JSON format is required.
   - This is a **server-wide** setting: it removes the request path from the access log of **every app** on the Coolify server, not only the dashboard. Get the founder's approval for that, or use option 1.

Write down which option was used and the Traefik version. Step C's count of 0 is the real gate; the configuration is only the means.

**Step C — verify (read-only; Production Manager or founder).**
1. Note the time. Open, in a browser or with `curl -s -o /dev/null`, both of:
   - `'https://<dashboard-host>/?token_hash=REDACTCHECK<date>'`
   - `'https://<dashboard-host>/auth/confirm?token_hash=REDACTCHECK<date>&type=invite'`

   Single-quote the URLs in a shell (`curl -s -o /dev/null '<url>'`): unquoted, the `&` ends the command and `?` can be expanded.

   (The first is redirected to a clean `/login`; the second renders a page with a "Continue" button and is not submitted. Neither touches Supabase. `REDACTCHECK…` is not a real token.)
2. Send one request with a marker `Referer`:
   `curl -s -o /dev/null -H 'Referer: https://example.invalid/REFCHECK<date>' 'https://<dashboard-host>/login'`
3. **Positive control first.** A count of 0 means nothing unless the log really received these requests. Use whichever destination Step A found:
   - access-log **file** set: `docker exec coolify-proxy tail -n 3 <access-log-file>`
   - **no file path** (Traefik then writes access logs to the container output): `docker logs coolify-proxy --since 15m 2>&1 | tail -n 3`

   Compare the newest line's timestamp with the time you noted: it must be **newer than the test requests**. If buffering is on and there is none yet, send at least `bufferingsize` more plain requests (for example `curl -s -o /dev/null 'https://<dashboard-host>/login'` in a loop) and check again. If access logs are off, record that instead and skip to step 5.
4. Search for the markers in **both** places, since the destination is easy to get wrong:
   - the file (if Step A found one): `docker exec coolify-proxy grep -c -e REDACTCHECK<date> -e REFCHECK<date> <access-log-file>`
   - the container output: `docker logs coolify-proxy --since 15m 2>&1 | grep -c -e REDACTCHECK<date> -e REFCHECK<date>`
5. **Pass = 0 matches in both, with the positive control seen.** Record the date, host, Traefik version, log path, buffering, the option from Step B, the control and the count in the go-live evidence. Repeat for the second host.

Re-run Step C on the monthly checklist and after any Coolify or Traefik upgrade (an upgrade can reset the proxy configuration).

---

## 3. Supabase settings this sign-in depends on (founder, monthly checklist)

In the Supabase dashboard (project `yocoljutbiizdbfraapx`) → Authentication:
"Founder-reported" below means the founder reported it through the coordinator; the repo cannot see these settings, so the monthly run is the verification.

- **Sessions → Time-box user sessions = 7 days (168 h).** Founder-reported as set (2026-12-08). Decision recorded in ADR-0011 PR 4b notes. This is an absolute lifetime counted from sign-in, not the separate "Inactivity timeout" setting: any session older than 7 days can no longer refresh, used or not, so an idle session dies too. The app's own 7-day check stays as a second layer.
- Sign-ups disabled, only the email provider on, anonymous sign-ins off (also checked by the scheduled `/auth/v1/settings` workflow from PR 3).
- **Minimum password length = 14.** Founder-reported done (2026-12-08). The app enforces the same minimum.
- **Secure password change: ON** (founder-reported done). With it on, Supabase may answer the set-password step with `reauthentication_needed`; the page then says a fresh link is needed. Verify the invite and reset flows on staging with it on; do not turn it off to make the flow work.
- **Require current password (Supabase's own setting): OFF until tested on staging.** This is the Supabase switch, not the app's own "change password needs the current password" rule (PR 5). The invite and reset flows have no current password, so turning it on first could break them; decide after the staging test.
- **Magic link / email-OTP sign-in: turn it OFF only after invite and reset have both been tested on staging**, and turn it back ON at once if either breaks (the invite and reset emails may depend on the same switch). The dashboard never offers it. GoTrue accepts `type=recovery` for a magic-link token and `type=invite` for a sign-up token, so the link type alone is not a control. The real controls are: sign-ups disabled, and the membership check (a user who is not a member gets no access).
- **Leaked-password protection: ON**, if the plan offers it.
- **Email OTP length: the maximum** the dashboard allows.
- **Invite-link validity:** invite links last as long as the **Email OTP expiration** (3600 s). Confirm on staging that an invite link older than that is refused.
- Redirect URLs and email templates as in ADR-0011 §3 and §5.

Record each monthly run as a dated evidence file under `docs/security/compliance/`.

---

## 4. Live checks (founder-run; nothing here changes data)

**Time-box evidence (monthly, and once 8+ days after the time-box was switched on).** In the Supabase SQL Editor, run `supabase/ops/0011_session_timebox_evidence.sql` (one SELECT, counts only). Pass: `total_sessions` > 0 and `older_than_8_days` = 0. The file explains why this is used instead of holding a real refresh token for 7 days. Never shorten the Supabase time-box to test it: staging and production share one auth project.

**RLS and Data API tests (before the first invite, then monthly).** GitHub → Actions → "Dashboard auth live RLS tests" → Run workflow (dispatch-only, no inputs; its write probes always roll back).
- Until the QA account exists, the result is **INCONCLUSIVE**. The negative controls run (GUC unset or random user sees nothing; seven write probes refused with SQLSTATE 42501; Appendix (a)/(b) empty; the anonymous Data API denied on every public table), but the positive controls are skipped.
- After creating the QA account (staging-only membership, ADR §6 step 5), set two repository secrets yourself with `gh secret set DASHBOARD_QA_EMAIL` and `gh secret set DASHBOARD_QA_PASSWORD` (each prompts for the value; never paste them in chat or a workflow input), then sign the QA account in to the staging dashboard **once** (that creates its profile row), then re-run. Pass = **RESULT: PASS**.
- If the QA account has never signed in to the dashboard, T7 cannot test "the user can update its own profile" and the result stays **INCONCLUSIVE** (never PASS). Sign it in once and re-run.
- The run stops at once if the DB login is a superuser, has BYPASSRLS or CREATEROLE, or is not a member of `ops_hub_app`.
- The log is public: it shows only PASS/FAIL/SKIP/INCONCLUSIVE lines, counts and HTTP codes. It never shows a table or object name, a password, a key or a token.
- **If Appendix (a) or (b) FAILS**, the log only says how many rows. To see which objects: Supabase → SQL Editor → paste that query from the ADR Appendix (the block starting `-- (a) ` or `-- (b) `) and run it. It is read-only. Fix the grants by a reviewed migration, never by hand.
- **If the GUC step FAILS**, the log shows only `FAIL <test id>` (for example `FAIL T1a` or `FAIL P3-sqlstate-23503`). Look the ID up in `supabase/ops/0011_dashboard_rls_live_tests.sql`: each `raise exception 'rlstest_fail <ID> : …'` line says what it means. Probe IDs are built at run time as `P<n>-sqlstate-<code>`: `<n>` is the 1-based position in the `probes` array in that file, and `<code>` is the SQLSTATE the database actually returned (so `P3-sqlstate-23503` means probe 3 returned 23503 instead of the expected refusal). Three ID forms are built at run time, so search the SQL file for the template, not the printed ID: `P<n>-sqlstate-<code>` (search `sqlstate-%`), `P<n>-not-refused` (probe `<n>` was not refused at all; search `not-refused`), and IDs ending `-n=<value>` such as `T2b-n=2`, `T7a-n=2`, `T7b-n=2` (the value is a row count from the query; search `T2b-n=%`, `T7a-n=%`, `T7b-n=%`). All other IDs (`T1a`, `T7c`, ...) appear literally. If the log instead says `FAIL other database error (details withheld from the public log)`, there is no test ID: the database returned an error outside a test assertion (typically a connection, pooler, permission or syntax problem). Re-run once first, since transient connection errors are common. If it repeats, check the DB secret and the Supabase project status, then reproduce it privately on your own machine with `psql` (not the Supabase SQL Editor: the script uses psql-only commands and variables, and must run as the `ops_hub_app` login, so the editor cannot reproduce the workflow's connection or role errors). Use the same login URL the workflow uses (`OPS_HUB_APP_LOGIN_URL`; read it from your own secret store and never paste it in chat or a public log) and the same two variables: `psql "$OPS_HUB_APP_LOGIN_URL" -X -v ON_ERROR_STOP=1 -v qa_user=<QA user id, or empty if the QA account does not exist yet> -v project=<the value of `POLLING_PROJECT_ID` in the staging dashboard's Coolify environment, which is what the workflow passes; NOT the Supabase project id> -f supabase/ops/0011_dashboard_rls_live_tests.sql`. It always rolls back, and the real error text appears only in your own terminal.
- **If "Sign the QA session out" FAILS**, the QA account's session may still be live (its access token still expires on its own, 1 hour by default). Re-run the workflow once Supabase is reachable: its sign-out uses Supabase's default global scope, which ends every session of the QA user, including the earlier one.
- **If the Data API step FAILS**, the log shows a tally of `HTTP/code -> count`. To find the table, run Appendix (a)/(b) in the SQL Editor as above; a table the Data API serves (a `200`) holds a grant, so it shows there. Any other unexpected code (for example a `5xx`) is usually an outage: re-run before investigating.

## 5. Known limit: setting a password after a lost response

An invite or reset link lets one browser session set a password **once** (ADR-0011 PR 4b-ii, F3). The record is in memory, lasts 17 minutes (the 15-minute window plus 2 minutes for clock skew), and is cleared by a restart.

**The limit.** If Supabase accepts the new password but the answer never reaches the dashboard (a timeout, a dropped connection), the dashboard shows "temporarily unavailable" and lets the same session try again. That is deliberate: otherwise an ordinary outage would leave the user stuck with a used link.
- If they retype the **same** password, Supabase says it is unchanged, and the dashboard treats it as success (audited with `mode: password_unchanged`).
- If they type a **different** password, that one is set and is the one that counts.

Either way it is the same person, who has just opened the email, within the same 15 minutes. No action is needed. If a user reports "it said unavailable but my password works anyway", this is why.
