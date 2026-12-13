# ADR-0013 — Dashboard: Connect a repo

- **Status:** Proposed. Needs an independent Security Lead review (Fable, no model substitution) before any build PR starts, plus the founder's answers to the two questions in §6.
- **Date:** 2026-12-12
- **Author:** Tech Lead
- **Deciders:**
  - Founder: §6 questions; the founder decisions of 2026-12-06 recorded in §0.
  - Security Lead: token scoping, RLS, the write route, the autonomy gate.
  - Production Manager: env flags, enabling on staging.
  - QA Manager: staging end-to-end test.
  - Frontend Engineer: the wizard.
- **Supersedes:** the unwritten 2026-12-06 "Connect GitHub repo picker" design (SECURITY DEFINER list and connect functions). See "What we did not do".
- **Related:**
  - ADR-0005: staging and prod share one Supabase project.
  - ADR-0006: dashboard write surface, server-pinned scope, origin check, atomic audit.
  - ADR-0011: dashboard sign-in, `dashboard_members`, Appendix (g).
  - `docs/planning/dashboard-redesign.md` §3–§5, step 3.
  - `docs/integrations/github-app-setup-tts-pilot.md` and `docs/integrations/s1-seed-pilot-product.sql`.
  - `src/github/appAuth.ts`, `src/inngest/{repo-inspect,detect-vulnerabilities,fix-author,draft-pr,fix-reconcile}.ts`.
  - FQ-79: the App's write permissions.

---

## Summary in plain language

**What you'll get:** a **Connect a repo** button on the Products home. It opens a list of the repos you have already given ops-hub's GitHub App access to. You pick one, name the product (or attach the repo to an existing product that has no repo yet), and confirm. The new product starts in **"watch only"** mode, so ops-hub can read the code and its security alerts but cannot change anything.

**What it never does:** it never asks you for a password, token or key. If a repo is missing from the list, the screen explains why and gives you a button that opens GitHub's own settings page, where you tick the repo. That one GitHub step stays manual on purpose.

**Why it isn't built yet:** this is a screen that changes data, and four things have to be in place first.
1. **Sign-in must be live** (ADR-0011). The screen will refuse to run without it.
2. **The safety gate (the "autonomy dial") must actually be checked by the code.** Today nothing reads it. A new repo would be protected only by a list of product ids kept in settings, and that is not good enough once more repos can be added.
3. **The keys ops-hub uses must become read-only for watch-only repos.** Since July the GitHub App can also write code, and GitHub applies that to every repo the App is installed on.
4. **The dashboard must learn to list more than one product.**

**The plan:** 7 small PRs, each reviewed by the Security Lead. Most of them are safety work that is worth doing anyway. The screen is switched on for staging only after sign-in is enforced there.

**What we need from you:** two answers (§6). The recommendation stands until you say otherwise.

---

## 0. Context (verified against `main` @ 3b4afad, 2026-12-12)

**How a repo is connected today.** It is done by hand. The founder ran `docs/integrations/s1-seed-pilot-product.sql` in the Supabase SQL Editor as `service_role`. It inserts one `products` row (TTS) and one `repo_connections` row (installation `147237377`, `admin-nutshell/web-app-tns-06`, branch `main`). The runtime role `ops_hub_app` has **no insert policy on `products`**, so the app cannot create a product today.

**The GitHub App (`ops-hub-connector`).**
- It is private and installable only on `admin-nutshell`, on selected repos only (today one repo). Webhooks are off and there is no callback URL.
- It started read-only. **FQ-79 Item 2 (founder-confirmed 2026-07-19) raised it to `contents: write` and `pull_requests: write`** so that `draft-pr.ts` can open draft PRs.
- GitHub App permissions apply to **every** repo in an installation. There is no per-repo permission level.
- The founder accepted that on 2026-12-06 (decision 3 below).

**Tokens.** `mintInstallationToken(installationId)` mints a token with the installation's **full** permissions. It does not narrow them to one repo or to read-only. So `repo-inspect`, `detect-vulnerabilities` and `fix-author` hold write-capable tokens today, even though they only read.

