import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { LEGACY_DASHBOARD_ACTOR, resolveWriteActor } from "../dashboardAuditActor";

/**
 * ADR-0011 PR 6 — the audit actor for existing dashboard writes.
 *
 * Part 1 tests the pure decision. Part 2 drives the real web/lib/writeQueries.ts
 * bindings (with the session gate and the pool faked) through the real
 * src/metrics/settingsWrite.ts SQL, and asserts the actor that reaches the
 * same-transaction audit_log INSERT.
 */

const USER = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const PROJECT = "00000000-0000-0000-0000-000000000003";
const TENANT = "00000000-0000-0000-0000-000000000030";
const FLAG_ID = "11111111-2222-3333-4444-555555555555";

describe("resolveWriteActor", () => {
  it("off keeps the legacy shared actor exactly", () => {
    expect(resolveWriteActor({ kind: "off" })).toEqual({ ok: true, actor: "dashboard" });
    expect(LEGACY_DASHBOARD_ACTOR).toBe("dashboard");
  });

  it("a member is user:<uuid> (lowercased, no email, no display name)", () => {
    expect(resolveWriteActor({ kind: "member", userId: USER.toUpperCase() })).toEqual({
      ok: true,
      actor: `user:${USER}`,
    });
    // Extra gate fields (email, role) never reach the actor.
    const gate = { kind: "member", userId: USER, email: "x@example.com", role: "owner" } as const;
    const r = resolveWriteActor(gate);
    expect(JSON.stringify(r)).not.toContain("example.com");
    expect(JSON.stringify(r)).not.toContain("owner");
  });

  it("a malformed user id fails closed instead of becoming an actor", () => {
    for (const userId of ["", "not-a-uuid", "user:evil", `${USER}'; DROP TABLE x;--`]) {
      expect(resolveWriteActor({ kind: "member", userId })).toEqual({
        ok: false,
        status: 503,
        message: "auth unavailable",
      });
    }
  });

  it("refusals keep the gate's existing statuses", () => {
    expect(resolveWriteActor({ kind: "unauthenticated" })).toEqual({
      ok: false,
      status: 401,
      message: "unauthenticated",
    });
    expect(resolveWriteActor({ kind: "forbidden" })).toEqual({
      ok: false,
      status: 403,
      message: "forbidden",
    });
    expect(resolveWriteActor({ kind: "unavailable" })).toEqual({
      ok: false,
      status: 503,
      message: "auth unavailable",
    });
  });
});

// ---------------------------------------------------------------------------
// Part 2 — the real bindings
// ---------------------------------------------------------------------------

type Gate =
  | { kind: "off" }
  | { kind: "member"; userId: string; email: string | null; role: string }
  | { kind: "unauthenticated" }
  | { kind: "forbidden" }
  | { kind: "unavailable" };

const h = vi.hoisted(() => ({
  gate: { kind: "off" } as Gate,
  queries: [] as [string, unknown[]?][],
  pool: null as unknown,
}));

vi.mock("../../../web/lib/auth", () => ({ requireMember: async () => h.gate }));
vi.mock("../../inngest/utils", () => ({
  createLazyPool: () => ({ get: () => h.pool }),
}));

function fakePool(): Pool {
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    h.queries.push([sql, params]);
    if (sql.includes("SELECT sla_config")) return { rows: [{ sla_config: { a: 1 } }] };
    if (sql.includes("UPDATE tenants")) return { rows: [{ sla_config: { a: 2 } }], rowCount: 1 };
    if (sql.includes("FROM agent_model_routing")) return { rows: [] };
    if (sql.includes("INSERT INTO agent_model_routing")) {
      return {
        rows: [{ id: "r1", primary_model: "m", fallback_model: null }],
        rowCount: 1,
      };
    }
    if (sql.includes("FROM feature_flags")) {
      return { rows: [{ id: FLAG_ID, enabled: false, rollout_percentage: 0 }] };
    }
    if (sql.includes("UPDATE feature_flags")) {
      return { rows: [{ id: FLAG_ID, enabled: true, rollout_percentage: 5 }], rowCount: 1 };
    }
    return { rows: [] };
  });
  return {
    connect: async () => ({ query, release: vi.fn() }),
  } as unknown as Pool;
}

