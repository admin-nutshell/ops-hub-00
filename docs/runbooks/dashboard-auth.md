# Runbook: dashboard sign-in (ADR-0011)

Owner: Production Manager (ops steps), founder (Supabase settings).
Applies to: `ops-dashboard-staging` now, `ops-dashboard` (prod) from PR 7.
Background: `docs/adr/0011-dashboard-user-accounts.md` (§3, §4, PR 4 and PR 4b notes).

Nothing in this runbook needs a secret in chat, a file or a workflow input.

---

## 1. Break-glass: "I'm locked out of the dashboard sign-in"

**Why it happens.** The sign-in throttle (`src/http/dashboardThrottle.ts`) is in memory. After repeated wrong passwords for an email, that email backs off; a burst from one network can also fill the per-IP or shared bucket (`DASHBOARD_TRUST_XFF` unset = one shared bucket). Someone else typing wrong passwords for the founder's email can therefore lock the founder out for a while.

**Unlock (founder, or Production Manager with founder approval):**
1. In Coolify, open the dashboard app (confirm it by UUID, not by name: staging and prod can look alike).
2. Click **Restart**. A restart clears the whole in-memory throttle. It changes no setting and no data.
3. Sign in again.

If it happens again soon, someone is guessing: leave the lockout in place, check the `auth.sign_in_failed` / `auth.sign_in_throttled` rows in `audit_log`, and post to `FOUNDER_QUEUE.md`.

**Other ways in while locked out** (no restart needed):
- The password-reset email (once PR 5 ships `/forgot-password`) is a separate path with its own throttle bucket.
- `DASHBOARD_AUTH=off` through the PR 3 provisioning workflow is the full rollback (Traefik basic auth still protects the dashboard). Never delete the `DASHBOARD_AUTH` row: unset means `enforce`.

**Planned improvement (not built).** Once `DASHBOARD_TRUST_XFF=rightmost` is proven safe (ADR-0011 PR 4 notes, preconditions 1(1) and 1(2)), key the per-email backoff on `(email, IP)` so one attacker cannot lock an email out from every network. Until then the per-email cap stays global on purpose.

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
2. **Keep access logs, drop the fields that can hold the token,** in the proxy's static configuration:
   ```
   --accesslog.format=json
   --accesslog.fields.names.RequestPath=drop
   --accesslog.fields.names.RequestLine=drop
   --accesslog.fields.headers.defaultmode=drop
   ```
   - Field filtering works **only with the JSON format**; the common log format always writes the full request line, query string included. `--accesslog.format=json` is therefore required.
   - `RequestPath` and `RequestLine` both carry the query string (Traefik has no query-only redaction).
   - `headers.defaultmode=drop` is already Traefik's default (request headers are not logged unless configured); it is listed so that nobody switches it to `keep`. If some headers must be kept, use `defaultmode=keep` **and** `--accesslog.fields.headers.names.Referer=drop`.

Write down which option was used and the Traefik version. Step C's count of 0 is the real gate; the configuration is only the means.

**Step C — verify (read-only; Production Manager or founder).**
1. Note the time. Open, in a browser or with `curl -s -o /dev/null`, both of:
   - `https://<dashboard-host>/?token_hash=REDACTCHECK<date>`
   - `https://<dashboard-host>/auth/confirm?token_hash=REDACTCHECK<date>&type=invite`

   (The first is redirected to a clean `/login`; the second renders a page with a "Continue" button and is not submitted. Neither touches Supabase. `REDACTCHECK…` is not a real token.)
2. Send one request with a marker `Referer`:
   `curl -s -o /dev/null -H "Referer: https://example.invalid/REFCHECK<date>" https://<dashboard-host>/login`
3. **Positive control first.** A count of 0 means nothing unless the log really received these requests. Confirm that the log (the file path from Step A; `docker logs coolify-proxy` only if no file path is set) has a line **newer than the test requests**. If buffering is on and there is none yet, send at least `bufferingsize` more plain requests (for example `curl -s -o /dev/null https://<dashboard-host>/login` in a loop) and check again. If access logs are off, record that instead and skip to step 5.
4. Search that log for the markers, for example:
   `docker exec coolify-proxy grep -c -e REDACTCHECK<date> -e REFCHECK<date> <access-log-file>`
5. **Pass = 0 matches, with the positive control seen.** Record the date, host, Traefik version, log path, buffering, the option from Step B, the control and the count in the go-live evidence. Repeat for the second host.

Re-run Step C on the monthly checklist and after any Coolify or Traefik upgrade (an upgrade can reset the proxy configuration).

---

## 3. Supabase settings this sign-in depends on (founder, monthly checklist)

In the Supabase dashboard (project `yocoljutbiizdbfraapx`) → Authentication:
- **Sessions → Time-box user sessions = 7 days (168 h).** Decision recorded in ADR-0011 PR 4b notes (set by the founder 2026-12-08). This is an absolute lifetime counted from sign-in, not the separate "Inactivity timeout" setting: any session older than 7 days can no longer refresh, used or not, so an idle session dies too. The app's own 7-day check stays as a second layer.
- Sign-ups disabled, only the email provider on, anonymous sign-ins off (also checked by the scheduled `/auth/v1/settings` workflow from PR 3).
- **Secure password change: leave it ON.** With it on, Supabase may answer the set-password step with `reauthentication_needed`; the page then says a fresh link is needed. Verify the invite and reset flows on staging with it on; do not turn it off to make the flow work.
- **Magic link / email-OTP sign-in is not used by the dashboard.** Note that GoTrue accepts `type=recovery` for a magic-link token and `type=invite` for a sign-up token, so the link type alone is not a control. The real controls are: sign-ups disabled, and the membership check (a user who is not a member gets no access).
- Redirect URLs and email templates as in ADR-0011 §3 and §5.

Record each monthly run as a dated evidence file under `docs/security/compliance/`.
