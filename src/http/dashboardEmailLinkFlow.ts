/**
 * ADR-0011 PR 4b-ii (F9) — the email-link and set-password flows as plain
 * functions over injected dependencies, so their behaviour (not only their
 * source text) is unit-tested with fakes. web/lib/authActions.ts wires the
 * real Supabase client, cookie jar, throttle and audit writer, and maps the
 * results to messages and redirects (`redirect()` is called by the action,
 * never here).
 *
 * Never logged: tokens, passwords, emails, cookies, raw errors. `log` gets
 * only fixed text plus a shape-checked HTTP status and GoTrue code.
 */

import { decodeJwtPayloadUnverified, signInErrorLogFields } from "./dashboardAuth";
import type { AuthAuditAction } from "./dashboardAuthAudit";
import { linkBucketKey, type AttemptOutcome, type ThrottleVerdict } from "./authThrottle";
import {
  buildSetPasswordMarker,
  classifyPasswordUpdateError,
  decideEmailLinkOutcome,
  validateNewPassword,
  type ConsumedSessions,
  type EmailLinkInput,
  type EmailLinkType,
} from "./dashboardEmailLink";

export type FlowAudit = (
  action: AuthAuditAction,
  userId: string | null,
  detail?: Record<string, string>
) => Promise<void>;

export type FlowThrottle = {
  reserveIp(key: string): ThrottleVerdict;
  settleIp(key: string, outcome: AttemptOutcome): void;
  shouldAudit(kind: string, key: string): boolean;
};

// ---------------------------------------------------------------------------
// POST /auth/confirm
// ---------------------------------------------------------------------------

export type ConfirmDeps = {
  verifyOtp(p: { token_hash: string; type: EmailLinkType }): Promise<{
    data: { session: { access_token?: string } | null; user: { id: string } | null };
    error: unknown;
  }>;
  /** Write the set-password marker cookie (HttpOnly, 15 min). Must throw if it did not land. */
  setMarker(value: string): void;
  /** Strict scope-local revoke of the session now in the jar; clears its cookies. */
  revokeSession(): Promise<boolean>;
  /** Delete this app's auth cookies locally. No network. */
  clearAuthCookies(): void;
  audit: FlowAudit;
  throttle: FlowThrottle;
  log(line: string): void;
};

export type ConfirmResult =
  | { kind: "redirect"; to: "/auth/set-password" }
  | { kind: "error"; error: "invalid" | "unavailable" | "throttled" };

export async function runConfirmEmailLink(
  deps: ConfirmDeps,
  input: { link: EmailLinkInput; ipKey: string }
): Promise<ConfirmResult> {
  // N1/N2: its own keyspace, and every admitted attempt counts (it bounds how
  // often we call verifyOtp upstream; sign-in has separate counters).
  const key = linkBucketKey(input.ipKey);
  if (!deps.throttle.reserveIp(key).allowed) {
    if (deps.throttle.shouldAudit("link_throttled", key)) {
      await deps.audit("auth.sign_in_throttled", null, { reason: "email_link" });
    }
    return { kind: "error", error: "throttled" };
  }
  try {
    return await verifyLink(deps, input.link);
  } finally {
    deps.throttle.settleIp(key, "failure");
  }
}

