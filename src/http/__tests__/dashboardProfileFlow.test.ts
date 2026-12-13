import { describe, expect, it, vi } from "vitest";
import {
  AuthThrottle,
  DEFAULT_LIMITS,
  emailKey,
  resetBucketKey,
  resetEmailKey,
} from "../authThrottle";
import {
  FORGOT_MIN_DURATION_MS,
  runChangePassword,
  runForgotPassword,
  runSignOutEverywhere,
  verifyFailureKind,
  type ChangePasswordDeps,
  type ForgotPasswordDeps,
  type VerifyCurrentResult,
} from "../dashboardProfileFlow";

const USER = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const EMAIL = "founder@example.com";
const GOOD_NEW = "a-brand-new-passphrase";
const GOOD_CUR = "the-current-passphrase";

type Audit = [string, string | null, Record<string, string> | undefined];

function changeDeps(over: Partial<ChangePasswordDeps> = {}) {
  const order: string[] = [];
  const audits: Audit[] = [];
  const logs: string[] = [];
  const throttle = new AuthThrottle();
  const deps: ChangePasswordDeps = {
    verifyCurrent: vi.fn(async (): Promise<VerifyCurrentResult> => {
      order.push("verify");
      return { kind: "ok", userId: USER, tempRevoked: true };
    }),
    updatePassword: vi.fn(async () => {
      order.push("update");
      return { error: null };
    }),
    revokeOtherSessions: vi.fn(async () => {
      order.push("revokeOthers");
      return true;
    }),
    audit: async (a, u, d) => {
      order.push("audit:" + a);
      audits.push([a, u, d]);
    },
    throttle,
    log: (l) => logs.push(l),
    ...over,
  };
  return { deps, order, audits, logs, throttle };
}

const input = (over: Record<string, unknown> = {}) => ({
  userId: USER,
  email: EMAIL,
  current: GOOD_CUR,
  next: GOOD_NEW,
  confirm: GOOD_NEW,
  ipKey: "ip:1.2.3.4",
  ...over,
});

