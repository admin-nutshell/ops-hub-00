/**
 * ADR-0011 PR 4b — email-link flow (`/auth/confirm`) and the N9 gate for
 * `/auth/set-password`. Pure decisions only; web/ does the I/O.
 *
 * Flow (ADR §3 "Email-link flow", C4):
 *  1. GET `/auth/confirm?token_hash=…&type=invite|recovery` renders a
 *     "Continue" button and NEVER consumes the token (link scanners and mail
 *     previews cannot burn it; no login CSRF).
 *  2. The button is a hydrated Server Action (a same-origin POST, origin
 *     checked). It calls `verifyOtp`, sets a short-lived HttpOnly marker
 *     cookie bound to the NEW session's `session_id`, and redirects 303 to a
 *     clean `/auth/set-password` (no query string).
 *  3. `/auth/set-password` (page AND action) accepts only a session that
 *     passes `checkSetPasswordGate` (N9). Otherwise the page would let any
 *     signed-in session change the password without the current one.
 *
 * Why three checks (PR 4 notes, source-confirmed): `verifyOtp` for invite and
 * recovery issues the session with amr method `otp`, the same as an email
 * OTP sign-in, so amr alone cannot prove "this session came from our link".
 * The marker names the exact session it was issued for, and another site or
 * a sibling domain cannot plant a `__Host-` cookie. It is NOT proof against
 * the session's own holder: they can read their `session_id` and set the
 * cookie themselves, and deleting it after use does not stop them setting it
 * again. The gate's real strength today is therefore `amr` = `otp` only plus
 * the 15-minute window, i.e. someone who has just proved control of the
 * mailbox (Fable F3). A server-side consumed-session record is planned (4b-ii).
 */

import { classifySignInError, parseAmr, type AccessTokenClaims } from "./dashboardAuth";

export const EMAIL_LINK_TYPES = ["invite", "recovery"] as const;
export type EmailLinkType = (typeof EMAIL_LINK_TYPES)[number];

/** How long after `verifyOtp` the set-password page stays usable. */
export const SET_PASSWORD_WINDOW_SECONDS = 15 * 60;

/** Supabase minimum length (ADR §3 "Password policy"), and the bcrypt byte cap. */
export const NEW_PASSWORD_MIN_CHARS = 14;
export const NEW_PASSWORD_MAX_BYTES = 72;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// GoTrue token hashes are hex digests (optionally `pkce_`-prefixed). Shape
// only; the server decides validity.
const TOKEN_HASH_RE = /^[A-Za-z0-9_-]{16,256}$/;

export type EmailLinkInput = { tokenHash: string; type: EmailLinkType };

/** Shape-only check of the link parameters. Never echoes them. */
export function parseEmailLinkInput(
  tokenHash: unknown,
  type: unknown
): { ok: true; value: EmailLinkInput } | { ok: false } {
  if (typeof tokenHash !== "string" || !TOKEN_HASH_RE.test(tokenHash)) return { ok: false };
  if (typeof type !== "string" || !(EMAIL_LINK_TYPES as readonly string[]).includes(type)) {
    return { ok: false };
  }
  return { ok: true, value: { tokenHash, type: type as EmailLinkType } };
}

/** `__Host-ops-dash-<env>-auth` → `__Host-ops-dash-<env>-setpw`. */
export function markerCookieNameFor(authCookieName: string): string {
  return authCookieName.replace(/-auth$/, "") + "-setpw";
}

/** Marker value: the link type and the session it was issued for. */
export function buildSetPasswordMarker(type: EmailLinkType, sessionId: string): string | null {
  if (!UUID_RE.test(sessionId)) return null;
  return `${type}.${sessionId.toLowerCase()}`;
}

export function parseSetPasswordMarker(
  raw: string | null | undefined
): { type: EmailLinkType; sessionId: string } | null {
  if (!raw) return null;
  const m = /^(invite|recovery)\.([0-9a-f-]{36})$/.exec(raw);
  if (!m || !UUID_RE.test(m[2])) return null;
  return { type: m[1] as EmailLinkType, sessionId: m[2] };
}

export type SetPasswordGate =
  | { ok: true; type: EmailLinkType; sessionId: string }
  | {
      ok: false;
      reason: "no_session" | "no_marker" | "marker_mismatch" | "not_otp" | "stale" | "consumed";
    };

/**
 * N9. `claims` must come from an access token `getUser()` has just validated
 * (F8). All of:
 *  - a session id, and a marker cookie naming exactly that session;
 *  - every amr entry is `otp` (a password sign-in, a refresh-only token or a
 *    mixed history is refused);
 *  - the newest `otp` timestamp is within the window (and not in the future
 *    beyond a small clock skew).
 */
export function checkSetPasswordGate(input: {
  claims: AccessTokenClaims | null;
  marker: string | null | undefined;
  nowSeconds: number;
  windowSeconds?: number;
  /** F3: true when this session id has already set (or is setting) a password. */
  isConsumed?: (sessionId: string) => boolean;
}): SetPasswordGate {
  const window = input.windowSeconds ?? SET_PASSWORD_WINDOW_SECONDS;
  const sessionId = input.claims?.session_id;
  if (typeof sessionId !== "string" || !UUID_RE.test(sessionId)) {
    return { ok: false, reason: "no_session" };
  }
  const marker = parseSetPasswordMarker(input.marker);
  if (!marker) return { ok: false, reason: "no_marker" };
  if (marker.sessionId !== sessionId.toLowerCase()) return { ok: false, reason: "marker_mismatch" };

  const amr = parseAmr(input.claims?.amr);
  if (amr.length === 0 || amr.some((e) => e.method !== "otp")) {
    return { ok: false, reason: "not_otp" };
  }
  const newest = Math.max(...amr.map((e) => e.timestamp));
  if (newest < input.nowSeconds - window || newest > input.nowSeconds + 60) {
    return { ok: false, reason: "stale" };
  }
  if (input.isConsumed?.(marker.sessionId)) return { ok: false, reason: "consumed" };
  return { ok: true, type: marker.type, sessionId: marker.sessionId };
}

