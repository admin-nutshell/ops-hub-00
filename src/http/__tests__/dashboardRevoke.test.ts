import { describe, expect, it, vi } from "vitest";
import {
  isConfirmedRevocation,
  revokeSessionStrict,
  type RevokeClient,
  type RevokeError,
} from "../dashboardRevoke";

/** A fake client: `answers` are returned (or thrown) by successive revoke() calls. */
function fake(token: string | null | Error, answers: (RevokeError | Error)[]) {
  const revoke = vi.fn(async () => {
    const a = answers.shift();
    if (a instanceof Error) throw a;
    return { error: a ?? null };
  });
  const clearLocal = vi.fn();
  const client: RevokeClient = {
    getAccessToken: async () => {
      if (token instanceof Error) throw token;
      return token;
    },
    revoke,
    clearLocal,
  };
  return { client, revoke, clearLocal };
}

describe("isConfirmedRevocation", () => {
  it("confirms only no error or an already-gone session/user", () => {
    expect(isConfirmedRevocation(null)).toBe(true);
    expect(isConfirmedRevocation({ status: 403, code: "session_not_found" })).toBe(true);
    expect(isConfirmedRevocation({ status: 404, code: "user_not_found" })).toBe(true);
    for (const e of [
      { status: 403, code: "bad_jwt" },
      { status: 401 },
      { status: 404 },
      { status: 500, code: "unexpected_failure" },
      { status: 429, code: "over_request_rate_limit" },
      {},
    ]) {
      expect(isConfirmedRevocation(e), JSON.stringify(e)).toBe(false);
    }
  });
});

describe("revokeSessionStrict", () => {
  it("first call ok: true, one call, cookies cleared", async () => {
    const f = fake("tok", [null]);
    expect(await revokeSessionStrict(f.client)).toBe(true);
    expect(f.revoke).toHaveBeenCalledTimes(1);
    expect(f.revoke).toHaveBeenCalledWith("tok");
    expect(f.clearLocal).toHaveBeenCalledOnce();
  });

  it("first fails, retry ok: true", async () => {
    const f = fake("tok", [{ status: 502 }, null]);
    expect(await revokeSessionStrict(f.client)).toBe(true);
    expect(f.revoke).toHaveBeenCalledTimes(2);
  });

  it("session_not_found counts as revoked (an earlier request already did it)", async () => {
    const f = fake("tok", [{ status: 403, code: "session_not_found" }]);
    expect(await revokeSessionStrict(f.client)).toBe(true);
  });

  it("bad_jwt on every attempt: false, cookies still cleared", async () => {
    const f = fake("tok", [
      { status: 403, code: "bad_jwt" },
      { status: 403, code: "bad_jwt" },
    ]);
    expect(await revokeSessionStrict(f.client)).toBe(false);
    expect(f.revoke).toHaveBeenCalledTimes(2);
    expect(f.clearLocal).toHaveBeenCalledOnce();
  });

  it("no access token: false without any server call, cookies still cleared", async () => {
    const f = fake(null, []);
    expect(await revokeSessionStrict(f.client)).toBe(false);
    expect(f.revoke).not.toHaveBeenCalled();
    expect(f.clearLocal).toHaveBeenCalledOnce();
  });

  it("throws anywhere: false, never an exception", async () => {
    const thrown = fake("tok", [new Error("network"), new Error("network")]);
    expect(await revokeSessionStrict(thrown.client)).toBe(false);
    const noToken = fake(new Error("storage"), []);
    expect(await revokeSessionStrict(noToken.client)).toBe(false);
    const badClear = fake("tok", [null]);
    badClear.clearLocal.mockImplementation(() => {
      throw new Error("read-only cookies");
    });
    expect(await revokeSessionStrict(badClear.client)).toBe(true);
  });
});