type Origin = {
  originHeader: string | null;
  refererHeader: string | null;
  requestHost: string | null;
};
type WriteBindings = {
  writeSlaConfig: (body: unknown, origin: Origin) => Promise<unknown>;
  writeModelRouting: (body: unknown, origin: Origin) => Promise<unknown>;
  writeFeatureFlagToggle: (body: unknown, origin: Origin) => Promise<unknown>;
};

const ORIGIN = {
  originHeader: "https://dash.example.com",
  refererHeader: null,
  requestHost: "dash.example.com",
};
const SLA_BODY = { response_target_minutes: 90 };
const FLAG_BODY = { id: FLAG_ID, enabled: true, rolloutPercentage: 5 };

function auditInserts() {
  return h.queries.filter(([sql]) => sql.includes("INSERT INTO audit_log"));
}

describe("writeQueries bindings stamp the audit actor", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    h.queries.length = 0;
    h.gate = { kind: "off" };
    h.pool = fakePool();
    process.env.POLLING_PROJECT_ID = PROJECT;
    process.env.POLLING_TENANT_ID = TENANT;
    process.env.DASHBOARD_AUTH = "off";
    delete process.env.DASHBOARD_ALLOWED_ORIGINS;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  async function bindings() {
    // `server-only` throws outside a Server Component. It is a web/ dependency
    // (not resolvable from here), so stub it by the path web/lib/ resolves it to.
    vi.doMock("server-only", () => ({}));
    try {
      const resolved = createRequire(join(process.cwd(), "web", "lib", "x.js")).resolve(
        "server-only"
      );
      vi.doMock(resolved, () => ({}));
    } catch {
      // web/ dependencies not installed: the bare-specifier mock above is enough.
    }
    // Computed specifier on purpose: the root tsconfig (rootDir: src) must not
    // pull web/ into its program, so tsc cannot follow a literal import here.
    const target = join(process.cwd(), "web", "lib", "writeQueries.ts");
    return (await import(/* @vite-ignore */ pathToFileURL(target).href)) as WriteBindings;
  }

  it("enforce + member: all three audited writes use user:<uuid>", async () => {
    process.env.DASHBOARD_AUTH = "enforce";
    process.env.DASHBOARD_ALLOWED_ORIGINS = "https://dash.example.com";
    const origin = { ...ORIGIN, originHeader: "https://dash.example.com" };
    h.gate = { kind: "member", userId: USER, email: "me@example.com", role: "owner" };
    const q = await bindings();

    await q.writeSlaConfig(SLA_BODY, origin);
    await q.writeModelRouting(
      { functionKey: "triage", primaryModel: "triage-model", fallbackModel: null },
      origin
    );
    await q.writeFeatureFlagToggle(FLAG_BODY, origin);

    const audits = auditInserts();
    expect(audits).toHaveLength(3);
    // SLA: ($1 project, $2 tenant, $3 actor ...); the other two: ($1 project, $2 actor ...).
    expect(audits[0][1]?.[2]).toBe(`user:${USER}`);
    expect(audits[1][1]?.[1]).toBe(`user:${USER}`);
    expect(audits[2][1]?.[1]).toBe(`user:${USER}`);
    // The routing row's updated_by convenience column carries the same actor.
    const upsert = h.queries.find(([sql]) => sql.includes("INSERT INTO agent_model_routing"))!;
    expect(upsert[1]?.[4]).toBe(`user:${USER}`);
    // No personal data reaches any audit parameter.
    expect(JSON.stringify(audits)).not.toContain("example.com");
  });

  it('off: the actor is still the literal "dashboard" for all three writes', async () => {
    const q = await bindings();
    await q.writeSlaConfig(SLA_BODY, ORIGIN);
    await q.writeModelRouting(
      { functionKey: "triage", primaryModel: "triage-model", fallbackModel: null },
      ORIGIN
    );
    await q.writeFeatureFlagToggle(FLAG_BODY, ORIGIN);
    const audits = auditInserts();
    expect(audits).toHaveLength(3);
    expect(audits[0][1]?.[2]).toBe("dashboard");
    expect(audits[1][1]?.[1]).toBe("dashboard");
    expect(audits[2][1]?.[1]).toBe("dashboard");
  });

  it("a spoofed actor in the body is ignored (extra keys never reach the audit row)", async () => {
    process.env.DASHBOARD_AUTH = "enforce";
    process.env.DASHBOARD_ALLOWED_ORIGINS = "https://dash.example.com";
    const origin = { ...ORIGIN, originHeader: "https://dash.example.com" };
    h.gate = { kind: "member", userId: USER, email: null, role: "owner" };
    const q = await bindings();

    await q.writeFeatureFlagToggle(
      { ...FLAG_BODY, actor: "user:attacker", updated_by: "root", userId: "attacker" },
      origin
    );
    await q.writeModelRouting(
      {
        functionKey: "triage",
        primaryModel: "triage-model",
        fallbackModel: null,
        actor: "user:attacker",
        updated_by: "root",
      },
      origin
    );
    // The SLA validator rejects unknown keys outright, so a spoof fails and writes nothing.
    await expect(
      q.writeSlaConfig({ ...SLA_BODY, actor: "user:attacker" }, origin)
    ).rejects.toMatchObject({ httpStatus: 400 });

    const audits = auditInserts();
    expect(audits).toHaveLength(2);
    expect(audits[0][1]?.[1]).toBe(`user:${USER}`);
    expect(audits[1][1]?.[1]).toBe(`user:${USER}`);
    expect(JSON.stringify(h.queries)).not.toContain("attacker");
    expect(JSON.stringify(h.queries)).not.toContain('"root"');
  });

  it("a spoofed actor header is ignored (origin info carries no actor channel)", async () => {
    // RequestOriginInfo is the only request-derived input the bindings accept
    // besides the body; extra header-ish fields must not become the actor.
    process.env.DASHBOARD_AUTH = "enforce";
    process.env.DASHBOARD_ALLOWED_ORIGINS = "https://dash.example.com";
    const origin = {
      originHeader: "https://dash.example.com",
      refererHeader: null,
      requestHost: null,
      "x-actor": "user:attacker",
      actor: "user:attacker",
    } as Origin;
    h.gate = { kind: "member", userId: USER, email: null, role: "owner" };
    const q = await bindings();
    await q.writeFeatureFlagToggle(FLAG_BODY, origin);
    expect(auditInserts()[0][1]?.[1]).toBe(`user:${USER}`);
    expect(JSON.stringify(h.queries)).not.toContain("attacker");
  });

  it.each([
    [{ kind: "unauthenticated" } as Gate, 401],
    [{ kind: "forbidden" } as Gate, 403],
    [{ kind: "unavailable" } as Gate, 503],
  ])("enforce + %j is refused with %i and writes nothing", async (gate, status) => {
    process.env.DASHBOARD_AUTH = "enforce";
    process.env.DASHBOARD_ALLOWED_ORIGINS = "https://dash.example.com";
    const origin = { ...ORIGIN, originHeader: "https://dash.example.com" };
    h.gate = gate;
    const q = await bindings();
    await expect(q.writeSlaConfig(SLA_BODY, origin)).rejects.toMatchObject({ httpStatus: status });
    await expect(q.writeFeatureFlagToggle(FLAG_BODY, origin)).rejects.toMatchObject({
      httpStatus: status,
    });
    await expect(
      q.writeModelRouting(
        { functionKey: "triage", primaryModel: "triage-model", fallbackModel: null },
        origin
      )
    ).rejects.toMatchObject({ httpStatus: status });
    expect(h.queries).toHaveLength(0);
  });
});
