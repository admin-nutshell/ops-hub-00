# ADR-0013 — Dashboard: Connect a repo

- **Status:** Proposed, open questions resolved, awaiting build start.
  - Security Lead (Fable) review: **approve with conditions** (2026-12-12). Conditions R1–R8 and the extra threat-model rows are applied below, marked "(R1)"… "(R8)". No build PR starts before they are in.
  - The founder answered both §6 questions on 2026-12-13: both **yes, as recommended**. See §6 "Resolved questions". This ADR defines no separate rule for moving to Accepted, so the founder's answers alone do not change the status to Accepted.
- **Date:** 2026-12-12 (founder decisions recorded 2026-12-13)
- **Author:** Tech Lead
- **Deciders:**
  - Founder: §6 questions (answered 2026-12-13); the founder decisions of 2026-12-06 recorded in §0.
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
3. **The keys ops-hub uses must become read-only for watch-only repos.** Since July the GitHub App can also write code, and GitHub applies that to every repo the App is installed on. The App's master key also sits in two places (the ops-hub server and GitHub's build system). That is why it will be split into a read-only App and a separate writing App before any repo other than TTS is connected at all, even as "watch only" (§6 Q2, decided 2026-12-13; PR 1b in §5).
4. **The dashboard must learn to list more than one product.**

**The plan:** 7 small PRs, plus PR 1b (the reader/writer App split) and PR 6b, each reviewed by the Security Lead. Most of them are safety work that is worth doing anyway. The screen is switched on for staging only after sign-in is enforced there.

**What we needed from you:** two answers (§6). You gave both on 2026-12-13: the screen requires personal sign-in, and the GitHub App is split into a reader and a writer before any repo other than TTS is connected at all, even as "watch only".

---

## 0. Context (verified against `main` @ 3b4afad, 2026-12-12)

**How a repo is connected today.** It is done by hand. The founder ran `docs/integrations/s1-seed-pilot-product.sql` in the Supabase SQL Editor as `service_role`. It inserts one `products` row (TTS) and one `repo_connections` row (installation `147237377`, `admin-nutshell/web-app-tns-06`, branch `main`). The runtime role `ops_hub_app` has **no insert policy on `products`**, so the app cannot create a product today.

**The GitHub App (`ops-hub-connector`).**
- It is private and installable only on `admin-nutshell`, on selected repos only (today one repo). Webhooks are off and there is no callback URL.
- It started read-only. **FQ-79 Item 2 (founder-confirmed 2026-07-19) raised it to `contents: write` and `pull_requests: write`** so that `draft-pr.ts` can open draft PRs.
- GitHub App permissions apply to **every** repo in an installation. There is no per-repo permission level.
- The founder accepted that on 2026-12-06 (decision 3 below).

**Tokens.** `mintInstallationToken(installationId)` mints a token with the installation's **full** permissions. It does not narrow them to one repo or to read-only. So `repo-inspect`, `detect-vulnerabilities` and `fix-author` hold write-capable tokens today, even though they only read.

**Where the App private key lives, and every place a token is minted (R1).** The key exists in **two** places:
- the backend's Coolify env (`GITHUB_APP_PRIVATE_KEY`);
- the GitHub Actions secret **`CONNECTOR_APP_PRIVATE_KEY_B64`** in `ops-hub-00`.

There are **five** mint sites:

| # | Site | Today |
|---|---|---|
| 1 | `src/inngest/repo-inspect.ts:212` | full permissions, all repos in the installation |
| 2 | `src/inngest/detect-vulnerabilities.ts:276` | same |
| 3 | `src/inngest/fix-author.ts:728` | same |
| 4 | `src/inngest/draft-pr.ts:670` | same (the one site that needs write) |
| 5 | `.github/workflows/s3-fix-sandbox.yml`, job `checkout`, step "Mint a short-lived installation token" | `actions/create-github-app-token` with `owner` + `repositories` but **no `permission-*` inputs**, so the token is write-capable even though the step only clones. The step's comment "contents:read only — the App's own current scope" has been stale since FQ-79. |

**The sandbox workflow is a separate read path that the backend gate does not cover (R1).**
- It takes `repo_full_name` as a `workflow_dispatch` input, checks only its shape (not the owner), clones that repo with the App token, and uploads the clone as the `repo-checkout` artifact.
- So anyone with Actions write on `ops-hub-00` can obtain the source of **any repo in the installation**. That includes `GITHUB_STATUS_DISPATCH_TOKEN`, which the backend already holds (FQ-79 Item 1).
- **Every repo ticked into the installation widens this path.** The autonomy gate (§3.6) runs in the backend and cannot see it.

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
- The dashboard does hold **`INNGEST_EVENT_KEY`**, so anyone with that key can send any `ops-hub/*` event with any payload (R3).
- The backend holds `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`.
- GitHub Actions holds `CONNECTOR_APP_PRIVATE_KEY_B64` (R1, above).

**Database role (R2, R5).**
- The dashboard connects as `ops_hub_app` (`web/lib/queries.ts`, `createLazyPool("OPS_HUB_APP_LOGIN_URL")`), the same role as the backend.
- Staging and prod share that role (ADR-0005).
- `ops_hub_app` has `select, insert, update` on `repo_connections` (S1 RLS migration). The only check is `product_id = current_product_id()`.
- Product and project scope are **session variables the caller sets itself** (`set_config('app.current_product', …)`). RLS stops *app-logic* mistakes. It does not stop someone who can run arbitrary SQL as `ops_hub_app`, because that person can set any scope.
- Nothing in `src/`, `web/`, `scripts/` or `.github/` updates `repo_connections` today (grep, 2026-12-12).

**Environments.** Staging and prod are rows in one database (ADR-0005). `products` has no environment column. A product row is visible to whichever environment knows its id.

**Constraints from ADR-0011.**
- `public` must contain **no SECURITY DEFINER function**, because EXECUTE flows through `PUBLIC` (Appendix (g)).
- Writes go through `requireMember()` and the origin check.
- Under `DASHBOARD_AUTH=off` there is no user.

**Founder decisions of 2026-12-06 (first durable record).** These were taken in conversation and recorded only in agent memory until now.
1. **Scope:** repos in the founder's own `admin-nutshell` account only. Other accounts are a later phase.
2. **Starting level:** new connections start read-only (watch-only).
3. **Accepted:** every connected repo gets all of the App's permissions. This is GitHub's model, as described above. *(Narrowed on 2026-12-13 by §6 Q2: the App is split into a reader and a writer, PR 1b.)*
4. **Accepted:** the shared basic-auth password is OK for now. Per-person sign-in was not required first. *(Overridden for the Connect a repo screen only on 2026-12-13 by §6 Q1.)*
5. **Review:** an independent Security Lead (Fable) audits all of this security work, with no model substitution.

