import "server-only";
import { createServerClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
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
  type AuthConfig,
  type CookieOpts,
} from "../../src/http/dashboardAuth";
import { AuthThrottle } from "../../src/http/authThrottle";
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
const g = globalThis as unknown as { __opsDashAuthThrottle?: AuthThrottle };
export function authThrottle(): AuthThrottle {
  g.__opsDashAuthThrottle ??= new AuthThrottle();
  return g.__opsDashAuthThrottle;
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
  });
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

export async function auditAuth(
  cfg: AuthConfig,
  action: AuthAuditAction,
  userId: string | null,
  detail?: Record<string, unknown>
): Promise<void> {
  if (!cfg.projectId) return;
  await writeAuthAudit(
    authPool(),
    buildAuthAuditRow({ projectId: cfg.projectId, action, userId, detail })
  );
}
