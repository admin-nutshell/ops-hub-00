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
  if (!last || isIP(last) === 0) return SHARED_BUCKET;
  return `ip:${last}`;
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

export class AuthThrottle {
  private readonly emails = new Map<string, EmailState>();
  private readonly ips = new Map<string, IpState>();
  private readonly audited = new Map<string, number>();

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
      const cap =
        ipKey === SHARED_BUCKET ? this.limits.sharedMaxFailures : this.limits.ipMaxFailures;
      if (ip.failures >= cap) {
        return { allowed: false, retryAfterMs: ip.windowStart + this.limits.ipWindowMs - t };
      }
    }
    return { allowed: true };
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
    const k = `${kind}|${key}`;
    const last = this.audited.get(k);
    if (last !== undefined && t - last < this.limits.ipWindowMs) return false;
    this.audited.set(k, t);
    return true;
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
    // Still full (a flood of distinct keys): drop the oldest email entries.
    // Dropping state can only make the throttle more lenient for those keys,
    // never lock out a key that was not locked; the IP/shared caps still hold.
    while (this.emails.size + this.ips.size + this.audited.size >= this.limits.maxEntries) {
      const first = this.emails.keys().next();
      if (first.done) break;
      this.emails.delete(first.value);
    }
  }
}
