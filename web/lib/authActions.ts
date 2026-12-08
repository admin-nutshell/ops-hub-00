"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import {
  authPagesAvailable,
  classifySignInError,
  isTrustedAuthOrigin,
  safeNextPath,
  signInErrorLogFields,
  validateLoginInput,
  decodeJwtPayloadUnverified,
  hardenCookieOptions,
  type SignInErrorClass,
} from "../../src/http/dashboardAuth";
import {
  SET_PASSWORD_WINDOW_SECONDS,
  buildSetPasswordMarker,
  classifyPasswordUpdateError,
  decideEmailLinkOutcome,
  parseEmailLinkInput,
  validateNewPassword,
} from "../../src/http/dashboardEmailLink";
import { clientIpKey, emailKey, parseTrustXff } from "../../src/http/authThrottle";
import { checkMembershipAndEnsureProfile } from "../../src/http/dashboardMembership";
import {
  auditAuth,
  authPool,
  authThrottle,
  createAuthClient,
  getAuthConfig,
  markerCookieName,
  requestCookieJar,
  revokeOtherSessions,
  revokeSession,
  setPasswordGate,
  validateSession,
  type CookieAdapter,
} from "./auth";
import type { AttemptOutcome } from "../../src/http/authThrottle";

// ADR-0011 PR 4a — sign-in and sign-out Server Actions.
//
// CSRF (ADR §3): Next's own Server Action Origin/Host check, SameSite=Lax
// cookies, AND isTrustedAuthOrigin here (allowlist mandatory under enforce).
// Never logged or echoed (ADR §3 "Never log", F10): the password, the typed
// email, tokens, cookies, raw form bodies. Every error message is generic.

export type LoginState = { error: string | null };

const GENERIC_FAIL = "Email or password is incorrect.";
const THROTTLED = "Too many attempts. Wait a few minutes and try again.";
const UNAVAILABLE = "Sign-in is not available right now.";
const NO_ACCESS = "This account does not have access to this dashboard.";

async function originOk(): Promise<boolean> {
  const cfg = getAuthConfig();
  const h = await headers();
  return isTrustedAuthOrigin(
    cfg.mode,
    {
      originHeader: h.get("origin"),
      refererHeader: h.get("referer"),
      requestHost: h.get("host"),
    },
    cfg.allowedOrigins
  );
}

export async function signIn(_prev: LoginState, form: FormData): Promise<LoginState> {
  const cfg = getAuthConfig();
  if (!authPagesAvailable(cfg) || !cfg.projectId) return { error: UNAVAILABLE };
  if (!(await originOk())) return { error: UNAVAILABLE };

  const input = validateLoginInput(form.get("email"), form.get("password"));
  if (!input.ok) return { error: GENERIC_FAIL };
  const next = safeNextPath(typeof form.get("next") === "string" ? (form.get("next") as string) : null);

  const h = await headers();
  const throttle = authThrottle();
  const eKey = emailKey(input.value.email);
  const ipKey = clientIpKey(h.get("x-forwarded-for"), parseTrustXff(process.env.DASHBOARD_TRUST_XFF));

  // reserve() counts this attempt before the Supabase call, so concurrent
  // requests cannot all slip under the caps; settle() runs exactly once below.
  if (!throttle.reserve(eKey, ipKey).allowed) {
    if (throttle.shouldAudit("throttled", ipKey)) {
      await auditAuth(cfg, "auth.sign_in_throttled", null, { reason: "rate_limited" });
    }
    return { error: THROTTLED };
  }
  const attempt: { outcome: AttemptOutcome; reason: FailureReason } = {
    outcome: "void",
    reason: "invalid_credentials",
  };
  try {
    return await attemptSignIn(cfg, input.value, next, (o, reason) => {
      attempt.outcome = o;
      if (reason) attempt.reason = reason;
    });
  } finally {
    // Also runs when attemptSignIn redirects (redirect() throws).
    throttle.settle(eKey, ipKey, attempt.outcome);
    if (attempt.outcome === "failure" && throttle.shouldAudit("failed", ipKey)) {
      await auditAuth(cfg, "auth.sign_in_failed", null, { reason: attempt.reason });
    }
  }
}

/** Audit reason for a counted failure: a wrong password, or another 4xx answer. */
type FailureReason = Exclude<SignInErrorClass, "unavailable">;

