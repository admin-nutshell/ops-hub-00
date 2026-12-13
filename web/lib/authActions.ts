"use server";

import { headers } from "next/headers";
import { after } from "next/server";
import { redirect } from "next/navigation";
import {
  authPagesAvailable,
  buildRedirectTo,
  classifySignInError,
  isTrustedAuthOrigin,
  safeNextPath,
  signInErrorLogFields,
  validateLoginInput,
  hardenCookieOptions,
  type SignInErrorClass,
} from "../../src/http/dashboardAuth";
import { SET_PASSWORD_WINDOW_SECONDS, parseEmailLinkInput } from "../../src/http/dashboardEmailLink";
import { runConfirmEmailLink, runSetPassword } from "../../src/http/dashboardEmailLinkFlow";
import { clientIpKey, emailKey, parseTrustXff } from "../../src/http/authThrottle";
import { checkMembershipAndEnsureProfile } from "../../src/http/dashboardMembership";
import { parseResetEmail } from "../../src/http/dashboardProfile";
import {
  FORGOT_MIN_DURATION_MS,
  runChangePassword,
  runForgotPassword,
  runSignOutEverywhere,
} from "../../src/http/dashboardProfileFlow";
import {
  auditAuth,
  authPool,
  authThrottle,
  clearAuthCookies,
  consumedSessions,
  createAuthClient,
  getAuthConfig,
  markerCookieName,
  requestCookieJar,
  requireMember,
  revokeAllSessions,
  revokeOtherSessions,
  revokeSession,
  sendRecoveryEmail,
  setPasswordGate,
  validateSession,
  verifyCurrentPassword,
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
  "Your password is set, but this account does not have access to this dashboard yet. You have been signed out. Ask the owner to give you access, then sign in.";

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

  let supabase: ReturnType<typeof createAuthClient>;
  let jar: CookieAdapter;
  try {
    jar = await requestCookieJar();
    supabase = createAuthClient(cfg, jar);
  } catch {
    return { error: LINK_UNAVAILABLE };
  }
  const h = await headers();
  const ipKey = clientIpKey(h.get("x-forwarded-for"), parseTrustXff(process.env.DASHBOARD_TRUST_XFF));

  // The flow (src/http/dashboardEmailLinkFlow.ts, unit-tested with fakes)
  // throttles in its own keyspace, verifies, revokes a session that fails our
  // check, and sets the marker; this action only wires and maps.
  const result = await runConfirmEmailLink(
    {
      verifyOtp: (p) => supabase.auth.verifyOtp(p),
      setMarker: (value) => {
        jar.set(
          markerName,
          value,
          hardenCookieOptions({ maxAge: SET_PASSWORD_WINDOW_SECONDS }, cfg.maxAgeSeconds)
        );
        // The jar swallows write errors (for Server Components); here a
        // marker that did not land must fail the flow, which then revokes the
        // new session (CodeRabbit #611 f).
        if (!jar.getAll().some((c) => c.name === markerName && c.value === value)) {
          throw new Error("marker not written");
        }
      },
      revokeSession: () => revokeSession(supabase, cfg, jar),
      clearAuthCookies: () => clearAuthCookies(cfg, jar),
      audit: (action, userId, detail) => auditAuth(cfg, action, userId, detail),
      throttle: authThrottle(),
      log: (line) => console.error(line),
    },
    { link: input.value, ipKey }
  );
  if (result.kind === "redirect") redirect(result.to);
  if (result.error === "throttled") return { error: THROTTLED };
  if (result.error === "unavailable") return { error: LINK_UNAVAILABLE };
  return { error: LINK_INVALID };
}