async function verifyLink(deps: ConfirmDeps, link: EmailLinkInput): Promise<ConfirmResult> {
  // `created` is tracked outside the try: once verifyOtp has returned a
  // session it sits in the cookie jar and must be revoked on any failure (F2).
  let created = false;
  let verifyError: unknown = null;
  let userId: string | null = null;
  let marker: string | null = null;
  try {
    const { data, error } = await deps.verifyOtp({ token_hash: link.tokenHash, type: link.type });
    verifyError = error ?? null;
    created = !error && !!data.session;
    userId = data.user?.id ?? null;
    const token = data.session?.access_token;
    if (created && token) {
      const claims = decodeJwtPayloadUnverified(token);
      if (claims && typeof claims.session_id === "string" && userId && claims.sub === userId) {
        marker = buildSetPasswordMarker(link.type, claims.session_id);
      }
    }
  } catch (err) {
    if (!created) verifyError = err ?? new Error("thrown");
    marker = null;
    // N3: whatever the client managed to store before throwing, drop it
    // locally (best effort; a created session is also revoked below).
    try {
      deps.clearAuthCookies();
    } catch {
      // ignore: cookie cleanup must never replace the result
    }
  }

  const outcome = decideEmailLinkOutcome({
    error: verifyError,
    sessionCreated: created,
    markerOk: marker !== null && userId !== null,
  });

  if (outcome.kind === "unavailable") {
    const f = signInErrorLogFields(verifyError);
    deps.log("[dashboard-auth] link check unavailable: status " + f.status + " code " + f.code);
    return { kind: "error", error: "unavailable" };
  }
  if (outcome.kind === "invalid") {
    if (deps.throttle.shouldAudit("anon", "email_link_failed")) {
      await deps.audit("auth.email_link_failed", null, { reason: link.type });
    }
    return { kind: "error", error: "invalid" };
  }
  if (outcome.kind === "session_check_failed" || marker === null || userId === null) {
    const revoked = await deps.revokeSession();
    await deps.audit("auth.email_link_failed", userId, { reason: "session_check_failed" });
    if (!revoked) {
      await deps.audit("auth.session_revoke_failed", userId, { reason: "session_check_failed" });
    }
    return { kind: "error", error: "invalid" };
  }

  // CodeRabbit #611 (f): verifyOtp has already created a session; if the
  // marker cannot be written, that session must still be revoked, and the
  // link is reported unavailable (the user can request a new one).
  try {
    deps.setMarker(marker);
  } catch {
    deps.log("[dashboard-auth] link marker write failed");
    const revoked = await deps.revokeSession();
    await deps.audit("auth.email_link_failed", userId, { reason: "marker_write_failed" });
    if (!revoked) {
      await deps.audit("auth.session_revoke_failed", userId, { reason: "marker_write_failed" });
    }
    return { kind: "error", error: "unavailable" };
  }
  await deps.audit("auth.email_link_verified", userId, { reason: link.type });
  return { kind: "redirect", to: "/auth/set-password" };
}

// ---------------------------------------------------------------------------
// POST /auth/set-password
// ---------------------------------------------------------------------------

/** The N9 gate's answer, computed by the caller from validated claims. */
export type SetPasswordGateInput =
  | { ok: true; type: EmailLinkType; userId: string; sessionId: string }
  | { ok: false; reason: string; userId: string | null };

export type SetPasswordDeps = {
  updatePassword(password: string): Promise<{ error: unknown }>;
  clearMarker(): void;
  /** Strict scope-others revoke (two attempts). */
  revokeOtherSessions(): Promise<boolean>;
  /** Strict scope-local revoke of THIS session; clears its cookies. */
  revokeSession(): Promise<boolean>;
  /** Membership check with `ensureProfile: true`; throws on a database error. */
  checkMembershipEnsureProfile(userId: string): Promise<boolean>;
  consumed: Pick<ConsumedSessions, "claim" | "release" | "consume">;
  audit: FlowAudit;
  throttle: Pick<FlowThrottle, "shouldAudit">;
  log(line: string): void;
};

export type SetPasswordResult =
  | { kind: "redirect"; to: "/" }
  | {
      kind: "error";
      error:
        | "refused"
        | "too_short"
        | "too_long"
        | "mismatch"
        | "rejected"
        | "unavailable"
        | "no_access";
    };

