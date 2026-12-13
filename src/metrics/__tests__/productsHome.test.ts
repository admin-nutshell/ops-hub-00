import { describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import {
  describeCostSummary,
  findingsTone,
  getProductsHome,
  readCostOrUnavailable,
  resolveSelectedProduct,
  shapeFindingCounts,
  shapeFixAttemptCounts,
  shapePullRequestCounts,
} from "../productsHome";

const A = "8bafa6a6-4d80-4983-89bc-e536d3dba672";
const B = "11111111-1111-4111-8111-111111111111";

describe("shapeFindingCounts", () => {
  it("counts open vs terminal states and open critical/high", () => {
    const counts = shapeFindingCounts([
      { state: "detected", severity: "critical", n: 1, latest: new Date("2026-12-01T10:00:00Z") },
      {
        state: "fix_in_progress",
        severity: "high",
        n: "2",
        latest: new Date("2026-12-03T10:00:00Z"),
      },
      { state: "dismissed", severity: "critical", n: 4, latest: "2026-12-02T10:00:00Z" },
      { state: "shipped", severity: "low", n: 1, latest: null },
    ]);
    expect(counts.total).toBe(8);
    expect(counts.open).toBe(3);
    expect(counts.openCritical).toBe(1); // the dismissed critical is not open
    expect(counts.openHigh).toBe(2);
    expect(counts.byState).toEqual({ detected: 1, fix_in_progress: 2, dismissed: 4, shipped: 1 });
    expect(counts.latestUpdatedAt).toBe("2026-12-03T10:00:00.000Z");
  });

  it("returns real zeros and a null timestamp for no rows", () => {
    expect(shapeFindingCounts([])).toEqual({
      total: 0,
      open: 0,
      openCritical: 0,
      openHigh: 0,
      byState: {},
      latestUpdatedAt: null,
    });
  });
});

describe("shapeFixAttemptCounts / shapePullRequestCounts", () => {
  it("buckets pending+running as in flight", () => {
    expect(
      shapeFixAttemptCounts([
        { status: "pending", n: 1 },
        { status: "running", n: 2 },
        { status: "failed", n: 4 },
        { status: "completed", n: 1 },
      ])
    ).toEqual({ total: 8, inFlight: 3, failed: 4, completed: 1 });
  });
  it("counts draft PRs separately from the total", () => {
    expect(
      shapePullRequestCounts([
        { state: "draft", n: 2 },
        { state: "merged", n: 1 },
      ])
    ).toEqual({ total: 3, draft: 2 });
  });
});

describe("findingsTone", () => {
  it("is neutral when unavailable, critical/warn/good otherwise", () => {
    expect(findingsTone(null)).toBe("neutral");
    const base = shapeFindingCounts([]);
    expect(findingsTone(base)).toBe("good");
    expect(findingsTone({ ...base, open: 2 })).toBe("warn");
    expect(findingsTone({ ...base, open: 2, openCritical: 1 })).toBe("critical");
  });
});

describe("resolveSelectedProduct", () => {
  const visible = [A];
  it("treats a missing or empty selection as all products", () => {
    expect(resolveSelectedProduct(visible, undefined)).toEqual({ kind: "all" });
    expect(resolveSelectedProduct(visible, "  ")).toEqual({ kind: "all" });
  });
  it("accepts only a visible id and returns the server's own value", () => {
    expect(resolveSelectedProduct(visible, A.toUpperCase())).toEqual({
      kind: "product",
      productId: A,
    });
  });
  it("fails closed for unknown ids, injection-shaped input and repeated params", () => {
    expect(resolveSelectedProduct(visible, B)).toEqual({ kind: "invalid" });
    expect(resolveSelectedProduct(visible, `${A}' OR 1=1 --`)).toEqual({ kind: "invalid" });
    expect(resolveSelectedProduct(visible, [A, B])).toEqual({ kind: "invalid" });
    expect(resolveSelectedProduct([], A)).toEqual({ kind: "invalid" });
  });
});

describe("describeCostSummary", () => {
  it("never shows $0 when every call is unknown", () => {
    const d = describeCostSummary({ knownUsd: 0, unknownCostCount: 7, allUnknown: true }, 30);
    expect(d.value).toBe("unknown");
    expect(d.tone).toBe("warn");
  });
  it("flags a known zero as possibly unpriced", () => {
    const d = describeCostSummary({ knownUsd: 0, unknownCostCount: 0, allUnknown: false }, 30);
    expect(d.value).toBe("$0.00");
    expect(d.caption).toMatch(/unpriced/);
  });
  it("formats a known total and notes excluded unknowns", () => {
    const d = describeCostSummary({ knownUsd: 1.234, unknownCostCount: 2, allUnknown: false }, 30);
    expect(d.value).toBe("$1.23");
    expect(d.caption).toMatch(/2 call\(s\) with unknown cost/);
  });
});

// A scripted client: matches queries by substring so the test does not depend
// on the exact BEGIN/set_config ordering.
function scriptedPool(handlers: Record<string, () => { rows: unknown[] } | Error>) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      for (const [needle, handler] of Object.entries(handlers)) {
        if (sql.includes(needle)) {
          const r = handler();
          if (r instanceof Error) throw r;
          return r;
        }
      }
      return { rows: [] };
    }),
    release: vi.fn(),
  } as unknown as PoolClient;
  return { pool: { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool, client, calls };
}

