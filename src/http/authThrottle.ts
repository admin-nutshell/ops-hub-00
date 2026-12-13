/**
 * ADR-0011 PR 4a — in-memory throttle for the app's auth path (sign-in, and
 * later `/forgot-password` and the current-password re-check).
 *
 * - Per-email: exponential backoff after repeated failures, reset on success.
 *   The email is kept only as a SHA-256 hash, never in clear.
 * - Per-IP: a cap on failures in a fixed window.
 * - The IP key (Fable ruling (b)): the RIGHTMOST `X-Forwarded-For` entry, but
 *   only when `DASHBOARD_TRUST_XFF=rightmost` is set — that is set only after
 *   the two PR 4 facts are proven (app container reachable only through
 *   Traefik; no CDN/proxy in front of Traefik). Otherwise, and whenever the
 *   header is missing or malformed, every request shares ONE bucket (fail closed).
 *
 * Single replica only: state lives in this process. It must move to the
 * database before the dashboard scales out (ADR §3).
 *
 * Supabase's own rate limits are the control on the direct path (F7); this
 * only covers requests that come through the app.
 */

import { createHash } from "node:crypto";
import { isIP } from "node:net";

export const SHARED_BUCKET = "shared";

/**
 * The email-link POST's own keyspace (PR 4b-ii N1/N2): `link|<ipKey>`. It
 * counts every admitted attempt, so it bounds how often we call `verifyOtp`
 * upstream, and it never shares a counter with sign-in, so a flood of one
 * cannot lock out the other.
 */
export function linkBucketKey(ipKey: string): string {
  return "link|" + ipKey;
}

/**
 * PR 5: the `/forgot-password` keyspaces. Every admitted request sends (or
 * tries to send) a mail, so each one counts. The email key is distinct from
 * the sign-in `em:` key on purpose: someone requesting resets for a victim's
 * address must not be able to put that address into sign-in backoff.
 */
export function resetBucketKey(ipKey: string): string {
  return "reset|" + ipKey;
}

export function resetEmailKey(email: string): string {
  return "rst:" + emailKey(email);
}

/** True for the shared bucket in any keyspace (`shared`, `link|shared`). */
export function isSharedBucket(key: string): boolean {
  return key === SHARED_BUCKET || key.endsWith("|" + SHARED_BUCKET);
}

export type ThrottleLimits = {
  /** Failures for one email before backoff starts. */
  emailFreeFailures: number;
  /** First lockout, doubled for each further failure. */
  emailBaseLockMs: number;
  emailMaxLockMs: number;
  /** Failures allowed per IP bucket per window. */
  ipMaxFailures: number;
  /** The shared bucket gets a larger cap, since every client lands in it. */
  sharedMaxFailures: number;
  ipWindowMs: number;
  /** Bound on tracked keys; expired entries are pruned first. */
  maxEntries: number;
};

export const DEFAULT_LIMITS: ThrottleLimits = {
  emailFreeFailures: 5,
  emailBaseLockMs: 30_000,
  emailMaxLockMs: 15 * 60_000,
  ipMaxFailures: 20,
  sharedMaxFailures: 50,
  ipWindowMs: 15 * 60_000,
  maxEntries: 10_000,
};

/**
 * The IP bucket key. `trustRightmost` is true only when
 * `DASHBOARD_TRUST_XFF === "rightmost"` (exact). The rightmost entry is the
 * address Traefik itself appended (the peer it saw), so a client cannot
 * forge it by sending its own `X-Forwarded-For`.
 */
export function clientIpKey(xff: string | null | undefined, trustRightmost: boolean): string {
  if (!trustRightmost || !xff) return SHARED_BUCKET;
  const parts = xff.split(",").map((s) => s.trim());
  const last = parts[parts.length - 1];
  if (!last) return SHARED_BUCKET;
  const kind = isIP(last);
  if (kind === 4) return `ip:${last}`;
  if (kind === 6) {
    // IPv4-mapped (::ffff:a.b.c.d) is the IPv4 client.
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(last);
    if (mapped && isIP(mapped[1]) === 4) return `ip:${mapped[1]}`;
    // One client usually holds a whole /64, so key IPv6 on its /64 prefix.
    const prefix = ipv6Prefix64(last);
    return prefix ? `ip6:${prefix}::/64` : SHARED_BUCKET;
  }
  return SHARED_BUCKET;
}

/** First four hextets of a valid IPv6 address, normalised (lower-case, no leading zeros). */
export function ipv6Prefix64(addr: string): string | null {
  if (isIP(addr) !== 6) return null;
  let a = addr.toLowerCase();
  const zone = a.indexOf("%");
  if (zone >= 0) a = a.slice(0, zone);
  // An embedded IPv4 tail occupies the last 32 bits; it never affects the /64.
  a = a.replace(/:(\d{1,3}(?:\.\d{1,3}){3})$/, ":0:0");
  const [head, tail] = a.includes("::") ? a.split("::") : [a, null];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = tail === null ? 0 : 8 - h.length - t.length;
  if (fill < 0) return null;
  const groups = [...h, ...Array<string>(fill).fill("0"), ...t];
  if (groups.length !== 8) return null;
  return groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(":");
}

