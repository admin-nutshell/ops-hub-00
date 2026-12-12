import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import {
  COST_CEILING_USD,
  COST_WRITE_TIMEOUT_MS,
  describeCostShape,
  _resetCostCaptureCounters,
  _resetCostPool,
  costCaptureCounters,
  parseCostHeader,
  readLlmCostHeaders,
  recordLlmCost,
  validateCallId,
} from "../cost-capture";
import { makeClient, makePool } from "./helpers";

/**
 * ADR-0012 PR 2 — cost-capture unit tests (header parsing, call-id validation,
 * insert scoping/idempotency, failure isolation of the write itself). Pipeline-level
 * isolation (triage/respond still reach their final state) is in
 * cost-capture-pipeline.test.ts.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("parseCostHeader", () => {
  it.each([
    "0",
    "0.0",
    "0.000123",
    "0.123456789012",
    "1",
    "4.99",
    "5",
    "5.0",
    "1e-3",
    "8.1e-05",
    "2.5E-10",
    "0.00028529999999999997",
    "1.5e-05",
    "0.1234567890123456789012345", // 25 fractional digits
    "1e-99",
  ])("accepts %s within the ceiling", (raw) => {
    expect(Number(raw)).toBeLessThanOrEqual(COST_CEILING_USD);
    expect(parseCostHeader(raw)).toEqual({ cost: raw, source: "litellm_header" });
  });

  it("treats a true zero as a real cost, not absent", () => {
    expect(parseCostHeader("0")).toEqual({ cost: "0", source: "litellm_header" });
  });

  it.each([undefined, null, ""])("absent (%s) => NULL cost, source 'absent'", (raw) => {
    expect(parseCostHeader(raw as string | undefined)).toEqual({ cost: null, source: "absent" });
  });

  it.each([
    "0x1f",
    "1E3",
    "1e+3",
    "1e3",
    "1e-",
    "1e-100",
    "1e--3",
    "e-3",
    "-0.5",
    "-1",
    "+1",
    " 1",
    "1 ",
    ".5",
    "1.",
    "NaN",
    "Infinity",
    "abc",
    "1,5",
    "0.12345678901234567890123456", // 26 fractional digits
    "1234567", // 7 integer digits
  ])("malformed %j => NULL cost, source 'invalid'", (raw) => {
    expect(parseCostHeader(raw)).toEqual({ cost: null, source: "invalid" });
  });

  it("an exponent form is still subject to the ceiling", () => {
    expect(parseCostHeader("9e-0")).toEqual({ cost: null, source: "invalid" });
    expect(parseCostHeader("1e-3")).toEqual({ cost: "1e-3", source: "litellm_header" });
  });

  it("over the $5 ceiling => invalid", () => {
    expect(parseCostHeader("5.000001")).toEqual({ cost: null, source: "invalid" });
    expect(parseCostHeader("100")).toEqual({ cost: null, source: "invalid" });
  });
});

describe("validateCallId", () => {
  it("keeps a well-formed id", () => {
    expect(validateCallId("abc-123_DEF")).toBe("abc-123_DEF");
    expect(validateCallId("a".repeat(128))).toBe("a".repeat(128));
  });

  it.each([undefined, null, "", "a".repeat(129), "has space", "semi;colon", "x'--", "é", "a/b"])(
    "falls back to a local UUID for %j",
    (raw) => {
      const id = validateCallId(raw as string | undefined);
      expect(id).toMatch(UUID_RE);
      expect(id).not.toBe(raw);
    }
  );
});

describe("readLlmCostHeaders", () => {
  it("returns {} for a response with no headers object (existing test stubs)", () => {
    expect(readLlmCostHeaders({ ok: true })).toEqual({});
    expect(readLlmCostHeaders(null)).toEqual({});
  });

  it("returns {} when neither header is present", () => {
    expect(readLlmCostHeaders({ headers: new Headers() })).toEqual({});
  });

  it("reads both headers case-insensitively", () => {
    const headers = new Headers({
      "X-LiteLLM-Response-Cost": "0.0042",
      "x-litellm-call-id": "call-1",
    });
    expect(readLlmCostHeaders({ headers })).toEqual({
      llmCost: { rawCost: "0.0042", rawCallId: "call-1" },
    });
  });
});

function costPool(client: PoolClient): Pool {
  return makePool(client);
}

describe("recordLlmCost", () => {
  beforeEach(() => {
    _resetCostCaptureCounters();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    _resetCostPool();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("inserts with the invocation's tenant/project, ON CONFLICT DO NOTHING, in its own txn", async () => {
    const client = makeClient([]);
    _resetCostPool(costPool(client));

    await recordLlmCost({
      traceName: "ticket-triage",
      tenantId: "tenant-A",
      projectId: "project-A",
      ticketId: "ticket-1",
      llmCost: { rawCost: "0.0042", rawCallId: "call-xyz" },
    });

    const calls = (client.query as ReturnType<typeof vi.fn>).mock.calls as [string, unknown[]?][];
    const sqls = calls.map(([q]) => q);
    expect(sqls[0]).toBe("BEGIN");
    expect(sqls.some((q) => /SET LOCAL statement_timeout/.test(q))).toBe(true);
    expect(sqls.some((q) => /SET LOCAL lock_timeout/.test(q))).toBe(true);
    expect(sqls[sqls.length - 1]).toBe("COMMIT");

    const tenantGuc = calls.find(([q]) => q.includes("app.current_tenant"));
    const projectGuc = calls.find(([q]) => q.includes("app.current_project"));
    expect(tenantGuc![0]).toContain("set_config('app.current_tenant', $1, true)");
    expect(tenantGuc![1]).toEqual(["tenant-A"]);
    expect(projectGuc![1]).toEqual(["project-A"]);

    const insert = calls.find(([q]) => q.includes("INSERT INTO agent_cost_events"));
    expect(insert![0]).toContain("ON CONFLICT (litellm_request_id) DO NOTHING");
    expect(insert![0]).not.toMatch(/DO UPDATE/i);
    expect(insert![1]).toEqual([
      "project-A",
      "tenant-A",
      "ticket-1",
      "call-xyz",
      "ticket-triage",
      "0.0042",
      "litellm_header",
    ]);
    expect(costCaptureCounters.recorded).toBe(1);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("absent cost => NULL + 'absent', counted and logged once, call id falls back to UUID", async () => {
    const client = makeClient([]);
    _resetCostPool(costPool(client));

    await recordLlmCost({
      traceName: "kb-learn",
      tenantId: "t",
      projectId: "p",
      ticketId: "k",
    });

    const calls = (client.query as ReturnType<typeof vi.fn>).mock.calls as [string, unknown[]?][];
    const params = calls.find(([q]) => q.includes("INSERT INTO agent_cost_events"))![1]!;
    expect(params[3]).toMatch(UUID_RE);
    expect(params[5]).toBeNull();
    expect(params[6]).toBe("absent");
    expect(costCaptureCounters.costAbsent).toBe(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("logs only the SHAPE of a rejected cost, never any raw value characters", async () => {
    const client = makeClient([]);
    _resetCostPool(costPool(client));
    const raw = "7.31e+777SECRETxyz";
    await recordLlmCost({
      traceName: "ticket-respond",
      tenantId: "t",
      projectId: "p",
      ticketId: "k",
      llmCost: { rawCost: raw, rawCallId: "id-shape" },
    });
    const logged = (console.warn as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(logged).toContain(
      "len=18 int_digits=1 frac_digits=2 has_exponent=true first_char=digit"
    );
    for (const frag of ["7.31", "SECRET", "xyz", "777", "e+", raw]) {
      expect(logged).not.toContain(frag);
    }
    expect(describeCostShape("-1")).toBe(
      "len=2 int_digits=0 frac_digits=0 has_exponent=false first_char=other"
    );
    expect(costCaptureCounters.costInvalid).toBe(1);
  });

  it("invalid / over-ceiling cost => NULL + 'invalid', never 0, raw value not logged", async () => {
    const client = makeClient([]);
    _resetCostPool(costPool(client));
    await recordLlmCost({
      traceName: "ticket-respond",
      tenantId: "t",
      projectId: "p",
      ticketId: "k",
      llmCost: { rawCost: "1e3", rawCallId: "id-1" },
    });
    await recordLlmCost({
      traceName: "ticket-respond",
      tenantId: "t",
      projectId: "p",
      ticketId: "k",
      llmCost: { rawCost: "99.5", rawCallId: "id-2" },
    });
    const calls = (client.query as ReturnType<typeof vi.fn>).mock.calls as [string, unknown[]?][];
    const inserts = calls.filter(([q]) => q.includes("INSERT INTO agent_cost_events"));
    expect(inserts).toHaveLength(2);
    for (const [, params] of inserts) {
      expect(params![5]).toBeNull();
      expect(params![6]).toBe("invalid");
    }
    expect(costCaptureCounters.costInvalid).toBe(2);
    const logged = (console.warn as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(logged).not.toContain("1e3");
    expect(logged).not.toContain("99.5");
  });

  it("an insert that throws is swallowed, rolled back, and released", async () => {
    const client = makeClient([]);
    (client.query as ReturnType<typeof vi.fn>).mockImplementation((q: string) =>
      q.includes("INSERT INTO agent_cost_events")
        ? Promise.reject(new Error("db exploded"))
        : Promise.resolve({ rows: [] })
    );
    _resetCostPool(costPool(client));

    await expect(
      recordLlmCost({
        traceName: "ticket-triage",
        tenantId: "t",
        projectId: "p",
        ticketId: "k",
        llmCost: { rawCost: "0.01", rawCallId: "c" },
      })
    ).resolves.toBeUndefined();

    const sqls = (client.query as ReturnType<typeof vi.fn>).mock.calls.map(([q]) => q as string);
    expect(sqls).toContain("ROLLBACK");
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(costCaptureCounters.writeFailures).toBe(1);
  });

  it("a missing/unconfigured pool is swallowed", async () => {
    vi.stubEnv("OPS_HUB_APP_LOGIN_URL", "");
    _resetCostPool();
    await expect(
      recordLlmCost({ traceName: "kb-learn", tenantId: "t", projectId: "p", ticketId: "k" })
    ).resolves.toBeUndefined();
    expect(costCaptureCounters.writeFailures).toBe(1);
    vi.unstubAllEnvs();
  });

  it("a hanging connect is abandoned after the hard bound", async () => {
    vi.useFakeTimers();
    _resetCostPool({ connect: vi.fn(() => new Promise(() => {})) } as unknown as Pool);

    let settled = false;
    const p = recordLlmCost({
      traceName: "ticket-triage",
      tenantId: "t",
      projectId: "p",
      ticketId: "k",
    }).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(COST_WRITE_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    await p;
    expect(settled).toBe(true);
    expect(costCaptureCounters.writeFailures).toBe(1);
  });

  it("a hanging query is abandoned after the hard bound", async () => {
    vi.useFakeTimers();
    const client = makeClient([]);
    (client.query as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise(() => {}));
    _resetCostPool(costPool(client));

    const p = recordLlmCost({
      traceName: "ticket-respond",
      tenantId: "t",
      projectId: "p",
      ticketId: "k",
      llmCost: { rawCost: "0.01", rawCallId: "c" },
    });
    await vi.advanceTimersByTimeAsync(COST_WRITE_TIMEOUT_MS + 1);
    await expect(p).resolves.toBeUndefined();
    expect(costCaptureCounters.writeFailures).toBe(1);
    // The stuck connection is destroyed (release(true)), not returned to the pool.
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it("a connect that resolves after the timeout is destroyed untouched", async () => {
    vi.useFakeTimers();
    const client = makeClient([]);
    let resolveConnect!: (c: PoolClient) => void;
    _resetCostPool({
      connect: vi.fn(() => new Promise<PoolClient>((r) => (resolveConnect = r))),
    } as unknown as Pool);
    const p = recordLlmCost({
      traceName: "kb-learn",
      tenantId: "t",
      projectId: "p",
      ticketId: "k",
    });
    await vi.advanceTimersByTimeAsync(COST_WRITE_TIMEOUT_MS + 1);
    await p;
    resolveConnect(client);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.query).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it("an ON CONFLICT no-op (rowCount 0) counts as duplicate, not recorded", async () => {
    const client = makeClient([]);
    (client.query as ReturnType<typeof vi.fn>).mockImplementation((q: string) =>
      Promise.resolve(
        q.includes("INSERT INTO agent_cost_events") ? { rows: [], rowCount: 0 } : { rows: [] }
      )
    );
    _resetCostPool(costPool(client));
    await recordLlmCost({
      traceName: "ticket-triage",
      tenantId: "t",
      projectId: "p",
      ticketId: "k",
      llmCost: { rawCost: "0.01", rawCallId: "dup-1" },
    });
    expect(costCaptureCounters.duplicates).toBe(1);
    expect(costCaptureCounters.recorded).toBe(0);
    expect(client.release).toHaveBeenCalledWith(undefined);
  });
});
