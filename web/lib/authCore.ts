import "server-only";
import { createServerClient } from "@supabase/ssr";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
// Proxy-safe core (no next/headers, no React): used by web/proxy.ts and by
// web/lib/auth.ts. Same cross-package convention as queries.ts: every
// decision and every SQL statement lives in src/ (root vitest).
import { createLazyPool } from "../../src/inngest/utils";
import {
  resolveAuthConfig,
  decodeJwtPayloadUnverified,
  isSessionExpired,
  hardenCookieOptions,
  isAuthCookieName,
  signInErrorLogFields,
  type AccessTokenClaims,
  type AuthConfig,
  type CookieOpts,
} from "../../src/http/dashboardAuth";
import { ConsumedSessions, markerCookieNameFor } from "../../src/http/dashboardEmailLink";
import { AuthThrottle } from "../../src/http/authThrottle";
import { revokeErrorFrom, revokeSessionStrict } from "../../src/http/dashboardRevoke";
import { verifyFailureKind, type VerifyCurrentResult } from "../../src/http/dashboardProfileFlow";
import {
  buildAuthAuditRow,
  writeAuthAudit,
  type AuthAuditAction,
} from "../../src/http/dashboardAuthAudit";

// ADR-0011 §1: server-side only. There is no browser Supabase client anywhere
// in web/; the publishable key is a runtime server env var, never NEXT_PUBLIC_*.

export function getAuthConfig(): AuthConfig {
  return resolveAuthConfig(process.env);
}

const _pool = createLazyPool("OPS_HUB_APP_LOGIN_URL");
export function authPool(): Pool {
  return _pool.get();
}

/** One throttle per process (single replica; ADR §3). */
const g = globalThis as unknown as {
  __opsDashAuthThrottle?: AuthThrottle;
  __opsDashConsumedSessions?: ConsumedSessions;
};
export function authThrottle(): AuthThrottle {
  g.__opsDashAuthThrottle ??= new AuthThrottle();
  return g.__opsDashAuthThrottle;
}

/** Email-link sessions that have set (or are setting) a password (F3; single replica). */
export function consumedSessions(): ConsumedSessions {
  g.__opsDashConsumedSessions ??= new ConsumedSessions();
  return g.__opsDashConsumedSessions;
}

export type CookieAdapter = {
  getAll: () => { name: string; value: string }[];
  /** May throw where cookies are read-only (Server Components); callers decide. */
  set: (name: string, value: string, options: CookieOpts) => void;
};

/**
 * The only way web/ builds a Supabase client. Requires complete config
 * (callers check `authPagesAvailable` first). Every cookie write is forced to
 * HttpOnly + Secure + SameSite=Lax + Path=/ + no Domain, capped at the session
 * max age (`hardenCookieOptions`).
 */
export function createAuthClient(cfg: AuthConfig, jar: CookieAdapter): SupabaseClient {
  if (!cfg.supabaseUrl || !cfg.publishableKey || !cfg.cookieName) {
    throw new Error("dashboard auth is not configured");
  }
  const cookieName = cfg.cookieName;
  return createServerClient(cfg.supabaseUrl, cfg.publishableKey, {
    cookieOptions: { name: cookieName, path: "/", sameSite: "lax", secure: true, httpOnly: true },
    cookies: {
      getAll: () => jar.getAll().filter((c) => isAuthCookieName(c.name, cookieName)),
      setAll: (list) => {
        for (const { name, value, options } of list) {
          if (!isAuthCookieName(name, cookieName)) continue;
          jar.set(name, value, hardenCookieOptions(options as CookieOpts, cfg.maxAgeSeconds));
        }
      },
    },
    auth: { debug: false },
    // Every Supabase call gives up after 10 s, so a hung request cannot hold a
    // throttle slot (reserve()) or a proxy request indefinitely (Fable F2).
    global: { fetch: fetchWithTimeout },
  });
}

const SUPABASE_TIMEOUT_MS = 10_000;

function fetchWithTimeout(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const timeout = AbortSignal.timeout(SUPABASE_TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(input, { ...init, signal });
}

export type ValidatedSession = {
  userId: string;
  email: string | null;
  sessionId: string | null;
  expired: boolean;
};

/**
 * Identity comes ONLY from `getUser(accessToken)`, a server round-trip that
 * validates the token. `amr` (session age) is read only from that same
 * just-validated token (F8). Any error → null (deny).
 */
export async function validateSession(
  supabase: SupabaseClient,
  cfg: AuthConfig,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<ValidatedSession | null> {
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData.session?.access_token;
    if (!token) return null;
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data.user) return null;
    const claims = decodeJwtPayloadUnverified(token);
    if (!claims || claims.sub !== data.user.id) return null;
    return {
      userId: data.user.id,
      email: data.user.email ?? null,
      sessionId: typeof claims.session_id === "string" ? claims.session_id : null,
      expired: isSessionExpired(claims, nowSeconds, cfg.maxAgeSeconds),
    };
  } catch {
    return null;
  }
}

