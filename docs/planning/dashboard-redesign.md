# Dashboard redesign — brainstorm outcome (draft for founder review)

**Status:** Draft, 2026-12-12. Not yet an ADR. Nothing here is built unless marked "exists today".
**Audience:** founder (non-technical). Decisions needed from the founder are in the last section.

## 1. Where the dashboard is today (exists today)

Next.js app in `web/`, at `https://ops-dashboard-staging.inatechshell.ca/`, behind one shared basic-auth password.

- **Overview page:** metric cards, pillar cards, pipeline panel, system health, platform incidents, ticket queue (the old support pipeline), repo inspect panel (file tree + recent commits), vulnerability findings panel with **Scan** and per-finding **Propose a fix** buttons.
- **Settings page:** feature flags, per-agent model routing (alias names only), SLA targets.
- **Not live yet:** per-person sign-in (ADR-0011, switched off by default).

## 2. Design principles

1. **The product is the autonomous engineering platform** (connect repo → detect → propose → ship, governed by an autonomy dial). The old ticket pipeline stays, but moves out of the front page.
2. **One product in focus at a time**, chosen with a product switcher; every screen is scoped to it (the data layer already enforces this per product).
3. **The dashboard never holds secrets.** Provider keys stay in LiteLLM / Coolify / Vault (CLAUDE.md non-negotiables). The dashboard chooses names and shows status; it does not store keys.
4. **Every action is explainable:** what happened, who or what did it, and what it cost (audit log).
5. **Safe by default:** new products start with the autonomy dial **off**; destructive or outward-facing actions need confirmation.

## 3. Proposed screens

| Screen | What it shows | Notes |
|---|---|---|
| **Products** (home) | One card per connected product: repo, autonomy level, open findings, open draft PRs, last scan, cost this month | Product switcher in the top bar |
| **Connect a repo** | Lists repos the GitHub App can already access; pick one; creates the product at autonomy = detect (watch only; "paused"/off is the only alternative) | Own-account repos only, read-only start (founder decision 2026-12-06). Needs sign-in first. Design: ADR-0013. |
| **Findings** | Findings list with severity/state; finding detail with the raw alert, attempts, and links | Extends today's findings panel |
| **Fix review** | For one attempt: the proposed diff, the sandbox result (build/lint/test), the draft PR link, a "close / retry" action | The step missing from the first live run: the first proposed fix was wrong and only a human noticed |
| **Autonomy & kill switch** | Per product and change type: detect / propose / gated / full auto; one global kill switch | The core control of the platform (plan file). Highest-risk screen: needs its own security review |
| **Models** | Which named model each agent uses, what is available, cost per agent; link out to LiteLLM's admin screen for adding models/keys | Keys are NOT entered here (principle 3). Optional later: a key form backed by Vault, only after a dedicated review |
| **Activity & audit** | Searchable audit log; cost per product and per agent | Needs the audit log's product-scoped read path (its RLS is tenant/project-scoped today) |
| **Tickets (legacy)** | The current ticket queue/SLA views, moved under a secondary tab | Unchanged behaviour |
| **Settings** | Feature flags, SLA, account/profile | Profile comes with sign-in |

## 4. Platform choices (from the brainstorm)

- **Inngest: stay.** After the 2026-12-12 schedule change, usage is ~21k of 50k executions/month for staging+prod. If volume grows, self-hosting Inngest is the cheapest exit (same code); Trigger.dev or a Postgres job queue are larger rewrites. Revisit when usage passes ~35k/month.
- **AI model keys: keep in LiteLLM.** Dashboard = alias picker + cost view.
- **Keep:** Coolify, Supabase, GitHub, LangFuse (optional). **Possible later:** a built-in inbox replacing FreeScout.

## 5. Suggested order (each step is its own reviewed PR)

0. Finish the Inngest migration (dashboard event key, then prod) and turn on per-person sign-in. Nothing below should ship before sign-in, because several screens change data.
1. **Products home + product switcher** (read-only; low risk).
2. **Fix review page** (read-only first; "close/retry" later).
3. **Connect a repo** wizard.
4. **Models view** (read-only + link-out) and **cost per product/agent**.
5. **Autonomy dial + kill switch** (highest risk; independent security review, and an ADR first).
6. **Audit viewer.**

## 6. Founder decisions

**Decided 2026-12-12:**
1. **Products is the home screen; tickets move to a secondary tab.** Yes.
2. **New visual style: yes.** Direction still to be chosen (see section 7).
3. **Users: only the founder for now.** Role-based access is not needed yet; keep per-person sign-in (single user) and design roles later.

**Decided 2026-12-13 (ADR-0013 §6):**
4. **Connect a repo requires personal sign-in.** Yes, as recommended. The screen refuses to run without a signed-in user.
5. **Split the GitHub App into a reader and a writer.** Yes. Done as its own PR (ADR-0013 PR 1b). It is mandatory before any repo other than TTS is connected at all, even as "watch only" (founder decision 2026-12-13). This includes the throwaway test repo for the staging test.

**Still open (recommendations stand until the founder says otherwise):**
- Sign-in goes live before the other new write screens (autonomy dial). Settled for repo connect on 2026-12-13 (decision 4 above).
- No provider API-key entry in the dashboard (link to LiteLLM instead).

## 7. Visual direction (to decide next)

Open questions: overall feel (calm/clinical vs. bold/dark "control room"), light or dark default, colour accent, and whether a logo/brand exists. Plan: produce 2-3 visual mock-ups of the Products home and the Fix review screen for the founder to choose between, then apply the chosen style to the rest.
