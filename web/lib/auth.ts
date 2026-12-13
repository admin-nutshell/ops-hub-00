import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { authPagesAvailable, isAuthCookieName } from "../../src/http/dashboardAuth";
import { checkMembershipAndEnsureProfile } from "../../src/http/dashboardMembership";
import { checkSetPasswordGate, formatN9RefusalLine } from "../../src/http/dashboardEmailLink";
import { readDisplayName } from "../../src/http/dashboardProfile";
import {
  authPool,
  authThrottle,
  consumedSessions,
  createAuthClient,
  getAuthConfig,
  markerCookieName,
  readAccountDetails,
  readValidatedClaimsDetailed,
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

/** The N9 gate, shared by the set-password page and its action. */
export async function setPasswordGate(): Promise<
  | { ok: true; type: "invite" | "recovery"; userId: string; sessionId: string }
  | { ok: false; reason: string; userId: string | null }
> {
  const cfg = getAuthConfig();
  if (!authPagesAvailable(cfg)) return { ok: false, reason: "unavailable", userId: null };
  const markerName = markerCookieName(cfg);
  if (!markerName) return { ok: false, reason: "unavailable", userId: null };
  let supabase: ReturnType<typeof createAuthClient>;
  let jar: CookieAdapter;
  try {
    jar = await requestCookieJar();
    supabase = createAuthClient(cfg, jar);
  } catch {
    return { ok: false, reason: "unavailable", userId: null };
  }
  const read = await readValidatedClaimsDetailed(supabase);
  const v = read.ok ? { userId: read.userId, claims: read.claims } : null;
  const held = jar.getAll();
  const marker = held.find((c) => c.name === markerName)?.value ?? null;
  const gate = checkSetPasswordGate({
    claims: v?.claims ?? null,
    marker,
    nowSeconds: Math.floor(Date.now() / 1000),
    // F3: a session that already set its password (or is setting it now) is refused.
    isConsumed: (sid) => consumedSessions().has(sid),
  });
  // A refused but validated session still names its user, so the refusal is
  // audited and throttled per user, not lumped into the anonymous bucket (F5).
  if (!gate.ok || !v) {
    const reason = gate.ok ? "no_session" : gate.reason;
    const stage = read.ok ? "ok" : read.stage;
    // Diagnosability: a refusal is otherwise invisible (the page and the
    // action at authActions.ts both call this gate, and neither audits the
    // reason). Fixed words and counts only; at most one line per reason+stage
    // per throttle window. Keyed on both so anonymous no-cookie traffic
    // (no_session + no_stored_session) cannot mask the informative stages.
    if (authThrottle().shouldAudit("n9_refused", reason + "|" + stage)) {
      console.error(
        formatN9RefusalLine({
          reason,
          stage,
          status: read.ok ? "-" : read.status,
          code: read.ok ? "-" : read.code,
          sessionParts: held.filter((c) => isAuthCookieName(c.name, cfg.cookieName ?? "")).length,
          markerPresent: !!marker,
        })
      );
    }
    return { ok: false, reason, userId: v?.userId ?? null };
  }
  return { ok: true, type: gate.type, userId: v.userId, sessionId: gate.sessionId };
}

export type AccountView = {
  email: string | null;
  lastSignInAt: string | null;
  displayName: string;
};

/**
 * Everything the Profile page shows. Email and last sign-in come from
 * `getUser()` (read-only); the display name from `profiles` under RLS. The
 * user id is the validated session's; it must also match the membership gate's
 * (`expectedUserId`). Throws on any failure: the page shows a fixed message.
 */
export async function loadAccountView(expectedUserId: string): Promise<AccountView> {
  const cfg = getAuthConfig();
  if (!authPagesAvailable(cfg) || !cfg.projectId) throw new Error("profile unavailable");
  const supabase = createAuthClient(cfg, await requestCookieJar());
  const account = await readAccountDetails(supabase);
  if (!account || account.userId !== expectedUserId) throw new Error("profile unavailable");
  const displayName = await readDisplayName(authPool(), {
    projectId: cfg.projectId,
    userId: account.userId,
  });
  return { email: account.email, lastSignInAt: account.lastSignInAt, displayName };
}
