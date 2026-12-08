import { describe, expect, it } from "vitest";
import {
  AuthThrottle,
  DEFAULT_LIMITS,
  SHARED_BUCKET,
  clientIpKey,
  emailKey,
  ipv6Prefix64,
  isSharedBucket,
  linkBucketKey,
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
  });
  it("keys IPv6 on its /64 (one client usually holds the whole prefix, F6)", () => {
    expect(clientIpKey("2001:db8::1", true)).toBe("ip6:2001:db8:0:0::/64");
    expect(clientIpKey("2001:db8::ffff:2", true)).toBe("ip6:2001:db8:0:0::/64");
    expect(clientIpKey("2001:0DB8:0000:0001:aaaa:bbbb:cccc:dddd", true)).toBe(
      "ip6:2001:db8:0:1::/64"
    );
    expect(clientIpKey("2001:db8:0:2::9", true)).not.toBe(clientIpKey("2001:db8:0:1::9", true));
  });
  it("treats an IPv4-mapped IPv6 address as the IPv4 client", () => {
    expect(clientIpKey("::ffff:203.0.113.9", true)).toBe("ip:203.0.113.9");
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

describe("ipv6Prefix64", () => {
  it.each([
    ["::1", "0:0:0:0"],
    ["fe80::1%eth0", "fe80:0:0:0"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2"],
    ["64:ff9b::192.0.2.33", "64:ff9b:0:0"],
    ["2001:db8:a:b::", "2001:db8:a:b"],
  ])("%s -> %s", (addr, want) => {
    expect(ipv6Prefix64(addr)).toBe(want);
  });
  it("returns null for anything that is not IPv6", () => {
    for (const v of ["203.0.113.9", "", "nope", "2001:db8:::1"]) expect(ipv6Prefix64(v)).toBeNull();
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

  it("bounds the IP windows and audit markers too, and never drops the shared bucket (F6)", () => {
    const c = clock();
    const limits = { ...DEFAULT_LIMITS, maxEntries: 50 };
    const t = new AuthThrottle(limits, c.now);
    t.recordFailure(e, SHARED_BUCKET);
    for (let i = 0; i < 500; i += 1) {
      t.recordFailure(e, `ip:10.0.${Math.floor(i / 250)}.${i % 250}`);
      t.shouldAudit("failed", `ip:10.1.${Math.floor(i / 250)}.${i % 250}`);
    }
    expect(t.size()).toBeLessThanOrEqual(limits.maxEntries);
    // The shared bucket's failures survived the flood of distinct keys.
    for (let i = 1; i < limits.sharedMaxFailures; i += 1) t.recordFailure(e, SHARED_BUCKET);
    expect(t.check(emailKey("other@x.y"), SHARED_BUCKET).allowed).toBe(false);
  });

  describe("reserve/settle: concurrent attempts respect the caps (F3)", () => {
    it("the shared bucket's larger cap also counts in-flight attempts", () => {
      const c = clock();
      const t = new AuthThrottle(DEFAULT_LIMITS, c.now);
      for (let i = 0; i < DEFAULT_LIMITS.sharedMaxFailures - 3; i += 1)
        t.recordFailure(emailKey(`old${i}@x.y`), SHARED_BUCKET);
      const admitted = Array.from({ length: 10 }, (_, i) =>
        t.reserve(emailKey(`p${i}@x.y`), SHARED_BUCKET)
      ).filter((v) => v.allowed).length;
      expect(admitted).toBe(3);
      expect(t.inFlight()).toBe(6); // 3 email slots + 3 IP slots
    });

    it("a refused reserve followed by a stray settle leaves the counts at 0", () => {
      const c = clock();
      const t = new AuthThrottle(DEFAULT_LIMITS, c.now);
      const ip = "ip:198.51.100.7";
      for (let i = 0; i < DEFAULT_LIMITS.ipMaxFailures; i += 1)
        t.recordFailure(emailKey(`old${i}@x.y`), ip);
      expect(t.reserve(e, ip).allowed).toBe(false);
      t.settle(e, ip, "void");
      t.settle(e, ip, "void");
      expect(t.inFlight()).toBe(0);
      // And no negative count lets an extra attempt in later.
      expect(t.reserve(emailKey("new@x.y"), ip).allowed).toBe(false);
    });

    it("admits only the free failures left for one email while attempts are in flight", () => {
      const c = clock();
      const t = new AuthThrottle(DEFAULT_LIMITS, c.now);
      for (let i = 0; i < DEFAULT_LIMITS.emailFreeFailures - 2; i += 1)
        t.recordFailure(e, "ip:1.1.1.1");
      // 2 free failures left: a burst of 10 parallel attempts admits exactly 2.
      const admitted = Array.from({ length: 10 }, (_, i) => t.reserve(e, `ip:2.2.2.${i}`)).filter(
        (v) => v.allowed
      ).length;
      expect(admitted).toBe(2);
    });

    it("admits one attempt at a time once backoff has started", () => {
      const c = clock();
      const t = new AuthThrottle(DEFAULT_LIMITS, c.now);
      for (let i = 0; i < DEFAULT_LIMITS.emailFreeFailures; i += 1)
        t.recordFailure(e, "ip:1.1.1.1");
      c.advance(DEFAULT_LIMITS.emailMaxLockMs + 1);
      expect(t.reserve(e, "ip:2.2.2.2").allowed).toBe(true);
      expect(t.reserve(e, "ip:2.2.2.3").allowed).toBe(false);
    });

    it("never lets in-flight attempts push an IP bucket over its cap", () => {
      const c = clock();
      const t = new AuthThrottle(DEFAULT_LIMITS, c.now);
      const ip = "ip:203.0.113.9";
      for (let i = 0; i < DEFAULT_LIMITS.ipMaxFailures - 1; i += 1)
        t.recordFailure(emailKey(`old${i}@x.y`), ip);
      const keys = Array.from({ length: 5 }, (_, i) => emailKey(`p${i}@x.y`));
      const admitted = keys.filter((k) => t.reserve(k, ip).allowed);
      expect(admitted).toHaveLength(1);
      for (const k of admitted) t.settle(k, ip, "failure");
      expect(t.check(emailKey("new@x.y"), ip).allowed).toBe(false);
    });

    it("settle: success clears the email, void counts nothing, and both release the slot", () => {
      const c = clock();
      const t = new AuthThrottle(DEFAULT_LIMITS, c.now);
      const ip = "ip:203.0.113.10";
      for (let i = 0; i < DEFAULT_LIMITS.ipMaxFailures - 1; i += 1)
        t.recordFailure(emailKey(`old${i}@x.y`), ip);
      expect(t.reserve(e, ip).allowed).toBe(true);
      expect(t.reserve(emailKey("z@x.y"), ip).allowed).toBe(false);
      t.settle(e, ip, "void");
      // The slot is free again and nothing was counted.
      expect(t.reserve(emailKey("z@x.y"), ip).allowed).toBe(true);
      t.settle(emailKey("z@x.y"), ip, "success");
      expect(t.reserve(emailKey("z@x.y"), ip).allowed).toBe(true);
      t.settle(emailKey("z@x.y"), ip, "failure");
      expect(t.reserve(emailKey("y@x.y"), ip).allowed).toBe(false);
    });
  });
});

describe("reserveIp / settleIp (PR 4b F4: email-link POST)", () => {
  const limits = { ...DEFAULT_LIMITS, ipMaxFailures: 3, sharedMaxFailures: 4 };

  it("admits up to the IP cap counting in-flight attempts, and frees on settle", () => {
    const c = clock();
    const t = new AuthThrottle(limits, c.now);
    const ip = "ip:203.0.113.9";
    expect([1, 2, 3, 4].map(() => t.reserveIp(ip).allowed)).toEqual([true, true, true, false]);
    t.settleIp(ip, "void");
    expect(t.reserveIp(ip).allowed).toBe(true);
    t.settleIp(ip, "void");
    t.settleIp(ip, "void");
    t.settleIp(ip, "void");
    expect(t.inFlight()).toBe(0);
  });

  it("failures fill the window; the window expiry frees it; no email lock is involved", () => {
    const c = clock();
    const t = new AuthThrottle(limits, c.now);
    for (let i = 0; i < 4; i += 1) {
      expect(t.reserveIp(SHARED_BUCKET).allowed).toBe(true);
      t.settleIp(SHARED_BUCKET, "failure");
    }
    const v = t.reserveIp(SHARED_BUCKET);
    expect(v.allowed).toBe(false);
    if (!v.allowed) expect(v.retryAfterMs).toBe(limits.ipWindowMs);
    // The same bucket also gates sign-in (shared with reserve()).
    expect(t.reserve(emailKey("a@b.c"), SHARED_BUCKET).allowed).toBe(false);
    c.advance(limits.ipWindowMs);
    expect(t.reserveIp(SHARED_BUCKET).allowed).toBe(true);
  });
});

describe("email-link keyspace (PR 4b-ii N1/N2)", () => {
  const limits = { ...DEFAULT_LIMITS, ipMaxFailures: 3, sharedMaxFailures: 5 };

  it("link|shared is a shared bucket and gets the shared cap", () => {
    expect(linkBucketKey(SHARED_BUCKET)).toBe("link|shared");
    expect(isSharedBucket("link|shared")).toBe(true);
    expect(isSharedBucket("link|ip:203.0.113.9")).toBe(false);
    const t = new AuthThrottle(limits, clock().now);
    const k = linkBucketKey(SHARED_BUCKET);
    for (let i = 0; i < 5; i += 1) {
      expect(t.reserveIp(k).allowed).toBe(true);
      t.settleIp(k, "failure");
    }
    expect(t.reserveIp(k).allowed).toBe(false);
  });

  it("a flood of email-link POSTs does not lock sign-in out (and vice versa)", () => {
    const t = new AuthThrottle(limits, clock().now);
    const link = linkBucketKey(SHARED_BUCKET);
    for (let i = 0; i < 5; i += 1) {
      t.reserveIp(link);
      t.settleIp(link, "failure");
    }
    expect(t.reserveIp(link).allowed).toBe(false);
    expect(t.reserve(emailKey("a@b.c"), SHARED_BUCKET).allowed).toBe(true);
    t.settle(emailKey("a@b.c"), SHARED_BUCKET, "void");

    const t2 = new AuthThrottle(limits, clock().now);
    for (let i = 0; i < 5; i += 1) {
      t2.reserve(emailKey(`u${i}@b.c`), SHARED_BUCKET);
      t2.settle(emailKey(`u${i}@b.c`), SHARED_BUCKET, "failure");
    }
    expect(t2.reserve(emailKey("z@b.c"), SHARED_BUCKET).allowed).toBe(false);
    expect(t2.reserveIp(linkBucketKey(SHARED_BUCKET)).allowed).toBe(true);
  });

  it("pruning never drops a shared bucket in any keyspace", () => {
    const small = { ...limits, maxEntries: 4, sharedMaxFailures: 2 };
    const t = new AuthThrottle(small, clock().now);
    const link = linkBucketKey(SHARED_BUCKET);
    for (let i = 0; i < 2; i += 1) {
      t.reserveIp(link);
      t.settleIp(link, "failure");
    }
    for (let i = 0; i < 20; i += 1) {
      const k = linkBucketKey(`ip:198.51.100.${i}`);
      t.reserveIp(k);
      t.settleIp(k, "failure");
    }
    expect(t.reserveIp(link).allowed).toBe(false);
  });
});