describe("runChangePassword", () => {
  it("re-checks the current password, THEN updates, THEN revokes the other sessions, then audits", async () => {
    const { deps, order, audits } = changeDeps();
    const r = await runChangePassword(deps, input());
    expect(r).toEqual({ kind: "ok", othersRevoked: true });
    expect(order).toEqual(["verify", "update", "revokeOthers", "audit:auth.password_change"]);
    expect(audits).toEqual([["auth.password_change", USER, { reason: "others_revoked" }]]);
    expect(deps.verifyCurrent).toHaveBeenCalledWith(GOOD_CUR);
    expect(deps.updatePassword).toHaveBeenCalledWith(GOOD_NEW);
  });

  it("never audits or logs a password", async () => {
    const { deps, audits, logs } = changeDeps({
      updatePassword: async () => ({
        error: { status: 422, code: "weak_password", message: GOOD_NEW },
      }),
    });
    await runChangePassword(deps, input());
    const text = JSON.stringify([audits, logs]);
    expect(text).not.toContain(GOOD_NEW);
    expect(text).not.toContain(GOOD_CUR);
    expect(text).not.toContain(EMAIL);
  });

  it("applies the new-password rules before spending a throttle slot or calling Supabase", async () => {
    for (const [over, error] of [
      [{ next: "short", confirm: "short" }, "too_short"],
      [{ next: "x".repeat(73), confirm: "x".repeat(73) }, "too_long"],
      [{ confirm: "different-passphrase" }, "mismatch"],
      [{ next: GOOD_CUR, confirm: GOOD_CUR }, "same"],
      [{ current: "" }, "current_incorrect"],
      [{ current: undefined }, "current_incorrect"],
      [{ current: "x".repeat(73) }, "current_incorrect"],
    ] as const) {
      const { deps, throttle } = changeDeps();
      expect(await runChangePassword(deps, input(over))).toEqual({ kind: "error", error });
      expect(deps.verifyCurrent).not.toHaveBeenCalled();
      expect(throttle.inFlight()).toBe(0);
    }
  });

  it("a wrong current password counts as a failure, is audited once per window, and never reaches updateUser", async () => {
    const { deps, audits, throttle } = changeDeps({
      verifyCurrent: async () => ({ kind: "invalid" }),
    });
    for (let i = 0; i < 2; i += 1) {
      expect(await runChangePassword(deps, input())).toEqual({
        kind: "error",
        error: "current_incorrect",
      });
    }
    expect(deps.updatePassword).not.toHaveBeenCalled();
    expect(audits).toEqual([["auth.password_change_refused", USER, { reason: "invalid_current" }]]);
    expect(throttle.inFlight()).toBe(0);
  });

  it("is throttled after repeated wrong current passwords, on the same per-email backoff as sign-in", async () => {
    const verify = vi.fn(async (): Promise<VerifyCurrentResult> => ({ kind: "invalid" }));
    const { deps, throttle } = changeDeps({ verifyCurrent: verify });
    for (let i = 0; i < 5; i += 1) await runChangePassword(deps, input());
    expect(await runChangePassword(deps, input())).toEqual({ kind: "error", error: "throttled" });
    // The same email key sign-in uses is now locked.
    expect(throttle.check(emailKey(EMAIL), "ip:other").allowed).toBe(false);
    // The verify function was not called for the throttled attempt.
    expect(verify).toHaveBeenCalledTimes(5);
  });

  it("a correct current password clears the email backoff", async () => {
    const { deps, throttle } = changeDeps();
    throttle.recordFailure(emailKey(EMAIL), "ip:1.2.3.4");
    await runChangePassword(deps, input());
    expect(throttle.check(emailKey(EMAIL), "ip:1.2.3.4").allowed).toBe(true);
    expect(throttle.inFlight()).toBe(0);
  });

  it("Supabase being unavailable during the re-check counts nothing and does not update", async () => {
    for (const verify of [
      async (): Promise<VerifyCurrentResult> => ({ kind: "unavailable" }),
      async (): Promise<VerifyCurrentResult> => {
        throw new Error("network");
      },
    ]) {
      const { deps, throttle, audits } = changeDeps({ verifyCurrent: verify });
      expect(await runChangePassword(deps, input())).toEqual({
        kind: "error",
        error: "unavailable",
      });
      expect(deps.updatePassword).not.toHaveBeenCalled();
      expect(throttle.check(emailKey(EMAIL), "ip:1.2.3.4").allowed).toBe(true);
      expect(throttle.inFlight()).toBe(0);
      expect(audits).toEqual([]);
    }
  });

  it("does not trust a re-check that answers for a different user", async () => {
    const { deps } = changeDeps({
      verifyCurrent: async () => ({
        kind: "ok",
        userId: "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee",
        tempRevoked: true,
      }),
    });
    expect(await runChangePassword(deps, input())).toEqual({ kind: "error", error: "unavailable" });
    expect(deps.updatePassword).not.toHaveBeenCalled();
  });

  it("audits (never hides) a re-check session it could not confirm revoked", async () => {
    const { deps, audits } = changeDeps({
      verifyCurrent: async () => ({ kind: "ok", userId: USER, tempRevoked: false }),
    });
    const r = await runChangePassword(deps, input());
    expect(r.kind).toBe("ok");
    expect(audits[0]).toEqual(["auth.session_revoke_failed", USER, { reason: "password_check" }]);
  });

  it("maps updateUser failures: weak/same, reauthentication_needed, other refusals, unavailable", async () => {
    const run = async (error: unknown) => {
      const { deps, audits, order } = changeDeps({ updatePassword: async () => ({ error }) });
      const r = await runChangePassword(deps, input());
      return { r, audits, revoked: order.includes("revokeOthers") };
    };
    expect((await run({ status: 422, code: "weak_password" })).r).toEqual({
      kind: "error",
      error: "rejected",
    });
    expect((await run({ status: 422, code: "same_password" })).r).toEqual({
      kind: "error",
      error: "rejected",
    });
    const reauth = await run({ status: 400, code: "reauthentication_needed" });
    expect(reauth.r).toEqual({ kind: "error", error: "reauth_needed" });
    expect(reauth.audits).toEqual([
      ["auth.password_change_refused", USER, { reason: "reauth_needed" }],
    ]);
    const other = await run({ status: 403, code: "session_not_found" });
    expect(other.r).toEqual({ kind: "error", error: "refused" });
    expect(other.audits).toEqual([
      ["auth.password_change_refused", USER, { reason: "update_refused" }],
    ]);
    const down = await run({ status: 503 });
    expect(down.r).toEqual({ kind: "error", error: "unavailable" });
    // A failed update never revokes anything or claims a change.
    expect(down.audits).toEqual([
      ["auth.password_change_refused", USER, { reason: "update_unavailable" }],
    ]);
    for (const x of [reauth, other, down]) {
      expect(x.revoked).toBe(false);
      expect(x.audits.some((a) => a[0] === "auth.password_change")).toBe(false);
    }
  });

  it("a thrown updateUser is 'unavailable' and is audited (a lost response may still have changed it)", async () => {
    const { deps, audits } = changeDeps({
      updatePassword: async () => {
        throw new Error("network");
      },
    });
    expect(await runChangePassword(deps, input())).toEqual({ kind: "error", error: "unavailable" });
    expect(audits).toEqual([
      ["auth.password_change_refused", USER, { reason: "update_unavailable" }],
    ]);
  });

  it("reports honestly when the other sessions could not be confirmed revoked", async () => {
    const { deps, audits } = changeDeps({ revokeOtherSessions: async () => false });
    expect(await runChangePassword(deps, input())).toEqual({ kind: "ok", othersRevoked: false });
    expect(audits).toEqual([
      ["auth.password_change", USER, { reason: "others_revoke_failed" }],
      ["auth.session_revoke_failed", USER, { scope: "others" }],
    ]);
  });
});

