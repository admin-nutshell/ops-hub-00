/**
 * ADR-0011 PR 5 — change password, "sign out everywhere" and `/forgot-password`
 * as plain functions over injected dependencies (the F9 pattern of
 * dashboardEmailLinkFlow.ts), so their behaviour, ordering and failure
 * handling are unit-tested with fakes. web/lib/authActions.ts wires the real
 * Supabase clients, cookie jar, throttle and audit writer, and maps results
 * to fixed messages.
 *
 * Never logged: passwords, tokens, emails, cookies, raw errors. `log` gets
 * only fixed text plus a shape-checked HTTP status and GoTrue code.
 */

import { PASSWORD_MAX_BYTES, classifySignInError, signInErrorLogFields } from "./dashboardAuth";
import type { AuthAuditAction } from "./dashboardAuthAudit";
import {
  emailKey,
  resetBucketKey,
  resetEmailKey,
  type AttemptOutcome,
  type ThrottleVerdict,
} from "./authThrottle";
import { classifyPasswordUpdateError, validateNewPassword } from "./dashboardEmailLink";

export type ProfileAudit = (
  action: AuthAuditAction,
  userId: string | null,
  detail?: Record<string, string>
) => Promise<void>;

export type ProfileThrottle = {
  reserve(emailKey: string, ipKey: string): ThrottleVerdict;
  settle(emailKey: string, ipKey: string, outcome: AttemptOutcome): void;
  shouldAudit(kind: string, key: string): boolean;
};

// ---------------------------------------------------------------------------
// Change password
// ---------------------------------------------------------------------------

export type VerifyCurrentResult =
  /** The current password is right. `tempRevoked`: the throwaway check session was revoked. */
  | { kind: "ok"; userId: string; tempRevoked: boolean }
  | { kind: "invalid" }
  | { kind: "rejected" }
  | { kind: "unavailable" };

/** Map a `signInWithPassword` error to what the change-password flow needs. */
export function verifyFailureKind(err: unknown): "invalid" | "rejected" | "unavailable" {
  const c = classifySignInError(err);
  return c === "invalid_credentials" ? "invalid" : c;
}

export type ChangePasswordDeps = {
  /**
   * Check the current password on a DETACHED client (no cookies written to the
   * browser, so the real session and its 7-day clock are untouched) and revoke
   * the throwaway session that check created. The email it checks comes from
   * the validated session, never from the request.
   */
  verifyCurrent(password: string): Promise<VerifyCurrentResult>;
  /** `updateUser({ password })` on the REAL session. */
  updatePassword(password: string): Promise<{ error: unknown }>;
  /** Strict scope-others revoke (two attempts). */
  revokeOtherSessions(): Promise<boolean>;
  audit: ProfileAudit;
  throttle: ProfileThrottle;
  log(line: string): void;
};

export type ChangePasswordError =
  | "too_short"
  | "too_long"
  | "mismatch"
  | "same"
  | "current_incorrect"
  | "throttled"
  | "rejected"
  | "reauth_needed"
  | "refused"
  | "unavailable";

export type ChangePasswordResult =
  { kind: "ok"; othersRevoked: boolean } | { kind: "error"; error: ChangePasswordError };

