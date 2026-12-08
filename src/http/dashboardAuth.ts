/**
 * ADR-0011 PR 4a — pure auth decisions for the `web/` dashboard.
 *
 * Everything here is framework-agnostic and has no I/O (no Next.js types, no
 * network, no database), so it lives under root vitest. `web/proxy.ts`,
 * `web/lib/auth.ts` and the login/sign-out actions are thin adapters over it.
 *
 * Fail-closed throughout (ADR-0011 §1, §3, §4):
 *  - `DASHBOARD_AUTH`: only the exact string `off` disables auth; anything
 *    else, including unset, is `enforce`.
 *  - Under `enforce`, missing config (Supabase URL/key, public URL, origin
 *    allowlist, the no-fallback project id) means 503 everywhere.
 *  - Under `off`, every non-auth path is passed through untouched: no
 *    Supabase client, no network call, no cookie, no database query. That is
 *    exactly today's behaviour (basic auth only).
 */

import {
  isTrustedOrigin,
  parseAllowedOrigins,
  type OriginCheckInput,
} from "./dashboardWriteGuards";

// ---------------------------------------------------------------------------
// Mode and config
// ---------------------------------------------------------------------------

export type AuthMode = "off" | "enforce";

/** Only the exact value `off` disables auth. Unset, blank, `OFF`, ` off`, `false` → `enforce`. */
export function parseAuthMode(raw: string | undefined): AuthMode {
  return raw === "off" ? "off" : "enforce";
}

export type AuthConfig = {
  mode: AuthMode;
  /** Set when the auth pages may be served (DASHBOARD_PUBLIC_URL valid). */
  publicUrl: string | null;
  supabaseUrl: string | null;
  publishableKey: string | null;
  allowedOrigins: string[];
  /** No-fallback project id (POLLING_PROJECT_ID), never web/lib/project.ts's placeholder. */
  projectId: string | null;
  maxAgeSeconds: number;
  cookieName: string | null;
  /** Names (never values) of the config entries that are missing or invalid. */
  missing: string[];
};

export const DEFAULT_SESSION_MAX_AGE_HOURS = 168;
const MAX_SESSION_MAX_AGE_HOURS = 168;

/**
 * `DASHBOARD_SESSION_MAX_AGE_HOURS`: a positive integer, at most 168 (the
 * founder's 7-day decision is the ceiling; a shorter value is allowed so
 * staging can test expiry). Anything else falls back to 168.
 */
export function parseMaxAgeHours(raw: string | undefined): number {
  if (!raw || !/^[0-9]{1,4}$/.test(raw)) return DEFAULT_SESSION_MAX_AGE_HOURS;
  const n = Number(raw);
  if (n < 1 || n > MAX_SESSION_MAX_AGE_HOURS) return DEFAULT_SESSION_MAX_AGE_HOURS;
  return n;
}

/**
 * `DASHBOARD_PUBLIC_URL` must be an `https://` origin with no path, query or
 * credentials. It is the ONLY source for `redirectTo` and for the cookie name;
 * request headers (`Host`, `X-Forwarded-Host`, `Origin`) are never used (C4).
 */
export function parsePublicUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== "/" && u.pathname !== "") return null;
  if (raw.replace(/\/$/, "") !== u.origin) return null;
  return u.origin;
}

/**
 * Per-environment cookie name `__Host-ops-dash-<env>-auth` (ADR §1). `<env>`
 * comes from the server constant `DASHBOARD_PUBLIC_URL`'s first host label
 * (e.g. `ops-dashboard-staging` → `staging`), never from the request. The
 * `__Host-` prefix makes browsers require Secure, `Path=/` and no `Domain`.
 */
export function cookieNameFor(publicUrl: string): string {
  const label = new URL(publicUrl).hostname.split(".")[0].toLowerCase();
  const env = label.replace(/^ops-dashboard-/, "").replace(/[^a-z0-9-]/g, "") || "default";
  return `__Host-ops-dash-${env}-auth`;
}

