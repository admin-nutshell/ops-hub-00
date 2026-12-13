import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import {
  DISPLAY_NAME_MAX_CHARS,
  ProfileNotMemberError,
  buildProfileAuditRow,
  formatLastSignIn,
  parseResetEmail,
  readDisplayName,
  updateDisplayName,
  validateDisplayName,
} from "../dashboardProfile";

const PROJECT = "11111111-2222-3333-4444-555555555555";
const USER = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

describe("validateDisplayName", () => {
  it("accepts ordinary names, trims, collapses spaces and normalises to NFC", () => {
    expect(validateDisplayName("  Haytham   A.  ")).toEqual({ ok: true, value: "Haytham A." });
    expect(validateDisplayName("Zoé")).toEqual({ ok: true, value: "Zoé" });
    expect(validateDisplayName("O'Brien-Smith, Jr.")).toEqual({
      ok: true,
      value: "O'Brien-Smith, Jr.",
    });
    expect(validateDisplayName("李雷")).toEqual({ ok: true, value: "李雷" });
  });

  it("allows an empty name (it clears the name)", () => {
    expect(validateDisplayName("")).toEqual({ ok: true, value: "" });
    expect(validateDisplayName("   ")).toEqual({ ok: true, value: "" });
  });

  it("counts code points, matching Postgres char_length: 80 pass, 81 fail", () => {
    expect(validateDisplayName("a".repeat(DISPLAY_NAME_MAX_CHARS))).toMatchObject({ ok: true });
    expect(validateDisplayName("a".repeat(DISPLAY_NAME_MAX_CHARS + 1))).toEqual({
      ok: false,
      reason: "too_long",
    });
    // 80 astral characters are 160 UTF-16 units but 80 code points: allowed.
    expect(validateDisplayName("\u{1F600}".repeat(80))).toMatchObject({ ok: true });
    expect(validateDisplayName("\u{1F600}".repeat(81))).toEqual({ ok: false, reason: "too_long" });
  });

  it("refuses an oversized raw input before normalising it", () => {
    expect(validateDisplayName("a".repeat(5000))).toEqual({ ok: false, reason: "too_long" });
  });

  it.each([
    ["line break", "a\nb"],
    ["tab", "a\tb"],
    ["NUL", "a\u0000b"],
    ["zero-width space", "a​b"],
    ["bidi override", "a‮b"],
    ["non-breaking space", "a b"],
    ["ideographic space inside", "a　b"],
    ["line separator", "a b"],
    ["angle bracket", "a<b"],
    ["angle bracket", "<script>"],
  ])("rejects %s", (_n, v) => {
    expect(validateDisplayName(v)).toEqual({ ok: false, reason: "invalid_chars" });
  });

  it("rejects non-text input", () => {
    for (const v of [undefined, null, 5, {}, ["a"], new Uint8Array(2)]) {
      expect(validateDisplayName(v)).toEqual({ ok: false, reason: "not_text" });
    }
  });
});

describe("parseResetEmail", () => {
  it("trims and lower-cases a plausible address", () => {
    expect(parseResetEmail("  Founder@Example.COM ")).toBe("founder@example.com");
  });
  it("returns null for anything else, without echoing it", () => {
    for (const v of [
      "",
      "a",
      "no-at-sign",
      "a b@c.d",
      "@@",
      null,
      undefined,
      5,
      "x".repeat(400) + "@a.b",
    ]) {
      expect(parseResetEmail(v)).toBeNull();
    }
  });
});

describe("formatLastSignIn", () => {
  it("formats an ISO timestamp in UTC", () => {
    expect(formatLastSignIn("2026-12-12T14:03:59.123Z")).toBe("2026-12-12 14:03 UTC");
  });
  it("says so when there is nothing usable", () => {
    for (const v of [null, undefined, "", "not a date"]) {
      expect(formatLastSignIn(v)).toBe("Not available");
    }
  });
});

describe("buildProfileAuditRow", () => {
  it("records actor user:<uuid>, the pinned project and {before, after}", () => {
    expect(
      buildProfileAuditRow({
        projectId: PROJECT,
        userId: USER.toUpperCase(),
        before: "A",
        after: "B",
      })
    ).toEqual({
      projectId: PROJECT,
      actor: `user:${USER}`,
      action: "profile.update",
      resourceId: USER,
      payload: { before: "A", after: "B" },
    });
  });
  it("refuses a user id that is not a uuid (never an anonymous profile row)", () => {
    expect(() =>
      buildProfileAuditRow({ projectId: PROJECT, userId: "x@y.z", before: "", after: "B" })
    ).toThrow();
  });
  it("clips an over-long value instead of storing it", () => {
    const row = buildProfileAuditRow({
      projectId: PROJECT,
      userId: USER,
      before: "a".repeat(500),
      after: "b",
    });
    expect([...row.payload.before]).toHaveLength(DISPLAY_NAME_MAX_CHARS);
  });
});

// ---------------------------------------------------------------------------
// Database functions, with a fake pool that records every statement
// ---------------------------------------------------------------------------

type Call = { sql: string; params?: unknown[] };

function fakePool(opts: {
  member?: boolean;
  profile?: { display_name: string } | null;
  failOn?: RegExp;
  failRollback?: boolean;
}) {
  const calls: Call[] = [];
  const released: unknown[] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (opts.failOn?.test(sql)) throw new Error("boom");
      if (opts.failRollback && sql === "ROLLBACK") throw new Error("rollback boom");
      if (/FROM dashboard_members/.test(sql)) {
        return { rowCount: opts.member === false ? 0 : 1, rows: [] };
      }
      if (/SELECT display_name FROM profiles/.test(sql)) {
        const p = opts.profile === undefined ? { display_name: "Old" } : opts.profile;
        return { rowCount: p ? 1 : 0, rows: p ? [p] : [] };
      }
      return { rowCount: 1, rows: [] };
    },
    release: (err?: unknown) => {
      released.push(err ?? "ok");
    },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  return { pool, calls, released };
}

