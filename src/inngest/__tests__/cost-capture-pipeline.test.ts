import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import { triageOneTicket } from "../ticket-triage";
import { respondOneTicket, type FreeScoutDelivery } from "../ticket-respond";
import { learnFromResolvedTicket } from "../kb-learn";
import {
  COST_WRITE_TIMEOUT_MS,
  _resetCostCaptureCounters,
  _resetCostPool,
  costCaptureCounters,
} from "../cost-capture";
import { makeClient, makePool } from "./helpers";

/**
 * ADR-0012 PR 2 — pipeline-level cost capture tests (Security Lead condition 5):
 * a throwing and a hanging cost insert must still leave the ticket at its normal
 * final state with exactly one FreeScout note, and the cost write must happen
 * BEFORE deliver()/state writes, scoped to the invocation's tenant/project.
 */

const TRIAGE_JSON =
  '{"urgency":"high","category":"auth","routing":"engineering","reasoning":"Login degraded"}';

function stubFetch(content: string, headers: Record<string, string>) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    json: async () => ({ choices: [{ message: { content } }] }),
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const GOOD_HEADERS = { "x-litellm-response-cost": "0.0031", "x-litellm-call-id": "call-abc-1" };

const triageTxns = () => [
  { rows: [] },
  { rows: [] },
  { rows: [] },
  { rows: [{ id: "t1", title: "Login broken", body: "Cannot login", state: "new" }] },
  { rows: [] }, // COMMIT
  { rows: [] },
  { rows: [] },
  { rows: [] },
  { rows: [] }, // UPDATE
  { rows: [] },
  { rows: [] }, // audit
  { rows: [] }, // COMMIT
];

const respondTxns = () => [
  { rows: [] },
  { rows: [] },
  { rows: [] },
  {
    rows: [
      {
        id: "t1",
        title: "Login broken",
        body: "x",
        urgency: "high",
        category: "auth",
        routing: "engineering",
        state: "triaged",
        freescout_conversation_id: "42",
      },
    ],
  },
  { rows: [] },
  { rows: [] },
  { rows: [] },
  { rows: [] },
  { rows: [] },
  { rows: [] },
  { rows: [] },
  { rows: [] },
];

function queries(client: PoolClient): [string, unknown[]?][] {
  return (client.query as ReturnType<typeof vi.fn>).mock.calls as [string, unknown[]?][];
}

function throwingCostPool(): { pool: Pool; client: PoolClient } {
  const client = makeClient([]);
  (client.query as ReturnType<typeof vi.fn>).mockImplementation((q: string) =>
    q.includes("INSERT INTO agent_cost_events")
      ? Promise.reject(new Error("cost db down"))
      : Promise.resolve({ rows: [] })
  );
  return { pool: makePool(client), client };
}

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("LITELLM_URL", "https://litellm.test");
  vi.stubEnv("LITELLM_MASTER_KEY", "test-key");
  _resetCostCaptureCounters();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  _resetCostPool();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("ticket-triage cost capture", () => {
  it("records one cost row scoped to the invocation, before the state write, on a separate connection", async () => {
    const order: string[] = [];
    const stateClient = makeClient(triageTxns());
    const origQ = stateClient.query as unknown as (q: string, p?: unknown[]) => unknown;
    const wrapped = vi.fn().mockImplementation((q: string, p?: unknown[]) => {
      if (q.includes("UPDATE tickets")) order.push("state-update");
      return origQ(q, p);
    });
    (stateClient as unknown as { query: unknown }).query = wrapped;

    const costClient = makeClient([]);
    const costQ = costClient.query as unknown as (q: string, p?: unknown[]) => unknown;
    (costClient as unknown as { query: unknown }).query = vi
      .fn()
      .mockImplementation((q: string, p?: unknown[]) => {
        if (q.includes("INSERT INTO agent_cost_events")) order.push("cost-insert");
        return costQ(q, p);
      });
    _resetCostPool(makePool(costClient));

    stubFetch(TRIAGE_JSON, GOOD_HEADERS);
    const result = await triageOneTicket(makePool(stateClient), "t1", "proj-1", "tenant-1");

    expect("urgency" in result && result.urgency).toBe("high");
    expect(order).toEqual(["cost-insert", "state-update"]);
    const insert = queries(costClient).find(([q]) => q.includes("INSERT INTO agent_cost_events"))!;
    expect(insert[1]).toEqual([
      "proj-1",
      "tenant-1",
      "t1",
      "call-abc-1",
      "ticket-triage",
      "0.0031",
      "litellm_header",
    ]);
    // The cost insert never touched the state/audit connection.
    expect(queries(stateClient).some(([q]) => q.includes("agent_cost_events"))).toBe(false);
  });

  it("a THROWING cost insert still ends at state=triaged", async () => {
    const stateClient = makeClient(triageTxns());
    _resetCostPool(throwingCostPool().pool);
    stubFetch(TRIAGE_JSON, GOOD_HEADERS);

    const result = await triageOneTicket(makePool(stateClient), "t1", "proj-1", "tenant-1");

    expect("urgency" in result).toBe(true);
    const calls = queries(stateClient);
    expect(calls.some(([q]) => q.includes("UPDATE tickets SET state = 'triaged'"))).toBe(true);
    expect(calls.some(([q]) => q.includes("INSERT INTO audit_log"))).toBe(true);
    expect(costCaptureCounters.writeFailures).toBe(1);
  });

  it("a HANGING cost write still ends at state=triaged (bounded)", async () => {
    vi.useFakeTimers();
    const stateClient = makeClient(triageTxns());
    _resetCostPool({ connect: vi.fn(() => new Promise(() => {})) } as unknown as Pool);
    stubFetch(TRIAGE_JSON, GOOD_HEADERS);

    const p = triageOneTicket(makePool(stateClient), "t1", "proj-1", "tenant-1");
    await vi.advanceTimersByTimeAsync(COST_WRITE_TIMEOUT_MS + 1);
    const result = await p;

    expect("urgency" in result).toBe(true);
    expect(
      queries(stateClient).some(([q]) => q.includes("UPDATE tickets SET state = 'triaged'"))
    ).toBe(true);
    expect(costCaptureCounters.writeFailures).toBe(1);
  });
});