export function parseTrustXff(raw: string | undefined): boolean {
  return raw === "rightmost";
}

export function emailKey(email: string): string {
  return "em:" + createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

type EmailState = { failures: number; lockedUntil: number; touched: number };
type IpState = { failures: number; windowStart: number };

export type ThrottleVerdict = { allowed: true } | { allowed: false; retryAfterMs: number };

/** How a reserved attempt ended (see `reserve` / `settle`). */
export type AttemptOutcome = "failure" | "success" | "void";

/** Retry hint when an attempt is refused only because others are still in flight. */
const IN_FLIGHT_RETRY_MS = 1_000;

export class AuthThrottle {
  private readonly emails = new Map<string, EmailState>();
  private readonly ips = new Map<string, IpState>();
  private readonly audited = new Map<string, number>();
  // Attempts admitted by reserve() and not yet settled. Bounded by the number
  // of concurrent requests, and every entry is removed when it reaches 0.
  private readonly inFlightEmails = new Map<string, number>();
  private readonly inFlightIps = new Map<string, number>();

  constructor(
    private readonly limits: ThrottleLimits = DEFAULT_LIMITS,
    private readonly now: () => number = Date.now
  ) {}

  /** Check before attempting a sign-in. Does not count anything. */
  check(eKey: string, ipKey: string): ThrottleVerdict {
    const t = this.now();
    const e = this.emails.get(eKey);
    if (e && e.lockedUntil > t) return { allowed: false, retryAfterMs: e.lockedUntil - t };
    const ip = this.ips.get(ipKey);
    if (ip && t - ip.windowStart < this.limits.ipWindowMs) {
      const cap = isSharedBucket(ipKey) ? this.limits.sharedMaxFailures : this.limits.ipMaxFailures;
      if (ip.failures >= cap) {
        return { allowed: false, retryAfterMs: ip.windowStart + this.limits.ipWindowMs - t };
      }
    }
    return { allowed: true };
  }

  /**
   * Atomic admission for one sign-in attempt (CodeRabbit / Fable F3). Unlike
   * `check()`, attempts that are still in flight count against the caps, so
   * concurrent requests cannot all pass before any failure is recorded:
   *  - per IP bucket: recorded failures + in-flight attempts stay under the cap;
   *  - per email: in-flight attempts may not exceed the free failures left,
   *    and once backoff has started only one attempt at a time is admitted.
   * Node runs this synchronously, so check-and-count cannot interleave.
   * Every admitted attempt MUST be settled exactly once with `settle()`.
   */
  reserve(eKey: string, ipKey: string): ThrottleVerdict {
    const base = this.check(eKey, ipKey);
    if (!base.allowed) return base;
    const t = this.now();

    const failures = this.emails.get(eKey)?.failures ?? 0;
    const emailInFlight = this.inFlightEmails.get(eKey) ?? 0;
    const emailRoom = Math.max(1, this.limits.emailFreeFailures - failures);
    if (emailInFlight >= emailRoom) return { allowed: false, retryAfterMs: IN_FLIGHT_RETRY_MS };

    const ip = this.ips.get(ipKey);
    const ipFailures = ip && t - ip.windowStart < this.limits.ipWindowMs ? ip.failures : 0;
    const ipInFlight = this.inFlightIps.get(ipKey) ?? 0;
    const cap = isSharedBucket(ipKey) ? this.limits.sharedMaxFailures : this.limits.ipMaxFailures;
    if (ipFailures + ipInFlight >= cap) return { allowed: false, retryAfterMs: IN_FLIGHT_RETRY_MS };

    this.inFlightEmails.set(eKey, emailInFlight + 1);
    this.inFlightIps.set(ipKey, ipInFlight + 1);
    return { allowed: true };
  }

  /**
   * Settle an attempt admitted by `reserve()`: `failure` records a wrong
   * password; `success` clears the email's backoff; `void` (the attempt could
   * not be judged: Supabase unavailable, not a member, …) counts nothing.
   */
  settle(eKey: string, ipKey: string, outcome: AttemptOutcome): void {
    AuthThrottle.decrement(this.inFlightEmails, eKey);
    AuthThrottle.decrement(this.inFlightIps, ipKey);
    if (outcome === "failure") this.recordFailure(eKey, ipKey);
    else if (outcome === "success") this.recordSuccess(eKey);
  }

  /**
   * IP-only admission (PR 4b, Fable F4): for paths that have no email, such as
   * the email-link POST. Same per-IP / shared-bucket cap as `reserve`, with
   * in-flight attempts counted; no email backoff. Settle with `settleIp`.
   */
  reserveIp(ipKey: string): ThrottleVerdict {
    const t = this.now();
    const ip = this.ips.get(ipKey);
    const inWindow = ip !== undefined && t - ip.windowStart < this.limits.ipWindowMs;
    const ipFailures = inWindow ? ip.failures : 0;
    const ipInFlight = this.inFlightIps.get(ipKey) ?? 0;
    const cap = isSharedBucket(ipKey) ? this.limits.sharedMaxFailures : this.limits.ipMaxFailures;
    if (ipFailures >= cap) {
      return { allowed: false, retryAfterMs: ip!.windowStart + this.limits.ipWindowMs - t };
    }
    if (ipFailures + ipInFlight >= cap) return { allowed: false, retryAfterMs: IN_FLIGHT_RETRY_MS };
    this.inFlightIps.set(ipKey, ipInFlight + 1);
    return { allowed: true };
  }

  /** Settle a `reserveIp` attempt exactly once; `failure` counts against the IP bucket. */
  settleIp(ipKey: string, outcome: AttemptOutcome): void {
    AuthThrottle.decrement(this.inFlightIps, ipKey);
    if (outcome === "failure") this.recordIpFailure(ipKey);
  }

  private static decrement(map: Map<string, number>, key: string): void {
    const n = (map.get(key) ?? 0) - 1;
    if (n > 0) map.set(key, n);
    else map.delete(key);
  }

  recordFailure(eKey: string, ipKey: string): void {
    const t = this.now();
    this.prune(t);
    const e = this.emails.get(eKey) ?? { failures: 0, lockedUntil: 0, touched: t };
    e.failures += 1;
    e.touched = t;
    const over = e.failures - this.limits.emailFreeFailures;
    if (over >= 0) {
      const lock = Math.min(this.limits.emailBaseLockMs * 2 ** over, this.limits.emailMaxLockMs);
      e.lockedUntil = t + lock;
    }
    this.emails.set(eKey, e);
    this.recordIpFailure(ipKey, t);
  }

  private recordIpFailure(ipKey: string, at?: number): void {
    const t = at ?? this.now();
    if (at === undefined) this.prune(t);
    const ip = this.ips.get(ipKey);
    if (!ip || t - ip.windowStart >= this.limits.ipWindowMs) {
      this.ips.set(ipKey, { failures: 1, windowStart: t });
    } else {
      ip.failures += 1;
    }
  }

  /** A successful sign-in clears that email's backoff (not the IP window). */
  recordSuccess(eKey: string): void {
    this.emails.delete(eKey);
  }

  /**
   * Audit rows for anonymous failures are written once per window per key,
   * not per request (ADR §3 "Audit"). Returns true the first time in a window.
   */
  shouldAudit(kind: string, key: string): boolean {
    const t = this.now();
    this.prune(t);
    const k = `${kind}|${key}`;
    const last = this.audited.get(k);
    if (last !== undefined && t - last < this.limits.ipWindowMs) return false;
    this.audited.set(k, t);
    return true;
  }

  /** For tests and diagnostics: attempts reserved and not yet settled. */
  inFlight(): number {
    let n = 0;
    for (const v of this.inFlightEmails.values()) n += v;
    for (const v of this.inFlightIps.values()) n += v;
    return n;
  }

  /** For tests and diagnostics: number of tracked keys. */
  size(): number {
    return this.emails.size + this.ips.size + this.audited.size;
  }

  private prune(t: number): void {
    const total = this.emails.size + this.ips.size + this.audited.size;
    if (total < this.limits.maxEntries) return;
    for (const [k, v] of this.emails) {
      if (v.lockedUntil <= t && t - v.touched >= this.limits.ipWindowMs) this.emails.delete(k);
    }
    for (const [k, v] of this.ips) {
      if (t - v.windowStart >= this.limits.ipWindowMs) this.ips.delete(k);
    }
    for (const [k, v] of this.audited) {
      if (t - v >= this.limits.ipWindowMs) this.audited.delete(k);
    }
    // Still full (a flood of distinct keys): drop the oldest entries, audit
    // markers first, then email entries, then IP windows (Map keeps insertion
    // order). Dropping state can only make the throttle more lenient for the
    // dropped keys, never lock out a key that was not locked. The shared
    // bucket is never dropped, so its cap always holds.
    const over = () =>
      this.emails.size + this.ips.size + this.audited.size >= this.limits.maxEntries;
    for (const map of [this.audited, this.emails, this.ips] as Map<string, unknown>[]) {
      for (const k of [...map.keys()]) {
        if (!over()) return;
        if (map === this.ips && isSharedBucket(k)) continue;
        map.delete(k);
      }
    }
  }
}