**The autonomy gate.** `autonomy_policies` and `products.autonomy_default` exist, but **no code reads them**. The gate is planned for S4. The pilot product's `autonomy_default` is `off`, yet fix-author and draft-PR run against it. What actually keeps the write path pointed at the pilot only is this:
- `DRAFT_PR_PRODUCT_IDS` and `RECONCILE_PRODUCT_IDS`: env lists that default to the pilot id.
- `DASHBOARD_PRODUCT_ID`: pins the dashboard's write routes (repo-inspect, vuln-detect and fix-author triggers) to one product.

**What "connected" means to the agents.** Every agent reads `repo_connections WHERE product_id = $1 AND status = 'active'` and assumes there is exactly one row. Nothing in the schema enforces "one active repo per product", and nothing stops two products from claiming the same repo.

**Product visibility.**
- `products_select` is `id = current_product_id()`, so `ops_hub_app` cannot list products.
- The Products home shows `DASHBOARD_VISIBLE_PRODUCT_IDS = [DASHBOARD_PRODUCT_ID]`, which is one product, pinned in env.
- The prod dashboard has `DASHBOARD_PRODUCT_ID` unset.

**Credentials.**
- The dashboard container holds **no GitHub credential**. Its GitHub actions are Inngest events handled by the backend.
- The backend holds `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`.

**Environments.** Staging and prod are rows in one database (ADR-0005). `products` has no environment column. A product row is visible to whichever environment knows its id.

**Constraints from ADR-0011.**
- `public` must contain **no SECURITY DEFINER function**, because EXECUTE flows through `PUBLIC` (Appendix (g)).
- Writes go through `requireMember()` and the origin check.
- Under `DASHBOARD_AUTH=off` there is no user.

**Founder decisions of 2026-12-06 (first durable record).** These were taken in conversation and recorded only in agent memory until now.
1. **Scope:** repos in the founder's own `admin-nutshell` account only. Other accounts are a later phase.
2. **Starting level:** new connections start read-only (watch-only).
3. **Accepted:** every connected repo gets all of the App's permissions. This is GitHub's model, as described above.
4. **Accepted:** the shared basic-auth password is OK for now. Per-person sign-in was not required first.
5. **Review:** an independent Security Lead (Fable) audits all of this security work, with no model substitution.

Decision 4 predates the redesign doc's recommendation that sign-in go live before any new write screen. That recommendation is not yet formally decided. §6 Q1 asks the founder to settle it.

**Previous security findings this ADR must not repeat.** Values taken from GitHub or the database were placed into GitHub API URLs without validation, which allowed dot-segment traversal to another `api.github.com` endpoint while carrying the token.
- `draft-pr.ts` `assertPathSafe`: PR #568.
- `fix-author.ts` `isUnsafeTargetPath`: PR #579.
- `repo-inspect.ts` `assertValidRepoFullName`, and `fix-author.ts` `assertValidRef`.

---

## 1. What the founder will see and click

Entry point: a **Connect a repo** button on the Products home, shown only to a signed-in member.

1. **Pick a repo.** The screen lists the repos that ops-hub's GitHub App can already see:
   - Each row shows the repo name, private or public, the default branch, and the last push date.
   - A badge reads "Already connected to *Product X*", or "Archived (can't connect)".
   - The list shows "List as of 14:02" and a **Refresh list** button.
   - Below the list: *"Don't see your repo? ops-hub can only see repos you've given it on GitHub. **Open GitHub settings** → tick the repo → come back and press Refresh."* The button opens the App's installation settings page on github.com in a new tab. The server builds that URL from config.
   - If the App has been uninstalled or suspended, the whole list is replaced by: *"ops-hub's GitHub access is switched off. Open GitHub settings to turn it back on."*
   - The screen never shows a token, key or password field.
2. **Choose the product.**
   - **New product (default):** a name field, pre-filled from the repo name.
   - **Existing product:** only products in this environment that have **no active repo** are offered. A product watches one repo in v1.
3. **Choose the starting level.**
   - **Watch only (detect)** is the default. The help text reads: *"ops-hub reads the code and security alerts and can scan for problems. It cannot propose or make changes."*
   - **Paused (off)** means connected, with nothing running.
   - Nothing higher is offered. Raising a product to *propose* or above belongs to the Autonomy screen (redesign step 5), which gets its own ADR.
