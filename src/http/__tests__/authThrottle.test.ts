import { describe, expect, it } from "vitest";
import {
  AuthThrottle,
  DEFAULT_LIMITS,
  SHARED_BUCKET,
  clientIpKey,
  emailKey,
  parseTrustXff,
} from "../authThrottle";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("clientIpKey (Fable ruling (b))", () => {
  it("uses the shared bucket unless rightmost-XFF trust is explicitly on", () => {
    expect(clientIpKey("203.0.113.9", false)).toBe(SHARED_BUCKET);
  });
  it("uses the shared bucket when the header is missing (fail closed)", () => {
    expect(clientIpKey(null, true)).toBe(SHARED_BUCKET);
    expect(clientIpKey(undefined, true)).toBe(SHARED_BUCKET);
    expect(clientIpKey("", true)).toBe(SHARED_BUCKET);
  });
  it("takes the RIGHTMOST entry, so a client-supplied left part cannot choose the bucket", () => {
    expect(clientIpKey("1.1.1.1, 2.2.2.2, 203.0.113.9", true)).toBe("ip:203.0.113.9");
    expect(clientIpKey("spoofed, 203.0.113.9", true)).toBe("ip:203.0.113.9");
    expect(clientIpKey("2001:db8::1", true)).toBe("ip:2001:db8::1");
  });
  it("uses the shared bucket for a malformed rightmost entry", () => {
    expect(clientIpKey("203.0.113.9, not-an-ip", true)).toBe(SHARED_BUCKET);
    expect(clientIpKey("203.0.113.9,", true)).toBe(SHARED_BUCKET);
  });
  it("only the exact value `rightmost` turns trust on", () => {
    expect(parseTrustXff("rightmost")).toBe(true);
    for (const v of [undefined, "", "true", "1", "Rightmost", "rightmost "]) {
      expect(parseTrustXff(v)).toBe(false);
    }
  });
});

describe("emailKey", () => {
  it("is a hash, case- and space-insensitive, and never contains the email", () => {
    const k = emailKey(" Founder@Example.com ");
    expect(k).toBe(emailKey("founder@example.com"));
    expect(k).not.toContain("founder");
    expect(k).toMatch(/^em:[0-9a-f]{64}$/);
  });
});

describe("AuthThrottle", () => {
  const e = emailKey("a@b.c");

  it("allows the free failures, then backs off exponentially, capped", () => {
    const c = clock();
    const t = new AuthThrottle(DEFAULT_LIMITS, c.now);
    for (let i = 0; i < DEFAULT_LIMITS.emailFreeFailures - 1; i += 1) {
      t.recordFailure(e, "ip:1.1.1.1");
      expect(t.check(e, "ip:1.1.1.1").allowed).toBe(true);
    }
    t.recordFailure(e, "ip:1.1.1.1"); // 5th failure: first lock
    let v = t.check(e, "ip:1.1.1.1");
    expect(v).toEqual({ allowed: false, retryAfterMs: DEFAULT_LIMITS.emailBaseLockMs });

    c.advance(DEFAULT_LIMITS.emailBaseLockMs);
    expect(t.check(e, "ip:1.1.1.1").allowed).toBe(true);
    t.recordFailure(e, "ip:1.1.1.1"); // 6th: doubled
    v = t.check(e, "ip:1.1.1.1");
    expect(v).toEqual({ allowed: false, retryAfterMs: DEFAULT_LIMITS.emailBaseLockMs * 2 });

    for (let i = 0; i < 20; i += 1) {
      c.advance(DEFAULT_LIMITS.emailMaxLockMs);
      t.recordFailure(e, `ip:2.2.2.${i}`);
    }
    v = t.check(e, "ip:9.9.9.9");
    expect(v.allowed).toBe(false);
    if (!v.allowed) expect(v.retryAfterMs).toBeLessThanOrEqual(DEFAULT_LIMITS.emailMaxLockMs);
  });

  it("a success clears the email backoff", () => {
    const c = clock();
    const t = new AuthThrottle(DEFAULT_LIMITS, c.now);
    for (let i = 0; i < 6; i += 1) t.recordFailure(e, "ip:1.1.1.1");
    expect(t.check(e, "ip:1.1.1.1").allowed).toBe(false);
    t.recordSuccess(e);
    expect(t.check(e, "ip:1.1.1.1").allowed).toBe(true);
  });

  it("caps failures per IP across different emails, per window", () => {
    const c = clock();
    const t = new AuthThrottle(DEFAULT_LIMITS, c.now);
    for (let i = 0; i < DEFAULT_LIMITS.ipMaxFailures; i += 1)
      t.recordFailure(emailKey(`u${i}@x.y`), "ip:1.1.1.1");
    expect(t.check(emailKey("new@x.y"), "ip:1.1.1.1").allowed).toBe(false);
    expect(t.check(emailKey("new@x.y"), "ip:2.2.2.2").allowed).toBe(true);
    c.advance(DEFAULT_LIMITS.ipWindowMs);
    expect(t.check(emailKey("new@x.y"), "ip:1.1.1.1").allowed).toBe(true);
  });

  it("the shared bucket has its own (larger) cap", () => {
    const c = clock();
    const t = new AuthThrottle(DEFAULT_LIMITS, c.now);
    for (let i = 0; i < DEFAULT_LIMITS.ipMaxFailures; i += 1)
      t.recordFailure(emailKey(`u${i}@x.y`), SHARED_BUCKET);
    expect(t.check(emailKey("new@x.y"), SHARED_BUCKET).allowed).toBe(true);
    for (let i = DEFAULT_LIMITS.ipMaxFailures; i < DEFAULT_LIMITS.sharedMaxFailures; i += 1) {
      t.recordFailure(emailKey(`u${i}@x.y`), SHARED_BUCKET);
    }
    expect(t.check(emailKey("new@x.y"), SHARED_BUCKET).allowed).toBe(false);
  });

  it("audits anonymous failures once per window per key, not per request", () => {
    const c = clock();
    const t = new AuthThrottle(DEFAULT_LIMITS, c.now);
    expect(t.shouldAudit("failed", SHARED_BUCKET)).toBe(true);
    expect(t.shouldAudit("failed", SHARED_BUCKET)).toBe(false);
    expect(t.shouldAudit("throttled", SHARED_BUCKET)).toBe(true);
    c.advance(DEFAULT_LIMITS.ipWindowMs);
    expect(t.shouldAudit("failed", SHARED_BUCKET)).toBe(true);
  });

  it("stays bounded under a flood of distinct keys", () => {
    const c = clock();
    const limits = { ...DEFAULT_LIMITS, maxEntries: 50 };
    const t = new AuthThrottle(limits, c.now);
    for (let i = 0; i < 500; i += 1) t.recordFailure(emailKey(`u${i}@x.y`), SHARED_BUCKET);
    expect(t.size()).toBeLessThanOrEqual(limits.maxEntries);
  });
});