export async function runChangePassword(
  deps: ChangePasswordDeps,
  input: {
    userId: string;
    /** From `getUser()` on the validated session. */
    email: string;
    current: unknown;
    next: unknown;
    confirm: unknown;
    ipKey: string;
  }
): Promise<ChangePasswordResult> {
  // Shape checks cost nothing upstream, so they neither spend a throttle slot
  // nor call Supabase.
  const pw = validateNewPassword(input.next, input.confirm);
  if (!pw.ok) return { kind: "error", error: pw.reason };
  const current = input.current;
  if (
    typeof current !== "string" ||
    current.length === 0 ||
    Buffer.byteLength(current, "utf8") > PASSWORD_MAX_BYTES
  ) {
    return { kind: "error", error: "current_incorrect" };
  }
  if (current === pw.value) return { kind: "error", error: "same" };

  // The re-check shares the sign-in per-email backoff (same credential being
  // guessed) and the per-IP / shared bucket (ADR §3 "Throttle").
  const eKey = emailKey(input.email);
  if (!deps.throttle.reserve(eKey, input.ipKey).allowed) {
    if (deps.throttle.shouldAudit("pwchange_throttled", input.userId)) {
      await deps.audit("auth.sign_in_throttled", input.userId, { reason: "password_change" });
    }
    return { kind: "error", error: "throttled" };
  }

  let outcome: AttemptOutcome = "void";
  let verified: VerifyCurrentResult;
  try {
    try {
      verified = await deps.verifyCurrent(current);
    } catch {
      verified = { kind: "unavailable" };
    }
    if (verified.kind === "ok" && verified.userId !== input.userId) {
      // The email on the session must belong to this very user. If not, do not
      // trust the check.
      deps.log("[dashboard-auth] credential re-check answered for a different user (denying)");
      verified = { kind: "unavailable" };
    }
    if (verified.kind === "ok") outcome = "success";
    else if (verified.kind === "invalid" || verified.kind === "rejected") outcome = "failure";
  } finally {
    deps.throttle.settle(eKey, input.ipKey, outcome);
  }

  if (verified.kind === "unavailable") return { kind: "error", error: "unavailable" };
  if (verified.kind !== "ok") {
    if (deps.throttle.shouldAudit("pwchange_failed", input.userId)) {
      await deps.audit("auth.password_change_refused", input.userId, {
        reason: verified.kind === "invalid" ? "invalid_current" : "rejected",
      });
    }
    return { kind: "error", error: "current_incorrect" };
  }
  if (!verified.tempRevoked) {
    // The check created a session we could not confirm revoked. It dies at the
    // Supabase time-box; recorded so it is never silently ignored.
    await deps.audit("auth.session_revoke_failed", input.userId, { reason: "password_check" });
  }

  let updateError: unknown = null;
  try {
    updateError = (await deps.updatePassword(pw.value)).error ?? null;
  } catch (err) {
    updateError = err ?? new Error("thrown");
  }
  if (updateError !== null) {
    const f = signInErrorLogFields(updateError);
    deps.log("[dashboard-auth] credential update failed: status " + f.status + " code " + f.code);
    const kind = classifyPasswordUpdateError(updateError);
    if (kind === "unavailable") {
      // A lost response may still have changed the password: never unaudited.
      await deps.audit("auth.password_change_refused", input.userId, {
        reason: "update_unavailable",
      });
      return { kind: "error", error: "unavailable" };
    }
    if (kind === "password") return { kind: "error", error: "rejected" };
    const code = (updateError as { code?: unknown }).code;
    const reason = code === "reauthentication_needed" ? "reauth_needed" : "update_refused";
    if (deps.throttle.shouldAudit("pwchange_update_refused", input.userId)) {
      await deps.audit("auth.password_change_refused", input.userId, { reason });
    }
    return { kind: "error", error: reason === "reauth_needed" ? "reauth_needed" : "refused" };
  }

  // ADR §3: after a change, the user's other sessions are revoked; this one stays.
  const othersRevoked = await deps.revokeOtherSessions();
  await deps.audit("auth.password_change", input.userId, {
    reason: othersRevoked ? "others_revoked" : "others_revoke_failed",
  });
  if (!othersRevoked) {
    await deps.audit("auth.session_revoke_failed", input.userId, { scope: "others" });
  }
  return { kind: "ok", othersRevoked };
}

// ---------------------------------------------------------------------------
// Sign out everywhere
// ---------------------------------------------------------------------------

export type SignOutEverywhereDeps = {
  /**
   * `POST /logout?scope=global`, strictly classified: true only for a clean
   * answer. `session_not_found` does NOT count (it describes this session, not
   * the others). Must NOT clear the local cookies.
   */
  revokeAll(): Promise<boolean>;
  /** Delete this app's auth cookies. Called only after a confirmed revoke. */
  clearCookies(): void;
  audit: ProfileAudit;
};

export type SignOutEverywhereResult = { kind: "signed_out" } | { kind: "failed" };

export async function runSignOutEverywhere(
  deps: SignOutEverywhereDeps,
  input: { userId: string }
): Promise<SignOutEverywhereResult> {
  let confirmed = false;
  try {
    confirmed = await deps.revokeAll();
  } catch {
    confirmed = false;
  }
  await deps.audit(confirmed ? "auth.sign_out" : "auth.sign_out_failed", input.userId, {
    scope: "global",
    ...(confirmed ? {} : { reason: "revoke_failed" }),
  });
  if (!confirmed) {
    // Stricter than a plain sign-out: the member asked to end EVERY session,
    // so an unconfirmed revoke is shown (they stay signed in and can retry)
    // instead of silently landing on the login page.
    return { kind: "failed" };
  }
  try {
    deps.clearCookies();
  } catch {
    // The server session is already revoked; the next request is refused anyway.
  }
  return { kind: "signed_out" };
}