describe("getProductsHome", () => {
  it("reads each section under the product GUC and shapes the result", async () => {
    const { pool, calls, client } = scriptedPool({
      "FROM products": () => ({
        rows: [{ name: "TTS web app", slug: "tts", autonomy_default: "off" }],
      }),
      "FROM repo_connections": () => ({
        rows: [{ repo_full_name: "o/r", default_branch: "main", status: "active" }],
      }),
      "FROM findings": () => ({
        rows: [
          {
            state: "detected",
            severity: "critical",
            n: 5,
            latest: new Date("2026-12-01T00:00:00Z"),
          },
        ],
      }),
      "FROM fix_attempts": () => ({ rows: [{ status: "failed", n: 4 }] }),
      "FROM pull_requests": () => ({ rows: [] }),
      "FROM repo_snapshots": () => ({ rows: [{ latest: new Date("2026-11-30T00:00:00Z") }] }),
    });
    const out = await getProductsHome(pool, [A]);
    expect(out).toHaveLength(1);
    const entry = out[0];
    expect(entry.status).toBe("ready");
    if (entry.status !== "ready") return;
    expect(entry.product.name).toBe("TTS web app");
    expect(entry.product.findings).toEqual({
      available: true,
      value: expect.objectContaining({ open: 5, openCritical: 5 }),
    });
    expect(entry.product.pullRequests).toEqual({ available: true, value: { total: 0, draft: 0 } });
    expect(entry.product.lastRepoInspection).toEqual({
      available: true,
      value: "2026-11-30T00:00:00.000Z",
    });
    // Every section sets the GUC to the server-pinned id, and no SQL embeds it.
    const guc = calls.filter((c) => c.sql.includes("set_config('app.current_product'"));
    expect(guc.length).toBe(6);
    expect(guc.every((c) => c.params?.[0] === A)).toBe(true);
    expect(calls.every((c) => !c.sql.includes(A))).toBe(true);
    expect(client.release).toHaveBeenCalled();
  });

  it("reports a missing table as unavailable, not as zero", async () => {
    const missing = Object.assign(new Error('relation "fix_attempts" does not exist'), {
      code: "42P01",
    });
    const { pool } = scriptedPool({
      "FROM products": () => ({ rows: [{ name: "P", slug: "p", autonomy_default: "off" }] }),
      "FROM fix_attempts": () => missing,
    });
    const [entry] = await getProductsHome(pool, [A]);
    if (entry.status !== "ready") throw new Error("expected ready");
    expect(entry.product.fixAttempts).toEqual({ available: false });
    expect(entry.product.findings.available).toBe(true);
  });

  it("returns unavailable when the product row cannot be read, and rethrows other errors", async () => {
    const { pool } = scriptedPool({ "FROM products": () => ({ rows: [] }) });
    await expect(getProductsHome(pool, [A])).resolves.toEqual([
      { status: "unavailable", productId: A },
    ]);

    const { pool: bad } = scriptedPool({ "FROM products": () => new Error("connection reset") });
    await expect(getProductsHome(bad, [A])).rejects.toThrow("connection reset");
  });
});

describe("readCostOrUnavailable", () => {
  it("returns the cost when the read succeeds", async () => {
    const cost = { knownUsd: 1, unknownCostCount: 0, allUnknown: false };
    await expect(readCostOrUnavailable(async () => cost)).resolves.toEqual({
      available: true,
      cost,
    });
  });
  it("maps a missing view (42P01) to unavailable, never to zero", async () => {
    const missing = Object.assign(new Error("relation does not exist"), { code: "42P01" });
    await expect(
      readCostOrUnavailable(async () => {
        throw missing;
      })
    ).resolves.toEqual({ available: false });
  });
  it("rethrows every other error", async () => {
    await expect(
      readCostOrUnavailable(async () => {
        throw new Error("connection reset");
      })
    ).rejects.toThrow("connection reset");
  });
});