/**
 * F3 (Fable, 4b-i review): one email-link session may set a password ONCE.
 * In memory, so single replica only (the same accepted limit as the throttle,
 * ADR "Consequences"); entries live for the set-password window and the map
 * is size-capped.
 *
 * `claim` is synchronous, so two concurrent set-password POSTs for the same
 * session cannot both pass between the gate and `updateUser`: the second
 * claim fails. A claim is `release`d when nothing was changed (password
 * refused, Supabase unavailable) and `consume`d once the password is set.
 */
export class ConsumedSessions {
  private readonly entries = new Map<string, { consumed: boolean; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number = SET_PASSWORD_WINDOW_SECONDS * 1000,
    private readonly maxEntries: number = 10_000,
    private readonly now: () => number = Date.now
  ) {}

  /** Claimed or consumed, and not expired. */
  has(sessionId: string): boolean {
    const e = this.entries.get(sessionId.toLowerCase());
    if (!e) return false;
    if (e.expiresAt <= this.now()) {
      this.entries.delete(sessionId.toLowerCase());
      return false;
    }
    return true;
  }

  /** Take the session for one set-password attempt; false if already taken. */
  claim(sessionId: string): boolean {
    if (this.has(sessionId)) return false;
    this.prune();
    this.entries.set(sessionId.toLowerCase(), {
      consumed: false,
      expiresAt: this.now() + this.ttlMs,
    });
    return true;
  }

  /** Nothing changed: let the same session try again. Never un-consumes. */
  release(sessionId: string): void {
    const k = sessionId.toLowerCase();
    if (this.entries.get(k)?.consumed === false) this.entries.delete(k);
  }

  /** The password was set: this session may not set it again. */
  consume(sessionId: string): void {
    this.entries.set(sessionId.toLowerCase(), {
      consumed: true,
      expiresAt: this.now() + this.ttlMs,
    });
  }

  size(): number {
    return this.entries.size;
  }

  private prune(): void {
    const t = this.now();
    for (const [k, v] of this.entries) if (v.expiresAt <= t) this.entries.delete(k);
    // Still full: drop the oldest. Entries are created only by sessions that
    // passed N9 (a fresh email-link session), so an outsider cannot fill the
    // map; if it ever fills, a dropped session is limited only by the
    // 15-minute window again (the 4b-i behaviour).
    for (const k of this.entries.keys()) {
      if (this.entries.size < this.maxEntries) break;
      this.entries.delete(k);
    }
  }
}

/** New-password shape check. Messages are fixed; the input is never echoed. */
export function validateNewPassword(
  password: unknown,
  confirm: unknown
): { ok: true; value: string } | { ok: false; reason: "too_short" | "too_long" | "mismatch" } {
  if (typeof password !== "string" || typeof confirm !== "string") {
    return { ok: false, reason: "mismatch" };
  }
  if ([...password].length < NEW_PASSWORD_MIN_CHARS) return { ok: false, reason: "too_short" };
  if (Buffer.byteLength(password, "utf8") > NEW_PASSWORD_MAX_BYTES) {
    return { ok: false, reason: "too_long" };
  }
  if (password !== confirm) return { ok: false, reason: "mismatch" };
  return { ok: true, value: password };
}

/** GoTrue codes that mean "this password is not acceptable" (the user can fix it). */
const PASSWORD_ERROR_CODES: readonly string[] = ["weak_password", "same_password"];

/**
 * How `updateUser({ password })` failed (Fable F5):
 *  - `unavailable`: 429, 5xx, no status, thrown → "not available", no audit;
 *  - `password`: the password itself was refused (weak, same as before) →
 *    the user may try another one;
 *  - `refused`: anything else (`reauthentication_needed`, `session_not_found`,
 *    a code-less 4xx, …) → the fixed "needs a fresh link" message, audited.
 */
export function classifyPasswordUpdateError(err: unknown): "unavailable" | "password" | "refused" {
  if (classifySignInError(err) === "unavailable") return "unavailable";
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && PASSWORD_ERROR_CODES.includes(code) ? "password" : "refused";
}

export type EmailLinkOutcome =
  | { kind: "ok" }
  /** Supabase could not judge the link (429/5xx/network): not a failed link. */
  | { kind: "unavailable" }
  /** Supabase refused the link (expired, used, wrong type): no session exists. */
  | { kind: "invalid" }
  /**
   * `verifyOtp` CREATED a session but its token failed our check (no
   * `session_id`, `sub` mismatch, no marker possible). That session must be
   * revoked, not left in the cookies (Fable F2).
   */
  | { kind: "session_check_failed" };

/** Decide what `POST /auth/confirm` does after `verifyOtp` (pure; F2/F4). */
export function decideEmailLinkOutcome(input: {
  /** The thrown error, or the `error` `verifyOtp` returned; null if none. */
  error: unknown;
  /** `!error && !!data.session`: a session now exists in the cookie jar. */
  sessionCreated: boolean;
  /** The marker could be built from the new session's validated claims. */
  markerOk: boolean;
}): EmailLinkOutcome {
  if (input.sessionCreated)
    return input.markerOk ? { kind: "ok" } : { kind: "session_check_failed" };
  if (input.error === null || input.error === undefined) return { kind: "invalid" };
  return classifySignInError(input.error) === "unavailable"
    ? { kind: "unavailable" }
    : { kind: "invalid" };
}