async function attemptSignIn(
  cfg: ReturnType<typeof getAuthConfig>,
  creds: { email: string; password: string },
  next: string,
  setOutcome: (o: AttemptOutcome, reason?: FailureReason) => void
): Promise<LoginState> {
  const projectId = cfg.projectId;
  if (!projectId) return { error: UNAVAILABLE }; // already checked by signIn; keeps the type narrow
  let supabase: ReturnType<typeof createAuthClient>;
  let jar: CookieAdapter;
  try {
    jar = await requestCookieJar();
    supabase = createAuthClient(cfg, jar);
  } catch {
    return { error: UNAVAILABLE };
  }

  let userId: string | null = null;
  let failure: SignInErrorClass = "unavailable";
  let rawError: unknown = null;
  try {
    const { data, error } = await supabase.auth.signInWithPassword({
      email: creds.email,
      password: creds.password,
    });
    if (!error && data.user) userId = data.user.id;
    else if (error) {
      failure = classifySignInError(error);
      rawError = error;
    }
  } catch (err) {
    failure = "unavailable";
    rawError = err;
  }

  if (!userId) {
    // Only the shape-checked status and GoTrue code are logged, never the
    // message or the email (F7: `rejected` too, so a misconfiguration that
    // answers every sign-in with the same 4xx is visible).
    const f = signInErrorLogFields(rawError);
    if (failure === "unavailable") {
      // 429, 5xx, network, …: not counted, not audited as a failure.
      console.error("[dashboard-auth] sign-in unavailable: status " + f.status + " code " + f.code);
      return { error: UNAVAILABLE };
    }
    if (failure === "rejected") {
      console.error("[dashboard-auth] sign-in rejected: status " + f.status + " code " + f.code);
    }
    // A wrong password, or another 4xx the server gave for THIS attempt:
    // counted, audited with its own reason, shown the same generic message.
    setOutcome("failure", failure);
    return { error: GENERIC_FAIL };
  }

  let member = false;
  try {
    member = (
      await checkMembershipAndEnsureProfile(
        authPool(),
        { projectId, userId },
        { ensureProfile: true }
      )
    ).member;
  } catch {
    // The check itself failed (e.g. database down): deny, revoke the new
    // session, and record it as an error, NOT as "not a member".
    await denyAndRevoke(cfg, supabase, jar, userId, "membership_check_error");
    return { error: UNAVAILABLE };
  }
  if (!member) {
    // Authenticated is not authorized: revoke the session we just created.
    await denyAndRevoke(cfg, supabase, jar, userId, "not_a_member");
    return { error: NO_ACCESS };
  }

  setOutcome("success");
  await auditAuth(cfg, "auth.sign_in", userId, { mode: cfg.mode });
  redirect(next);
}

/** Revoke the just-created session and audit what actually happened. */
async function denyAndRevoke(
  cfg: ReturnType<typeof getAuthConfig>,
  supabase: ReturnType<typeof createAuthClient>,
  jar: CookieAdapter,
  userId: string,
  reason: "membership_check_error" | "not_a_member"
): Promise<void> {
  const revoked = await revokeSession(supabase, cfg, jar);
  await auditAuth(cfg, "auth.sign_in_denied", userId, { reason });
  if (!revoked) await auditAuth(cfg, "auth.session_revoke_failed", userId, { reason });
}

export async function signOut(): Promise<void> {
  const cfg = getAuthConfig();
  if (!authPagesAvailable(cfg) || !(await originOk())) redirect("/login");
  let supabase: ReturnType<typeof createAuthClient>;
  let jar: CookieAdapter;
  try {
    jar = await requestCookieJar();
    supabase = createAuthClient(cfg, jar);
  } catch {
    redirect("/login");
  }
  const s = await validateSession(supabase, cfg);
  // scope "local": revoke THIS session's refresh tokens server-side and clear
  // the cookies. "Sign out everywhere" (scope global) is PR 5's profile page.
  // The cookies are cleared even when the server does not confirm the
  // revocation; that case is audited as a failure, never as a sign-out.
  const revoked = await revokeSession(supabase, cfg, jar);
  if (s) {
    await auditAuth(cfg, revoked ? "auth.sign_out" : "auth.sign_out_failed", s.userId, {
      scope: "local",
      ...(revoked ? {} : { reason: "revoke_failed" }),
    });
  } else if (authThrottle().shouldAudit("anon", revoked ? "sign_out" : "sign_out_failed")) {
    // No validated session, so no user to name: recorded as anonymous, at most
    // once per throttle window, with the outcome that actually happened
    // (Fable fast-follow (c), PR 4b).
    await auditAuth(cfg, revoked ? "auth.sign_out" : "auth.sign_out_failed", null, {
      scope: "local",
      reason: "no_valid_session",
    });
  }
  redirect("/login");
}

// ---------------------------------------------------------------------------
// ADR-0011 PR 4b — email links (/auth/confirm) and set-password (N9)
// ---------------------------------------------------------------------------