export function resolveAuthConfig(env: Record<string, string | undefined>): AuthConfig {
  const mode = parseAuthMode(env.DASHBOARD_AUTH);
  const publicUrl = parsePublicUrl(env.DASHBOARD_PUBLIC_URL);
  const supabaseUrl = env.SUPABASE_URL?.trim() ? env.SUPABASE_URL.trim() : null;
  const publishableKey = env.SUPABASE_PUBLISHABLE_KEY?.trim()
    ? env.SUPABASE_PUBLISHABLE_KEY.trim()
    : null;
  const allowedOrigins = parseAllowedOrigins(env.DASHBOARD_ALLOWED_ORIGINS);
  const projectId = env.POLLING_PROJECT_ID?.trim() ? env.POLLING_PROJECT_ID.trim() : null;

  const missing: string[] = [];
  if (!supabaseUrl) missing.push("SUPABASE_URL");
  if (!publishableKey) missing.push("SUPABASE_PUBLISHABLE_KEY");
  if (!publicUrl) missing.push("DASHBOARD_PUBLIC_URL");
  if (!projectId) missing.push("POLLING_PROJECT_ID");
  // Mandatory under enforce only (C5). Under `off` the existing write guards
  // keep today's same-host fallback, so today's staging writes still work.
  if (mode === "enforce" && allowedOrigins.length === 0) missing.push("DASHBOARD_ALLOWED_ORIGINS");

  return {
    mode,
    publicUrl,
    supabaseUrl,
    publishableKey,
    allowedOrigins,
    projectId,
    maxAgeSeconds: parseMaxAgeHours(env.DASHBOARD_SESSION_MAX_AGE_HOURS) * 3600,
    cookieName: publicUrl ? cookieNameFor(publicUrl) : null,
    missing,
  };
}

/** True when the login machinery (pages, actions, Supabase client) can run at all. */
export function authPagesAvailable(cfg: AuthConfig): boolean {
  return cfg.missing.length === 0;
}

// ---------------------------------------------------------------------------
// Paths and redirects
// ---------------------------------------------------------------------------

/** The public auth routes (ADR §1). No membership gate; served only when DASHBOARD_PUBLIC_URL is set. */
export const PUBLIC_AUTH_PATHS: readonly string[] = [
  "/login",
  "/auth/confirm",
  "/auth/set-password",
  "/forgot-password",
];

export function isPublicAuthPath(pathname: string): boolean {
  const p = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return PUBLIC_AUTH_PATHS.includes(p);
}

/**
 * Open-redirect guard for `next` (ADR §3): a same-site relative path only.
 * Rejects `//host`, `/\host`, any scheme, control characters, and the same
 * tricks percent-encoded (checked on the value after up to 3 decodes).
 * Anything rejected becomes `/`.
 */
