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

**Step A — find out whether access logs are on (read-only).**
On the Coolify server, look at the proxy configuration (Coolify → Servers → Proxy → configuration, or the `coolify-proxy` container's command line). Access logging is on only if `--accesslog=true` (or an `accessLog:` block) is present. Note the Traefik version shown by `docker exec coolify-proxy traefik version`.
- **Access logs off:** nothing is logged. Record "access logs off, Traefik vX.Y, date" in the go-live evidence and skip to Step C to confirm.
- **Access logs on:** do Step B.

**Step B — change (needs founder approval; a proxy restart is a brief outage for every app on the server).** Choose one:
1. **Preferred, Traefik v3.1 or later:** turn access logs off for the dashboard routers only, with a label on each dashboard app in Coolify:
   `traefik.http.routers.<router-name>.observability.accessLogs=false`
   (one label per router of that app, both the http and https routers). This leaves logging of every other app unchanged.
2. **Any Traefik v2.x/v3.x:** keep access logs, but drop the fields that can hold the token, in the proxy's static configuration:
   ```
   --accesslog.fields.names.RequestPath=drop
   --accesslog.fields.headers.defaultmode=drop
   ```
   Check the installed version's access-log docs: field and header filtering may apply only to the JSON log format (`--accesslog.format=json`); the default common log format may still write the full request line. Step C's count of 0 is the real gate; the configuration is only the means.
   `RequestPath` is the field that carries the query string (Traefik has no query-only redaction). `headers.defaultmode=drop` drops every request header field, `Referer` included; if some headers must be kept, set `defaultmode=keep` and add `--accesslog.fields.headers.names.Referer=drop` instead.

Write down which option was used and the Traefik version.

**Step C — verify (read-only; Production Manager or founder).**
1. Open, in a browser or with `curl -s -o /dev/null`, both of:
   - `https://<dashboard-host>/?token_hash=REDACTCHECK<date>`
   - `https://<dashboard-host>/auth/confirm?token_hash=REDACTCHECK<date>&type=invite`

   (The first is redirected to a clean `/login`; the second renders a "this link is invalid" page. Neither touches Supabase. `REDACTCHECK…` is not a real token.)
2. Send one request with a marker `Referer`:
   `curl -s -o /dev/null -H "Referer: https://example.invalid/REFCHECK<date>" https://<dashboard-host>/login`
3. Search the proxy's logs for the two markers:
   `docker logs coolify-proxy --since 15m 2>&1 | grep -c -e REDACTCHECK<date> -e REFCHECK<date>`
   (and any access-log file path set in the proxy configuration, if one is set).
4. **Pass = 0.** Record the date, host, Traefik version, the option from Step B, and the count in the go-live evidence. Repeat for the second host.

Re-run Step C on the monthly checklist and after any Coolify or Traefik upgrade (an upgrade can reset the proxy configuration).

---

## 3. Supabase settings this sign-in depends on (founder, monthly checklist)

In the Supabase dashboard (project `yocoljutbiizdbfraapx`) → Authentication:
- **Sessions → Time-box user sessions = 7 days (168 h).** Decision recorded in ADR-0011 PR 4b notes (set by the founder 2026-12-08). This is an absolute lifetime counted from sign-in, not the separate "Inactivity timeout" setting: any session older than 7 days can no longer refresh, used or not, so an idle session dies too. The app's own 7-day check stays as a second layer.
- Sign-ups disabled, only the email provider on, anonymous sign-ins off (also checked by the scheduled `/auth/v1/settings` workflow from PR 3).
- Redirect URLs and email templates as in ADR-0011 §3 and §5.

Record each monthly run as a dated evidence file under `docs/security/compliance/`.
