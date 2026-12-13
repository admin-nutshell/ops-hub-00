import { describe, expect, it } from "vitest";
import { AuthThrottle, DEFAULT_LIMITS, SHARED_BUCKET, linkBucketKey } from "../authThrottle";
import {
  CONSUMED_SESSION_TTL_SECONDS,
  ConsumedSessions,
  SET_PASSWORD_WINDOW_SECONDS,
  checkSetPasswordGate,
} from "../dashboardEmailLink";
import {
  runConfirmEmailLink,
  runSetPassword,
  type ConfirmDeps,
  type SetPasswordDeps,
  type SetPasswordGateInput,
} from "../dashboardEmailLinkFlow";

// ADR-0011 PR 4b-ii F9: behaviour of the confirm and set-password flows,
// driven through fakes for every dependency (no network, no database).

const USER = "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b";
const SID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const HASH = "a".repeat(56);
const GOOD = "correct horse battery staple";

function jwt(payload: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256" })}.${b64(payload)}.sig`;
}

type Call = [string, ...unknown[]];

function confirmDeps(
  verify: ConfirmDeps["verifyOtp"],
  opts: {
    revokeOk?: boolean;
    throttle?: AuthThrottle;
    clearThrows?: boolean;
    markerThrows?: boolean;
  } = {}
) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const deps: ConfirmDeps = {
    verifyOtp: async (p) => {
      calls.push(["verifyOtp", p.type]);
      return verify(p);
    },
    setMarker: (v) => {
      calls.push(["setMarker", v]);
      if (opts.markerThrows) throw new Error("marker not written");
    },
    revokeSession: async () => {
      calls.push(["revokeSession"]);
      return opts.revokeOk ?? true;
    },
    clearAuthCookies: () => {
      calls.push(["clearAuthCookies"]);
      if (opts.clearThrows) throw new Error("cookie store gone");
    },
    audit: async (action, userId, detail) => {
      calls.push(["audit", action, userId, detail]);
    },
    throttle: opts.throttle ?? new AuthThrottle(),
    log: (l) => logs.push(l),
  };
  return { deps, calls, logs };
}

const link = { tokenHash: HASH, type: "recovery" as const };
const okSession =
  (claims: Record<string, unknown>, userId = USER) =>
  async () => ({
    data: { session: { access_token: jwt(claims) }, user: { id: userId } },
    error: null,
  });