4. **Confirm.** A summary reads: *"Connect `owner/repo` as product 'Name', watch only."* Then the **Connect** button.
5. **Result.**
   - A progress state, then **"Connected"** with a link to the new product's page and its first **Scan** button.
   - On failure, a plain sentence explains why. Examples: "This repo was removed from ops-hub's GitHub access a moment ago — refresh the list." "Already connected to TTS."

In v1 there is no disconnect, rename, move or autonomy change on this screen (see §3.9). A wrong connection is corrected by reviewed SQL, the same way as today.

## 2. How the backend does it

### 2.1 Where the GitHub key lives: the backend only

The dashboard keeps holding **no GitHub credential**. Both the repo list and the connect action run in the **backend** as Inngest functions, the same way the existing Scan, Inspect and Propose-a-fix buttons work: the dashboard dispatches an event and polls the database for the result.

### 2.2 Listing the repos the installation can access

1. The dashboard calls `POST /api/connect-repo/refresh`. The route checks origin, membership, the throttle and the flag. It then dispatches `ops-hub/github.installation.repos.refresh.requested` with `{project_id}`, where `project_id` is the environment project id from server env. It records an audit row.
2. The backend function `github-installation-repos-refresh` does the following:
   - It uses concurrency 1 per project, plus a debounce.
   - It reads the **allowed installation id from backend env** (`GITHUB_CONNECT_INSTALLATION_ID`) and the **allowed owner** (`GITHUB_CONNECT_OWNER=admin-nutshell`). Neither ever comes from the client.
   - It first checks the installation with the App JWT: `GET /app/installations/{id}`, where `account.login` must equal the allowed owner and the installation must not be suspended.
   - It then mints a token **down-scoped to `metadata: read`** and calls `GET /installation/repositories`. It pages with `per_page=100` and stops at a cap of 500 repos.
   - It drops any repo whose `owner.login` is not the allowed owner.
