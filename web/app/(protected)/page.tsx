import { Suspense } from "react";
import { gatePage } from "@/components/AuthGate";
import { TopBar } from "@/components/TopBar";
import { NavTabs } from "@/components/NavTabs";
import { ProductsHome } from "@/components/products/ProductsHome";
import { CardSkeleton, PanelSkeleton } from "@/components/Skeleton";

// Reads via `pg` directly (no fetch()), so state it explicitly: every request
// must re-run the product queries instead of serving a build-time snapshot
// (same lesson as settings/page.tsx's directive).
export const dynamic = "force-dynamic";

// Products home (dashboard redesign step 1, docs/planning/dashboard-redesign.md).
// READ-ONLY: no forms, no write routes. The old ticket dashboard that used to
// live here is now at /tickets ("Tickets (legacy)"). `product` in the query
// string is the switcher's selection; it is untrusted input that is only ever
// matched against the server-pinned visible-product list (fails closed).
export default async function ProductsHomePage({
  searchParams,
}: {
  searchParams: Promise<{ product?: string | string[] }>;
}) {
  // ADR-0011 §1: page-level membership gate (no-op under DASHBOARD_AUTH=off).
  const blocked = await gatePage();
  if (blocked) return blocked;

  const { product } = await searchParams;

  return (
    <main className="mx-auto flex max-w-[1320px] flex-col gap-[26px] px-4 pt-6 sm:px-8 sm:pt-8 pb-[72px]">
      <Suspense fallback={<div className="h-14 animate-pulse rounded-xl bg-surface" />}>
        <TopBar />
      </Suspense>

      <NavTabs active="products" />

      <div>
        <h1 className="text-page font-[700] tracking-[-0.01em]">Products</h1>
        <p className="mt-1.5 text-meta text-text-muted">
          Every connected repo, what the agents found, and what is waiting for you.
        </p>
      </div>

      <Suspense
        fallback={
          <>
            <PanelSkeleton rows={2} />
            <CardSkeleton />
          </>
        }
      >
        <ProductsHome requestedProduct={product} />
      </Suspense>
    </main>
  );
}