/**
 * The validated session's user id and token claims, for the N9 gate (PR 4b).
 * Same rule as validateSession: claims are read only from an access token
 * that `getUser(token)` has just validated server-side. Any error → null.
 */
export async function readValidatedClaims(
  supabase: SupabaseClient
): Promise<{ userId: string; claims: AccessTokenClaims } | null> {
  const r = await readValidatedClaimsDetailed(supabase);
  return r.ok ? { userId: r.userId, claims: r.claims } : null;
}

/**
 * Why a validated-claims read failed, for the N9 refusal log line. `stage` is
 * a fixed word; `status`/`code` are the shape-checked HTTP status and GoTrue
 * code only (signInErrorLogFields), never a message or any credential.
 */
export type ClaimsRead =
  | { ok: true; userId: string; claims: AccessTokenClaims }
  | {
      ok: false;
      stage: "no_stored_session" | "user_check_refused" | "claims_unreadable" | "thrown";
      status: string;
      code: string;
    };

export async function readValidatedClaimsDetailed(supabase: SupabaseClient): Promise<ClaimsRead> {
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const stored = sessionData.session?.access_token;
    if (!stored) return { ok: false, stage: "no_stored_session", status: "-", code: "-" };
    const { data, error } = await supabase.auth.getUser(stored);
    if (error || !data.user) {
      return { ok: false, stage: "user_check_refused", ...signInErrorLogFields(error) };
    }
    const claims = decodeJwtPayloadUnverified(stored);
    if (!claims || claims.sub !== data.user.id) {
      return { ok: false, stage: "claims_unreadable", status: "-", code: "-" };
    }
    return { ok: true, userId: data.user.id, claims };
  } catch (err) {
    return { ok: false, stage: "thrown", ...signInErrorLogFields(err) };
  }
}

/** The set-password marker cookie name for this app, or null when unconfigured. */
export function markerCookieName(cfg: AuthConfig): string | null {
  return cfg.cookieName ? markerCookieNameFor(cfg.cookieName) : null;
}

export async function auditAuth(
  cfg: AuthConfig,
  action: AuthAuditAction,
  userId: string | null,
  detail?: Record<string, unknown>
): Promise<void> {
  if (!cfg.projectId) return;
  // Audit never replaces the caller's result: a pool that cannot even be
  // created (e.g. OPS_HUB_APP_LOGIN_URL unset) is handled like any other
  // audit write failure (writeAuthAudit already swallows query errors).
  let pool: Pool;
  try {
    pool = authPool();
  } catch {
    // `action` is one of the fixed AUTH_AUDIT_ACTIONS values, never user input.
    console.error("[dashboard-auth] audit write failed (" + action + "): pool unavailable");
    return;
  }
  await writeAuthAudit(pool, buildAuthAuditRow({ projectId: cfg.projectId, action, userId, detail }));
}

/** Delete every auth cookie (and chunk) of this app through the jar. No network. */
export function clearAuthCookies(cfg: AuthConfig, jar: CookieAdapter): void {
  if (!cfg.cookieName) return;
  for (const c of jar.getAll()) {
    if (!isAuthCookieName(c.name, cfg.cookieName)) continue;
    jar.set(c.name, "", hardenCookieOptions({ maxAge: 0 }, cfg.maxAgeSeconds));
  }
}

/**
 * Revoke every OTHER session of the signed-in user (scope `others`), after a
 * password is set or reset. Same strict reading as revokeSession, two
 * attempts (Fable F8); the current session and its cookies are untouched.
 */
export async function revokeOtherSessions(supabase: SupabaseClient): Promise<boolean> {
  return revokeSessionStrict(
    {
      getAccessToken: async () => {
        const { data } = await supabase.auth.getSession();
        return data.session?.access_token ?? null;
      },
      revoke: async (token) => {
        const { error } = await supabase.auth.admin.signOut(token, "others");
        // For `others`, "session not found" would describe THIS session, not
        // the ones being revoked, so only a clean answer counts here.
        return { error: error ? { status: error.status, code: "others_failed" } : null };
      },
      clearLocal: () => undefined,
    },
    2
  );
}

/**
 * Revoke THIS session's refresh token server-side (scope local) and return
 * true ONLY when GoTrue confirmed it (see src/http/dashboardRevoke.ts). The
 * call is `auth.admin.signOut(accessToken, "local")`: despite the namespace it
 * is `POST /logout?scope=local` with the USER's access token as the bearer and
 * the publishable key as `apikey` (auth-js 2.120 GoTrueAdminApi.signOut), so
 * no service key is involved, and unlike `auth.signOut()` it returns every
 * error instead of treating some as success. The cookies are then cleared
 * locally through the jar, whatever the server said.
 */