Decision 4 predates the redesign doc's recommendation that sign-in go live before any new write screen. For this screen, the founder settled it on 2026-12-13 (§6 Q1: sign-in required).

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
   - Below the list: *"Don't see your repo? ops-hub can only see repos you've given it on GitHub. **Open GitHub settings** → tick the repo → come back and press Refresh."* The button opens the App's installation settings page on github.com in a new tab. The server builds that URL from config only: the fixed `https://github.com` base, the validated owner and the installation id as an integer (R8).
   - If the App has been uninstalled or suspended, the whole list is replaced by: *"ops-hub's GitHub access is switched off. Open GitHub settings to turn it back on."*
   - The screen never shows a token, key or password field.
2. **Choose the product.**
   - **New product (default):** a name field, pre-filled from the repo name.
   - **Existing product:** only products in this environment that have **no active repo** and are set to watch-only or paused are offered. A product watches one repo in v1. An existing product keeps its own level, which is shown here and not changed.
3. **Choose the starting level** (new products only).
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
   - **It treats the event as an untrusted trigger (R3).** It uses no value from the event except to compare it. `event.data.project_id` must equal this backend's own project id, and that id is resolved with **no fallback**: if `POLLING_PROJECT_ID` is unset, the function throws. It must not reuse `freescout-poller.ts`'s pattern, which falls back to a placeholder UUID.
   - It uses concurrency 1 per project, plus a debounce.
   - It reads the **allowed installation id from backend env** (`GITHUB_CONNECT_INSTALLATION_ID`) and the **allowed owner** (`GITHUB_CONNECT_OWNER=admin-nutshell`). Neither ever comes from the client.
   - It first checks the installation with the App JWT: `GET /app/installations/{id}`, where `account.login` must equal the allowed owner and the installation must not be suspended.
   - It then mints a token **down-scoped to `metadata: read`** and calls `GET /installation/repositories`. It pages with `per_page=100` and stops at a cap of 500 repos.
   - It drops any repo whose `owner.login` is not the allowed owner.
