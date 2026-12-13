import Link from "next/link";
import { Suspense } from "react";
import { loadProductsHome, loadAgentCostTotal } from "../../lib/queries";
import { DASHBOARD_VISIBLE_PRODUCT_IDS } from "../../lib/project";
import {
  describeCostSummary,
  readCostOrUnavailable,
  resolveSelectedProduct,
} from "../../../src/metrics/productsHome";
import type { ProductHomeEntry, ProductSummary } from "../../../src/metrics/productsHome";
import { MetricCard } from "../MetricCard";
import { ErrorNote } from "../ErrorNote";
import { CardSkeleton } from "../Skeleton";
import { ProductCard } from "./ProductCard";
import { ProductSwitcher } from "./ProductSwitcher";

// AI cost comes from agent_cost_daily, which is scoped by project + tenant,
// NOT by product, so it cannot honestly be attributed to one product yet. It is
// shown once as a project-wide figure with the same unknown-vs-$0 rules as the
// legacy dashboard's cost card (ADR-0012).
async function ProjectCostTile() {
  try {
    const result = await readCostOrUnavailable(() => loadAgentCostTotal(30));
    if (!result.available) {
      return (
        <MetricCard
          label="AI cost, last 30 days (whole project)"
          value="—"
          tone="neutral"
          sub={<span>Not available yet in this environment.</span>}
        />
      );
    }
    const cost = describeCostSummary(result.cost, 30);
    return (
      <MetricCard
        label="AI cost, last 30 days (whole project)"
        value={cost.value}
        tone={cost.tone}
        sub={<span>{cost.caption} Not split by product yet.</span>}
      />
    );
  } catch (error) {
    return <ErrorNote label="AI cost" error={error} />;
  }
}

function sum(products: ProductSummary[], pick: (p: ProductSummary) => number | null): number | null {
  let total = 0;
  let any = false;
  for (const p of products) {
    const n = pick(p);
    if (n !== null) {
      total += n;
      any = true;
    }
  }
  return any ? total : null;
}

export async function ProductsHome({ requestedProduct }: { requestedProduct: string | string[] | undefined }) {
  let entries: ProductHomeEntry[];
  try {
    entries = await loadProductsHome();
  } catch (error) {
    return <ErrorNote label="Products" error={error} />;
  }

  const ready = entries.flatMap((e) => (e.status === "ready" ? [e.product] : []));
  const unavailableCount = entries.length - ready.length;
  const selection = resolveSelectedProduct(DASHBOARD_VISIBLE_PRODUCT_IDS, requestedProduct);

  const switcher = (
    <ProductSwitcher
      options={ready.map((p) => ({ id: p.productId, name: p.name }))}
      selected={
        selection.kind === "all" ? "all" : selection.kind === "product" ? selection.productId : "invalid"
      }
    />
  );

  // Fail closed: an id that is not on the server's visible list shows no
  // product data at all (not "all products").
  if (selection.kind === "invalid") {
    return (
      <>
        {switcher}
        <div role="alert" className="rounded-xl border border-critical/40 bg-critical/[0.12] p-5 text-body shadow-card">
          <p className="font-[650] text-critical">That product is not available to this dashboard.</p>
          <p className="mt-1 text-text-muted">
            Pick one from the switcher above, or{" "}
            <Link href="/" className="underline">
              show all products
            </Link>
            .
          </p>
        </div>
      </>
    );
  }

  const shown =
    selection.kind === "product" ? ready.filter((p) => p.productId === selection.productId) : ready;

  const openFindings = sum(shown, (p) => (p.findings.available ? p.findings.value.open : null));
  const openCritical = sum(shown, (p) => (p.findings.available ? p.findings.value.openCritical : null));
  const draftPrs = sum(shown, (p) => (p.pullRequests.available ? p.pullRequests.value.draft : null));

  return (
    <>
      {switcher}

      <section
        aria-label="Summary"
        className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4"
      >
        <MetricCard
          label="Open findings"
          value={openFindings === null ? "—" : String(openFindings)}
          tone={
            openFindings === null
              ? "neutral"
              : (openCritical ?? 0) > 0
                ? "critical"
                : openFindings > 0
                  ? "warn"
                  : "good"
          }
          sub={
            openFindings === null ? (
              <span>Not available yet in this environment.</span>
            ) : (
              <span>{openCritical ?? 0} critical</span>
            )
          }
        />
        <MetricCard
          label="Draft PRs waiting for review"
          value={draftPrs === null ? "—" : String(draftPrs)}
          tone={draftPrs === null ? "neutral" : draftPrs > 0 ? "warn" : "neutral"}
          sub={
            draftPrs === null ? (
              <span>Not available yet in this environment.</span>
            ) : draftPrs > 0 ? (
              <span>A human needs to review and merge or close.</span>
            ) : (
              <span>None opened yet.</span>
            )
          }
        />
        <Suspense fallback={<CardSkeleton />}>
          <ProjectCostTile />
        </Suspense>
      </section>

      {unavailableCount > 0 ? (
        <div className="rounded-xl border border-warn/40 bg-warn/[0.12] p-4 text-body">
          <span className="font-[650] text-warn">
            {unavailableCount} product{unavailableCount === 1 ? "" : "s"} could not be read.
          </span>{" "}
          <span className="text-text-muted">
            It may not be created in this environment yet.
          </span>
        </div>
      ) : null}

      {shown.length === 0 ? (
        <p className="rounded-xl border border-border bg-surface p-5 text-body text-text-muted shadow-card">
          No products to show yet.
        </p>
      ) : (
        <section
          aria-label="Products"
          className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,340px),1fr))] gap-4"
        >
          {shown.map((product) => (
            <ProductCard key={product.productId} product={product} />
          ))}
        </section>
      )}
    </>
  );
}