export type ConfirmState = { error: string | null };
export type SetPasswordState = { error: string | null; done?: "no_access" };

const LINK_INVALID = "This link is invalid or has expired. Ask for a new one.";
const LINK_UNAVAILABLE = "This link cannot be used right now. Try again in a few minutes.";
const SETPW_REFUSED = "This page needs a fresh link from your email. Open the newest link and try again.";
const SETPW_TOO_SHORT = "Use at least 14 characters.";
const SETPW_TOO_LONG = "That password is too long (72 bytes maximum).";
const SETPW_MISMATCH = "The two passwords do not match.";
const SETPW_REJECTED = "That password cannot be used. Choose a different one.";
const SETPW_NO_ACCESS =
  "Your password is set, but this account does not have access to this dashboard yet.";

/**
 * POST half of /auth/confirm (C4). Consumes the email-link token with
 * `verifyOtp` (invite/recovery only), binds a short-lived HttpOnly marker
 * cookie to the NEW session, and redirects 303 to a clean /auth/set-password.
 * The GET half (the page) never calls this; a link scanner cannot.
 */
export async function confirmEmailLink(
  _prev: ConfirmState,
  form: FormData
): Promise<ConfirmState> {
  const cfg = getAuthConfig();
  if (!authPagesAvailable(cfg)) return { error: LINK_UNAVAILABLE };
  if (!(await originOk())) return { error: LINK_UNAVAILABLE };
  const input = parseEmailLinkInput(form.get("token_hash"), form.get("type"));
  if (!input.ok) return { error: LINK_INVALID };
  const markerName = markerCookieName(cfg);
  if (!markerName) return { error: LINK_UNAVAILABLE };

  // F4: the POST is behind the per-IP / shared bucket (no email to key on).
  // Only a link Supabase refused counts; settleIp runs exactly once below.
  const h = await headers();
  const throttle = authThrottle();
  const ipKey = clientIpKey(h.get("x-forwarded-for"), parseTrustXff(process.env.DASHBOARD_TRUST_XFF));
  if (!throttle.reserveIp(ipKey).allowed) {
    if (throttle.shouldAudit("throttled", ipKey)) {
      await auditAuth(cfg, "auth.sign_in_throttled", null, { reason: "email_link" });
    }
    return { error: THROTTLED };
  }
  let ipOutcome: AttemptOutcome = "void";
  try {
    return await verifyEmailLink(cfg, input.value, markerName, (o) => {
      ipOutcome = o;
    });
  } finally {
    // Also runs when verifyEmailLink redirects (redirect() throws).
    throttle.settleIp(ipKey, ipOutcome);
  }
}

async function verifyEmailLink(
  cfg: ReturnType<typeof getAuthConfig>,
  link: { tokenHash: string; type: "invite" | "recovery" },
  markerName: string,
  setOutcome: (o: AttemptOutcome) => void
): Promise<ConfirmState> {
  let supabase: ReturnType<typeof createAuthClient>;
  let jar: CookieAdapter;
  try {
    jar = await requestCookieJar();
    supabase = createAuthClient(cfg, jar);
  } catch {
    return { error: LINK_UNAVAILABLE };
  }

  // `created` is tracked OUTSIDE the try: once verifyOtp has returned a
  // session, it sits in the cookie jar and must be revoked on any failure (F2).
  let created = false;
  let verifyError: unknown = null;
  let userId: string | null = null;
  let marker: string | null = null;
  try {
    const { data, error } = await supabase.auth.verifyOtp({
      token_hash: link.tokenHash,
      type: link.type,
    });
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
    if (!created) verifyError = err;
    marker = null;
  }

  const outcome = decideEmailLinkOutcome({
    error: verifyError,
    sessionCreated: created,
    markerOk: marker !== null && userId !== null,
  });

  if (outcome.kind === "unavailable") {
    // Supabase could not judge the link: not counted, not audited as a failed link.
    const f = signInErrorLogFields(verifyError);
    console.error("[dashboard-auth] link check unavailable: status " + f.status + " code " + f.code);
    return { error: LINK_UNAVAILABLE };
  }
  if (outcome.kind === "invalid") {
    setOutcome("failure");
    if (authThrottle().shouldAudit("anon", "email_link_failed")) {
      await auditAuth(cfg, "auth.email_link_failed", null, { reason: link.type });
    }
    return { error: LINK_INVALID };
  }
  if (outcome.kind === "session_check_failed" || marker === null || userId === null) {
    // A session exists but failed our check: revoke it (strict) and clear the
    // cookies, and say what actually happened.
    const revoked = await revokeSession(supabase, cfg, jar);
    await auditAuth(cfg, "auth.email_link_failed", userId, { reason: "session_check_failed" });
    if (!revoked) {
      await auditAuth(cfg, "auth.session_revoke_failed", userId, { reason: "session_check_failed" });
    }
    return { error: LINK_INVALID };
  }

  jar.set(
    markerName,
    marker,
    hardenCookieOptions({ maxAge: SET_PASSWORD_WINDOW_SECONDS }, cfg.maxAgeSeconds)
  );
  await auditAuth(cfg, "auth.email_link_verified", userId, { reason: link.type });
  redirect("/auth/set-password");
}