describe("runConfirmEmailLink", () => {
  it("verifies, sets the marker bound to the session, audits, redirects", async () => {
    const { deps, calls } = confirmDeps(okSession({ sub: USER, session_id: SID }));
    const r = await runConfirmEmailLink(deps, { link, ipKey: SHARED_BUCKET });
    expect(r).toEqual({ kind: "redirect", to: "/auth/set-password" });
    expect(calls).toContainEqual(["setMarker", `recovery.${SID}`]);
    expect(calls).toContainEqual([
      "audit",
      "auth.email_link_verified",
      USER,
      { reason: "recovery" },
    ]);
    expect(calls.some((c) => c[0] === "revokeSession")).toBe(false);
  });

  it("F2: a created session that fails our check is revoked, audited, and gets no marker", async () => {
    for (const claims of [{ sub: USER }, { sub: "someone-else", session_id: SID }]) {
      const { deps, calls } = confirmDeps(okSession(claims), { revokeOk: false });
      const r = await runConfirmEmailLink(deps, { link, ipKey: SHARED_BUCKET });
      expect(r).toEqual({ kind: "error", error: "invalid" });
      expect(calls.some((c) => c[0] === "setMarker")).toBe(false);
      expect(calls).toContainEqual(["revokeSession"]);
      expect(calls).toContainEqual([
        "audit",
        "auth.email_link_failed",
        USER,
        { reason: "session_check_failed" },
      ]);
      expect(calls).toContainEqual([
        "audit",
        "auth.session_revoke_failed",
        USER,
        { reason: "session_check_failed" },
      ]);
    }
  });

  it("CodeRabbit #611 f: a marker write failure after verifyOtp still revokes the new session", async () => {
    for (const revokeOk of [true, false]) {
      const { deps, calls, logs } = confirmDeps(okSession({ sub: USER, session_id: SID }), {
        markerThrows: true,
        revokeOk,
      });
      const r = await runConfirmEmailLink(deps, { link, ipKey: SHARED_BUCKET });
      expect(r).toEqual({ kind: "error", error: "unavailable" });
      const names = calls.map((c) => c[0]);
      // Revoked after the failed marker write, and never reported as verified.
      expect(names.indexOf("revokeSession")).toBeGreaterThan(names.indexOf("setMarker"));
      expect(calls).toContainEqual([
        "audit",
        "auth.email_link_failed",
        USER,
        { reason: "marker_write_failed" },
      ]);
      expect(calls.some((c) => c[0] === "audit" && c[1] === "auth.email_link_verified")).toBe(
        false
      );
      expect(calls.some((c) => c[0] === "audit" && c[1] === "auth.session_revoke_failed")).toBe(
        !revokeOk
      );
      expect(logs).toEqual(["[dashboard-auth] link marker write failed"]);
    }
  });

  it("F4: Supabase unavailable is not a failed link; only status and code are logged", async () => {
    const { deps, calls, logs } = confirmDeps(async () => ({
      data: { session: null, user: null },
      error: { status: 503, code: "unexpected_failure", message: "secret detail" },
    }));
    const r = await runConfirmEmailLink(deps, { link, ipKey: SHARED_BUCKET });
    expect(r).toEqual({ kind: "error", error: "unavailable" });
    expect(calls.some((c) => c[0] === "audit")).toBe(false);
    expect(logs).toEqual([
      "[dashboard-auth] link check unavailable: status 503 code unexpected_failure",
    ]);
  });

  it("a refused link is 'invalid', audited anonymously, nothing revoked", async () => {
    const { deps, calls } = confirmDeps(async () => ({
      data: { session: null, user: null },
      error: { status: 403, code: "otp_expired" },
    }));
    const r = await runConfirmEmailLink(deps, { link, ipKey: SHARED_BUCKET });
    expect(r).toEqual({ kind: "error", error: "invalid" });
    expect(calls).toContainEqual(["audit", "auth.email_link_failed", null, { reason: "recovery" }]);
    expect(calls.some((c) => c[0] === "revokeSession")).toBe(false);
  });

  it("N3: a throw clears the auth cookies best-effort, even if that throws too", async () => {
    const { deps, calls } = confirmDeps(
      async () => {
        throw new Error("network");
      },
      { clearThrows: true }
    );
    const r = await runConfirmEmailLink(deps, { link, ipKey: SHARED_BUCKET });
    expect(r).toEqual({ kind: "error", error: "unavailable" });
    expect(calls).toContainEqual(["clearAuthCookies"]);
  });

  it("N1/N2: every admitted attempt counts in the link keyspace, not sign-in's", async () => {
    const t = new AuthThrottle({ ...DEFAULT_LIMITS, sharedMaxFailures: 3 });
    const { deps } = confirmDeps(okSession({ sub: USER, session_id: SID }), { throttle: t });
    for (let i = 0; i < 3; i += 1) {
      expect((await runConfirmEmailLink(deps, { link, ipKey: SHARED_BUCKET })).kind).toBe(
        "redirect"
      );
    }
    const blocked = confirmDeps(okSession({ sub: USER, session_id: SID }), { throttle: t });
    expect(await runConfirmEmailLink(blocked.deps, { link, ipKey: SHARED_BUCKET })).toEqual({
      kind: "error",
      error: "throttled",
    });
    expect(blocked.calls.some((c) => c[0] === "verifyOtp")).toBe(false);
    expect(t.inFlight()).toBe(0);
    // Sign-in's shared bucket is untouched.
    expect(t.reserve("em:x", SHARED_BUCKET).allowed).toBe(true);
    expect(linkBucketKey(SHARED_BUCKET)).not.toBe(SHARED_BUCKET);
  });
});

// ---------------------------------------------------------------------------

function setPwDeps(
  update: (pw: string) => Promise<{ error: unknown }>,
  opts: { member?: boolean | "throw"; othersOk?: boolean; consumed?: ConsumedSessions } = {}
) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const consumed = opts.consumed ?? new ConsumedSessions();
  const deps: SetPasswordDeps = {
    updatePassword: async (pw) => {
      calls.push(["updatePassword"]);
      return update(pw);
    },
    clearMarker: () => calls.push(["clearMarker"]),
    revokeOtherSessions: async () => {
      calls.push(["revokeOtherSessions"]);
      return opts.othersOk ?? true;
    },
    revokeSession: async () => {
      calls.push(["revokeSession"]);
      return true;
    },
    checkMembershipEnsureProfile: async (userId) => {
      calls.push(["membership", userId]);
      if (opts.member === "throw") throw new Error("db");
      return opts.member ?? true;
    },
    consumed,
    audit: async (action, userId, detail) => {
      calls.push(["audit", action, userId, detail]);
    },
    throttle: new AuthThrottle(),
    log: (l) => logs.push(l),
  };
  return { deps, calls, logs, consumed };
}

const gateOk: SetPasswordGateInput = { ok: true, type: "invite", userId: USER, sessionId: SID };
const ok = async () => ({ error: null });