describe("ticket-respond cost capture", () => {
  it("records cost BEFORE deliver, scoped to the invocation, and delivers exactly once", async () => {
    const order: string[] = [];
    const costClient = makeClient([]);
    const costQ = costClient.query as unknown as (q: string, p?: unknown[]) => unknown;
    (costClient as unknown as { query: unknown }).query = vi
      .fn()
      .mockImplementation((q: string, p?: unknown[]) => {
        if (q.includes("INSERT INTO agent_cost_events")) order.push("cost-insert");
        return costQ(q, p);
      });
    _resetCostPool(makePool(costClient));

    const deliver = vi.fn<FreeScoutDelivery>().mockImplementation(async () => {
      order.push("deliver");
    });
    stubFetch("Sorry about that.", GOOD_HEADERS);
    const stateClient = makeClient(respondTxns());

    const result = await respondOneTicket(
      makePool(stateClient),
      deliver,
      "t1",
      "proj-1",
      "tenant-1"
    );

    expect(result).toEqual({ state: "responded", conversation_id: "42" });
    expect(order).toEqual(["cost-insert", "deliver"]);
    expect(deliver).toHaveBeenCalledTimes(1);
    const insert = queries(costClient).find(([q]) => q.includes("INSERT INTO agent_cost_events"))!;
    expect(insert[1]).toEqual([
      "proj-1",
      "tenant-1",
      "t1",
      "call-abc-1",
      "ticket-respond",
      "0.0031",
      "litellm_header",
    ]);
  });

  it("a THROWING cost insert still ends at state=responded with exactly one note", async () => {
    _resetCostPool(throwingCostPool().pool);
    const deliver = vi.fn<FreeScoutDelivery>().mockResolvedValue(undefined);
    stubFetch("Sorry about that.", GOOD_HEADERS);
    const stateClient = makeClient(respondTxns());

    const result = await respondOneTicket(
      makePool(stateClient),
      deliver,
      "t1",
      "proj-1",
      "tenant-1"
    );

    expect(result).toEqual({ state: "responded", conversation_id: "42" });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(
      queries(stateClient).some(([q]) => q.includes("UPDATE tickets SET state = 'responded'"))
    ).toBe(true);
  });

  it("a HANGING cost write still ends at state=responded with exactly one note", async () => {
    vi.useFakeTimers();
    _resetCostPool({ connect: vi.fn(() => new Promise(() => {})) } as unknown as Pool);
    const deliver = vi.fn<FreeScoutDelivery>().mockResolvedValue(undefined);
    stubFetch("Sorry about that.", GOOD_HEADERS);
    const stateClient = makeClient(respondTxns());

    const p = respondOneTicket(makePool(stateClient), deliver, "t1", "proj-1", "tenant-1");
    await vi.advanceTimersByTimeAsync(COST_WRITE_TIMEOUT_MS + 1);
    const result = await p;

    expect(result).toEqual({ state: "responded", conversation_id: "42" });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(
      queries(stateClient).some(([q]) => q.includes("UPDATE tickets SET state = 'responded'"))
    ).toBe(true);
  });
});

describe("kb-learn cost capture", () => {
  it("records cost scoped to the invocation and still inserts the article when the cost write throws", async () => {
    const { pool: costPool, client: costClient } = throwingCostPool();
    _resetCostPool(costPool);
    stubFetch(
      JSON.stringify({ title: "Auth: reset email missing", body: "Re-sent after re-verifying." }),
      GOOD_HEADERS
    );
    const stateClient = makeClient([]);
    (stateClient.query as ReturnType<typeof vi.fn>).mockImplementation((q: string) => {
      if (q.includes("FROM tickets"))
        return Promise.resolve({
          rows: [
            {
              id: "t1",
              title: "Reset email missing",
              body: "none",
              urgency: "normal",
              category: "auth",
              routing: "support",
            },
          ],
        });
      if (q.includes("INSERT INTO kb_articles")) return Promise.resolve({ rows: [{ id: "kb1" }] });
      return Promise.resolve({ rows: [] });
    });

    const result = await learnFromResolvedTicket(makePool(stateClient), "t1", "proj-1", "tenant-1");

    expect(result).toEqual({ created: true, title: "Auth: reset email missing" });
    const insert = queries(costClient).find(([q]) => q.includes("INSERT INTO agent_cost_events"))!;
    expect(insert[1]).toEqual([
      "proj-1",
      "tenant-1",
      "t1",
      "call-abc-1",
      "kb-learn",
      "0.0031",
      "litellm_header",
    ]);
    expect(queries(stateClient).some(([q]) => q.includes("INSERT INTO kb_articles"))).toBe(true);
  });
});
