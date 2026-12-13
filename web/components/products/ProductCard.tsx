import Link from "next/link";
import { findingsTone } from "../../../src/metrics/productsHome";
import type { ProductSummary, Section } from "../../../src/metrics/productsHome";
import { formatRelativeAge } from "../../lib/format";
import { StatusChip } from "./StatusChip";

// Plain-language names for products.autonomy_default (the dial's seed level).
const AUTONOMY_LABEL: Record<string, string> = {
  off: "Off",
  detect: "Detect only",
  propose: "Propose fixes",
  gated: "Gated",
  full_auto: "Full auto",
};

const STATE_LABEL: Record<string, string> = {
  detected: "detected",
  triaged: "triaged",
  fix_in_progress: "fix in progress",
  pr_open: "PR open",
  shipped: "shipped",
  dismissed: "dismissed",
  reopened: "reopened",
};

function NotAvailable({ what }: { what: string }) {
  return (
    <p className="text-meta text-text-muted">
      {what} not available yet in this environment (its table is not set up here).
    </p>
  );
}

function Stat({
  label,
  value,
  emphasis,
}: {
  label: string;
  value: number;
  emphasis?: "critical" | "warn";
}) {
  const color = emphasis && value > 0 ? (emphasis === "critical" ? "text-critical" : "text-warn") : "text-text";
  return (
    <div className="rounded-lg bg-surface-raised px-3 py-2">
      <div className={`font-mono text-stat font-semibold tabular-nums ${color}`}>{value}</div>
      <div className="text-meta text-text-muted">{label}</div>
    </div>
  );
}

function lastTime(section: Section<string | null>, label: string) {
  if (!section.available) return <>{label}: not available yet</>;
  if (section.value === null) return <>{label}: never</>;
  return (
    <>
      {label}:{" "}
      <time dateTime={section.value} title={section.value}>
        {formatRelativeAge(section.value)}
      </time>
    </>
  );
}

export function ProductCard({ product }: { product: ProductSummary }) {
  const headingId = `product-${product.slug}-heading`;
  const findings = product.findings.available ? product.findings.value : null;
  const latestFinding: Section<string | null> = product.findings.available
    ? { available: true, value: product.findings.value.latestUpdatedAt }
    : { available: false };

  return (
    <article
      aria-labelledby={headingId}
      className="flex flex-col gap-5 rounded-xl border border-border bg-surface p-[22px] shadow-card"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={headingId} className="text-heading font-[700]">
            {product.name}
          </h2>
          {product.repos.available ? (
            product.repos.value.length === 0 ? (
              <p className="mt-1 text-meta text-text-muted">No repository connected.</p>
            ) : (
              <ul className="mt-1 flex flex-col gap-0.5">
                {product.repos.value.map((repo) => (
                  <li
                    key={repo.repoFullName}
                    className="font-mono text-meta break-all text-text-muted"
                  >
                    {repo.repoFullName}
                    <span className="text-text-faint">
                      {" "}
                      · {repo.defaultBranch}
                      {repo.status === "active" ? "" : ` · ${repo.status}`}
                    </span>
                  </li>
                ))}
              </ul>
            )
          ) : (
            <p className="mt-1 text-meta text-text-muted">Repository list not available yet.</p>
          )}
        </div>
        <StatusChip tone="neutral">
          Autonomy default: {AUTONOMY_LABEL[product.autonomyDefault] ?? product.autonomyDefault}
        </StatusChip>
      </header>

      <section aria-label="Findings" className="flex flex-col gap-2">
        <h3 className="text-label font-[650] tracking-[0.06em] text-text-muted uppercase">
          Findings
        </h3>
        {findings === null ? (
          <NotAvailable what="Findings are" />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <StatusChip tone={findingsTone(findings)}>
                {findings.open === 0
                  ? "No open findings"
                  : `${findings.open} open finding${findings.open === 1 ? "" : "s"}`}
              </StatusChip>
              {findings.openCritical > 0 ? (
                <StatusChip tone="critical">{findings.openCritical} critical</StatusChip>
              ) : null}
              {findings.openHigh > 0 ? (
                <StatusChip tone="warn">{findings.openHigh} high</StatusChip>
              ) : null}
            </div>
            {findings.total > 0 ? (
              <p className="text-meta text-text-muted">
                {Object.entries(findings.byState)
                  .map(([state, n]) => `${n} ${STATE_LABEL[state] ?? state}`)
                  .join(" · ")}
              </p>
            ) : (
              <p className="text-meta text-text-muted">
                No findings recorded yet. This is not proof of a clean scan.
              </p>
            )}
          </>
        )}
      </section>

      <section aria-label="Fix attempts and draft pull requests" className="flex flex-col gap-2">
        <h3 className="text-label font-[650] tracking-[0.06em] text-text-muted uppercase">
          Fixes
        </h3>
        {product.fixAttempts.available ? (
          <div className="grid grid-cols-[repeat(auto-fit,minmax(110px,1fr))] gap-2">
            <Stat label="Fix attempts in flight" value={product.fixAttempts.value.inFlight} />
            <Stat
              label="Fix attempts failed"
              value={product.fixAttempts.value.failed}
              emphasis="warn"
            />
            <Stat
              label="Fix attempts completed"
              value={product.fixAttempts.value.completed}
            />
          </div>
        ) : (
          <NotAvailable what="Fix attempts are" />
        )}
        {product.pullRequests.available ? (
          <p className="text-meta">
            <StatusChip tone={product.pullRequests.value.draft > 0 ? "warn" : "neutral"}>
              {product.pullRequests.value.draft === 0
                ? "No draft PRs opened yet"
                : `${product.pullRequests.value.draft} draft PR${product.pullRequests.value.draft === 1 ? "" : "s"} waiting for a human`}
            </StatusChip>
          </p>
        ) : (
          <NotAvailable what="Pull requests are" />
        )}
      </section>

      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border-soft pt-3">
        <div className="flex flex-col gap-0.5 text-meta text-text-muted">
          <span>{lastTime(product.lastRepoInspection, "Repo last inspected")}</span>
          <span>{lastTime(latestFinding, "Latest finding update")}</span>
          <span>AI cost: not split by product yet (see project-wide total above)</span>
        </div>
        <Link
          href="/findings"
          className="inline-flex min-h-[36px] items-center rounded-lg border border-border bg-surface px-3 text-meta font-[600] text-text hover:bg-surface-raised"
        >
          Open findings
        </Link>
      </footer>
    </article>
  );
}