describe("runSetPassword", () => {
  it("sets the password, consumes the session, revokes others, audits, then checks membership", async () => {
    const { deps, calls, consumed } = setPwDeps(ok);
    const r = await runSetPassword(deps, { gate: gateOk, password: GOOD, confirm: GOOD });
    expect(r).toEqual({ kind: "redirect", to: "/" });
    const order = calls.map((c) => c[0] + (c[0] === "audit" ? ":" + String(c[1]) : ""));
    expect(order).toEqual([
      "updatePassword",
      "clearMarker",
      "revokeOtherSessions",
      "audit:auth.invite_password_set",
      "membership",
    ]);
    expect(consumed.has(SID)).toBe(true);
  });

  it("refuses a gate failure, auditing under the user id when it is known (F5)", async () => {
    const { deps, calls } = setPwDeps(ok);
    const r = await runSetPassword(deps, {
      gate: { ok: false, reason: "not_otp", userId: USER },
      password: GOOD,
      confirm: GOOD,
    });
    expect(r).toEqual({ kind: "error", error: "refused" });
    expect(calls).toEqual([["audit", "auth.set_password_refused", USER, { reason: "not_otp" }]]);
  });

  it("F3: two concurrent submissions for one session — only one reaches Supabase", async () => {
    let release!: () => void;
    const slow = () =>
      new Promise<{ error: null }>((res) => {
        release = () => res({ error: null });
      });
    const consumed = new ConsumedSessions();
    const a = setPwDeps(slow, { consumed });
    const b = setPwDeps(ok, { consumed });
    const first = runSetPassword(a.deps, { gate: gateOk, password: GOOD, confirm: GOOD });
    const second = await runSetPassword(b.deps, { gate: gateOk, password: GOOD, confirm: GOOD });
    expect(second).toEqual({ kind: "error", error: "refused" });
    expect(b.calls.some((c) => c[0] === "updatePassword")).toBe(false);
    expect(b.calls).toContainEqual([
      "audit",
      "auth.set_password_refused",
      USER,
      { reason: "consumed" },
    ]);
    release();
    expect(await first).toEqual({ kind: "redirect", to: "/" });
    // And afterwards the gate itself refuses this session (page and action).
    expect(
      checkSetPasswordGate({
        claims: { sub: USER, session_id: SID, amr: [{ method: "otp", timestamp: 100 }] },
        marker: `invite.${SID}`,
        nowSeconds: 160,
        isConsumed: (s) => consumed.has(s),
      })
    ).toEqual({ ok: false, reason: "consumed" });
  });

  it("N6: same_password (e.g. a lost response) still consumes, revokes others and audits", async () => {
    const { deps, calls, consumed } = setPwDeps(async () => ({
      error: { status: 422, code: "same_password" },
    }));
    const r = await runSetPassword(deps, { gate: gateOk, password: GOOD, confirm: GOOD });
    expect(r).toEqual({ kind: "redirect", to: "/" });
    expect(calls).toContainEqual(["revokeOtherSessions"]);
    expect(calls).toContainEqual([
      "audit",
      "auth.invite_password_set",
      USER,
      { reason: "others_revoked", mode: "password_unchanged" },
    ]);
    expect(consumed.has(SID)).toBe(true);
  });

  it("weak_password and unavailable release the claim so the user can retry", async () => {
    for (const [error, want] of [
      [{ status: 422, code: "weak_password" }, "rejected"],
      [{ status: 503 }, "unavailable"],
    ] as const) {
      const { deps, consumed, calls } = setPwDeps(async () => ({ error }));
      const r = await runSetPassword(deps, { gate: gateOk, password: GOOD, confirm: GOOD });
      expect(r).toEqual({ kind: "error", error: want });
      expect(consumed.has(SID)).toBe(false);
      expect(calls.some((c) => c[0] === "revokeOtherSessions")).toBe(false);
    }
  });

  it("N5/N7: a non-password refusal logs status+code only and is audited once per window", async () => {
    const refused = async () => ({
      error: { status: 401, code: "reauthentication_needed", message: "has secrets" },
    });
    const { deps, calls, logs } = setPwDeps(refused);
    expect(await runSetPassword(deps, { gate: gateOk, password: GOOD, confirm: GOOD })).toEqual({
      kind: "error",
      error: "refused",
    });
    expect(await runSetPassword(deps, { gate: gateOk, password: GOOD, confirm: GOOD })).toEqual({
      kind: "error",
      error: "refused",
    });
    expect(logs[0]).toBe(
      "[dashboard-auth] credential update failed: status 401 code reauthentication_needed"
    );
    const audits = calls.filter((c) => c[0] === "audit");
    expect(audits).toEqual([
      ["audit", "auth.set_password_refused", USER, { reason: "update_refused" }],
    ]);
  });

  it("F8: a failed revoke of the other sessions gets its own audit row", async () => {
    const { deps, calls } = setPwDeps(ok, { othersOk: false });
    await runSetPassword(deps, { gate: gateOk, password: GOOD, confirm: GOOD });
    expect(calls).toContainEqual([
      "audit",
      "auth.session_revoke_failed",
      USER,
      { scope: "others" },
    ]);
  });

  it("a non-member's new session is revoked; a membership error is 'unavailable'", async () => {
    const no = setPwDeps(ok, { member: false });
    expect(await runSetPassword(no.deps, { gate: gateOk, password: GOOD, confirm: GOOD })).toEqual({
      kind: "error",
      error: "no_access",
    });
    expect(no.calls).toContainEqual(["revokeSession"]);
    expect(no.calls).toContainEqual([
      "audit",
      "auth.sign_in_denied",
      USER,
      { reason: "not_a_member" },
    ]);

    const err = setPwDeps(ok, { member: "throw" });
    expect(await runSetPassword(err.deps, { gate: gateOk, password: GOOD, confirm: GOOD })).toEqual(
      {
        kind: "error",
        error: "unavailable",
      }
    );
    expect(err.calls).toContainEqual(["revokeSession"]);
    // Fixed-shape log line, no details; the non-member path stays silent.
    expect(err.logs).toEqual(["[dashboard-auth] membership check failed"]);
    expect(no.logs).toEqual([]);
  });

  it("validates the new password before claiming or calling Supabase", async () => {
    const { deps, calls, consumed } = setPwDeps(ok);
    expect(
      await runSetPassword(deps, { gate: gateOk, password: "short", confirm: "short" })
    ).toEqual({
      kind: "error",
      error: "too_short",
    });
    expect(calls).toEqual([]);
    expect(consumed.has(SID)).toBe(false);
  });
});

