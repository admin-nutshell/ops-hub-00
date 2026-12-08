import { describe, expect, it, vi } from "vitest";
import { checkMembershipAndEnsureProfile } from "../dashboardMembership";

const PROJECT = "11111111-2222-3333-4444-555555555555";
const USER = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
/** Sign-in is the only caller that writes the profile row (F8). */
const SIGN_IN = { ensureProfile: true };

function fakePool(memberRows: { role: string }[], opts: { failOn?: RegExp } = {}) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (opts.failOn && opts.failOn.test(sql)) throw new Error("boom");
      if (/FROM dashboard_members/.test(sql))
        return { rowCount: memberRows.length, rows: memberRows };
      return { rowCount: 0, rows: [] };
    }),
    release: vi.fn(),
  };
  const pool = { connect: vi.fn(async () => client) };
  return { pool, client, calls };
}

describe("checkMembershipAndEnsureProfile", () => {
  it("sets both GUCs transaction-locally BEFORE reading, then creates the profile lazily", async () => {
    const { pool, client, calls } = fakePool([{ role: "owner" }]);
    expect(
      await checkMembershipAndEnsureProfile(
        pool as never,
        { projectId: PROJECT, userId: USER },
        SIGN_IN
      )
    ).toEqual({
      member: true,
      role: "owner",
    });
    const sqls = calls.map((c) => c.sql);
    expect(sqls[0]).toBe("BEGIN");
    expect(calls[1]).toEqual({
      sql: "SELECT set_config('app.current_project', $1, true)",
      params: [PROJECT],
    });
    expect(calls[2]).toEqual({
      sql: "SELECT set_config('app.current_dashboard_user', $1, true)",
      params: [USER],
    });
    expect(sqls[3]).toMatch(
      /SELECT role FROM dashboard_members\s+WHERE user_id = \$1 AND project_id = \$2 AND disabled_at IS NULL/
    );
    expect(calls[3].params).toEqual([USER, PROJECT]);
    expect(sqls[4]).toBe(
      "INSERT INTO profiles (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING"
    );
    expect(sqls[5]).toBe("COMMIT");
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("denies and never touches profiles when there is no active membership row (F11)", async () => {
    const { pool, calls } = fakePool([]);
    expect(
      await checkMembershipAndEnsureProfile(
        pool as never,
        { projectId: PROJECT, userId: USER },
        SIGN_IN
      )
    ).toEqual({
      member: false,
    });
    expect(calls.some((c) => /profiles/.test(c.sql))).toBe(false);
    expect(calls.at(-1)?.sql).toBe("ROLLBACK");
  });

  it("releases the client on the non-member path (no pool leak)", async () => {
    const { pool, client } = fakePool([]);
    await checkMembershipAndEnsureProfile(
      pool as never,
      { projectId: PROJECT, userId: USER },
      SIGN_IN
    );
    expect(client.release).toHaveBeenCalledOnce();
    expect(client.release).toHaveBeenCalledWith();
  });

  it("with ensureProfile:false (the per-request gate) it reads only and never writes profiles (F8)", async () => {
    const { pool, client, calls } = fakePool([{ role: "viewer" }]);
    expect(
      await checkMembershipAndEnsureProfile(
        pool as never,
        { projectId: PROJECT, userId: USER },
        { ensureProfile: false }
      )
    ).toEqual({ member: true, role: "viewer" });
    expect(calls.some((c) => /profiles/.test(c.sql))).toBe(false);
    expect(calls.at(-1)?.sql).toBe("COMMIT");
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("denies when more than one row comes back (never guess)", async () => {
    const { pool } = fakePool([{ role: "owner" }, { role: "owner" }]);
    expect(
      (
        await checkMembershipAndEnsureProfile(
          pool as never,
          { projectId: PROJECT, userId: USER },
          SIGN_IN
        )
      ).member
    ).toBe(false);
  });

  it.each([
    ["empty project", "", USER],
    ["placeholder-shaped junk", "00000000-0000-0000-0000-00000000000", USER],
    ["non-uuid user", PROJECT, "x@y.z"],
    ["sql in user", PROJECT, "'; drop table x; --"],
  ])("refuses %s without opening a connection", async (_l, projectId, userId) => {
    const { pool } = fakePool([{ role: "owner" }]);
    expect(
      (await checkMembershipAndEnsureProfile(pool as never, { projectId, userId }, SIGN_IN)).member
    ).toBe(false);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it("rolls back, releases and rethrows on a database error", async () => {
    const { pool, client, calls } = fakePool([{ role: "owner" }], {
      failOn: /FROM dashboard_members/,
    });
    await expect(
      checkMembershipAndEnsureProfile(pool as never, { projectId: PROJECT, userId: USER }, SIGN_IN)
    ).rejects.toThrow("boom");
    expect(calls.at(-1)?.sql).toBe("ROLLBACK");
    expect(client.release).toHaveBeenCalledOnce();
    expect(client.release).toHaveBeenCalledWith();
  });

  it("destroys the connection (release(err)) when ROLLBACK itself fails (F8)", async () => {
    const { pool, client } = fakePool([{ role: "owner" }], {
      failOn: /FROM dashboard_members|ROLLBACK/,
    });
    await expect(
      checkMembershipAndEnsureProfile(pool as never, { projectId: PROJECT, userId: USER }, SIGN_IN)
    ).rejects.toThrow("boom");
    expect(client.release).toHaveBeenCalledOnce();
    expect(client.release.mock.calls[0][0]).toBeInstanceOf(Error);
  });
});