export async function revokeSession(
  supabase: SupabaseClient,
  cfg: AuthConfig,
  jar: CookieAdapter
): Promise<boolean> {
  return revokeSessionStrict({
    getAccessToken: async () => {
      const { data } = await supabase.auth.getSession();
      return data.session?.access_token ?? null;
    },
    revoke: async (token) => {
      const { error } = await supabase.auth.admin.signOut(token, "local");
      return { error: revokeErrorFrom(error) };
    },
    clearLocal: () => clearAuthCookies(cfg, jar),
  });
}

// ---------------------------------------------------------------------------
// ADR-0011 PR 5 — profile page and /forgot-password helpers
// ---------------------------------------------------------------------------

/**
 * A Supabase client with NO cookie storage: nothing it does can touch the
 * browser's session. Used for (1) the change-password re-check, which must not
 * replace the live session (a normal sign-in would rewrite the auth cookies and
 * restart the 7-day clock), and (2) `/forgot-password`, which has no session at
 * all. Plain supabase-js, not @supabase/ssr: the default (implicit) flow keeps
 * the recovery token a plain hash that /auth/confirm's verifyOtp accepts, and
 * there is no code-verifier cookie to write. Same 10 s timeout as every other
 * Supabase call.
 */
export function createDetachedAuthClient(cfg: AuthConfig): SupabaseClient {
  if (!cfg.supabaseUrl || !cfg.publishableKey) throw new Error("dashboard auth is not configured");
  return createClient(cfg.supabaseUrl, cfg.publishableKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      debug: false,
    },
    global: { fetch: fetchWithTimeout },
  });
}

export type AccountDetails = {
  userId: string;
  email: string | null;
  /** From getUser(): Supabase's own record of the last sign-in. */
  lastSignInAt: string | null;
};

/**
 * Email and last sign-in for the Profile page. Like validateSession, identity
 * comes only from `getUser(accessToken)`, a server round-trip. Any error → null.
 */
export async function readAccountDetails(supabase: SupabaseClient): Promise<AccountDetails | null> {
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData.session?.access_token;
    if (!token) return null;
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data.user) return null;
    return {
      userId: data.user.id,
      email: data.user.email ?? null,
      lastSignInAt: data.user.last_sign_in_at ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * "Sign out everywhere": `POST /logout?scope=global` with the user's access
 * token, two attempts, true ONLY for a clean answer. For the global scope,
 * `session_not_found` describes THIS session, not the others, so (like
 * revokeOtherSessions) it is not accepted as confirmation. The local cookies
 * are NOT cleared here: the caller clears them only after a confirmed revoke,
 * so a failure can be shown and retried.
 */
export async function revokeAllSessions(supabase: SupabaseClient): Promise<boolean> {
  return revokeSessionStrict(
    {
      getAccessToken: async () => {
        const { data } = await supabase.auth.getSession();
        return data.session?.access_token ?? null;
      },
      revoke: async (token) => {
        const { error } = await supabase.auth.admin.signOut(token, "global");
        return { error: error ? { status: error.status, code: "global_failed" } : null };
      },
      clearLocal: () => undefined,
    },
    2
  );
}

/**
 * Change-password re-check: verify the CURRENT password on a detached client,
 * then revoke the throwaway session that check created (strictly, two
 * attempts). The email is the validated session's own, never the request's.
 * Nothing here reads or writes the browser's cookies.
 */
export async function verifyCurrentPassword(
  cfg: AuthConfig,
  email: string,
  password: string
): Promise<VerifyCurrentResult> {
  let detached: SupabaseClient;
  try {
    detached = createDetachedAuthClient(cfg);
  } catch {
    return { kind: "unavailable" };
  }
  let token: string | null = null;
  let userId: string | null = null;
  try {
    const { data, error } = await detached.auth.signInWithPassword({ email, password });
    if (error) return { kind: verifyFailureKind(error) };
    token = data.session?.access_token ?? null;
    userId = data.user?.id ?? null;
  } catch {
    return { kind: "unavailable" };
  }
  if (!userId) return { kind: "unavailable" };
  const tempRevoked = await revokeSessionStrict(
    {
      getAccessToken: async () => token,
      revoke: async (t) => {
        const { error } = await detached.auth.admin.signOut(t, "local");
        return { error: revokeErrorFrom(error) };
      },
      clearLocal: () => undefined,
    },
    2
  );
  return { kind: "ok", userId, tempRevoked };
}

/**
 * Ask Supabase to send the recovery mail. `redirectTo` is built ONLY from the
 * server constant DASHBOARD_PUBLIC_URL (C4), never from a request header.
 */
export async function sendRecoveryEmail(
  cfg: AuthConfig,
  email: string,
  redirectTo: string
): Promise<{ error: unknown }> {
  const detached = createDetachedAuthClient(cfg);
  const { error } = await detached.auth.resetPasswordForEmail(email, { redirectTo });
  return { error };
}