export function safeNextPath(raw: string | null | undefined): string {
  if (!raw || raw.length > 2048) return "/";
  let probe = raw;
  for (let i = 0; i < 3; i += 1) {
    if (!isSafeRelative(probe)) return "/";
    let decoded: string;
    try {
      decoded = decodeURIComponent(probe);
    } catch {
      return "/";
    }
    if (decoded === probe) break;
    probe = decoded;
  }
  if (!isSafeRelative(probe)) return "/";
  // Never send the user back into an auth page, or anywhere with a token in it.
  const pathOnly = raw.split(/[?#]/)[0];
  if (isPublicAuthPath(pathOnly) || /token_hash/i.test(probe)) return "/";
  return raw;
}

function isSafeRelative(p: string): boolean {
  if (!p.startsWith("/")) return false;
  if (p.startsWith("//") || p.startsWith("/\\")) return false;
  if (p.includes("\\")) return false;
  // Control characters (incl. tab/newline, which browsers strip) are never allowed.
  if (/[\u0000-\u001f\u007f]/.test(p)) return false;
  if (/^\/[a-z][a-z0-9+.-]*:/i.test(p)) return false;
  return true;
}

/**
 * Build an absolute URL for `redirectTo`/`emailRedirectTo` from the server
 * constant only. There is deliberately no parameter for any request header.
 */
export function buildRedirectTo(publicUrl: string, path: string): string {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error("buildRedirectTo: path must be a relative path");
  }
  return new URL(path, publicUrl).toString();
}

/** A request carrying an email-link token anywhere except /auth/confirm is redirected to a clean /login (ADR §3 C4). */
export function hasStrayTokenHash(pathname: string, search: string): boolean {
  if (pathname.replace(/\/+$/, "") === "/auth/confirm") return false;
  if (/(?:^|[?&])token_hash=/i.test(search)) return true;
  // Also compare the DECODED keys, so `%74oken_hash` / `token%5Fhash` (which
  // a server decodes to `token_hash`) cannot slip past the raw-text test.
  for (const key of new URLSearchParams(search).keys()) {
    if (key.trim().toLowerCase() === "token_hash") return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Session age (7-day absolute max, measured from `amr`)
// ---------------------------------------------------------------------------

export type AmrEntry = { method: string; timestamp: number };

export type AccessTokenClaims = {
  sub?: unknown;
  session_id?: unknown;
  amr?: unknown;
  exp?: unknown;
};

/**
 * Decode a JWT payload WITHOUT verifying it. Only ever call this on an access
 * token that `supabase.auth.getUser(token)` has just validated server-side
 * (F8); the result is never trusted on its own.
 */
export function decodeJwtPayloadUnverified(token: string): AccessTokenClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const v: unknown = JSON.parse(json);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as AccessTokenClaims) : null;
  } catch {
    return null;
  }
}

export function parseAmr(raw: unknown): AmrEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: AmrEntry[] = [];
  for (const e of raw) {
    if (!e || typeof e !== "object") continue;
    const { method, timestamp } = e as { method?: unknown; timestamp?: unknown };
    if (typeof method === "string" && typeof timestamp === "number" && Number.isFinite(timestamp)) {
      out.push({ method, timestamp });
    }
  }
  return out;
}

/**
 * When the session started, in epoch seconds: the EARLIEST `amr` timestamp,
 * ignoring `token_refresh`. GoTrue builds `amr` from the session's stored
 * claims (`mfa_amr_claims`), and a refresh does not add or move a claim
 * (supabase/auth `internal/tokens/service.go`, RefreshTokenGrant →
 * GenerateAccessToken → CalculateAALAndAMR), so this value is stable across
 * refresh rotation. Returns null if there is no usable entry (→ treat as expired).
 */
export function sessionStartFromAmr(amr: AmrEntry[]): number | null {
  const ts = amr.filter((e) => e.method !== "token_refresh").map((e) => e.timestamp);
  return ts.length ? Math.min(...ts) : null;
}

