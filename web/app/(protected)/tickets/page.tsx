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

// Force dynamic rendering: this page's reads go through `pg` directly (no `fetch()`),
// so state it explicitly rather than rely on TopBar's `no-store` fetch as an
// incidental signal (same reasoning as settings/page.tsx's directive).
export const dynamic = "force-dynamic";

// "Tickets (legacy)" — the original ops dashboard (T-59, Sprint 6), moved here
// from "/" when Products became the home screen (dashboard redesign step 1).
// Behaviour is unchanged except that the repo + findings panels (and their
// trigger buttons) now live on /findings. Every widget below is its own async
// Server Component wrapped in <Suspense> so slow/failing queries never block or
// blank the rest of the page. This page is read-only; nothing here writes.
export default async function DashboardPage() {
  // ADR-0011 §1: page-level membership gate (no-op under DASHBOARD_AUTH=off).
  const blocked = await gatePage();
  if (blocked) return blocked;

  return (
    <main className="mx-auto flex max-w-[1320px] flex-col gap-[30px] px-4 pt-6 sm:px-8 sm:pt-8 pb-[72px]">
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

      <p className="text-meta text-text-muted">
        The repository and vulnerability-findings panels moved to the{" "}
        <Link href="/findings" className="underline">
          Findings
        </Link>{" "}
        page.
      </p>
    </main>
  );
}
