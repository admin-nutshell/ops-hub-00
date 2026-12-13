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
 * again. The marker's own strength is therefore `amr` = `otp` only plus the
 * 15-minute window, i.e. someone who has just proved control of the mailbox
 * (Fable F3). On top of that, `ConsumedSessions` (4b-ii, below) refuses a
 * second set-password from the same session, within one replica and with the
 * lost-response limit documented on `ConsumedSessions`.
 */

import { classifySignInError, parseAmr, type AccessTokenClaims } from "./dashboardAuth";

export const EMAIL_LINK_TYPES = ["invite", "recovery"] as const;
export type EmailLinkType = (typeof EMAIL_LINK_TYPES)[number];

/** How long after `verifyOtp` the set-password page stays usable. */
export const SET_PASSWORD_WINDOW_SECONDS = 15 * 60;

/**
 * How long a consumed-session record lives: the window plus 120 s, so it
 * outlives the gate's +60 s clock-skew allowance (Fable #609 finding 1).
 */
export const CONSUMED_SESSION_TTL_SECONDS = SET_PASSWORD_WINDOW_SECONDS + 120;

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

/** Fixed stage words for the N9 refusal log line (where the claims read stopped). */
export const N9_LOG_STAGES = [
  "ok",
  "no_stored_session",
  "user_check_refused",
  "claims_unreadable",
  "thrown",
] as const;
// "unavailable" is returned before the read, never logged, so it is not listed.
const N9_LOG_REASONS = [
  "no_session",
  "no_marker",
  "marker_mismatch",
  "not_otp",
  "stale",
  "consumed",
] as const;

/**
 * The one fixed-shape log line for an N9 refusal at page load. Every field is
 * re-validated here against a fixed word list or a strict shape, so even a
 * caller bug cannot put free text, a token, a cookie value, an email or a
 * user id into the log. Anything off-list renders as `other` / `-`.
 */
export function formatN9RefusalLine(input: {
  reason: string;
  stage: string;
  status: string;
  code: string;
  sessionParts: number;
  markerPresent: boolean;
}): string {
  const word = (v: string, list: readonly string[]) => (list.includes(v) ? v : "other");
  const status = /^[0-9]{1,3}$/.test(input.status) ? input.status : "-";
  const code = /^[a-z0-9_]{1,64}$/.test(input.code) ? input.code : "-";
  const parts =
    Number.isInteger(input.sessionParts) && input.sessionParts >= 0 && input.sessionParts < 100
      ? String(input.sessionParts)
      : "-";
  return (
    "[dashboard-auth] N9 gate refused: " +
    `reason ${word(input.reason, N9_LOG_REASONS)} ` +
    `stage ${word(input.stage, N9_LOG_STAGES)} ` +
    `status ${status} code ${code} session_parts ${parts} ` +
    `marker ${input.markerPresent ? "present" : "absent"}`
  );
}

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
 * ADR "Consequences"); the map is size-capped.
 *
 * TTL (Fable #609 finding 1): an entry must outlive the gate's own window for
 * that session. The gate accepts an `otp` timestamp up to 60 s in the future
 * (clock skew), so the session can pass N9 until `now + 60 s + window`; an
 * entry that expired at `now + window` could let the same session set a
 * password a second time in that tail. The default TTL is therefore the
 * window plus 120 s (the 60 s skew, with the same again as margin).
 *
 * `claim` is synchronous, so two concurrent set-password POSTs for the same
 * session cannot both pass between the gate and `updateUser`: the second
 * claim fails. A claim is `consume`d once the password is known to be set,
 * and `release`d when the attempt failed, so the same session may retry.
 *
 * Lost-response limit (Fable #609 finding 2, also in the runbook and ADR): a
 * release does NOT prove nothing changed. If `updateUser` succeeded but its
 * response was lost (a timeout, a dropped connection), we see "unavailable",
 * release the claim, and the session may set a password again within its
 * window. A retry with the same password is recognised (`same_password`) and
 * consumes the session; a retry with a DIFFERENT password succeeds and is the
 * one that sticks. Both are the same mailbox holder within the same 15-minute
 * window, so this is accepted; the alternative (consume on "unavailable")
 * would lock a user out of a retry after an ordinary outage.
 */
export class ConsumedSessions {
  private readonly entries = new Map<string, { consumed: boolean; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number = CONSUMED_SESSION_TTL_SECONDS * 1000,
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

  /**
   * The attempt failed: let the same session try again. Never un-consumes.
   * Not proof that nothing changed (see the lost-response limit above).
   */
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
    // N9 gate's 15-minute window again (the 4b-i behaviour).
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