// ---------------------------------------------------------------------------
// Forgot password
// ---------------------------------------------------------------------------

/**
 * Every answered request takes exactly this long (measured from the start),
 * whatever Supabase does: the Supabase call, its log line, the audit write and
 * the throttle settle all run in the BACKGROUND (`deps.background`), never on
 * the response path. So an unknown address (no mail to send) and a known one
 * (a mail handed to SMTP, which can be slow) cannot be told apart by timing.
 */
export const FORGOT_MIN_DURATION_MS = 1500;

export type ForgotPasswordDeps = {
  /** `resetPasswordForEmail(email, { redirectTo })` on a DETACHED client; redirectTo is the server constant. */
  sendReset(email: string): Promise<{ error: unknown }>;
  audit: ProfileAudit;
  throttle: ProfileThrottle;
  log(line: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
  /**
   * Run `task` after the response is decided, without awaiting it. The real
   * wiring is Next's `after()`; the task never throws (it catches everything).
   */
  background(task: () => Promise<void>): void;
  minDurationMs?: number;
};

/** `accepted` covers a known address, an unknown one, a bad shape and ANY Supabase answer. */
export type ForgotPasswordResult = { kind: "accepted" } | { kind: "throttled" };

export async function runForgotPassword(
  deps: ForgotPasswordDeps,
  input: {
    /** Lower-cased, shape-checked address, or null when the shape was invalid. */
    email: string | null;
    ipKey: string;
  }
): Promise<ForgotPasswordResult> {
  const started = deps.now();
  const floor = deps.minDurationMs ?? FORGOT_MIN_DURATION_MS;
  const pad = async () => {
    const left = floor - (deps.now() - started);
    if (left > 0) await deps.sleep(left);
  };

  // A bad shape never reaches Supabase and costs nothing: no throttle slot, no
  // audit row, the same answer and the same minimum time as everything else.
  if (input.email === null) {
    await pad();
    return { kind: "accepted" };
  }

  const ipKey = resetBucketKey(input.ipKey);
  const eKey = resetEmailKey(input.email);
  if (!deps.throttle.reserve(eKey, ipKey).allowed) {
    // Depends only on the caller's own request volume, never on the account.
    if (deps.throttle.shouldAudit("reset_throttled", ipKey)) {
      await deps.audit("auth.sign_in_throttled", null, { reason: "password_reset" });
    }
    return { kind: "throttled" };
  }
  const email = input.email;
  // Record the count NOW, at admission, before any Supabase call (R1). If it
  // were recorded when the background task finishes, the throttle's own
  // timestamps (an email lock's `lockedUntil`, an IP window's start) would
  // carry Supabase's answer time, which differs for a known and an unknown
  // address, and the moment a lock lifts would reveal which one it was. The
  // caps still hold: the count exists before the call. It also means no
  // in-flight slot can leak if the background task never runs.
  deps.throttle.settle(eKey, ipKey, "failure");
  const task = async (): Promise<void> => {
    try {
      let sendError: unknown = null;
      try {
        sendError = (await deps.sendReset(email)).error ?? null;
      } catch (err) {
        sendError = err ?? new Error("thrown");
      }
      // Any error is swallowed: Supabase answers 429 for a known address
      // requested twice within its cooldown but 200 for an unknown one, so
      // surfacing it would be an account-existence oracle.
      if (sendError !== null) {
        const f = signInErrorLogFields(sendError);
        deps.log(
          "[dashboard-auth] recovery request not sent: status " + f.status + " code " + f.code
        );
      }
      // Anonymous, no address, written for every admitted request whatever the answer.
      await deps.audit("auth.password_reset_requested", null, {
        reason: sendError === null ? "requested" : "send_error",
      });
    } catch {
      // Nothing here may escape: an unhandled rejection would end the process.
    }
  };
  try {
    deps.background(task);
  } catch {
    // Could not even schedule it: run it inline rather than leak the slot.
    await task();
  }
  await pad();
  return { kind: "accepted" };
}
