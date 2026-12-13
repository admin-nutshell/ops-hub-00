import { Suspense } from "react";
import Link from "next/link";
import { gatePage } from "@/components/AuthGate";
import { TopBar } from "@/components/TopBar";
import { NavTabs } from "@/components/NavTabs";
import {
  SlaAttainmentCard,
  OpenTicketsCard,
  AgentCostCard,
  EvalHealthCard,
  DeflectionCard,
} from "@/components/PillarCards";
import { TicketQueue } from "@/components/TicketQueue";
import { PipelinePanel } from "@/components/PipelinePanel";
import { SystemHealthPanel } from "@/components/SystemHealthPanel";
import { PlatformIncidentsPanel } from "@/components/PlatformIncidentsPanel";
import { CardSkeleton, PanelSkeleton } from "@/components/Skeleton";

// Force dynamic rendering — same reasoning as settings/page.tsx's identical
// directive (read it there for the full incident writeup): RepoInspectPanel
// reads via `pg` directly (no `fetch()` call), and its client-side polling
// (RepoInspectTrigger's router.refresh()) is only useful if every refresh
// actually re-runs the query instead of re-serving a build-time snapshot.
// Before this page relied entirely on TopBar's `no-store` fetch to force
// dynamic rendering as a side effect — an incidental guarantee this panel
// must not inherit silently, per the exact lesson that incident documents.
export const dynamic = "force-dynamic";

// "Tickets (legacy)" — the original ops dashboard (T-59, Sprint 6), moved here
// from "/" when Products became the home screen (dashboard redesign step 1).
// Behaviour is unchanged except that the S1/S2 repo + findings panels now live
// on /findings. Read-only MVP (T-59, Sprint 6). Every widget below is its own async Server
// Component wrapped in <Suspense> so slow/failing queries never block or
// blank the rest of the page — each streams and fails independently. Sprint 7
// (T-75) adds a Settings screen alongside this one (see NavTabs) — this page
// itself stays read-only; nothing here writes except RepoInspectPanel's (S1)
// and VulnFindingsPanel's (S2) trigger buttons — both only send an Inngest
// event, never touch this page's own DB reads.
export default async function DashboardPage() {
  // ADR-0011 §1: page-level membership gate (no-op under DASHBOARD_AUTH=off).
  const blocked = await gatePage();
  if (blocked) return blocked;

  return (
    <main className="mx-auto flex max-w-[1320px] flex-col gap-[30px] px-8 pt-8 pb-[72px]">
      <Suspense fallback={<div className="h-14 animate-pulse rounded-xl bg-surface" />}>
        <TopBar />
      </Suspense>

      <NavTabs active="tickets" />

      <section className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-4">
        <Suspense fallback={<CardSkeleton />}>
          <SlaAttainmentCard />
        </Suspense>
        <Suspense fallback={<CardSkeleton />}>
          <OpenTicketsCard />
        </Suspense>
        <Suspense fallback={<CardSkeleton />}>
          <AgentCostCard />
        </Suspense>
        <Suspense fallback={<CardSkeleton />}>
          <EvalHealthCard />
        </Suspense>
        <Suspense fallback={<CardSkeleton />}>
          <DeflectionCard />
        </Suspense>
      </section>

      <section className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[1.7fr_1fr]">
        <Suspense fallback={<PanelSkeleton rows={6} />}>
          <TicketQueue />
        </Suspense>

        <div className="flex flex-col gap-[18px]">
          <Suspense fallback={<PanelSkeleton rows={5} />}>
            <PipelinePanel />
          </Suspense>
          <Suspense fallback={<PanelSkeleton rows={3} />}>
            <SystemHealthPanel />
          </Suspense>
          <Suspense fallback={<PanelSkeleton rows={2} />}>
            <PlatformIncidentsPanel />
          </Suspense>
        </div>
      </section>

      <p className="text-xs text-text-muted">
        The repository and vulnerability-findings panels moved to the{" "}
        <Link href="/findings" className="underline">
          Findings
        </Link>{" "}
        page.
      </p>
    </main>
  );
}