/**
 * Set the password for a session that passed N9 (and F3: once per session).
 * The flow then revokes the user's OTHER sessions, deletes the marker, and
 * checks membership. A member gets the lazy profile row and goes to the
 * dashboard; a non-member's new session is revoked and they are told the
 * password is set but there is no access yet (the founder runs the
 * bootstrap SQL).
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

  let supabase: ReturnType<typeof createAuthClient>;
  let jar: CookieAdapter;
  try {
    jar = await requestCookieJar();
    supabase = createAuthClient(cfg, jar);
  } catch {
    return { error: UNAVAILABLE };
  }
  const markerName = markerCookieName(cfg);

  const result = await runSetPassword(
    {
      updatePassword: (password) => supabase.auth.updateUser({ password }),
      clearMarker: () => {
        if (markerName) {
          jar.set(markerName, "", hardenCookieOptions({ maxAge: 0 }, cfg.maxAgeSeconds));
        }
      },
      revokeOtherSessions: () => revokeOtherSessions(supabase),
      revokeSession: () => revokeSession(supabase, cfg, jar),
      checkMembershipEnsureProfile: async (userId) =>
        (
          await checkMembershipAndEnsureProfile(
            authPool(),
            { projectId, userId },
            { ensureProfile: true }
          )
        ).member,
      consumed: consumedSessions(),
      audit: (action, userId, detail) => auditAuth(cfg, action, userId, detail),
      throttle: authThrottle(),
      log: (line) => console.error(line),
    },
    { gate, password: form.get("password"), confirm: form.get("confirm") }
  );
  if (result.kind === "redirect") redirect(result.to);
  switch (result.error) {
    case "too_short":
      return { error: SETPW_TOO_SHORT };
    case "too_long":
      return { error: SETPW_TOO_LONG };
    case "mismatch":
      return { error: SETPW_MISMATCH };
    case "rejected":
      return { error: SETPW_REJECTED };
    case "unavailable":
      return { error: UNAVAILABLE };
    case "no_access":
      return { error: SETPW_NO_ACCESS, done: "no_access" };
    default:
      return { error: SETPW_REFUSED };
  }
}

// ---------------------------------------------------------------------------
// ADR-0011 PR 5 — Profile page (change password, sign out everywhere) and
// /forgot-password. The display name is written through the API route and the
// writeQueries binding (web/app/api/profile/display-name), not here.
// Every action: origin check first, identity from the validated session only
// (never from the form), fixed messages, nothing echoed.
// ---------------------------------------------------------------------------

export type ChangePasswordState = {
  error: string | null;
  done?: "changed" | "changed_others_unconfirmed";
};
export type SignOutEverywhereState = { error: string | null };
export type ForgotPasswordState = { error: string | null; done?: "sent" };

const PROFILE_UNAVAILABLE = "This is not available right now. Try again in a few minutes.";
const SESSION_ENDED = "Your session has ended. Sign in again.";
const PW_SAME = "Choose a password that is different from the current one.";
const PW_CURRENT_WRONG = "The current password is incorrect.";
const PW_REAUTH =
  "For security, sign out, sign in again, then change your password straight away.";
const PW_REFUSED = "The password could not be changed. Sign out, sign in again and try once more.";
const PW_UNAVAILABLE = "The password could not be changed right now. Try again in a few minutes.";
const SIGNOUT_ALL_FAILED =
  "We could not confirm that every session was ended. You are still signed in here. Try again.";

/** The signed-in member behind a profile action, or the message to show instead. */
async function profileMember(): Promise<
  { ok: true; userId: string; email: string | null } | { ok: false; error: string }
> {
  const gate = await requireMember();
  if (gate.kind === "member") return { ok: true, userId: gate.userId, email: gate.email };
  if (gate.kind === "unauthenticated") return { ok: false, error: SESSION_ENDED };
  return { ok: false, error: PROFILE_UNAVAILABLE };
}