3. It upserts the result into a new snapshot table, `github_installation_repos`. Each row holds:
   - `project_id`, `installation_id`, `github_repo_id` (GitHub's numeric id, which survives renames), `full_name`, `default_branch`, `private`, `archived`, `pushed_at`, `fetched_at`.
   - This is only non-secret metadata about repos the founder chose to share with the App.
   - Rows not returned by GitHub are deleted, so the snapshot always equals GitHub's current answer.
   - RLS: `project_id = current_project_id()`.
4. The dashboard reads the snapshot under the project GUC. It joins that to this environment's connected repos to draw the "Already connected" badges.

### 2.3 Connecting

1. The client sends **only**:
   ```
   { githubRepoId: <positive integer>,
     product: { kind: "new", name: <string> } | { kind: "existing", productId: <uuid> },
     startLevel: "detect" | "off" }
   ```
   It never sends a repo name, URL, owner, installation id, branch or environment.
2. `POST /api/connect-repo` runs, in order:
   - `requireMember()`, which must be a real member. `off` is refused, see §3.1.
   - The origin check.
   - The flag check (`CONNECT_REPO_ENABLED`).
   - The throttle.
   - Input validation (§3.4).
   - `githubRepoId` must exist in this project's snapshot.
   - If `existing`, `productId` must be one of this environment's products, read server-side, and must have no active connection.

   It then inserts a `repo_connect_requests` row with status `pending` and dispatches `ops-hub/repo.connect.requested` with `{request_id, project_id, github_repo_id, product, start_level, requested_by}`. **The event id is that row's id**, so a double-submit of one request is dropped by Inngest, but a retry after a rejection (for example after the founder ticks the repo on GitHub) is a new request and runs. A deterministic per-repo event id would silently drop that retry for 24 h. The route writes an audit row, `repo.connect.requested`.
3. The backend function `repo-connect` uses concurrency 1, keyed on `project_id`.
   - **Event checks.** It refuses if `event.data.project_id` is not this backend's own `POLLING_PROJECT_ID`, so a staging event can never act on prod.
   - **Fresh GitHub check.** It re-verifies the installation as in §2.2 step 2, mints a token down-scoped to `metadata: read` for **only** this `repository_ids: [id]`, and calls `GET /repositories/{id}`. The repo must be in the installation, owned by the allowed owner, and not archived or disabled.
   - **Canonical values.** `full_name` and `default_branch` come from **this GitHub response**, never from the client or the snapshot. They still pass `assertValidRepoFullName` and `assertValidRef` before storage (§3.4).
   - **One transaction as `ops_hub_app`.** It sets `app.current_project` and, for a new product, a **server-generated** UUID as `app.current_product`. It then:
     - inserts `products` (`autonomy_default = start_level`; the slug is derived server-side, see §3.4), or locks the existing product row;
     - inserts `project_products (project_id, product_id)`, which is the environment's product registry (§2.4);
     - inserts `repo_connections` (`github_installation_id`, `github_repo_id`, `repo_full_name`, `default_branch`, `status = 'active'`);
     - inserts `audit_log` (`repo.connect`, actor = the dashboard user, payload `{product_id, github_repo_id, repo_full_name, installation_id, start_level}`).

     Either all of these commit or none do.
   - **Outcome.** It updates that request's `repo_connect_requests` row (`pending` → `connected` or `rejected` + reason code), which the dashboard polls. A rejection also writes an audit row, `repo.connect.rejected`, with the reason code.
4. **Idempotency, at three layers:**
   - the per-request Inngest event id (a double-submit of one request runs once);
   - concurrency 1 per project;
   - the database. A **unique partial index on `repo_connections (github_repo_id) WHERE status = 'active'`** means one active connection per repo across the whole database. A **unique partial index on `repo_connections (product_id) WHERE status = 'active'`** means one active repo per product, which makes the agents' single-row assumption true.

   If the repo is already active on the **same** product, the result is success and nothing changes. If it is active on another product, the result is a rejection, `already_connected`.
5. **When the App lacks access** (repo removed from the installation between list and connect, App suspended or uninstalled, wrong owner), the result is a rejection with a plain reason and the **Open GitHub settings** link. The dashboard never asks for a token, and no fallback credential exists.

### 2.4 The product registry

**New table `project_products (project_id, product_id, created_at)`**, primary key `(project_id, product_id)`. It records which environment project owns a product.
- **RLS:** select and insert to `ops_hub_app`, `with check (project_id = current_project_id())`. No update. No delete, revoked as well as having no policy, the same pattern as `repo_connections`.
- **Backfill:** one row linking the pilot product to the **staging** project. Today only staging runs the product pipeline.
- **Dashboard reads:** the Products home, the switcher, and the write routes' product check read `project_products` under the server-pinned project GUC. This replaces `DASHBOARD_VISIBLE_PRODUCT_IDS` and `DASHBOARD_PRODUCT_ID`. During migration, env stays as a fallback only when the table returns no rows.
- **Backend crons:** `fix-reconcile` and `draft-pr` read the same table, using `POLLING_PROJECT_ID`, instead of `RECONCILE_PRODUCT_IDS` and `DRAFT_PR_PRODUCT_IDS`. This lands only **after** the autonomy gate (§3.6), see §5.
- **Who sees what:** this also settles staging versus prod in a database they share. A product connected on staging is listed only by staging.

### 2.5 Schema changes (one migration pair; Security Lead review; the founder applies it)

- `repo_connections`:
  - add `github_repo_id bigint`;
  - backfill the pilot's id;
  - then `NOT NULL`;
  - add the two partial unique indexes from §2.3. Build them `CONCURRENTLY` in a separate file, per the PR #548 lesson.
- `products`:
  - add `grant insert (id, name, slug, autonomy_default) on products to ops_hub_app`;
  - add policy `products_insert` `with check (id = current_product_id() and autonomy_default in ('off','detect'))`.

  There is no update or delete policy on `products`.

- `autonomy_policies`: **revoke INSERT and UPDATE from `ops_hub_app`** and keep SELECT, because the gate (§3.6) reads it.
  - Today the S1 migration lets `ops_hub_app` write any level, including `full_auto`, and the gate reads this table _before_ `products.autonomy_default`. Without the revoke, the cap on `autonomy_default` would mean nothing.
  - Nothing in `src/`, `web/`, `scripts/` or `.github/` writes this table today. A grep on 2026-12-12 found one comment only.
  - Write access returns with the Autonomy-screen ADR (redesign step 5) and its own review. Until then, levels change only by founder-run reviewed SQL.

  Together these mean the app **can never create or raise a product above detect**, even with a bug.
- New tables: `project_products`, `github_installation_repos` and `repo_connect_requests`. Each has RLS, is scoped by `current_project_id()`, and has DELETE revoked. The one exception is `github_installation_repos`, where delete is allowed so the snapshot can be pruned.
- **No SECURITY DEFINER functions.** ADR-0011 Appendix (g) must still return no rows. The PR re-runs it.
- `repo_connections` keeps its invariant: **no token or credential column**.

## 3. Security design

### 3.1 Sign-in is structural, not just a preference

The connect and refresh routes require `requireMember()` to return an actual **member**. Under `DASHBOARD_AUTH=off`, today's rollback mode where there is no user, they answer **403 "sign-in required"**, even if the flag is on. The audit actor is the signed-in user, which is ADR-0011 PR 6's change. This choice is technical: under the shared password, the audit log can only say "dashboard", and the product registry has no person to attribute the action to. §6 Q1 asks the founder to confirm it, because it reverses the 2026-12-06 decision 4 *for this screen only*.

### 3.2 Scope is server-pinned

- The environment project id comes from server env.
- The installation id and owner come from **backend** env.
- The product for `existing` is checked against `project_products`.
- The client never supplies a tenant, project, installation or environment.
- RLS `with check` is the backstop if app code is wrong, as in ADR-0006.

### 3.3 Origin and CSRF

- Both routes accept POST only.
- They use the existing fail-closed origin check. Under `enforce`, `DASHBOARD_ALLOWED_ORIGINS` is mandatory (ADR-0011 C5).
- Sign-in cookies are SameSite=Lax and `__Host-`.
- No GET request changes state.
- Polling GETs are read-only and return only this project's rows.

### 3.4 Input validation

The class of bug this section closes is placing a value into a GitHub API URL without validating it.
- `githubRepoId`:
  - a JSON number, integer, from 1 to 2^53−1;
  - put into URLs only as a decimal string;
  - must exist in the project's snapshot.
- `productId`: a UUID matching the regex, and in the registry.
- `name`:
  - trimmed, 1–80 characters;
  - no control characters, newlines or bidi-override characters (U+202A–202E and U+2066–2069);
  - stored as data and rendered with React's escaping.
- `slug`:
  - always derived on the server from the name: lower-case, `[a-z0-9-]`, 1–40 characters, starting with a letter or digit;
  - if the slug is taken, a numeric suffix is added;
  - the client never sends it.
- `startLevel`: exactly `detect` or `off`.
- Values from GitHub (`full_name`, `default_branch`):
  - These are semi-trusted, and later they flow into API URLs and the sandbox `ref`.
  - They are checked again with a **single shared validator module**, `src/github/repoNames.ts`. That module consolidates `assertValidRepoFullName` and `assertValidRef`, so all call sites run the same checks.
  - Rules: exactly two segments, no `.`, `..` or empty segment, no `\`, the `[\w.-]` class, and no leading `-` on refs.
  - URLs are built by encoding each segment, **after** validation.
- Installation ids and repo ids in URLs are integers by type. They are never strings echoed from a request.

### 3.5 Least privilege for GitHub tokens

GitHub cannot do this per repo, so the code does. This is decided here; it is technical.
- **`mintInstallationToken` changes signature.** It requires `{ repositoryIds: number[], permissions: {...} }`. It sends them in the `access_tokens` POST body, so every token is limited to the one repo and the exact permissions that one operation needs. A call without both fails to compile and is rejected at runtime.
- **One named exception: `mintListingToken`.** The repo list (§2.2) cannot name repo ids, because the list is how it discovers them. A separate function mints a token with **`metadata: read` only** and no repo ids. It is used only by the refresh function, and the token can read repo names and settings metadata, nothing else.
- **Read paths:**
  - `repo-inspect` and refresh/connect use `contents: read` and `metadata: read`.
  - `detect-vulnerabilities` uses `security_events: read`, `contents: read` and `metadata: read`. The Dependabot alerts API needs `vulnerability_alerts: read`, and this PR confirms which permission the App already holds.
  - `fix-author` uses `contents: read`.
- **The write path:** only `draft-pr` asks for `contents: write` and `pull_requests: write`, and only after the autonomy gate (§3.6) passes.
- **Effect:** a bug or prompt-injection in a read path cannot write. A detect-level repo never receives a write-capable token. The remaining exposure is **theft of the App private key itself**, which grants every permission on every installed repo. That is the reason for §6 Q2.

### 3.6 The minimum autonomy gate (must ship before connect)

`effectiveLevel(product, changeType)` reads the `autonomy_policies` row, falling back to `products.autonomy_default`, and **fails closed to `off`** on any error. It is checked in the backend, inside the function's own transaction:

| Path | Required level |
|---|---|
| `repo-inspect`, `detect-vulnerabilities`, the repo refresh | ≥ `detect` |
| `fix-author` (authoring and sandbox dispatch) | ≥ `propose` |
| `fix-reconcile` | ≥ `propose` |
| `draft-pr` | ≥ `propose` |

- The dashboard also hides **Propose a fix** below `propose`. That is cosmetic; the backend check is what enforces it.
- **Ordering hazard:** the pilot's `autonomy_default` is `off` today. Before the gate deploys, the founder runs one reviewed SQL statement that sets the TTS pilot to `propose`. That is exactly how it behaves today, so this is not a new capability. Without that statement, the gate would switch off today's live pipeline.
- This is a deliberately small piece of S4. The full dial, the kill switch and the `gated` and `full_auto` levels stay S4 / redesign step 5, with their own ADR.

### 3.7 Audit log

Every step writes `audit_log`, scoped to the project with tenant NULL, the same as the ADR-0006 platform rows:
- `repo.list.refresh.requested` (dashboard)
- `repo.connect.requested` (dashboard)
- `repo.connect` (backend, in the **same transaction** as the insert)
- `repo.connect.rejected`

The actor is the dashboard user's id, and the payload carries ids and names only. No token, JWT, header or GitHub error body goes into the audit log; GitHub messages are reduced to a reason code. The audit log's product-scoped read path is redesign step 6. It is not needed for this ADR.

### 3.8 Rate limits and cost

- **Dashboard routes:** the ADR-0011 in-memory throttle, with new buckets:
  - refresh: 6 per 10 minutes per user;
  - connect: 10 per hour per user;
  - plus the shared per-IP caps.
- **Backend:** concurrency 1 per project; refresh is debounced (60 s).
- **Cap:** **5 active connections per environment** (`CONNECT_MAX_ACTIVE_REPOS`, backend env), checked in the connect transaction. It limits how far a mistake or a stolen session can spread, and it limits Inngest and LLM cost. Usage is about 21k of 50k Inngest executions a month (redesign §4). Raising the cap is a config change.
- **GitHub API:** the installation limit of 5,000 requests per hour is far above this load.

### 3.9 What an attacker could do

| Attacker holds | Before sign-in is enforced | After sign-in (and MFA, ADR-0011 PR 8) |
|---|---|---|
| The shared basic-auth password only | **Nothing on this screen.** It refuses to run without a member session (§3.1). The existing screens are unchanged (scan, propose for the pinned pilot). | Same: the password alone is only the outer lock. |
| Password + a stolen member session | n/a | Connect up to the cap of **repos the founder already shared with the App**, at detect or off only. The result is unwanted scans and some cost, all audited under that user. They **cannot**: add repos to the App (a GitHub login is needed); raise autonomy (no route; the `products` insert policy caps at detect, and `ops_hub_app` has no write grant on `autonomy_policies`, §2.5); get a token (the dashboard has none); disconnect or move a product (not in v1); reach repos in other accounts (owner check). |
| The App private key (backend compromise) | Write to every installed repo. This is outside this screen. Mitigation: §6 Q2 and key rotation per the runbook. | Same |
| A malicious repo name or branch on GitHub | Blocked by the shared validator before any URL is built or any row is stored. | Same |
| A bug or injection in any `ops_hub_app` code path that tries to raise a level | Blocked by the database: no INSERT/UPDATE grant on `autonomy_policies`, and the `products` insert policy only allows `off`/`detect` (§2.5). | Same |

## 4. Options considered

| Option | Summary | Verdict |
|---|---|---|
| **A. Do nothing / manual SQL (today)** | The founder runs reviewed SQL as `service_role` per repo. | **Rejected as the long-term path.** It works for one repo, but it is technical work the founder should not do, and the product-list and token-scope gaps remain. It stays the break-glass path and the way to correct mistakes in v1. |
| **B. Dashboard wizard over the existing installation, backend-executed** | §1–§3. | **Recommended.** It uses the GitHub step the founder already knows (tick a repo in the installation settings) and adds no credential to the dashboard and no public endpoint. Every write is scoped, audited and capped at detect. |
| **C. GitHub App "install" redirect with a callback (Setup URL)** | The founder clicks "Install / add repos" and GitHub redirects back with `installation_id` and `setup_action`. | **Rejected for v1; revisit for multi-account** (2026-12-06 decision 1, later phase). It needs a new public callback route. The `installation_id` in the redirect is **spoofable**, so it would have to be verified with the App JWT against the allowed account, and it needs `state` handling. It buys nothing while there is exactly one installation on our own account. |
| **D. OAuth user-to-server flow** | The founder authorizes ops-hub with their personal GitHub identity, and ops-hub lists repos they can access. | **Rejected.** It requires storing user refresh tokens, which breaks the "no credential column" invariant. It acts with the founder's own wide permissions instead of the App's narrow ones, and it adds a second identity model for the same need. |
| B-variant: dashboard holds the App key and calls GitHub directly | Simpler polling. | **Rejected.** It would give the internet-facing dashboard a key that can write to every installed repo (the same reasoning as ADR-0006 T-B4's master-key rejection). |

## 5. Rollout: small PRs in order

Every PR needs an independent **Security Lead (Fable)** review. `web/` changes deploy only by the explicit dashboard provisioning workflow. No PR is merged by its author, and nothing is dispatched without the normal authorization.

| # | PR | Required review | Gated on |
|---|---|---|---|
| 0 | This ADR | Security Lead; founder answers §6 | — |
| 1 | **Token down-scoping + shared validator**: the `mintInstallationToken` signature change, per-path permissions (§3.5), `src/github/repoNames.ts`, and all call sites migrated. No product behaviour change. | Security Lead, QA | — |
| 2 | **Minimum autonomy gate** (§3.6), plus the founder-run SQL that sets the TTS pilot to `propose`, **applied before deploy** | Security Lead, QA, Production Manager (deploy order) | PR 1 |
| 3 | **Migration pair** (§2.5), including the `autonomy_policies` write revoke, with the pilot backfill and the Appendix (g) re-check. The founder applies it. | Security Lead | — (can run alongside PR 1/2) |
| 4 | **Product registry reads**: Products home, switcher and write routes read `project_products`; `fix-reconcile` and `draft-pr` read it instead of env lists; env stays as an empty-table fallback | Security Lead, QA | PR 2 **and** PR 3. This order matters: product lists must not widen before the gate exists. |
| 5 | **Backend functions** `github-installation-repos-refresh` and `repo-connect` (§2.2–2.3), with unit tests for every rejection path and the injection cases | Security Lead, QA | PR 1, 3 |
| 6 | **Dashboard wizard + routes** behind `CONNECT_REPO_ENABLED` (default **off**, Coolify env, never a `feature_flags` row). Refuses under `DASHBOARD_AUTH=off`. | Security Lead, QA, Frontend | PR 4, 5; ADR-0011 PR 6 (user as audit actor) |
| 7 | **Enable on staging**: set the flag; QA e2e (connect a throwaway repo the founder adds to the installation; check scan works, Propose is hidden, the audit rows, the cap, the "lacks access" path) | Production Manager, QA; founder authorizes | **Staging `DASHBOARD_AUTH=enforce`** (ADR-0011 §6 step 6) |
| later | Prod enablement once prod runs the product pipeline and ADR-0011 PR 7 is live; disconnect (suspend) and rename; Option C for other accounts; the full autonomy dial (own ADR) | | |

PRs 1–3 are worth shipping even if the screen were never built. They close a real gap: read paths hold write tokens, and the autonomy setting is ignored.

## 6. Open questions for the founder (business and scope only)

**Q1 — Sign-in first for this screen?** The 2026-12-06 decision 4 accepted the shared password for now. This ADR recommends that **Connect a repo runs only for a signed-in user** (sign-in is on track: ADR-0011 PR 5 is merged). The cost is that the screen can't be used until staging enforces sign-in, which is probably days, not weeks. The benefit is that every connection is tied to a person, and the shared password alone can never add repos.
**Recommendation: yes.**

**Q2 — Physically limit write access at GitHub, too?** Today one App can write to every repo you share with it (your 2026-12-06 decision 3). PR 1 makes ops-hub's own keys read-only for watch-only repos. However, if the App's master key were ever stolen, the thief could write to every shared repo. The alternative costs about 20 minutes of clicking on GitHub, plus one small PR:
- Make `ops-hub-connector` read-only again.
- Create a second App, `ops-hub-writer`, that you install **only** on repos you deliberately raise to "propose".

Raising a repo would then always need your own GitHub click.
**Recommendation: yes, before any second repo is raised above "watch only".** This is not needed to ship Connect a repo, because new repos start at watch only.

Decided here by the Tech Lead, and not founder questions:
- the backend-only key;
- "watch only" as the default start, with "paused" as the only alternative. The redesign doc's "off" is kept as an option, but detect is the default because a connected repo with nothing running confuses the founder;
- one repo per product;
- staging-only in v1;
- the cap of 5;
- no disconnect in v1.

## 7. Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| The gate deploys before the pilot is set to `propose`, which switches off today's fix pipeline | Medium | Medium (the pilot pipeline stops; no data loss) | PR 2's checklist puts the founder SQL first. The gate's fail-closed default is visible in the logs. Rollback is the SQL, not a code revert. |
| The product lists widen before the gate exists, so a new repo would be eligible for draft PRs | Low (ordering enforced) | High | §5: PR 4 depends on PR 2. `draft-pr` also checks the level itself. |
| A URL-injection regression from GitHub-sourced names | Low | High (token sent to the wrong endpoint) | One shared validator; tests with `..`, `.`, `%2e`, `\`, leading `-`, unicode; Security Lead review per PR |
| A wrong repo connected by mistake | Medium | Low (detect only; read-only token) | Confirm step; the cap; correction by reviewed SQL (suspend) in v1; disconnect later |
| The snapshot is stale (a repo was removed on GitHub after the list was fetched) | Medium | Low | Connect re-checks GitHub live, and the rejection message says to refresh |
| App key theft | Low | High (write to all shared repos) | Backend-only key; never in the dashboard; §6 Q2 two-App split; rotation |
| The installation is suspended or uninstalled | Low | Medium (all scans fail) | The list shows the "access switched off" state with a GitHub link. The agents' failure is visible on the product card. |
| Prod and staging share a DB, so a product leaks across environments | Low | Medium | The `project_products` registry, and the backend refuses events for another project. v1 is enabled on staging only. |
| Inngest or LLM cost grows with repos | Medium | Low–Medium | Cap of 5; the cost per product view (redesign step 4); the Inngest usage review threshold of ~35k/month |
| A slow sign-in rollout delays the screen | Medium | Low | PRs 1–6 merge behind the flag meanwhile; manual SQL (Option A) stays available |
| App code writes an `autonomy_policies` row above detect, overriding the capped `autonomy_default` | Low (after PR 3) | High | PR 3 revokes INSERT/UPDATE from `ops_hub_app` (§2.5); the Appendix-style post-apply check asserts the grant is gone |
| A connect is retried after a rejection and silently dropped | Low (per-request event id) | Low | §2.3: event id = request row id, not a per-repo id |
| The Dependabot alerts permission name differs from the assumption in §3.5 | Medium | Low (a scan fails closed with a clear error) | PR 1 confirms it against GitHub docs and a staging run before merge |

## What we did not do, and why

- **SECURITY DEFINER `list_products` and `connect_repo` functions** (the 2026-12-06 design). Rejected: ADR-0011 Appendix (g) requires none in `public`, because EXECUTE flows to `PUBLIC`. Under RLS, a server-generated id plus the `with check` insert policy gives the same atomicity.
- **A free-text "owner/repo" field.** Rejected: it is the injection surface itself, and it lets the client name a repo the App can't see.
- **Accepting `installation_id` from the browser or a redirect.** Rejected: it is spoofable, and backend config is the only source.
- **Letting the screen set *propose* or above.** Rejected: that belongs to the Autonomy screen's own ADR and review. The database blocks it anyway once PR 3 lands: the `products` insert policy caps at detect, and `ops_hub_app` loses its write grant on `autonomy_policies`.
- **An environment column on `products`.** Rejected in favour of `project_products`. That table reuses the existing project GUC and RLS axis and allows a product per environment later without changing every agent query.
- **Storing installation tokens or a refresh cache.** Rejected: the standing invariant is "minted per operation, never persisted".