3. It upserts the result into a new snapshot table, `github_installation_repos`. Each row holds:
   - `project_id`, `installation_id`, `github_repo_id` (GitHub's numeric id, which survives renames), `full_name`, `default_branch`, `private`, `archived`, `pushed_at`, `fetched_at`.
   - This is only non-secret metadata about repos the founder chose to share with the App.
   - Rows not returned by GitHub are deleted, so the snapshot always equals GitHub's current answer.
   - Each row's `full_name` and `default_branch` pass the shared validator (§3.4) before they are stored. A row that fails is dropped and logged.
   - RLS: `project_id = current_project_id()`.
4. The dashboard reads the snapshot under the project GUC.
   - The "Already connected" badges cannot come from one query, because `repo_connections` is product-scoped under RLS (R7). The server loops over this environment's products from `project_products`, setting each product's scope in turn, and collects their active `github_repo_id`s. With a cap of 5 products this is at most 5 small queries.

### 2.3 Connecting

1. The client sends **only**:
   ```
   { submissionKey: <uuid>,
     githubRepoId: <positive integer>,
     product: { kind: "new", name: <string>, startLevel: "detect" | "off" }
            | { kind: "existing", productId: <uuid> } }
   ```
   It never sends a repo name, URL, owner, installation id, branch or environment.
   - `startLevel` applies **only to a new product**. An existing product keeps its own level, because the app has no update grant on `products` or `autonomy_policies` (§2.5). The screen shows that level and does not offer a choice.
   - `submissionKey` is an idempotency key (see step 2). The wizard generates it in the browser when it shows the confirm step. It reuses the key for any resend of that one submission (a double-click, a network retry), and generates a fresh key whenever the founder presses **Connect** again after seeing a result.
2. `POST /api/connect-repo` runs, in order:
   - A new, stricter helper, `requireSignedInMember()`, which must return a real member. `off` is refused, see §3.1.
   - The origin check.
   - The flag check (`CONNECT_REPO_ENABLED`).
   - The throttle.
   - Input validation (§3.4).
   - `githubRepoId` must exist in this project's snapshot.
   - If `existing`, `productId` must be one of this environment's products, read server-side, and must have no active connection. That is checked per product, as in §2.2 step 4.
   - If `existing`, the product's **effective level must be `off` or `detect` for every change type** (see step 3). Otherwise the route refuses, with: *"This product is set above watch-only. Lower it first."*

   It then inserts a `repo_connect_requests` row with status `pending`, holding **all** the request's values: `submission_key`, `github_repo_id`, the product choice, the name, `start_level`, `requested_by` and `created_at`. It dispatches `ops-hub/repo.connect.requested` with only `{request_id, project_id}`.

   **Idempotency of submissions.**
   - `repo_connect_requests` has `unique (project_id, submission_key)`. The insert is `ON CONFLICT (project_id, submission_key) DO NOTHING`.
   - When the key already exists, the route returns the existing row and does **not** dispatch again. So two POSTs of one submission make one row and one event.
   - **The event id is the row's id.** A genuinely new submission after a rejection (for example after the founder ticks the repo on GitHub) has a new key, so it gets a new row and a new event, and it runs. A deterministic per-repo event id would silently drop that retry for 24 h.
   - The key is validated as a UUID. A reused key can only ever return that member's own earlier row in this project.

   If the dispatch call fails, the route marks the row `rejected` (`dispatch_failed`) at once. The route writes an audit row, `repo.connect.requested`.
3. The backend function `repo-connect` uses concurrency 1, keyed on `project_id`.
   - **The event is an untrusted pointer (R3).** Anyone with `INNGEST_EVENT_KEY` can send this event with any payload, and the dashboard holds that key. So:
     - `event.data.project_id` must equal this backend's own project id, resolved with **no fallback** (unset means throw; never `freescout-poller.ts`'s placeholder default). A staging event can never act on prod.
     - It loads the `repo_connect_requests` row by `request_id` **under that project scope** and requires `status = 'pending'`. A missing row, another project's row or a non-pending row ends the run with no effect.
     - **Every value** (repo id, product choice, name, level, requester) is taken from that row, never from the event.
     - The backend **re-runs the validators** itself: name, level ∈ {`off`,`detect`}, and product id in `project_products` for this project. It does not trust that the dashboard ran them.
   - **Expiry.** A `pending` row older than 15 minutes is treated as expired. The dashboard shows it as failed, and a sweep in the refresh function marks it `rejected` (`expired`). So the screen cannot hang (R4).
   - **Fresh GitHub check.** It re-verifies the installation as in §2.2 step 2, mints a token down-scoped to `metadata: read` for **only** this `repository_ids: [id]`, and calls `GET /repositories/{id}`. The repo must be in the installation, owned by the allowed owner, and not archived or disabled.
   - **Canonical values.** `full_name` and `default_branch` come from **this GitHub response**, never from the client or the snapshot. They still pass `assertValidRepoFullName` and `assertValidRef` before storage (§3.4).
   - **One transaction as `ops_hub_app`.** It first sets `app.current_project` and takes `pg_advisory_xact_lock` on a key derived from the project id. That lock serializes every connect in this environment: the cap check, the existing-product checks and the inserts below.

     It then sets `app.current_product`:
     - **New product:** a **server-generated** UUID.
     - **Existing product:** the request row's `product_id`, after confirming it is in this project's `project_products` (read under the project scope).

     Every products and `repo_connections` policy is `product_id = current_product_id()`, so without this step the existing product's row is invisible and the connection insert fails its `with check`.

     **New product:**
     - inserts `products` (`autonomy_default = start_level`; the slug is derived server-side, see §3.4);
     - inserts `project_products (project_id, product_id)`, the environment's product registry (§2.4). This happens **only** for a new product, where the row cannot already exist.

     **Existing product:**
     - **does not insert into `project_products`.** The row already exists, and inserting it again would hit the primary key and roll back the whole connection.
     - re-reads the product under its scope: the row must exist.
     - **re-checks the effective level.** Both `products.autonomy_default` and **every** `autonomy_policies` row for the product must be `off` or `detect`. If any is higher (for example a suspended pilot that is still at `propose`), the result is a rejection, `level_above_detect`. A repo is never connected to a product whose effective level is above detect, so the "watch only" promise holds.
     - re-checks that the product has no active connection.
     - There is **no `SELECT … FOR UPDATE` on `products`**: that needs UPDATE privilege, which `ops_hub_app` no longer has after §2.5. The advisory lock plus the partial unique index "one active repo per product" do that job.

     **Both paths:**
     - inserts `repo_connections` (`github_installation_id`, `github_repo_id`, `repo_full_name`, `default_branch`, `status = 'active'`);
     - inserts `audit_log` (`repo.connect`, `project_id` set, actor = the row's `requested_by`, payload `{request_id, product_id, github_repo_id, repo_full_name, installation_id, start_level}`);
     - **updates the request row to `connected` with `product_id`, in the same transaction**, using `WHERE id = $1 AND status = 'pending'`, and **checks `rowCount = 1`** (R4, the PR #563 lesson). If the count is 0, another run already finished this request, and the transaction rolls back.

     Either all of these commit or none do. The outcome is written in the same transaction as the connection.
     - A crash **after** the commit leaves the row `connected`, never `pending`. An Inngest retry finds it `connected` and stops; it never reaches the unique index, so it cannot report a false `already_connected`.
     - A crash **before** the commit leaves nothing connected, and the retry runs cleanly.
   - **Outcome.** A rejection sets the row to `rejected` + reason code, also gated on `status = 'pending'`, and writes an audit row, `repo.connect.rejected`. The dashboard polls the row.
4. **Idempotency, at five layers:**
   - the submission key: two POSTs of one submission make one request row and one event;
   - the per-request Inngest event id (a re-sent event for one request runs once);
   - the request row's `pending` → `connected` transition inside the connect transaction (a retry of one request is a no-op);
   - concurrency 1 per project;
   - the database. A **unique partial index on `repo_connections (github_repo_id) WHERE status = 'active'`** means one active connection per repo across the whole database. A **unique partial index on `repo_connections (product_id) WHERE status = 'active'`** means one active repo per product, which makes the agents' single-row assumption true.

   If the repo is already active on the **same** product, the result is success and nothing changes. If it is active on another product, the result is a rejection, `already_connected`.

   The `github_repo_id` index is **global**: it spans staging and prod in the shared database. A repo can therefore be connected in only one environment at a time. That is acceptable in v1 because only staging runs the product pipeline, and it is written down here so it is not a surprise later (R5).
5. **When the App lacks access** (repo removed from the installation between list and connect, App suspended or uninstalled, wrong owner), the result is a rejection with a plain reason and the **Open GitHub settings** link. The dashboard never asks for a token, and no fallback credential exists.

### 2.4 The product registry

**New table `project_products (project_id, product_id, created_at)`**, primary key `(project_id, product_id)`. It records which environment project owns a product.
- **Keys (R5):**
  - `project_id` references `projects(id)` and `product_id` references `products(id)`.
  - **`unique (product_id)`**: a product belongs to exactly one environment in v1. Once the pilot is backfilled to staging, prod cannot register the pilot, and neither environment can register a product the other already owns.
- **RLS:** select and insert to `ops_hub_app`. No update. No delete, revoked as well as having no policy, the same pattern as `repo_connections`.
- **The insert policy also enforces ownership in the database.** What `unique (product_id)` and the foreign keys prove on their own:
  - the FK proves only that the product **exists**, not who owns it;
  - `unique (product_id)` stops a product being registered **twice**.

  Neither stops buggy code in one environment from registering a product UUID that has *no* registry row yet, for example one created later by `service_role` SQL.

  So the insert policy is:

  ```sql
  create policy project_products_insert on project_products
    for insert to ops_hub_app
    with check (
      project_id = current_project_id()
      and product_id = current_product_id()
      and exists (select 1 from products p
                  where p.id = product_id and p.created_at = now())
    );
  ```

  - `now()` is the **transaction start time**. `products.created_at` defaults to `now()`, and `ops_hub_app`'s column-level insert grant (§2.5) does **not** include `created_at`, so the app cannot set it.
  - Together this means a registry row can only be inserted **in the same transaction that created the product**. The app can register only a product it just made, never an existing product of either environment.
  - The `exists` subquery runs under `products_select`'s RLS, which the same `current_product_id()` already satisfies.
  - **Residual, stated honestly:** someone with SQL as `ops_hub_app` can still create a *new* product and register it to either project, because project scope is self-set (see "What this table is" below). They cannot claim an existing product. Products created by `service_role` (the pilot backfill, break-glass SQL) are registered by that same reviewed SQL.
- **Backfill:** one row linking the pilot product to the **staging** project. Today only staging runs the product pipeline.
- **Dashboard reads:** the Products home, the switcher, and the write routes' product check read `project_products` under the server-pinned project GUC. This replaces `DASHBOARD_VISIBLE_PRODUCT_IDS` and `DASHBOARD_PRODUCT_ID`.
- **Backend crons:** `fix-reconcile` and `draft-pr` read the same table, using the backend's own project id (no fallback), instead of `RECONCILE_PRODUCT_IDS` and `DRAFT_PR_PRODUCT_IDS`. This lands only **after** the autonomy gate (§3.6), see §5.
- **The env fallback during migration (R6d).**
  - PR 4 keeps env as a fallback, but only when the read **succeeded and returned zero rows**. A database error, a missing scope or an RLS failure is an **error**: the page shows it, and the cron throws and retries. It never silently falls back.
  - Even so, "zero rows" cannot tell an empty registry from a wrong scope. The hardcoded pilot-id defaults (`fix-reconcile.ts:109`, `draft-pr.ts:126`, `web/lib/project.ts:32`) would resurface on prod, where the registry is empty.
  - So the **fallback and those three defaults are removed before PR 7**. After that, an empty registry means "no products".
- **What this table is, and is not (R5).**
  - Project scope is a session variable the caller sets itself, and both environments use the same database role. So `project_products` is **routing**: it decides which environment lists and processes a product.
  - It is **not a security boundary** between staging and prod. Anyone who can run SQL as `ops_hub_app` can set either project's scope.
  - The real separation is per-environment config (`POLLING_PROJECT_ID`, the dashboard's project id) plus the backend refusing events for another project (§2.3).

### 2.5 Schema changes (one migration pair; Security Lead review; the founder applies it)

**Why every grant below is explicit (R7).** `20260618120100_enable_rls_policies.sql` lines 36–38 set **default privileges** that give `ops_hub_app` `select, insert, update, delete` on every new table in `public`. A column-level grant means nothing while a table-level grant of the same kind exists. So every table below starts with an explicit revoke, then grants exactly what is needed.

- `repo_connections`:
  - add `github_repo_id bigint`;
  - backfill the pilot's id;
  - then `NOT NULL`;
  - add the two partial unique indexes from §2.3. Build them `CONCURRENTLY` in a separate file, per the PR #548 lesson.
  - **(R2)** `revoke update on repo_connections from ops_hub_app`, then `grant update (status) on repo_connections to ops_hub_app`. Only `status` can change after a row is created, which is how a connection is suspended. Nothing in the code updates any column today (grep, 2026-12-12), so nothing breaks. The repo, installation and branch of an existing connection can no longer be repointed by an `UPDATE`.
- `products`:
  - `revoke insert, update, delete on products from ops_hub_app` (SELECT stays);
  - then `grant insert (id, name, slug, autonomy_default) on products to ops_hub_app`;
  - add policy `products_insert` **`to ops_hub_app` only**, `with check (id = current_product_id() and autonomy_default in ('off','detect'))`.
  - `products_select` already names `ops_hub_app` only, because ADR-0011 PR 2 removed `authenticated` from it (`20261207120100`, line 118). The reviewer's note that it still names `authenticated` is out of date; no change is needed there.

  There is no update or delete policy on `products`.

- `autonomy_policies`: **revoke INSERT and UPDATE from `ops_hub_app`, and DROP the `autonomy_policies_insert` and `autonomy_policies_update` policies** (R7). SELECT stays, because the gate (§3.6) reads it.
  - Today the S1 migration lets `ops_hub_app` write any level, including `full_auto`, and the gate reads this table _before_ `products.autonomy_default`. Without the revoke, the cap on `autonomy_default` would mean nothing.
  - Nothing in `src/`, `web/`, `scripts/` or `.github/` writes this table today. A grep on 2026-12-12 found one comment only.
  - Write access returns with the Autonomy-screen ADR (redesign step 5) and its own review. Until then, levels change only by founder-run reviewed SQL.

  Together these mean the app **can never create or raise a product above detect**, even with a bug.
- New tables: `project_products`, `github_installation_repos` and `repo_connect_requests`.
  - Each has RLS and is scoped by `current_project_id()`.
  - Each starts with `revoke all … from ops_hub_app, anon, authenticated`, then grants exactly:
    - `project_products`: select, insert.
    - `github_installation_repos`: select, insert, update, delete (the snapshot is pruned).
    - `repo_connect_requests`: select, insert, and `update (status, reason, product_id, updated_at)`. It has `unique (project_id, submission_key)` (§2.3).
- **Post-apply checks**, using `has_table_privilege` and `has_column_privilege` as `ops_hub_app`. They must show:
  - no table-level INSERT/UPDATE/DELETE on `products`, and column INSERT on exactly the four columns;
  - no INSERT/UPDATE on `autonomy_policies`, and its two write policies are gone;
  - on `repo_connections`, UPDATE on `status` only, and no DELETE;
  - nothing for `anon` or `authenticated` on the three new tables.
- **No SECURITY DEFINER functions.** ADR-0011 Appendix (g) must still return no rows. The PR re-runs it.
- `repo_connections` keeps its invariant: **no token or credential column**.

## 3. Security design

### 3.1 Sign-in is structural, not just a preference

The connect and refresh routes require `requireMember()` to return an actual **member**. Under `DASHBOARD_AUTH=off`, today's rollback mode where there is no user, they answer **403 "sign-in required"**, even if the flag is on.

They must **not** reuse today's `assertMember()` in `web/lib/writeQueries.ts` (lines 95–108). That helper lets `kind: "off"` through, so that the existing settings writes keep working under `off`. The new routes use a stricter helper, `requireSignedInMember()`, that accepts only `kind: "member"` and returns its `userId`. `requireMember()` already returns a distinct `kind: "off"`, so the new helper needs no change to the auth core. A unit test pins that `off`, `unauthenticated`, `forbidden` and `unavailable` are all refused. The audit actor is the signed-in user, which is ADR-0011 PR 6's change. This choice is technical: under the shared password, the audit log can only say "dashboard", and the product registry has no person to attribute the action to. Because it reverses the 2026-12-06 decision 4 *for this screen only*, §6 Q1 asked the founder to confirm it; the founder confirmed it on 2026-12-13.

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
  - Rules for `full_name`: exactly two segments, no `.`, `..` or empty segment, no `\`, the `[\w.-]` class.
  - Rules for refs (branch names): **may contain `/`** (for example `release/1.2`), so "exactly two segments" does not apply to them (R8). Refs use the existing `assertValidRef` class `[A-Za-z0-9_./-]`, no leading `-`, and additionally no `..`, no empty segment and no leading or trailing `/`. Refs are always sent percent-encoded as one URL component, never spliced in as path segments.
  - URLs are built by encoding each segment, **after** validation.
- **Ids at the database boundary (R7).** `node-postgres` returns `bigint` columns as **strings**, so "integers by type" is false once a value comes back from the database. Every `github_installation_id` and `github_repo_id` read from a row goes through a strict parse: `^[1-9][0-9]{0,15}$`, then `Number`, then a check that it is a safe integer. Anything else throws. Ids from a request are never echoed into a URL.
- **No GitHub-supplied URL is stored or rendered (R8).** The API base `https://api.github.com` stays a compile-time constant. Fields such as `html_url` and `url` from GitHub responses are ignored.

### 3.5 Least privilege for GitHub tokens

GitHub cannot do this per repo, so the code does. This is decided here; it is technical.
- **`mintInstallationToken` changes signature.** It requires `{ repositoryIds: number[], permissions: {...} }`. It sends them in the `access_tokens` POST body, so every token is limited to the one repo and the exact permissions that one operation needs. A call without both fails to compile and is rejected at runtime.
- **One named exception: `mintListingToken`.** The repo list (§2.2) cannot name repo ids, because the list is how it discovers them. A separate function mints a token with **`metadata: read` only** and no repo ids. It is used only by the refresh function, and the token can read repo names and settings metadata, nothing else.
- **Read paths:**
  - `repo-inspect` and refresh/connect use `contents: read` and `metadata: read`.
  - `detect-vulnerabilities` uses `security_events: read`, `contents: read` and `metadata: read`, plus whatever the Dependabot alerts API needs (`vulnerability_alerts: read`).
    - The App setup doc lists only Contents, Pull requests, Checks, Commit statuses and Security events. Yet S2 read real Dependabot alerts live, so either the App holds more than the doc says, or the API accepts a permission listed there. That is unverified.
    - **Asking for a permission the App does not hold makes the token mint fail, and that would break all detection (R6b).** So PR 1 cannot assume either way. See §5 PR 1 for the required probe.
  - `fix-author` uses `contents: read`.
- **The write path:** only `draft-pr` asks for `contents: write` and `pull_requests: write`, and only after the autonomy gate (§3.6) passes.
- **The fifth mint site, the sandbox workflow (R1).** PR 1 adds `permission-contents: read` to the `actions/create-github-app-token` step in `.github/workflows/s3-fix-sandbox.yml` and corrects its stale comment.
  - It also adds an owner check: `repo_full_name`'s owner must equal the allowed owner.
  - This makes the clone token read-only. It does **not** stop someone with Actions write on `ops-hub-00` from cloning any installed repo, because the workflow is dispatchable with any `repo_full_name`. That residual is listed in §3.9.
- **Pin repo identity in every agent (R8).**
  - After PR 1, every agent mints with `repositoryIds: [row.github_repo_id]`, never only by name.
  - After any name-based call, the agent asserts that the repo id in GitHub's response equals the stored `github_repo_id`. Name-based routes follow rename redirects, and an old name can later be taken by a different repo.
  - **On rename:** the stored `repo_full_name` goes stale. The id-scoped token still works, and the id check passes. The agent uses the current name from GitHub's response for that run, and the refresh function updates the snapshot. A stored-name update on `repo_connections` is not possible after R2's column grant; it is done by reviewed SQL, or is a later PR with its own review.
  - **On transfer out of the account or removal from the installation:** minting for that id fails, or the owner check fails. The agent **fails closed**, the run errors, and the product card shows the connection as broken. Nothing falls back to a name lookup.
- **Effect, stated precisely.**
  - A bug or prompt-injection in a read path cannot write.
  - **"A detect-level repo never receives a write-capable token" holds against app-logic bugs only (R2).** Someone who can write to the database as `ops_hub_app` can still repoint the propose-level pilot at another installed repo:
    - R2's column grant blocks the direct `UPDATE`.
    - It does not block the two-step route: set the pilot's row to `suspended` (allowed) and insert a new `active` row for the same product pointing at another installed repo (allowed by the insert policy).
    - `draft-pr` would then mint a write token for that repo.
  - The write-capable App key also sits in two places: the backend and Actions (R1).
  - **Only the reader/writer App split (§6 Q2, decided 2026-12-13; PR 1b in §5) closes these physically.** With the split, the write App is installed only on repos the founder deliberately raises, so a repointed row or a stolen reader key cannot reach any other repo.
  - **After a Q2 split:** the Actions secret holds the **reader** App key only, since the sandbox only clones. The **writer** key lives only in the backend's Coolify env, where `draft-pr` runs.

### 3.6 The minimum autonomy gate (must ship before connect)

`effectiveLevel(product, changeType)` reads the `autonomy_policies` row, falling back to `products.autonomy_default`. It is checked in the backend, inside the function's own transaction.

**How it fails (R6e).** "Fail closed" means *never act*. It does not mean *silently skip*:
- A row that says `off`, or no product row at all, means skip, with a log line.
- A **database error** (connection, timeout, RLS or scope failure) makes the function **throw**, so Inngest retries it. In an event-triggered function, a silent skip would lose the founder's click without a trace.
- Cron sweeps also throw for that product, keep going with the others, and count it as errored. This is the per-candidate pattern from PR #563.

| Path | Required level |
|---|---|
| `repo-inspect`, `detect-vulnerabilities` | ≥ `detect` |
| the repo-list refresh (§2.2) | **no autonomy gate** (see below) |
| `repo-connect` | not an autonomy-gated action. It only creates products at `off`/`detect`, and refuses existing products above detect (§2.3). |
| `fix-author` (authoring and sandbox dispatch) | ≥ `propose` |
| `fix-reconcile` | **not gated by level** (R6c, see below) |
| `draft-pr` | ≥ `propose` |

**Why the repo-list refresh is not gated.**
- The refresh event carries only a project id; there is no product, so there is no product level to check.
- It reads repo metadata only, with a `metadata: read` token, and writes only the project's snapshot table.
- Its controls are the signed-in member check, the `CONNECT_REPO_ENABLED` flag, the throttle, concurrency 1 and the debounce.
- A future global kill switch (S4 / redesign step 5) will stop it along with everything else.

**Why `fix-reconcile` is not gated (R6c).**
- If reconcile were gated at `propose`, lowering a product would strand its in-flight attempts at `running`. Fix-author's in-flight guard would then block that finding forever.
- Reconcile never touches the product repo. It reads only `ops-hub-00`'s own sandbox runs and artifacts, with `GITHUB_STATUS_DISPATCH_TOKEN`, and updates our own `fix_attempts` rows.
- So it always runs, at every level including `off`, and attempts always resolve to `completed` or `failed`. The write step that follows, `draft-pr`, is gated.
- This differs slightly from the Security Lead's suggestion of "≥ detect". At `off` that would strand attempts in the same way, and gating a step that touches no product repo buys nothing.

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

**Every ADR-0013 audit row carries `project_id`.** Existing S3 audit rows carry neither a project id nor a tenant id, so the app cannot see them under RLS. This ADR's rows must not repeat that.

**How far the audit actor can be trusted.** `audit_log_insert` is `with check (true)`, so any `ops_hub_app` session can write any row. The backend's `repo.connect` actor is copied from the request row's `requested_by`, so it is only as trustworthy as that row, which the dashboard writes. The audit log records what our code did. It is not tamper-proof evidence against someone who already holds the database role.

### 3.8 Rate limits and cost

- **Dashboard routes:** the ADR-0011 in-memory throttle, with new buckets:
  - refresh: 6 per 10 minutes per user;
  - connect: 10 per hour per user;
  - plus the shared per-IP caps.
- **Backend:** concurrency 1 per project; refresh is debounced (60 s).
- **Cap:** **5 products per environment** (`CONNECT_MAX_PRODUCTS`, backend env), checked in the connect transaction.
  - `repo_connections` is product-scoped under RLS, so there is no cross-product count (R7). The cap counts this project's rows in `project_products`, which is scoped by project.
  - Since a product has at most one active repo, this also caps active connections at 5.
  - The check takes a transaction-level advisory lock keyed on the project, so two connects cannot both pass at 4. It limits how far a mistake or a stolen session can spread, and it limits Inngest and LLM cost. Usage is about 21k of 50k Inngest executions a month (redesign §4). Raising the cap is a config change.
- **GitHub API:** the installation limit of 5,000 requests per hour is far above this load.
- **Note:** the in-memory throttle resets when the dashboard restarts. This is accepted for a single replica; the cap and the backend concurrency limits do not reset.

### 3.9 What an attacker could do

| Attacker holds | Before sign-in is enforced | After sign-in (and MFA, ADR-0011 PR 8) |
|---|---|---|
| The shared basic-auth password only | **Nothing on this screen.** It refuses to run without a member session (§3.1). The existing screens are unchanged (scan, propose for the pinned pilot). | Same: the password alone is only the outer lock. |
| Password + a stolen member session | n/a | Connect up to the cap of **repos the founder already shared with the App**, at detect or off only. The result is unwanted scans and some cost, all audited under that user. They **cannot**: add repos to the App (a GitHub login is needed); raise autonomy (no route; the `products` insert policy caps at detect, and `ops_hub_app` has no write grant on `autonomy_policies`, §2.5); get a token (the dashboard has none); disconnect or move a product (not in v1); reach repos in other accounts (owner check). |
| The App private key (backend compromise) | Write to every installed repo. This is outside this screen. Mitigation: §6 Q2 and key rotation per the runbook. | Same |
| **The Actions secret, or any credential with Actions write on `ops-hub-00` (R1)**, including `GITHUB_STATUS_DISPATCH_TOKEN`, which the backend holds | Dispatch `s3-fix-sandbox.yml` with any installed repo's name and download the `repo-checkout` artifact, which is that repo's full source. The backend autonomy gate does not cover this path. After PR 1 the clone token is read-only and the owner is checked, but **reading any installed repo remains possible**. Someone who can edit workflows in `ops-hub-00` can also use the secret directly, and today that key can write. **Every repo ticked into the installation widens this.** | Same. Only the Q2 split narrows it: Actions then holds the reader key only. |
| **A compromised dashboard (R2, R3)**: code execution in the dashboard container, so `OPS_HUB_APP_LOGIN_URL` and `INNGEST_EVENT_KEY` | As `ops_hub_app`, set any product or project scope and run SQL that RLS allows. After PR 3 that includes: suspend the pilot's connection and insert a new active one pointing at another installed repo, so the next `draft-pr` writes there (§3.5). It also allows inserting junk products at detect, writing request rows and forging audit rows. With the event key, send any `ops-hub/*` event. `repo-connect` treats events only as pointers to `pending` rows (§2.3), so a forged event alone cannot connect anything. It cannot: raise a level (grants revoked, §2.5); obtain a GitHub token (none in the dashboard). | Same. Sign-in does not help against code execution. Only the Q2 split closes the repointing path physically. |
| A malicious repo name or branch on GitHub | Blocked by the shared validator before any URL is built or any row is stored. | Same |
| A bug or injection in any `ops_hub_app` code path that tries to raise a level | Blocked by the database: no INSERT/UPDATE grant on `autonomy_policies`, and the `products` insert policy only allows `off`/`detect` (§2.5). | Same |
| **Audit forgery** | `audit_log_insert` is `with check (true)`: any `ops_hub_app` session can write any audit row, and `requested_by` is only as trustworthy as the request row (§3.7). | Same |
| **Repo enumeration** | n/a (the screen refuses) | Any member, and any session of the shared database role, can see the **names** of every private repo in the installation (from the snapshot). **Accepted:** these are the founder's own repos that the founder chose to share. |
| **Product-creation abuse** | n/a | Slugs are globally unique and products cannot be deleted, so junk products are **permanent**, bounded by the cap of 5 and the throttles. Clean-up is reviewed SQL as `service_role`. |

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
| 0 | This ADR | Security Lead; founder answers §6 (given 2026-12-13) | — |
| 1 | **Token down-scoping + shared validator**: the `mintInstallationToken` signature change, per-path permissions (§3.5), `src/github/repoNames.ts`, and all **five** mint sites migrated, including `permission-contents: read` and an owner check in `s3-fix-sandbox.yml` (R1). No product behaviour change. **Before merge (R6b):** a one-off read-only staging probe mints a token with each exact permission set (inspect, detect, fix-author, draft-pr, listing) and records success or failure; any set that fails is corrected first. **After deploy:** a QA pass of the full path (inspect, detect, fix-author, draft-pr) on the pilot. Repo-id pinning (R8) needs `github_repo_id`, so it moves to PR 4, after PR 3. | Security Lead, QA | — |
| 1b | **Reader/writer GitHub App split** (§6 Q2, founder decision 2026-12-13; closes the residuals in §3.5 and §3.9). **Founder step on GitHub (about 20 minutes):** create `ops-hub-writer`, the **writer**, and install it **only** on repos the founder deliberately allows ops-hub to propose fixes for (initially the TTS pilot, the one product at `propose`); turn `ops-hub-connector` back into a **read-only** App, the **reader**, but only at step 4 of the rollout order below. **The PR:** the read paths (`repo-inspect`, `detect-vulnerabilities`, `fix-author`, the listing token and refresh/connect) mint from the reader; only `draft-pr` mints from the writer, and only after the autonomy gate (§3.6) passes. Per-token permission scoping from PR 1 (`repositoryIds` + exact `permissions`) applies to tokens from **both** Apps. The GitHub Actions secret used by `s3-fix-sandbox.yml` holds the **reader** key only; the **writer** key lives only in the backend's Coolify env. **Rollout order, in each environment, so the pilot's draft-PR path never breaks:** (1) the founder creates `ops-hub-writer` and installs it on the TTS pilot; (2) its key is added to the backend's Coolify env; (3) this PR is deployed and a writer token mint from `draft-pr` is verified in that environment; (4) only then does the founder reduce `ops-hub-connector` to read-only. Until step 4, `draft-pr` on the old code still mints write permissions from the connector, and a mint asking for a permission the App lacks fails. **When (one trigger, stated the same in §6 Q2):** mandatory before **any** repo other than the TTS pilot is connected at all, **including as watch only**. No second repo is connected until this PR's rollout (all four steps) is complete in that environment. Until the split, the residual in §3.5 and R1 remains (the single App key can still write to every installed repo, and each repo ticked into the installation widens the sandbox read path), so the installation stays limited to the TTS pilot. The throwaway test repo used in PR 7 falls under the same rule: connecting it is itself a connect, so PR 7 waits for this PR. | Security Lead (own review gate for this PR), Production Manager (Actions secret and Coolify env change) | PR 1 **and** PR 2: `draft-pr` mints from the writer only after the §3.6 gate, which PR 2 creates |
| 2 | **Minimum autonomy gate** (§3.6), plus the founder-run SQL that sets the TTS pilot to `propose`. That SQL is **applied AND VERIFIED BEFORE MERGE** (R6a), because `main-deploy.yml` auto-deploys staging on every push to `main`. Running the SQL early is harmless, since nothing reads the column until this PR deploys. | Security Lead, QA, Production Manager (deploy order) | PR 1 |
| 3 | **Migration pair** (§2.5), including the `autonomy_policies` write revoke and policy drops, the `repo_connections` column-level UPDATE (R2), the explicit revokes (R7), the pilot backfill, the `has_*_privilege` post-apply checks and the Appendix (g) re-check. The founder applies it. | Security Lead | — (can run alongside PR 1/2) |
| 4 | **Product registry reads and repo-id pinning**: Products home, switcher and write routes read `project_products`; `fix-reconcile` and `draft-pr` read it instead of env lists. The env fallback applies only on a *successful empty* read, never on an error (R6d). Every agent mints with `repositoryIds: [github_repo_id]` and checks the returned repo id (R8). | Security Lead, QA | PR 2 **and** PR 3. This order matters: product lists must not widen before the gate exists. |
| 5 | **Backend functions** `github-installation-repos-refresh` and `repo-connect` (§2.2–2.3), with unit tests for every rejection path and the injection cases | Security Lead, QA | PR 1, 3 |
| 6 | **Dashboard wizard + routes** behind `CONNECT_REPO_ENABLED` (default **off**, Coolify env, never a `feature_flags` row). Uses `requireSignedInMember()`, so it refuses under `DASHBOARD_AUTH=off`. | Security Lead, QA, Frontend | PR 4, 5; ADR-0011 PR 6 (user as audit actor) |
| 6b | **Remove the env fallback** and the three hardcoded pilot-id defaults (`fix-reconcile.ts:109`, `draft-pr.ts:126`, `web/lib/project.ts:32`), R6d | Security Lead, QA | PR 4; **must merge before PR 7** |
| 7 | **Enable on staging**: set the flag; QA e2e (connect a throwaway repo the founder adds to the installation; check scan works, Propose is hidden, the audit rows, the cap, the "lacks access" path, a retry after a rejection, an expired pending request) | Production Manager, QA; founder authorizes | **Staging `DASHBOARD_AUTH=enforce`** (ADR-0011 §6 step 6); PR 6b; **PR 1b rolled out in staging** (the test repo is a second repo, §6 Q2) |
| later | Prod enablement once prod runs the product pipeline and ADR-0011 PR 7 is live; disconnect (suspend) and rename; Option C for other accounts; the full autonomy dial (own ADR) | | |

PRs 1–3 are worth shipping even if the screen were never built. They close a real gap: read paths hold write tokens, and the autonomy setting is ignored.

**Smaller items (Security Lead nits), to be handled in the PR named:**
- **PR 5:** refuse to list, with a warning, if the installation's `repository_selection` is `all` instead of selected repos. Also deny-list `ops-hub-00`'s own repo id, so ops-hub can never be connected to itself.
- **PR 5:** run snapshot rows through the shared validator (§2.2).
- **PR 5:** confirm that `GET /installation/repositories` works with a `metadata: read`-only token (part of PR 1's probe).
- **PR 3/5:** a retention rule for `repo_connect_requests`: rows older than 90 days are deleted by the refresh sweep. The audit log keeps the history.
- **Noted, accepted:** a unique-violation message can reveal that a repo or slug is already used in the *other* environment. It is a minor existence oracle about our own data; the user-facing message stays generic.
- **Noted, accepted:** the throttle resets on restart (§3.8).

## 6. Questions for the founder (business and scope only)

### Resolved questions (founder decisions, 2026-12-13)

Both questions below were answered by the founder in chat on 2026-12-13. There are no open founder questions left in this ADR.

- **Q1 — "Connect a repo" requires personal sign-in: YES, as recommended.**
  - The founder first answered "No". After the implication was explained (that "No" would let the shared basic-auth password alone add a repo, with no person named in the audit log), the founder confirmed "as recommended".
  - Effect: the screen uses `requireSignedInMember()` (§3.1) and refuses under `DASHBOARD_AUTH=off`. PR 7 stays gated on staging `DASHBOARD_AUTH=enforce`. This overrides the 2026-12-06 decision 4 (shared password OK) **for this screen only**.
- **Q2 — Split the GitHub App into a reader and a writer: YES, do it.**
  - Sequencing (the one trigger, stated the same in PR 1b): the split is **mandatory before any repo other than TTS is connected at all, even as "watch only"**. The founder chose this stricter trigger over the looser option (split only before a second repo is raised above watch only), so no second repo is ever exposed to the pre-split residual in §3.5 and R1 (one write-capable App key in two places). A throwaway test repo used for PR 7 falls under the same rule: connecting it is itself a connect, so PR 7 waits for PR 1b.
  - Effect: the split is now an explicit rollout PR, **PR 1b** in §5, with its own Security Lead review. This narrows the 2026-12-06 decision 3 (every connected repo gets all of the App's permissions): only repos the founder installs the writer App on can receive a write-capable token.

The original questions and recommendations are kept below for the record.

**Q1 — Sign-in first for this screen?** *(Resolved 2026-12-13: yes.)*
- On 2026-12-06 you accepted the shared password for now (decision 4).
- For this screen we recommend **"Connect a repo" works only for someone who is signed in**. The Security Lead agrees and treats it as a security control we keep regardless.
- Sign-in is nearly ready (ADR-0011 PR 5 is merged).
- **Cost:** the screen can't be used until staging switches sign-in on. That is probably days, not weeks.
- **Benefit:** every connection is tied to you by name, and the shared password alone can never add a repo.
- **Recommendation: yes.**

**Q2 — Also limit write access at GitHub itself?** *(Resolved 2026-12-13: yes, do it; PR 1b in §5.)*
- Today one GitHub App can write code to every repo you share with it. That was your 2026-12-06 decision 3.
- PR 1 makes ops-hub's day-to-day keys read-only for watch-only repos. But the Security Lead found that this software protection can be **bypassed in two ways**:
  1. The App's master key is stored in **two** places: the ops-hub server and GitHub's own build system. A leak from either would allow writing to every shared repo.
  2. Someone who broke into the ops-hub dashboard server could re-point the pilot's "propose fixes" setting at a different shared repo.
- There is also a read-side leak. Through the build system, anyone with build access to ops-hub's own repo can download the code of **any** repo you have shared. Every repo you tick widens that.
- **The fix:** about 20 minutes of clicking on GitHub, plus one small PR:
  - turn `ops-hub-connector` back into a **read-only** App;
  - create a second App, `ops-hub-writer`, that you install **only** on repos you deliberately allow ops-hub to propose fixes for;
  - put only the read-only key in GitHub's build system. The writing key stays only on the ops-hub server.
- After that, giving ops-hub write access to any repo always needs your own click on GitHub, and a leaked read-only key can't change code anywhere.
- **Decision (founder, 2026-12-13; Tech Lead and Security Lead agree):** the split is **mandatory before any repo other than TTS is connected at all, even as "watch only"**. A looser option, splitting only before a second repo is raised above watch only, was considered and not chosen.
- A throwaway test repo used for the staging test (PR 7) falls under the same rule. Connecting it is itself a connect, so it waits for the split too.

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
| The gate deploys before the pilot is set to `propose`, which switches off today's fix pipeline | Medium | Medium (the pilot pipeline stops; no data loss) | The founder SQL is applied **and verified before PR 2 merges**, because merging auto-deploys staging (R6a). The gate's skip is visible in the logs. Rollback is the SQL, not a code revert. |
| PR 1 requests a permission the App does not hold, so every mint fails and all detection breaks | Medium | High | A read-only staging probe of each exact permission set before merge, and a QA pass of the full path after deploy (R6b) |
| Lowering a product's level strands in-flight fix attempts | Low | Medium | `fix-reconcile` is not gated by level (§3.6, R6c) |
| The env fallback hides a scope or RLS error, or the pilot-id defaults reappear on prod | Medium | Medium | The fallback applies only on a successful empty read; it and the defaults are removed in PR 6b, before PR 7 (R6d) |
| A transient database error silently skips a founder-triggered action | Medium | Low | The gate throws on errors so Inngest retries; it skips only on a real `off` (R6e) |
| A forged Inngest event (anyone with `INNGEST_EVENT_KEY`) | Low | Medium | Events are pointers only; values come from a `pending` request row in this project; the backend re-validates (R3) |
| An Inngest retry after commit reports a false `already_connected` | Low | Low | The request row flips to `connected` in the same transaction, gated on `pending` and `rowCount` (R4) |
| Repointing the pilot's write-capable connection by direct SQL as `ops_hub_app` (suspend + insert) | Low | High | R2's column grant blocks `UPDATE`; the residual route is documented (§3.5, §3.9); only the Q2 split closes it |
| Source of any installed repo read through the sandbox workflow by an Actions-write credential | Low | High (private source disclosure) | PR 1: read-only clone token and an owner check; the Q2 split puts only the reader key in Actions; keep the installation to repos that need watching (R1) |
| A repo is renamed, transferred, or its old name reused | Low | Medium | Tokens pinned to `github_repo_id`; the returned id is checked; transfer out fails closed (R8) |
| The product lists widen before the gate exists, so a new repo would be eligible for draft PRs | Low (ordering enforced) | High | §5: PR 4 depends on PR 2. `draft-pr` also checks the level itself. |
| A URL-injection regression from GitHub-sourced names | Low | High (token sent to the wrong endpoint) | One shared validator; tests with `..`, `.`, `%2e`, `\`, leading `-`, unicode; Security Lead review per PR |
| A wrong repo connected by mistake | Medium | Low (detect only; read-only token) | Confirm step; the cap; correction by reviewed SQL (suspend) in v1; disconnect later |
| The snapshot is stale (a repo was removed on GitHub after the list was fetched) | Medium | Low | Connect re-checks GitHub live, and the rejection message says to refresh |
| App key theft (the key is in the backend **and** in Actions, R1) | Low | High (write to all shared repos) | Never in the dashboard; §6 Q2 two-App split; rotation |
| The installation is suspended or uninstalled | Low | Medium (all scans fail) | The list shows the "access switched off" state with a GitHub link. The agents' failure is visible on the product card. |
| Prod and staging share a DB, so a product leaks across environments | Low | Medium | The `project_products` registry with `unique (product_id)`, and the backend refuses events for another project. v1 is enabled on staging only. **This is routing, not a security boundary:** both environments use one role and set their own scope (R5). |
| Inngest or LLM cost grows with repos | Medium | Low–Medium | Cap of 5; the cost per product view (redesign step 4); the Inngest usage review threshold of ~35k/month |
| A slow sign-in rollout delays the screen | Medium | Low | PRs 1–6 merge behind the flag meanwhile; manual SQL (Option A) stays available |
| App code writes an `autonomy_policies` row above detect, overriding the capped `autonomy_default` | Low (after PR 3) | High | PR 3 revokes INSERT/UPDATE from `ops_hub_app` (§2.5); the Appendix-style post-apply check asserts the grant is gone |
| A connect is retried after a rejection and silently dropped | Low (per-request event id) | Low | §2.3: event id = request row id, not a per-repo id |
| A repo is connected to an existing product that is already at `propose` or above, so a "watch only" repo becomes eligible for draft PRs | Low (after this ADR) | High | The route and the backend both refuse an existing product whose default or any per-change-type level is above detect (`level_above_detect`, §2.3) |
| The existing-product path fails, or rolls back, on RLS scope or a duplicate registry row | Medium if built naively | Low | Set `app.current_product` to the validated existing id; insert the registry row for new products only; no `FOR UPDATE` (no UPDATE grant), use the advisory lock (§2.3) |
| A double-POST creates two requests, and the second reports a false `already_connected` | Low | Low | `submission_key` with `unique (project_id, submission_key)` and `ON CONFLICT DO NOTHING` (§2.3) |
| App code registers another environment's product | Low | Medium | The `project_products` insert policy only allows registering a product created in the same transaction (`created_at = now()`, §2.4); the residual is documented |

## What we did not do, and why

- **SECURITY DEFINER `list_products` and `connect_repo` functions** (the 2026-12-06 design). Rejected: ADR-0011 Appendix (g) requires none in `public`, because EXECUTE flows to `PUBLIC`. Under RLS, a server-generated id plus the `with check` insert policy gives the same atomicity.
- **A free-text "owner/repo" field.** Rejected: it is the injection surface itself, and it lets the client name a repo the App can't see.
- **Accepting `installation_id` from the browser or a redirect.** Rejected: it is spoofable, and backend config is the only source.
- **Letting the screen set *propose* or above.** Rejected: that belongs to the Autonomy screen's own ADR and review. The database blocks it anyway once PR 3 lands: the `products` insert policy caps at detect, and `ops_hub_app` loses its write grant on `autonomy_policies`.
- **An environment column on `products`.** Rejected in favour of `project_products`. That table reuses the existing project GUC and RLS axis and allows a product per environment later without changing every agent query.
- **Storing installation tokens or a refresh cache.** Rejected: the standing invariant is "minted per operation, never persisted".