/** Fail-closed: no usable `amr`, or older than the max age, is expired. */
export function isSessionExpired(
  claims: AccessTokenClaims | null,
  nowSeconds: number,
  maxAgeSeconds: number
): boolean {
  if (!claims) return true;
  const start = sessionStartFromAmr(parseAmr(claims.amr));
  if (start === null) return true;
  return nowSeconds - start >= maxAgeSeconds;
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------

export type CookieOpts = {
  path?: string;
  domain?: string;
  maxAge?: number;
  expires?: Date;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "lax" | "strict" | "none" | boolean;
  priority?: "low" | "medium" | "high";
  partitioned?: boolean;
};

/**
 * Force the ADR §1 cookie attributes on every auth cookie (and every chunk)
 * `@supabase/ssr` writes, whatever it asked for: HttpOnly, Secure, SameSite=Lax,
 * `Path=/`, no `Domain` (required by the `__Host-` prefix). Lifetime is capped
 * at the session max age instead of the library's 400-day default; a deletion
 * (`maxAge` 0) stays a deletion.
 */
export function hardenCookieOptions(
  opts: CookieOpts | undefined,
  maxAgeSeconds: number
): CookieOpts {
  const rest: CookieOpts = { ...(opts ?? {}) };
  delete rest.domain;
  delete rest.expires;
  const deleting = rest.maxAge === 0;
  return {
    ...rest,
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    maxAge: deleting ? 0 : Math.min(rest.maxAge ?? maxAgeSeconds, maxAgeSeconds),
  };
}

/** True for our auth cookie and its chunks (`<name>`, `<name>.0`, `<name>.1`, …). */
export function isAuthCookieName(name: string, cookieName: string): boolean {
  return name === cookieName || new RegExp(`^${escapeRe(cookieName)}\\.[0-9]+$`).test(name);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------
// Origin (CSRF) for auth actions
// ---------------------------------------------------------------------------

/**
 * Under `enforce` the allowlist is mandatory: with it empty, nothing is
 * trusted (no same-host fallback, C5). Under `off` this is exactly today's
 * `isTrustedOrigin` (allowlist if set, else same-host).
 */
export function isTrustedAuthOrigin(
  mode: AuthMode,
  input: Omit<OriginCheckInput, "allowedOrigins">,
  allowedOrigins: string[]
): boolean {
  if (mode === "enforce" && allowedOrigins.length === 0) return false;
  return isTrustedOrigin({ ...input, allowedOrigins });
}

// ---------------------------------------------------------------------------
// Proxy decision (before any session lookup)
// ---------------------------------------------------------------------------

export type ProxyPreDecision =
  /** Hand the request on untouched. No client, no network, no cookie. */
  | { kind: "passthrough" }
  /** Serve a public auth page, with no-store / same-origin headers (securityHeadersFor). */
  | { kind: "auth-page" }
  /** Auth page requested but DASHBOARD_PUBLIC_URL is not set for this app. */
  | { kind: "not-found" }
  /** Email-link token on a path other than /auth/confirm: 303 to a clean /login. */
  | { kind: "redirect-clean-login" }
  /** `enforce` with incomplete config. */
  | { kind: "unavailable" }
  /** `enforce`, protected path: look up the session next. */
  | { kind: "check-session" };

export function decideProxyPre(
  cfg: AuthConfig,
  pathname: string,
  search: string
): ProxyPreDecision {
  const authPage = isPublicAuthPath(pathname);

  if (cfg.mode === "off") {
    // `off` is today's behaviour on every non-auth path. The auth pages (and
    // the stray-token scrub that protects them) exist only where
    // DASHBOARD_PUBLIC_URL is set; elsewhere they 404 exactly as today.
    if (!cfg.publicUrl) return authPage ? { kind: "not-found" } : { kind: "passthrough" };
    if (hasStrayTokenHash(pathname, search)) return { kind: "redirect-clean-login" };
    return authPage ? { kind: "auth-page" } : { kind: "passthrough" };
  }

  if (cfg.missing.length > 0) return { kind: "unavailable" };
  if (hasStrayTokenHash(pathname, search)) return { kind: "redirect-clean-login" };
  if (authPage) return { kind: "auth-page" };
  return { kind: "check-session" };
}

/** API routes get a 401 JSON instead of a redirect. */
export function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

/** `/login?next=<path+search>` for a protected page, built from the request path only. */
export function loginRedirectPath(pathname: string, search: string): string {
  const next = safeNextPath(`${pathname}${search}`);
  return next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`;
}

// ---------------------------------------------------------------------------
// Login form input
// ---------------------------------------------------------------------------

export const PASSWORD_MAX_BYTES = 72; // bcrypt limit (ADR §3)
const EMAIL_MAX = 254;

export type LoginInput = { email: string; password: string };

/** Shape-only validation; the error never echoes the input. */
export function validateLoginInput(
  email: unknown,
  password: unknown
): { ok: true; value: LoginInput } | { ok: false } {
  if (typeof email !== "string" || typeof password !== "string") return { ok: false };
  const e = email.trim().toLowerCase();
  if (e.length < 3 || e.length > EMAIL_MAX || !/^[^\s@]+@[^\s@]+$/.test(e)) return { ok: false };
  if (password.length === 0 || Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES) {
    return { ok: false };
  }
  return { ok: true, value: { email: e, password } };
}

// ---------------------------------------------------------------------------
// Response headers for proxy-handled responses
// ---------------------------------------------------------------------------

export type HeaderKind = "auth-page" | "confirm-page" | "redirect";

/**
 * `Cache-Control: no-store` on every proxy-handled auth response.
 *
 * Referrer-Policy:
 *  - `auth-page` → `same-origin`. Under `no-referrer` a browser sends a form
 *    POST with `Origin: null` (Fetch spec, "append a request Origin header"),
 *    so the Server Action origin check and isTrustedAuthOrigin would refuse
 *    every sign-in. `same-origin` still sends no Referer to any other site.
 *  - `confirm-page` (`/auth/confirm`, whose URL carries `token_hash`) →
 *    `strict-origin`: the hydrated "Continue" POST keeps a real `Origin`, and
 *    any Referer that ever leaves the page is the bare origin, never the path
 *    or the query (so never the token).
 *  - `redirect` (token scrub, login redirect, 401/503) → `no-referrer`.
 */
export function securityHeadersFor(kind: HeaderKind): Record<string, string> {
  const policy =
    kind === "auth-page"
      ? "same-origin"
      : kind === "confirm-page"
        ? "strict-origin"
        : "no-referrer";
  return { "Cache-Control": "no-store", "Referrer-Policy": policy };
}

/** Which header set a public auth page gets. */
export function headerKindForAuthPath(pathname: string): HeaderKind {
  return pathname.replace(/\/+$/, "") === "/auth/confirm" ? "confirm-page" : "auth-page";
}

// ---------------------------------------------------------------------------
// Sign-in error classification (what counts as a throttled failure)
// ---------------------------------------------------------------------------

export type SignInErrorClass = "invalid_credentials" | "rejected" | "unavailable";

/**
 * Three classes (Fable, PR 4b):
 *  - `invalid_credentials`: HTTP 400 with GoTrue's `invalid_credentials` code
 *    (auth-js maps `error_code` → `code`), or, with no code, GoTrue's fixed
 *    "Invalid login credentials" message. Counted by the throttle, audited
 *    as `invalid_credentials`, shown the generic "incorrect" message.
 *  - `rejected`: any other 4xx except 429 (e.g. `email_not_confirmed`,
 *    `user_banned`, `validation_failed`). The server judged THIS attempt, so
 *    it is counted and audited (reason `rejected`) and shown the same generic
 *    message, which also avoids telling an attacker which accounts exist.
 *  - `unavailable`: 429, 5xx, no status (network), anything unrecognised.
 *    Not counted, not audited as a failure, shown "not available".
 */
export function classifySignInError(err: unknown): SignInErrorClass {
  if (!err || typeof err !== "object") return "unavailable";
  const { status, code, message } = err as { status?: unknown; code?: unknown; message?: unknown };
  if (typeof status !== "number") return "unavailable";
  if (status === 400 && code === "invalid_credentials") return "invalid_credentials";
  if (status === 400 && code === undefined && message === "Invalid login credentials") {
    return "invalid_credentials";
  }
  if (status >= 400 && status < 500 && status !== 429) return "rejected";
  return "unavailable";
}

/**
 * Fields safe to log for an `unavailable` or `rejected` auth error: the HTTP status and
 * GoTrue's error code only, each shape-checked; never the message (it can
 * echo input), never the email.
 */
export function signInErrorLogFields(err: unknown): { status: string; code: string } {
  const e = err && typeof err === "object" ? (err as { status?: unknown; code?: unknown }) : {};
  const status =
    typeof e.status === "number" && Number.isInteger(e.status) && e.status >= 0 && e.status < 1000
      ? String(e.status)
      : "-";
  const code = typeof e.code === "string" && /^[a-z0-9_]{1,64}$/.test(e.code) ? e.code : "-";
  return { status, code };
}