describe("verifyFailureKind", () => {
  it("maps GoTrue answers to invalid / rejected / unavailable", () => {
    expect(verifyFailureKind({ status: 400, code: "invalid_credentials" })).toBe("invalid");
    expect(verifyFailureKind({ status: 400, code: "email_not_confirmed" })).toBe("rejected");
    expect(verifyFailureKind({ status: 429, code: "over_request_rate_limit" })).toBe("unavailable");
    expect(verifyFailureKind({ status: 500 })).toBe("unavailable");
    expect(verifyFailureKind(new Error("x"))).toBe("unavailable");
  });
});

// ---------------------------------------------------------------------------

describe("runSignOutEverywhere", () => {
  it("clears the cookies only after a confirmed global revoke, and audits it with scope global", async () => {
    const order: string[] = [];
    const audits: Audit[] = [];
    const r = await runSignOutEverywhere(
      {
        revokeAll: async () => (order.push("revoke"), true),
        clearCookies: () => void order.push("clear"),
        audit: async (a, u, d) => void audits.push([a, u, d]),
      },
      { userId: USER }
    );
    expect(r).toEqual({ kind: "signed_out" });
    expect(order).toEqual(["revoke", "clear"]);
    expect(audits).toEqual([["auth.sign_out", USER, { scope: "global" }]]);
  });

  it("an unconfirmed (or thrown) revoke keeps the session, shows a failure and is audited as failed", async () => {
    for (const revokeAll of [
      async () => false,
      async (): Promise<boolean> => {
        throw new Error("network");
      },
    ]) {
      const clear = vi.fn();
      const audits: Audit[] = [];
      const r = await runSignOutEverywhere(
        { revokeAll, clearCookies: clear, audit: async (a, u, d) => void audits.push([a, u, d]) },
        { userId: USER }
      );
      expect(r).toEqual({ kind: "failed" });
      expect(clear).not.toHaveBeenCalled();
      expect(audits).toEqual([
        ["auth.sign_out_failed", USER, { scope: "global", reason: "revoke_failed" }],
      ]);
    }
  });

  it("a cookie-clear error after a confirmed revoke does not turn it into a failure", async () => {
    const r = await runSignOutEverywhere(
      {
        revokeAll: async () => true,
        clearCookies: () => {
          throw new Error("jar");
        },
        audit: async () => undefined,
      },
      { userId: USER }
    );
    expect(r).toEqual({ kind: "signed_out" });
  });
});