export async function runSetPassword(
  deps: SetPasswordDeps,
  input: { gate: SetPasswordGateInput; password: unknown; confirm: unknown }
): Promise<SetPasswordResult> {
  const { gate } = input;
  if (!gate.ok) {
    // F5: a validated session is audited (and rate-limited) under its user id.
    if (deps.throttle.shouldAudit("set_password_refused", gate.userId ?? "anon")) {
      await deps.audit("auth.set_password_refused", gate.userId, { reason: gate.reason });
    }
    return { kind: "error", error: "refused" };
  }

  const pw = validateNewPassword(input.password, input.confirm);
  if (!pw.ok) return { kind: "error", error: pw.reason };

  // F3: one set-password per email-link session; synchronous, so a second
  // concurrent POST for the same session is refused here.
  if (!deps.consumed.claim(gate.sessionId)) {
    if (deps.throttle.shouldAudit("set_password_refused", gate.userId)) {
      await deps.audit("auth.set_password_refused", gate.userId, { reason: "consumed" });
    }
    return { kind: "error", error: "refused" };
  }

  let updateError: unknown = null;
  try {
    updateError = (await deps.updatePassword(pw.value)).error ?? null;
  } catch (err) {
    updateError = err ?? new Error("thrown");
  }

  // N6: `same_password` means the password already IS this value (for
  // example an earlier attempt succeeded but its response was lost, and the
  // user retried with the same password). Treat it like success: the session
  // is consumed and the other sessions revoked.
  let unchanged = false;
  if (updateError !== null) {
    const f = signInErrorLogFields(updateError);
    deps.log("[dashboard-auth] credential update failed: status " + f.status + " code " + f.code);
    const kind = classifyPasswordUpdateError(updateError);
    const code = (updateError as { code?: unknown }).code;
    if (kind === "password" && code === "same_password") {
      unchanged = true;
    } else {
      // The attempt failed, so the session may retry. This does NOT prove
      // nothing changed: on "unavailable" (a timeout or a lost response) the
      // update may have been applied. See ConsumedSessions' lost-response limit.
      deps.consumed.release(gate.sessionId);
      if (kind === "unavailable") return { kind: "error", error: "unavailable" };
      if (kind === "password") return { kind: "error", error: "rejected" };
      // reauthentication_needed, session_not_found, …: not the password's fault.
      if (deps.throttle.shouldAudit("set_password_update_refused", gate.userId)) {
        await deps.audit("auth.set_password_refused", gate.userId, { reason: "update_refused" });
      }
      return { kind: "error", error: "refused" };
    }
  }

  deps.consumed.consume(gate.sessionId);
  try {
    deps.clearMarker();
  } catch {
    // best effort; the consumed record already refuses this session
  }

  // ADR §3: after a reset, the user's other sessions are revoked.
  const othersRevoked = await deps.revokeOtherSessions();
  const detail: Record<string, string> = {
    reason: othersRevoked ? "others_revoked" : "others_revoke_failed",
  };
  if (unchanged) detail.mode = "password_unchanged";
  await deps.audit(
    gate.type === "invite" ? "auth.invite_password_set" : "auth.password_reset_completed",
    gate.userId,
    detail
  );
  if (!othersRevoked) {
    await deps.audit("auth.session_revoke_failed", gate.userId, { scope: "others" });
  }

  let member: boolean;
  try {
    member = await deps.checkMembershipEnsureProfile(gate.userId);
  } catch {
    // Fixed shape, no details: otherwise this outcome is invisible in the logs.
    deps.log("[dashboard-auth] membership check failed");
    await denyAndRevoke(deps, gate.userId, "membership_check_error");
    return { kind: "error", error: "unavailable" };
  }
  if (!member) {
    await denyAndRevoke(deps, gate.userId, "not_a_member");
    return { kind: "error", error: "no_access" };
  }
  return { kind: "redirect", to: "/" };
}

async function denyAndRevoke(
  deps: SetPasswordDeps,
  userId: string,
  reason: "membership_check_error" | "not_a_member"
): Promise<void> {
  const revoked = await deps.revokeSession();
  await deps.audit("auth.sign_in_denied", userId, { reason });
  if (!revoked) await deps.audit("auth.session_revoke_failed", userId, { reason });
}