export async function changePassword(
  _prev: ChangePasswordState,
  form: FormData
): Promise<ChangePasswordState> {
  const cfg = getAuthConfig();
  if (!authPagesAvailable(cfg) || !cfg.projectId) return { error: PROFILE_UNAVAILABLE };
  if (!(await originOk())) return { error: PROFILE_UNAVAILABLE };
  const me = await profileMember();
  if (!me.ok) return { error: me.error };
  // The re-check needs the account's own address (from getUser(), never the form).
  const email = me.email;
  if (!email) return { error: PROFILE_UNAVAILABLE };

  let supabase: ReturnType<typeof createAuthClient>;
  let jar: CookieAdapter;
  try {
    jar = await requestCookieJar();
    supabase = createAuthClient(cfg, jar);
  } catch {
    return { error: PROFILE_UNAVAILABLE };
  }
  const h = await headers();
  const ipKey = clientIpKey(h.get("x-forwarded-for"), parseTrustXff(process.env.DASHBOARD_TRUST_XFF));

  const result = await runChangePassword(
    {
      verifyCurrent: (password) => verifyCurrentPassword(cfg, email, password),
      updatePassword: (password) => supabase.auth.updateUser({ password }),
      revokeOtherSessions: () => revokeOtherSessions(supabase),
      audit: (action, userId, detail) => auditAuth(cfg, action, userId, detail),
      throttle: authThrottle(),
      log: (line) => console.error(line),
    },
    {
      userId: me.userId,
      email,
      current: form.get("current_password"),
      next: form.get("password"),
      confirm: form.get("confirm"),
      ipKey,
    }
  );
  if (result.kind === "ok") {
    return { error: null, done: result.othersRevoked ? "changed" : "changed_others_unconfirmed" };
  }
  switch (result.error) {
    case "too_short":
      return { error: SETPW_TOO_SHORT };
    case "too_long":
      return { error: SETPW_TOO_LONG };
    case "mismatch":
      return { error: SETPW_MISMATCH };
    case "same":
      return { error: PW_SAME };
    case "current_incorrect":
      return { error: PW_CURRENT_WRONG };
    case "throttled":
      return { error: THROTTLED };
    case "rejected":
      return { error: SETPW_REJECTED };
    case "reauth_needed":
      return { error: PW_REAUTH };
    case "refused":
      return { error: PW_REFUSED };
    default:
      return { error: PW_UNAVAILABLE };
  }
}

/**
 * "Sign out everywhere" (scope global). Cookies are cleared only after the
 * server confirmed the revoke; otherwise the failure is shown and the member
 * stays signed in to retry. A plain "Sign out" is the existing signOut action.
 */
export async function signOutEverywhere(): Promise<SignOutEverywhereState> {
  const cfg = getAuthConfig();
  if (!authPagesAvailable(cfg) || !(await originOk())) return { error: PROFILE_UNAVAILABLE };
  const me = await profileMember();
  if (!me.ok) return { error: me.error };

  let supabase: ReturnType<typeof createAuthClient>;
  let jar: CookieAdapter;
  try {
    jar = await requestCookieJar();
    supabase = createAuthClient(cfg, jar);
  } catch {
    return { error: PROFILE_UNAVAILABLE };
  }
  const result = await runSignOutEverywhere(
    {
      revokeAll: () => revokeAllSessions(supabase),
      clearCookies: () => clearAuthCookies(cfg, jar),
      audit: (action, userId, detail) => auditAuth(cfg, action, userId, detail),
    },
    { userId: me.userId }
  );
  if (result.kind === "signed_out") redirect("/login");
  return { error: SIGNOUT_ALL_FAILED };
}

/**
 * /forgot-password. The answer is the same for a known address, an unknown
 * one, a malformed one and any Supabase result; only the caller's own request
 * volume can change it (throttled). Every answer takes at least
 * FORGOT_MIN_DURATION_MS. redirectTo comes only from DASHBOARD_PUBLIC_URL (C4).
 */
export async function requestPasswordReset(
  _prev: ForgotPasswordState,
  form: FormData
): Promise<ForgotPasswordState> {
  const cfg = getAuthConfig();
  if (!authPagesAvailable(cfg) || !cfg.publicUrl) return { error: PROFILE_UNAVAILABLE };
  if (!(await originOk())) return { error: PROFILE_UNAVAILABLE };
  const redirectTo = buildRedirectTo(cfg.publicUrl, "/auth/confirm");
  const h = await headers();
  const ipKey = clientIpKey(h.get("x-forwarded-for"), parseTrustXff(process.env.DASHBOARD_TRUST_XFF));

  const result = await runForgotPassword(
    {
      sendReset: (email) => sendRecoveryEmail(cfg, email, redirectTo),
      audit: (action, userId, detail) => auditAuth(cfg, action, userId, detail),
      throttle: authThrottle(),
      log: (line) => console.error(line),
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      // Supabase, its log line, the audit write and the throttle settle all run
      // after the answer is decided, so the response time never depends on them.
      background: (task) =>
        after(async () => {
          try {
            await task();
          } catch {
            // the task catches everything itself; this is only a last guard
          }
        }),
      minDurationMs: FORGOT_MIN_DURATION_MS,
    },
    { email: parseResetEmail(form.get("email")), ipKey }
  );
  if (result.kind === "throttled") return { error: THROTTLED };
  return { error: null, done: "sent" };
}
