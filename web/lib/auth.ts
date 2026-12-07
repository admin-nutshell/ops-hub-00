import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { authPagesAvailable } from "../../src/http/dashboardAuth";
import { checkMembershipAndEnsureProfile } from "../../src/http/dashboardMembership";
import {
  authPool,
  createAuthClient,
  getAuthConfig,
  validateSession,
  type CookieAdapter,
} from "./authCore";

export * from "./authCore";

/** Cookie adapter over next/headers `cookies()`. Writes silently no-op in Server Components. */
export async function requestCookieJar(): Promise<CookieAdapter> {
  const store = await cookies();
  return {
    getAll: () => store.getAll().map((c) => ({ name: c.name, value: c.value })),
    set: (name, value, options) => {
      try {
        store.set(name, value, options);
      } catch {
        // Server Components cannot set cookies; web/proxy.ts refreshes the
        // session before the page renders, so nothing is lost here.
      }
    },
  };
}

export type GateResult =
  /** DASHBOARD_AUTH=off: today's behaviour. Nothing was looked up. */
  | { kind: "off" }
  | { kind: "member"; userId: string; email: string | null; role: string }
  | { kind: "unauthenticated" }
  | { kind: "forbidden" }
  | { kind: "unavailable" };

/**
 * The membership gate (ADR §1). Called by the protected layout, each
 * protected page, and every route-handler binding (proxy can be bypassed —
 * the CVE-2025-29927 class). Cached per request.
 *
 * Under `off` it returns at once: no Supabase client, no network call, no
 * database query.
 */
export const requireMember = cache(async (): Promise<GateResult> => {
  const cfg = getAuthConfig();
  if (cfg.mode === "off") return { kind: "off" };
  if (!authPagesAvailable(cfg) || !cfg.projectId) return { kind: "unavailable" };
  try {
    const supabase = createAuthClient(cfg, await requestCookieJar());
    const s = await validateSession(supabase, cfg);
    // Expired sessions are revoked by web/proxy.ts (it can clear cookies);
    // here they are simply denied.
    if (!s || s.expired) return { kind: "unauthenticated" };
    // Read-only on every request; the profile row is created at sign-in.
    const m = await checkMembershipAndEnsureProfile(
      authPool(),
      { projectId: cfg.projectId, userId: s.userId },
      { ensureProfile: false }
    );
    if (!m.member) return { kind: "forbidden" };
    return { kind: "member", userId: s.userId, email: s.email, role: m.role };
  } catch {
    console.error("[dashboard-auth] membership gate error (denying)");
    return { kind: "unavailable" };
  }
});