const SCOPE = { projectId: PROJECT, userId: USER };

describe("updateDisplayName", () => {
  it("sets the GUCs first, re-checks membership, updates, audits, commits — in one transaction", async () => {
    const { pool, calls, released } = fakePool({});
    const r = await updateDisplayName(pool, SCOPE, "New");
    expect(r).toEqual({ changed: true, before: "Old", after: "New" });
    const sqls = calls.map((c) => c.sql);
    expect(sqls[0]).toBe("BEGIN");
    expect(sqls[1]).toContain("app.current_project");
    expect(calls[1].params).toEqual([PROJECT]);
    expect(sqls[2]).toContain("app.current_dashboard_user");
    expect(calls[2].params).toEqual([USER]);
    expect(sqls[3]).toContain("FROM dashboard_members");
    expect(sqls[4]).toContain("FOR UPDATE");
    expect(sqls[5]).toContain("UPDATE profiles SET display_name");
    expect(calls[5].params).toEqual([USER, "New"]);
    expect(sqls[6]).toContain("INSERT INTO audit_log");
    expect(calls[6].params).toEqual([
      PROJECT,
      `user:${USER}`,
      "profile.update",
      USER,
      JSON.stringify({ before: "Old", after: "New" }),
    ]);
    expect(sqls[7]).toBe("COMMIT");
    expect(released).toEqual(["ok"]);
  });

  it("never takes the user from anywhere but its scope argument, and parameterises the name", async () => {
    const { pool, calls } = fakePool({});
    await updateDisplayName(pool, SCOPE, "x'; DROP TABLE profiles; --");
    const update = calls.find((c) => c.sql.includes("UPDATE profiles"))!;
    expect(update.sql).not.toContain("DROP TABLE");
    expect(update.params).toEqual([USER, "x'; DROP TABLE profiles; --"]);
  });

  it("writes and audits nothing when the name is unchanged", async () => {
    const { pool, calls, released } = fakePool({ profile: { display_name: "Same" } });
    const r = await updateDisplayName(pool, SCOPE, "Same");
    expect(r.changed).toBe(false);
    expect(calls.some((c) => c.sql.includes("UPDATE profiles"))).toBe(false);
    expect(calls.some((c) => c.sql.includes("audit_log"))).toBe(false);
    expect(calls.at(-1)?.sql).toBe("ROLLBACK");
    expect(released).toEqual(["ok"]);
  });

  it("creates the row (with the audit row) for a member who has none", async () => {
    const { pool, calls } = fakePool({ profile: null });
    const r = await updateDisplayName(pool, SCOPE, "First");
    expect(r).toEqual({ changed: true, before: "", after: "First" });
    expect(calls.some((c) => c.sql.includes("INSERT INTO profiles"))).toBe(true);
    expect(calls.some((c) => c.sql.includes("INSERT INTO audit_log"))).toBe(true);
  });

  it("refuses a member who is not active in this project, and writes nothing", async () => {
    const { pool, calls, released } = fakePool({ member: false });
    await expect(updateDisplayName(pool, SCOPE, "New")).rejects.toBeInstanceOf(
      ProfileNotMemberError
    );
    expect(calls.some((c) => c.sql.includes("UPDATE profiles"))).toBe(false);
    expect(calls.some((c) => c.sql.includes("audit_log"))).toBe(false);
    expect(calls.at(-1)?.sql).toBe("ROLLBACK");
    expect(released).toEqual(["ok"]);
  });

  it("rolls the change back when the audit insert fails (no audit row, no change)", async () => {
    const { pool, calls, released } = fakePool({ failOn: /INSERT INTO audit_log/ });
    await expect(updateDisplayName(pool, SCOPE, "New")).rejects.toThrow("boom");
    expect(calls.map((c) => c.sql)).not.toContain("COMMIT");
    expect(calls.at(-1)?.sql).toBe("ROLLBACK");
    expect(released).toEqual(["ok"]);
  });

  it("destroys a connection that cannot even roll back", async () => {
    const { pool, released } = fakePool({ failOn: /INSERT INTO audit_log/, failRollback: true });
    await expect(updateDisplayName(pool, SCOPE, "New")).rejects.toThrow("boom");
    expect(released).toHaveLength(1);
    expect(released[0]).toBeInstanceOf(Error);
  });

  it("fails closed on a malformed scope before touching the pool", async () => {
    const { pool, calls } = fakePool({});
    await expect(updateDisplayName(pool, { projectId: "x", userId: USER }, "N")).rejects.toThrow();
    await expect(
      updateDisplayName(pool, { projectId: PROJECT, userId: "x" }, "N")
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe("readDisplayName", () => {
  it("reads inside a read-only transaction with the GUCs set", async () => {
    const { pool, calls } = fakePool({ profile: { display_name: "Zed" } });
    expect(await readDisplayName(pool, SCOPE)).toBe("Zed");
    expect(calls[0].sql).toBe("BEGIN READ ONLY");
    expect(calls[2].sql).toContain("app.current_dashboard_user");
    expect(calls.at(-1)?.sql).toBe("COMMIT");
  });
  it("returns an empty name when there is no row", async () => {
    const { pool } = fakePool({ profile: null });
    expect(await readDisplayName(pool, SCOPE)).toBe("");
  });
});
