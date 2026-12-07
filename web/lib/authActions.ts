"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import {
  authPagesAvailable,
  classifySignInError,
  isTrustedAuthOrigin,
  safeNextPath,
  validateLoginInput,
} from "../../src/http/dashboardAuth";
import { clientIpKey, emailKey, parseTrustXff } from "../../src/http/authThrottle";
import { checkMembershipAndEnsureProfile } from "../../src/http/dashboardMembership";
import {
  auditAuth,
  authPool,
  authThrottle,
  createAuthClient,
  getAuthConfig,
  requestCookieJar,
  validateSession,
} from "./auth";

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

  if (!throttle.check(eKey, ipKey).allowed) {
    if (throttle.shouldAudit("throttled", ipKey)) {
      await auditAuth(cfg, "auth.sign_in_throttled", null, { reason: "rate_limited" });
    }
    return { error: THROTTLED };
  }

  let supabase: ReturnType<typeof createAuthClient>;
  try {
    supabase = createAuthClient(cfg, await requestCookieJar());
  } catch {
    return { error: UNAVAILABLE };
  }

  let userId: string | null = null;
  let failure: "invalid_credentials" | "unavailable" | null = null;
  try {
    const { data, error } = await supabase.auth.signInWithPassword({
      email: input.value.email,
      password: input.value.password,
    });
    if (!error && data.user) userId = data.user.id;
    else failure = classifySignInError(error);
  } catch {
    failure = "unavailable";
  }

  // Supabase errors other than a wrong password (429, 5xx, network, …) are
  // not counted as failures and not audited as invalid_credentials.
  if (!userId && failure !== "invalid_credentials") return { error: UNAVAILABLE };

  if (!userId) {
    throttle.recordFailure(eKey, ipKey);
    if (throttle.shouldAudit("failed", ipKey)) {
      await auditAuth(cfg, "auth.sign_in_failed", null, { reason: "invalid_credentials" });
    }
    return { error: GENERIC_FAIL };
  }

  let member = false;
  try {
    member = (
      await checkMembershipAndEnsureProfile(
        authPool(),
        { projectId: cfg.projectId, userId },
        { ensureProfile: true }
      )
    ).member;
  } catch {
    // The check itself failed (e.g. database down): deny, revoke the new
    // session, and record it as an error, NOT as "not a member".
    await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
    await auditAuth(cfg, "auth.sign_in_denied", userId, { reason: "membership_check_error" });
    return { error: UNAVAILABLE };
  }
  if (!member) {
    // Authenticated is not authorized: revoke the session we just created.
    await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
    await auditAuth(cfg, "auth.sign_in_denied", userId, { reason: "not_a_member" });
    return { error: NO_ACCESS };
  }

  throttle.recordSuccess(eKey);
  await auditAuth(cfg, "auth.sign_in", userId, { mode: cfg.mode });
  redirect(next);
}

export async function signOut(): Promise<void> {
  const cfg = getAuthConfig();
  if (!authPagesAvailable(cfg) || !(await originOk())) redirect("/login");
  let supabase: ReturnType<typeof createAuthClient>;
  try {
    supabase = createAuthClient(cfg, await requestCookieJar());
  } catch {
    redirect("/login");
  }
  const s = await validateSession(supabase, cfg);
  // scope "local": revoke THIS session's refresh tokens server-side and clear
  // the cookies. "Sign out everywhere" (scope global) is PR 5's profile page.
  await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
  if (s) await auditAuth(cfg, "auth.sign_out", s.userId, { scope: "local" });
  redirect("/login");
}