describe("ConsumedSessions (F3)", () => {
  it("claim is exclusive; release frees a claim but never a consumed session; entries expire", () => {
    let t = 0;
    const c = new ConsumedSessions(1000, 10, () => t);
    expect(c.claim(SID)).toBe(true);
    expect(c.claim(SID.toUpperCase())).toBe(false);
    c.release(SID);
    expect(c.claim(SID)).toBe(true);
    c.consume(SID);
    c.release(SID);
    expect(c.has(SID)).toBe(true);
    t = 1000;
    expect(c.has(SID)).toBe(false);
    expect(c.claim(SID)).toBe(true);
  });

  it("#609 finding 1: the default TTL is the window plus 120 s", () => {
    expect(CONSUMED_SESSION_TTL_SECONDS).toBe(SET_PASSWORD_WINDOW_SECONDS + 120);
    let ms = 0;
    const c = new ConsumedSessions(undefined, 10, () => ms);
    c.consume(SID);
    ms = (SET_PASSWORD_WINDOW_SECONDS + 119) * 1000;
    expect(c.has(SID)).toBe(true);
    ms = (SET_PASSWORD_WINDOW_SECONDS + 120) * 1000;
    expect(c.has(SID)).toBe(false);
  });

  it("#609 finding 1: a consumed session stays refused for as long as the gate would admit it", () => {
    // Worst case: the otp timestamp is 60 s in the future (the gate's
    // clock-skew allowance), and the password is set at once (t = 0).
    const otpAt = 60;
    let nowS = 0;
    const c = new ConsumedSessions(undefined, 10, () => nowS * 1000);
    const gate = () =>
      checkSetPasswordGate({
        claims: { sub: USER, session_id: SID, amr: [{ method: "otp", timestamp: otpAt }] },
        marker: `invite.${SID}`,
        nowSeconds: nowS,
        isConsumed: (s) => c.has(s),
      });
    expect(gate().ok).toBe(true);
    expect(c.claim(SID)).toBe(true);
    c.consume(SID);
    // Every second the gate's own window would still admit the session, the
    // consumed record must refuse it.
    for (nowS = 0; nowS <= otpAt + SET_PASSWORD_WINDOW_SECONDS + 1; nowS += 1) {
      const g = gate();
      expect(g.ok, `t=${nowS}`).toBe(false);
    }
  });

  it("is size-capped", () => {
    const c = new ConsumedSessions(60_000, 3, () => 0);
    for (let i = 0; i < 10; i += 1) c.claim(`${i}`.padStart(8, "0") + SID.slice(8));
    expect(c.size()).toBeLessThanOrEqual(3);
  });
});
