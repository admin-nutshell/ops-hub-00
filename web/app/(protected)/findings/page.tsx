import { Suspense } from "react";
import { gatePage } from "@/components/AuthGate";
import { TopBar } from "@/components/TopBar";
import { NavTabs } from "@/components/NavTabs";
import { RepoInspectPanel } from "@/components/RepoInspectPanel";
import { VulnFindingsPanel } from "@/components/VulnFindingsPanel";
import { PanelSkeleton } from "@/components/Skeleton";

// Same reasoning as the other pages' directive: these panels read via `pg`
// directly and their trigger buttons poll with router.refresh(), which is only
// useful if every refresh re-runs the query instead of re-serving a build-time
// snapshot.
export const dynamic = "force-dynamic";

// The S1 repository panel and S2/S3 vulnerability-findings panel (with the
// per-finding "Propose a fix" trigger), moved unchanged from the old "/" page
// so they stay reachable now that "/" is the Products home. Their reads and
// trigger routes are still pinned server-side to the pilot product
// (DASHBOARD_PRODUCT_ID); the Products home's switcher does not change what
// these panels show.
export default async function FindingsPage() {
  // ADR-0011 §1: page-level membership gate (no-op under DASHBOARD_AUTH=off).
  const blocked = await gatePage();
  if (blocked) return blocked;

  return (
    <main className="mx-auto flex max-w-[1320px] flex-col gap-[30px] px-4 pt-6 sm:px-8 sm:pt-8 pb-[72px]">
      <Suspense fallback={<div className="h-14 animate-pulse rounded-xl bg-surface" />}>
        <TopBar />
      </Suspense>

      <NavTabs active="findings" />

      <h1 className="text-page font-[650]">Findings</h1>

      <Suspense fallback={<PanelSkeleton rows={6} />}>
        <RepoInspectPanel />
      </Suspense>

      <Suspense fallback={<PanelSkeleton rows={6} />}>
        <VulnFindingsPanel />
      </Suspense>
    </main>
  );
}
