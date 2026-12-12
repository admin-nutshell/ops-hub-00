# Mailboxes and service accounts — who owns what

Founder-facing reference, written 2026-12-10/12 during the Inngest account migration. Nothing here is a secret.

## Mailboxes

| Mailbox | Role | Read by |
|---|---|---|
| `helpdesk@inatechshell.ca` | **Customer tickets.** The customer-facing mailbox FreeScout reads (via IMAP) and ops-hub triages. `info@` may also still feed FreeScout (ADR-0011 notes IMAP fetching from the `info@` inbox), so do not assume `helpdesk@` is the only ingested mailbox. | FreeScout → ops-hub poller |
| `support@inatechshell.ca` | **Company/system identity.** Owner login of the Inngest account; sender (and reply inbox) of dashboard sign-in/reset emails (ADR-0011 §5); the support/escalation contact in the TTS and TTS-prod project settings. **Not** ingested by FreeScout, on purpose, so system emails never become tickets. | A human (founder) |
| `info@inatechshell.ca` | **Legacy.** Owner of the OLD Inngest account (exhausted its Hobby quota 2026-12-10); to be retired after the Inngest migration completes. **Before retiring it, confirm in the live FreeScout mailbox and forwarding configuration whether `info@` still ingests mail, and stop that ingestion first**, or tickets can stop reaching ops-hub. | Nobody routinely |

Rules:
1. `support@` must be read by a human and able to receive mail. Inngest billing/usage/security notices go there; the old `info@` account hit its limit with nobody watching.
2. The Inngest login uses GitHub sign-in, not Google (the Google Workspace was cancelled; mail is on Hostinger).
3. The founder's personal dashboard login must not be a FreeScout-ingested mailbox (`helpdesk@`, `info@`).

## Service credentials with an expiry (renew before they lapse)

| Credential | Where | Expires | Renewal |
|---|---|---|---|
| Fine-grained PAT `ops-hub-dispatch` (Actions + Contents read/write on `ops-hub-00` only) | Coolify env `GITHUB_STATUS_DISPATCH_TOKEN` on ops-hub-staging; source secret `DISPATCH_TOKEN_NEW` | **2027-03-31** | Create a new token, save as `DISPATCH_TOKEN_NEW`, run `rotate-github-dispatch-token.yml` |
| GitHub App `ops-hub-connector` (installation 147237377: `web-app-tns-06`, `ops-hub-fix-demo`) | GitHub; private key in repo secret `CONNECTOR_APP_PRIVATE_KEY_B64` | App key: no expiry | Permissions now include Contents + Pull requests **write** (accepted 2026-12-12) |
| Inngest signing/event keys (account `support@`) | Coolify env on ops-hub-staging; prod pending | No expiry | `rotate-inngest-keys.yml`: for staging and prod set `restart` and `sync` both to `true` (it rejects only one); for dashboard-staging set `restart` only. Rows alone do not reach a running container. Afterwards confirm the app appears on the new Inngest account's Apps page. |

The old PAT `ops-hub-status-dispatch` expired and can be deleted.