// ---------------------------------------------------------------------------

function forgotDeps(over: Partial<ForgotPasswordDeps> = {}) {
  let t = 1_000_000;
  const sleeps: number[] = [];
  const audits: Audit[] = [];
  const logs: string[] = [];
  const throttle = new AuthThrottle();
  const pending: Promise<void>[] = [];
  const deps: ForgotPasswordDeps = {
    sendReset: vi.fn(async () => ({ error: null })),
    audit: async (a, u, d) => void audits.push([a, u, d]),
    throttle,
    log: (l) => logs.push(l),
    now: () => t,
    // Like production, the sleep is the only thing the response waits for; here
    // it also lets the background work finish so assertions can read its effects.
    sleep: async (ms) => {
      sleeps.push(ms);
      await Promise.all(pending);
      t += ms;
    },
    background: (task) => void pending.push(task()),
    ...over,
  };
  return { deps, sleeps, audits, logs, throttle, advance: (ms: number) => (t += ms), pending };
}

describe("runForgotPassword (no account-existence oracle)", () => {
  it("answers 'accepted' and waits the fixed duration for a known address", async () => {
    const { deps, sleeps } = forgotDeps();
    expect(await runForgotPassword(deps, { email: EMAIL, ipKey: "ip:1.1.1.1" })).toEqual({
      kind: "accepted",
    });
    expect(deps.sendReset).toHaveBeenCalledWith(EMAIL);
    expect(sleeps).toEqual([FORGOT_MIN_DURATION_MS]);
  });

  it("the response time does not depend on how long Supabase takes (0 s, 3 s, 9 s)", async () => {
    const seen: unknown[] = [];
    for (const supabaseMs of [0, 3000, 9000]) {
      let t = 5_000;
      const sleeps: number[] = [];
      const queued: Array<() => Promise<void>> = [];
      const audits: Audit[] = [];
      // The throttle runs on the SAME fake clock as the flow.
      const throttle = new AuthThrottle(DEFAULT_LIMITS, () => t);
      const deps: ForgotPasswordDeps = {
        // Supabase "takes" supabaseMs of the shared fake clock, but only once
        // the background task runs, which is after the answer is decided.
        sendReset: async () => {
          t += supabaseMs;
          return { error: null };
        },
        audit: async (a, u, d) => void audits.push([a, u, d]),
        throttle,
        log: () => undefined,
        now: () => t,
        sleep: async (ms) => {
          sleeps.push(ms);
          t += ms;
        },
        background: (task) => void queued.push(task),
      };
      const r = await runForgotPassword(deps, { email: EMAIL, ipKey: "ip:1.1.1.1" });
      // The answer is already decided; the count is already recorded and no slot
      // is held (R1); the background work has not run yet.
      expect(throttle.inFlight()).toBe(0);
      expect(audits).toEqual([]);
      for (const task of queued) await task();
      expect(throttle.inFlight()).toBe(0);
      seen.push([r, sleeps]);
    }
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
    expect(seen[0]).toEqual([{ kind: "accepted" }, [FORGOT_MIN_DURATION_MS]]);
  });

  it("R1: the throttle's own timestamps (email lock, IP window) do not depend on Supabase's answer time or outcome", async () => {
    const IP = "ip:1.1.1.1";
    const outcomes: Array<[string, number, () => Promise<{ error: unknown }>]> = [];
    for (const ms of [0, 3000, 9000]) {
      outcomes.push([`ok ${ms}`, ms, async () => ({ error: null })]);
      outcomes.push([
        `429 ${ms}`,
        ms,
        async () => ({ error: { status: 429, code: "over_email_send_rate_limit" } }),
      ]);
      outcomes.push([
        `throw ${ms}`,
        ms,
        async () => {
          throw new Error("network");
        },
      ]);
    }
    const seen: Array<{ label: string; v: unknown }> = [];
    for (const [label, ms, outcome] of outcomes) {
      let t = 7_000;
      const t0 = t;
      const queued: Array<() => Promise<void>> = [];
      // One failure locks the address and fills the IP cap, so both timestamps
      // are observable through check().
      const throttle = new AuthThrottle(
        { ...DEFAULT_LIMITS, emailFreeFailures: 1, ipMaxFailures: 1 },
        () => t
      );
      const deps: ForgotPasswordDeps = {
        sendReset: async () => {
          t += ms; // Supabase "takes" ms of the shared clock, in the background
          return outcome();
        },
        audit: async () => undefined,
        throttle,
        log: () => undefined,
        now: () => t,
        sleep: async (n) => void (t += n),
        background: (task) => void queued.push(task),
      };
      await runForgotPassword(deps, { email: EMAIL, ipKey: IP });
      // Absolute offsets from t0, so a later clock reading cannot hide a difference.
      const probe = () => {
        const email = throttle.check(resetEmailKey(EMAIL), "ip:elsewhere");
        const ip = throttle.check(resetEmailKey("someone@else.example"), resetBucketKey(IP));
        expect(email.allowed).toBe(false);
        expect(ip.allowed).toBe(false);
        return [
          (email as { retryAfterMs: number }).retryAfterMs + (t - t0),
          (ip as { retryAfterMs: number }).retryAfterMs + (t - t0),
        ];
      };
      const before = probe();
      for (const task of queued) await task();
      const after = probe();
      expect(after).toEqual(before);
      seen.push({ label, v: after });
    }
    for (const x of seen) expect(x, x.label).toEqual({ label: x.label, v: seen[0].v });
  });

  it("gives the identical answer, duration and audit shape for every Supabase outcome", async () => {
    const outcomes: Array<() => Promise<{ error: unknown }>> = [
      async () => ({ error: null }), // known or unknown: GoTrue answers 200 either way
      async () => ({ error: { status: 429, code: "over_email_send_rate_limit" } }), // known, within cooldown
      async () => ({ error: { status: 400, code: "validation_failed" } }),
      async () => ({ error: { status: 500 } }),
      async () => {
        throw new Error("network");
      },
    ];
    const results: unknown[] = [];
    for (const sendReset of outcomes) {
      const { deps, sleeps, audits } = forgotDeps({ sendReset });
      const r = await runForgotPassword(deps, { email: EMAIL, ipKey: "ip:1.1.1.1" });
      results.push([r, sleeps, audits.map((a) => [a[0], a[1]])]);
    }
    for (const r of results) expect(r).toEqual(results[0]);
  });

  it("a malformed address gets the same answer and the same wait, with no Supabase call, throttle slot or audit", async () => {
    const { deps, sleeps, audits, throttle } = forgotDeps();
    expect(await runForgotPassword(deps, { email: null, ipKey: "ip:1.1.1.1" })).toEqual({
      kind: "accepted",
    });
    expect(deps.sendReset).not.toHaveBeenCalled();
    expect(sleeps).toEqual([FORGOT_MIN_DURATION_MS]);
    expect(audits).toEqual([]);
    expect(throttle.size()).toBe(0);
  });

  it("a background task that cannot be scheduled still runs and releases its slot", async () => {
    const { deps, throttle } = forgotDeps({
      background: () => {
        throw new Error("no request scope");
      },
    });
    expect(await runForgotPassword(deps, { email: EMAIL, ipKey: "ip:1.1.1.1" })).toEqual({
      kind: "accepted",
    });
    expect(deps.sendReset).toHaveBeenCalledTimes(1);
    expect(throttle.inFlight()).toBe(0);
  });

  it("a background task never rejects, even when sending, logging and auditing all throw", async () => {
    const { deps, throttle, pending } = forgotDeps({
      sendReset: async () => {
        throw new Error("network");
      },
      log: () => {
        throw new Error("log");
      },
      audit: async () => {
        throw new Error("audit");
      },
    });
    await runForgotPassword(deps, { email: EMAIL, ipKey: "ip:1.1.1.1" });
    await expect(Promise.all(pending)).resolves.toBeDefined();
    expect(throttle.inFlight()).toBe(0);
  });

  it("audits anonymously with no address, whatever the answer", async () => {
    for (const sendReset of [
      async () => ({ error: null }),
      async () => ({ error: { status: 429, code: "over_email_send_rate_limit", message: EMAIL } }),
    ]) {
      const { deps, audits, logs } = forgotDeps({ sendReset });
      await runForgotPassword(deps, { email: EMAIL, ipKey: "ip:1.1.1.1" });
      expect(audits).toHaveLength(1);
      expect(audits[0][0]).toBe("auth.password_reset_requested");
      expect(audits[0][1]).toBeNull();
      expect(JSON.stringify([audits, logs])).not.toContain(EMAIL);
    }
  });

  it("logs only the status and code of a send error", async () => {
    const { deps, logs } = forgotDeps({
      sendReset: async () => ({
        error: { status: 429, code: "over_email_send_rate_limit", message: EMAIL },
      }),
    });
    await runForgotPassword(deps, { email: EMAIL, ipKey: "ip:1.1.1.1" });
    expect(logs).toEqual([
      "[dashboard-auth] recovery request not sent: status 429 code over_email_send_rate_limit",
    ]);
  });

  it("counts every admitted request: per-email cap (mail bombing) then 'throttled'", async () => {
    const { deps, audits } = forgotDeps();
    for (let i = 0; i < 5; i += 1) {
      expect(await runForgotPassword(deps, { email: EMAIL, ipKey: "ip:1.1.1.1" })).toEqual({
        kind: "accepted",
      });
    }
    expect(await runForgotPassword(deps, { email: EMAIL, ipKey: "ip:2.2.2.2" })).toEqual({
      kind: "throttled",
    });
    expect(deps.sendReset).toHaveBeenCalledTimes(5);
    // The throttled attempt is audited once per window, anonymously.
    expect(audits.filter((a) => a[0] === "auth.sign_in_throttled")).toHaveLength(1);
    await runForgotPassword(deps, { email: EMAIL, ipKey: "ip:3.3.3.3" });
    expect(audits.filter((a) => a[0] === "auth.sign_in_throttled")).toHaveLength(2);
  });

  it("has a per-IP cap across different addresses, in its own keyspace", async () => {
    const { deps, throttle } = forgotDeps();
    for (let i = 0; i < 20; i += 1) {
      await runForgotPassword(deps, { email: `u${i}@example.com`, ipKey: "ip:9.9.9.9" });
    }
    expect(
      await runForgotPassword(deps, { email: "another@example.com", ipKey: "ip:9.9.9.9" })
    ).toEqual({ kind: "throttled" });
    // Sign-in for the same IP is untouched by the reset flood.
    expect(throttle.check(emailKey("another@example.com"), "ip:9.9.9.9").allowed).toBe(true);
  });

  it("uses the shared bucket in its own keyspace when the client IP is unknown", async () => {
    const { deps, throttle } = forgotDeps();
    for (let i = 0; i < 50; i += 1) {
      await runForgotPassword(deps, { email: `u${i}@example.com`, ipKey: "shared" });
    }
    expect(throttle.check(emailKey("x@example.com"), "shared").allowed).toBe(true);
    expect(await runForgotPassword(deps, { email: "z@example.com", ipKey: "shared" })).toEqual({
      kind: "throttled",
    });
  });

  it("a reset flood for an address cannot put that address into SIGN-IN backoff", async () => {
    const { deps, throttle } = forgotDeps();
    for (let i = 0; i < 8; i += 1) {
      await runForgotPassword(deps, { email: EMAIL, ipKey: `ip:10.0.0.${i}` });
    }
    expect(throttle.check(emailKey(EMAIL), "ip:1.2.3.4").allowed).toBe(true);
    expect(resetEmailKey(EMAIL)).not.toBe(emailKey(EMAIL));
    expect(resetBucketKey("ip:1")).toBe("reset|ip:1");
  });

  it("settles in-flight attempts even when send misbehaves", async () => {
    const { deps, throttle } = forgotDeps({
      sendReset: async () => {
        throw new Error("network");
      },
    });
    await runForgotPassword(deps, { email: EMAIL, ipKey: "ip:1.1.1.1" });
    expect(throttle.inFlight()).toBe(0);
  });
});