/**
 * Set the password for a session that passed N9. Then: revoke the user's
 * OTHER sessions (a reset must end them), delete the marker, and check
 * membership. A member gets the lazy profile row and goes to the dashboard;
 * a non-member's new session is revoked and they are told the password is
 * set but there is no access yet (the founder runs the bootstrap SQL).
 */
export async function setPassword(
  _prev: SetPasswordState,
  form: FormData
): Promise<SetPasswordState> {
  const cfg = getAuthConfig();
  if (!authPagesAvailable(cfg) || !cfg.projectId) return { error: UNAVAILABLE };
  if (!(await originOk())) return { error: UNAVAILABLE };
  const projectId = cfg.projectId;

  // N9 again: the action is callable directly, so the page's check is not enough.
  const gate = await setPasswordGate();
  if (!gate.ok) {
    // F5: a validated session is audited (and rate-limited) under its user id.
    if (authThrottle().shouldAudit("set_password_refused", gate.userId ?? "anon")) {
      await auditAuth(cfg, "auth.set_password_refused", gate.userId, { reason: gate.reason });
    }
    return { error: SETPW_REFUSED };
  }

  const pw = validateNewPassword(form.get("password"), form.get("confirm"));
  if (!pw.ok && pw.reason === "too_short") return { error: SETPW_TOO_SHORT };
  if (!pw.ok && pw.reason === "too_long") return { error: SETPW_TOO_LONG };
  if (!pw.ok) return { error: SETPW_MISMATCH };

  let supabase: ReturnType<typeof createAuthClient>;
  let jar: CookieAdapter;
  try {
    jar = await requestCookieJar();
    supabase = createAuthClient(cfg, jar);
  } catch {
    return { error: UNAVAILABLE };
  }

  let updateError: unknown = null;
  try {
    const { error } = await supabase.auth.updateUser({ password: pw.value });
    updateError = error ?? null;
  } catch (err) {
    updateError = err ?? new Error("thrown");
  }
  if (updateError !== null) {
    // F5: status + code only; never the message or the password.
    const f = signInErrorLogFields(updateError);
    console.error("[dashboard-auth] credential update refused: status " + f.status + " code " + f.code);
    const kind = classifyPasswordUpdateError(updateError);
    if (kind === "unavailable") return { error: UNAVAILABLE };
    if (kind === "password") return { error: SETPW_REJECTED }; // weak_password, same_password
    // reauthentication_needed, session_not_found, …: not the password's fault.
    await auditAuth(cfg, "auth.set_password_refused", gate.userId, { reason: "update_refused" });
    return { error: SETPW_REFUSED };
  }

  // Delete the marker now that the password is set. (A cookie the client
  // could set again; a server-side consumed-session record is 4b-ii, F3.)
  const markerName = markerCookieName(cfg);
  if (markerName) jar.set(markerName, "", hardenCookieOptions({ maxAge: 0 }, cfg.maxAgeSeconds));

  // End every OTHER session of this user (ADR §3: "after a reset, other
  // sessions are revoked"). Strictly classified; not fatal, but audited.
  const othersRevoked = await revokeOtherSessions(supabase);
  await auditAuth(
    cfg,
    gate.type === "invite" ? "auth.invite_password_set" : "auth.password_reset_completed",
    gate.userId,
    { reason: othersRevoked ? "others_revoked" : "others_revoke_failed" }
  );
  // F8: a failed revoke of the other sessions gets its own row, so it is
  // found by the same query as every other failed revocation.
  if (!othersRevoked) {
    await auditAuth(cfg, "auth.session_revoke_failed", gate.userId, { scope: "others" });
  }

  let member = false;
  try {
    member = (
      await checkMembershipAndEnsureProfile(
        authPool(),
        { projectId, userId: gate.userId },
        { ensureProfile: true }
      )
    ).member;
  } catch {
    await denyAndRevoke(cfg, supabase, jar, gate.userId, "membership_check_error");
    return { error: UNAVAILABLE };
  }
  if (!member) {
    await denyAndRevoke(cfg, supabase, jar, gate.userId, "not_a_member");
    return { error: SETPW_NO_ACCESS, done: "no_access" };
  }
  redirect("/");
}
