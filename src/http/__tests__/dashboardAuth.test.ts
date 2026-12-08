import { describe, expect, it } from "vitest";
import {
  buildRedirectTo,
  classifySignInError,
  cookieNameFor,
  headerKindForAuthPath,
  decideProxyPre,
  decodeJwtPayloadUnverified,
  hardenCookieOptions,
  hasStrayTokenHash,
  isAuthCookieName,
  isPublicAuthPath,
  isSessionExpired,
  isTrustedAuthOrigin,
  loginRedirectPath,
  parseAuthMode,
  parseMaxAgeHours,
  parsePublicUrl,
  resolveAuthConfig,
  safeNextPath,
  securityHeadersFor,
  sessionStartFromAmr,
  signInErrorLogFields,
  validateLoginInput,
  type AuthConfig,
} from "../dashboardAuth";
import { isTrustedOrigin } from "../dashboardWriteGuards";

const PUBLIC = "https://ops-dashboard-staging.inatechshell.ca";
const PROJECT = "11111111-2222-3333-4444-555555555555";

/** Assembled at runtime so no scanner sees a key-shaped literal. */
const FAKE_KEY = "sb_" + "publishable_" + "TESTONLY0123456789";

function enforceEnv(over: Record<string, string | undefined> = {}) {
  return {
    DASHBOARD_AUTH: "enforce",
    SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: FAKE_KEY,
    DASHBOARD_PUBLIC_URL: PUBLIC,
    DASHBOARD_ALLOWED_ORIGINS: PUBLIC,
    POLLING_PROJECT_ID: PROJECT,
    ...over,
  };
}

function fakeJwt(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "ES256", typ: "JWT" })}.${enc(payload)}.${"x".repeat(16)}`;
}

describe("parseAuthMode (only the exact value `off` disables auth)", () => {
  it("returns off only for exactly `off`", () => {
    expect(parseAuthMode("off")).toBe("off");
  });
  it.each([
    undefined,
    "",
    "OFF",
    "Off",
    " off",
    "off ",
    "off\n",
    "false",
    "0",
    "disabled",
    "enforce",
  ])("treats %j as enforce", (raw) => {
    expect(parseAuthMode(raw)).toBe("enforce");
  });
});

describe("resolveAuthConfig", () => {
  it("is complete with every enforce var set", () => {
    const cfg = resolveAuthConfig(enforceEnv());
    expect(cfg.mode).toBe("enforce");
    expect(cfg.missing).toEqual([]);
    expect(cfg.cookieName).toBe("__Host-ops-dash-staging-auth");
    expect(cfg.maxAgeSeconds).toBe(168 * 3600);
  });

  it("makes DASHBOARD_ALLOWED_ORIGINS mandatory under enforce (C5)", () => {
    expect(resolveAuthConfig(enforceEnv({ DASHBOARD_ALLOWED_ORIGINS: undefined })).missing).toEqual(
      ["DASHBOARD_ALLOWED_ORIGINS"]
    );
    expect(resolveAuthConfig(enforceEnv({ DASHBOARD_ALLOWED_ORIGINS: " , " })).missing).toContain(
      "DASHBOARD_ALLOWED_ORIGINS"
    );
  });

  it("does NOT require the allowlist under off (today's same-host write fallback stays)", () => {
    const cfg = resolveAuthConfig(
      enforceEnv({ DASHBOARD_AUTH: "off", DASHBOARD_ALLOWED_ORIGINS: undefined })
    );
    expect(cfg.missing).toEqual([]);
  });

  it.each([
    "SUPABASE_URL",
    "SUPABASE_PUBLISHABLE_KEY",
    "DASHBOARD_PUBLIC_URL",
    "POLLING_PROJECT_ID",
  ])("reports %s missing (by name only)", (name) => {
    const cfg = resolveAuthConfig(enforceEnv({ [name]: undefined }));
    expect(cfg.missing).toContain(name);
    expect(JSON.stringify(cfg.missing)).not.toContain(FAKE_KEY);
  });

  it("uses the no-fallback project id: unset means null, never a placeholder UUID", () => {
    const cfg = resolveAuthConfig(enforceEnv({ POLLING_PROJECT_ID: undefined }));
    expect(cfg.projectId).toBeNull();
    expect(resolveAuthConfig(enforceEnv({ POLLING_PROJECT_ID: "  " })).projectId).toBeNull();
    expect(resolveAuthConfig(enforceEnv()).projectId).toBe(PROJECT);
  });

  it("is enforce with everything missing when the environment is empty", () => {
    const cfg = resolveAuthConfig({});
    expect(cfg.mode).toBe("enforce");
    expect(cfg.missing.length).toBeGreaterThanOrEqual(5);
  });
});

describe("parsePublicUrl / cookieNameFor", () => {
  it("accepts a bare https origin", () => {
    expect(parsePublicUrl(PUBLIC)).toBe(PUBLIC);
    expect(parsePublicUrl(`${PUBLIC}/`)).toBe(PUBLIC);
  });
  it.each([
    undefined,
    "",
    "http://ops-dashboard-staging.inatechshell.ca",
    `${PUBLIC}/login`,
    `${PUBLIC}?x=1`,
    `${PUBLIC}#x`,
    "https://user:pw@ops-dashboard-staging.inatechshell.ca",
    "not a url",
  ])("rejects %j", (raw) => {
    expect(parsePublicUrl(raw)).toBeNull();
  });
  it("derives a per-environment __Host- cookie name from the server constant", () => {
    expect(cookieNameFor(PUBLIC)).toBe("__Host-ops-dash-staging-auth");
    expect(cookieNameFor("https://ops-dashboard-prod.inatechshell.ca")).toBe(
      "__Host-ops-dash-prod-auth"
    );
    expect(cookieNameFor("https://dash.example.com")).toBe("__Host-ops-dash-dash-auth");
  });
});

describe("parseMaxAgeHours", () => {
  it.each([
    [undefined, 168],
    ["", 168],
    ["24", 24],
    ["1", 1],
    ["168", 168],
    ["169", 168],
    ["0", 168],
    ["-5", 168],
    ["12.5", 168],
    ["abc", 168],
  ])("%j -> %d", (raw, want) => {
    expect(parseMaxAgeHours(raw)).toBe(want);
  });
});

describe("safeNextPath (open-redirect guard)", () => {
  it.each(["/", "/settings", "/settings?tab=sla", "/a/b#c"])("keeps %s", (p) => {
    expect(safeNextPath(p)).toBe(p);
  });
  it.each([
    null,
    undefined,
    "",
    "settings",
    "//evil.example",
    "//evil.example/path",
    "/\\evil.example",
    "\\\\evil.example",
    "/x\\y",
    "https://evil.example",
    "javascript:alert(1)",
    "/javascript:alert(1)",
    "%2F%2Fevil.example",
    "/%2Fevil.example",
    "/%5Cevil.example",
    "/%252F%252Fevil.example".replace("/", "/"),
    "%252F%252Fevil.example",
    "/%09/evil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    "/login",
    "/auth/confirm?token_hash=abc&type=recovery",
    "/?token_hash=abc",
    "/%E0%A4%A",
    "/" + "a".repeat(3000),
  ])("rejects %j -> /", (p) => {
    expect(safeNextPath(p as string | null | undefined)).toBe("/");
  });
});

describe("buildRedirectTo (C4: server constant only)", () => {
  it("builds from DASHBOARD_PUBLIC_URL and the path only", () => {
    expect(buildRedirectTo(PUBLIC, "/auth/confirm")).toBe(`${PUBLIC}/auth/confirm`);
    // The function has no parameter through which a request header could flow.
    expect(buildRedirectTo.length).toBe(2);
  });
  it("refuses an absolute or protocol-relative path", () => {
    expect(() => buildRedirectTo(PUBLIC, "https://evil.example/x")).toThrow();
    expect(() => buildRedirectTo(PUBLIC, "//evil.example/x")).toThrow();
  });
});

describe("hasStrayTokenHash", () => {
  it("flags token_hash anywhere except /auth/confirm", () => {
    expect(hasStrayTokenHash("/", "?token_hash=abc&type=recovery")).toBe(true);
    expect(hasStrayTokenHash("/settings", "?a=1&token_hash=x")).toBe(true);
    expect(hasStrayTokenHash("/login", "?TOKEN_HASH=x")).toBe(true);
    expect(hasStrayTokenHash("/auth/confirm", "?token_hash=abc")).toBe(false);
    expect(hasStrayTokenHash("/", "?x=token_hash")).toBe(false);
    expect(hasStrayTokenHash("/", "")).toBe(false);
  });
  it("compares decoded keys, so a percent-encoded token_hash is caught too", () => {
    expect(hasStrayTokenHash("/login", "?%74oken_hash=secret")).toBe(true);
    expect(hasStrayTokenHash("/login", "?token%5Fhash=secret")).toBe(true);
    expect(hasStrayTokenHash("/", "?a=1&%54OKEN%5FHASH=x")).toBe(true);
    expect(hasStrayTokenHash("/settings", "?token%5fhash=x&type=recovery")).toBe(true);
    expect(hasStrayTokenHash("/auth/confirm", "?%74oken_hash=abc")).toBe(false);
    expect(hasStrayTokenHash("/", "?x=%74oken_hash")).toBe(false);
  });
  it("redirects an encoded token on /login to a clean /login (enforce and staging off)", () => {
    for (const mode of ["enforce", "off"]) {
      const cfg = resolveAuthConfig(enforceEnv({ DASHBOARD_AUTH: mode }));
      expect(decideProxyPre(cfg, "/login", "?token%5Fhash=secret")).toEqual({
        kind: "redirect-clean-login",
      });
    }
  });
});

describe("session max age from the validated token's amr", () => {
  const now = 2_000_000_000;
  const max = 168 * 3600;

  it("uses the earliest non-token_refresh amr timestamp", () => {
    expect(
      sessionStartFromAmr([
        { method: "token_refresh", timestamp: now - 10 },
        { method: "password", timestamp: now - 100 },
        { method: "otp", timestamp: now - 50 },
      ])
    ).toBe(now - 100);
    expect(sessionStartFromAmr([{ method: "token_refresh", timestamp: now }])).toBeNull();
  });

  it("is not expired just inside the max age and expired at it", () => {
    const fresh = { amr: [{ method: "password", timestamp: now - max + 1 }] };
    const old = { amr: [{ method: "password", timestamp: now - max }] };
    expect(isSessionExpired(fresh, now, max)).toBe(false);
    expect(isSessionExpired(old, now, max)).toBe(true);
  });

  it("is not reset by a refresh (a fresh token_refresh entry does not move the start)", () => {
    const claims = {
      amr: [
        { method: "password", timestamp: now - max - 5 },
        { method: "token_refresh", timestamp: now - 1 },
      ],
    };
    expect(isSessionExpired(claims, now, max)).toBe(true);
  });

  it.each([
    ["no claims", null],
    ["no amr", {}],
    ["amr not an array", { amr: "password" }],
    ["amr entries malformed", { amr: [{ method: "password" }, { timestamp: 1 }, null] }],
    ["only token_refresh", { amr: [{ method: "token_refresh", timestamp: 2_000_000_000 }] }],
  ])("fails closed (expired) with %s", (_l, claims) => {
    expect(isSessionExpired(claims as never, now, max)).toBe(true);
  });

  it("decodes a JWT payload (only ever used on a token getUser() just validated)", () => {
    const t = fakeJwt({ sub: "u", session_id: "s", amr: [{ method: "password", timestamp: 5 }] });
    expect(decodeJwtPayloadUnverified(t)).toMatchObject({ sub: "u", session_id: "s" });
    expect(decodeJwtPayloadUnverified("a.b")).toBeNull();
    expect(decodeJwtPayloadUnverified("a.%%%.c")).toBeNull();
    expect(
      decodeJwtPayloadUnverified(`a.${Buffer.from("[1]").toString("base64url")}.c`)
    ).toBeNull();
  });
});

describe("hardenCookieOptions (ADR §1 cookie attributes)", () => {
  const max = 7 * 24 * 3600;
  it("forces HttpOnly, Secure, SameSite=Lax, Path=/ and drops Domain/expires", () => {
    const o = hardenCookieOptions(
      {
        domain: ".inatechshell.ca",
        path: "/x",
        httpOnly: false,
        secure: false,
        sameSite: "none",
        expires: new Date(0),
        maxAge: 400 * 86400,
      },
      max
    );
    expect(o).toMatchObject({
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      maxAge: max,
    });
    expect(o).not.toHaveProperty("domain");
    expect(o).not.toHaveProperty("expires");
  });
  it("keeps a deletion a deletion", () => {
    expect(hardenCookieOptions({ maxAge: 0 }, max).maxAge).toBe(0);
  });
  it("defaults lifetime to the max age", () => {
    expect(hardenCookieOptions(undefined, max).maxAge).toBe(max);
    expect(hardenCookieOptions({ maxAge: 60 }, max).maxAge).toBe(60);
  });
  it("matches the auth cookie and its chunks only", () => {
    const n = "__Host-ops-dash-staging-auth";
    expect(isAuthCookieName(n, n)).toBe(true);
    expect(isAuthCookieName(`${n}.0`, n)).toBe(true);
    expect(isAuthCookieName(`${n}.12`, n)).toBe(true);
    expect(isAuthCookieName(`${n}-code-verifier`, n)).toBe(false);
    expect(isAuthCookieName("sb-abc-auth-token", n)).toBe(false);
    expect(isAuthCookieName(`${n}.x`, n)).toBe(false);
  });
});

describe("isTrustedAuthOrigin", () => {
  const same = {
    originHeader: PUBLIC,
    refererHeader: null,
    requestHost: "ops-dashboard-staging.inatechshell.ca",
  };
  it("under enforce with no allowlist trusts nothing (no same-host fallback)", () => {
    expect(isTrustedAuthOrigin("enforce", same, [])).toBe(false);
  });
  it("under enforce uses the allowlist", () => {
    expect(isTrustedAuthOrigin("enforce", same, [PUBLIC])).toBe(true);
    expect(
      isTrustedAuthOrigin("enforce", { ...same, originHeader: "https://evil.example" }, [PUBLIC])
    ).toBe(false);
  });
  it("under off is exactly today's isTrustedOrigin, for every case", () => {
    const cases = [
      { ...same },
      { ...same, originHeader: "https://evil.example" },
      { originHeader: null, refererHeader: `${PUBLIC}/settings`, requestHost: same.requestHost },
      { originHeader: null, refererHeader: null, requestHost: same.requestHost },
      { ...same, requestHost: null },
    ];
    for (const c of cases) {
      for (const allow of [[], [PUBLIC], ["https://other.example"]]) {
        expect(isTrustedAuthOrigin("off", c, allow)).toBe(
          isTrustedOrigin({ ...c, allowedOrigins: allow })
        );
      }
    }
  });
});

describe("decideProxyPre", () => {
  const offToday = resolveAuthConfig({ DASHBOARD_AUTH: "off" });
  const offStaging = resolveAuthConfig(
    enforceEnv({ DASHBOARD_AUTH: "off", DASHBOARD_ALLOWED_ORIGINS: undefined })
  );
  const enforce = resolveAuthConfig(enforceEnv());
  const enforceBroken = resolveAuthConfig(enforceEnv({ SUPABASE_PUBLISHABLE_KEY: undefined }));
  const NON_AUTH = ["/", "/settings", "/api/settings/sla", "/api/vuln-detect/trigger", "/anything"];

  it("off: every non-auth path is passthrough (today's behaviour), with or without auth config", () => {
    for (const cfg of [offToday, offStaging]) {
      for (const p of NON_AUTH) expect(decideProxyPre(cfg, p, "")).toEqual({ kind: "passthrough" });
      expect(decideProxyPre(cfg, "/settings", "?tab=sla")).toEqual({ kind: "passthrough" });
    }
  });

  it("off without DASHBOARD_PUBLIC_URL: auth pages 404 and token_hash is not touched (as today)", () => {
    expect(decideProxyPre(offToday, "/login", "")).toEqual({ kind: "not-found" });
    expect(decideProxyPre(offToday, "/auth/confirm", "")).toEqual({ kind: "not-found" });
    expect(decideProxyPre(offToday, "/", "?token_hash=x")).toEqual({ kind: "passthrough" });
  });

  it("off with DASHBOARD_PUBLIC_URL: auth pages served, stray tokens scrubbed", () => {
    expect(decideProxyPre(offStaging, "/login", "")).toEqual({ kind: "auth-page" });
    expect(decideProxyPre(offStaging, "/", "?token_hash=x&type=recovery")).toEqual({
      kind: "redirect-clean-login",
    });
  });

  it("enforce with incomplete config: unavailable everywhere (503), auth pages too", () => {
    for (const p of [...NON_AUTH, "/login"]) {
      expect(decideProxyPre(enforceBroken, p, "")).toEqual({ kind: "unavailable" });
    }
    expect(decideProxyPre(resolveAuthConfig({}), "/", "")).toEqual({ kind: "unavailable" });
  });

  it("enforce: protected paths need a session, auth pages do not", () => {
    for (const p of NON_AUTH)
      expect(decideProxyPre(enforce, p, "")).toEqual({ kind: "check-session" });
    expect(decideProxyPre(enforce, "/login", "")).toEqual({ kind: "auth-page" });
    expect(decideProxyPre(enforce, "/login/", "")).toEqual({ kind: "auth-page" });
    expect(decideProxyPre(enforce, "/auth/confirm", "?token_hash=x")).toEqual({
      kind: "auth-page",
    });
    expect(decideProxyPre(enforce, "/", "?token_hash=x")).toEqual({ kind: "redirect-clean-login" });
  });

  it("does not treat look-alike paths as public", () => {
    for (const p of ["/login2", "/loginx/../", "/auth", "/auth/confirm/x", "/api/login"]) {
      expect(isPublicAuthPath(p)).toBe(false);
      expect(decideProxyPre(enforce, p, "").kind).toBe("check-session");
    }
  });

  it("builds the login redirect from the request path only", () => {
    expect(loginRedirectPath("/settings", "?tab=sla")).toBe("/login?next=%2Fsettings%3Ftab%3Dsla");
    expect(loginRedirectPath("/", "")).toBe("/login");
  });
});

describe("validateLoginInput", () => {
  it("accepts a normal email/password and lower-cases the email", () => {
    expect(validateLoginInput(" Founder@Example.com ", "a-long-passphrase")).toEqual({
      ok: true,
      value: { email: "founder@example.com", password: "a-long-passphrase" },
    });
  });
  it("caps the password at 72 BYTES (bcrypt), counting multi-byte characters", () => {
    expect(validateLoginInput("a@b.c", "x".repeat(72)).ok).toBe(true);
    expect(validateLoginInput("a@b.c", "x".repeat(73)).ok).toBe(false);
    expect(validateLoginInput("a@b.c", "é".repeat(37)).ok).toBe(false); // 74 bytes
  });
  it.each([
    [null, "pw"],
    ["a@b.c", null],
    ["", "pw"],
    ["no-at-sign", "pw"],
    ["a@b.c", ""],
    ["a".repeat(251) + "@b.c", "pw"], // 255 chars > 254
  ])("rejects %j / %j", (e, p) => {
    expect(validateLoginInput(e, p).ok).toBe(false);
  });
});

// Keep the type in use so a shape change is caught here.
const _typecheck: AuthConfig["mode"] = "off";
void _typecheck;

describe("securityHeadersFor (F5)", () => {
  it("auth pages use same-origin so the sign-in POST keeps a real Origin header", () => {
    // Under `no-referrer` a form POST is sent with `Origin: null` (Fetch spec),
    // which the Server Action origin check and isTrustedAuthOrigin both refuse.
    expect(securityHeadersFor("auth-page")).toEqual({
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
    });
  });
  it("/auth/confirm uses strict-origin (its URL carries token_hash)", () => {
    expect(securityHeadersFor("confirm-page")).toEqual({
      "Cache-Control": "no-store",
      "Referrer-Policy": "strict-origin",
    });
    expect(headerKindForAuthPath("/auth/confirm")).toBe("confirm-page");
    expect(headerKindForAuthPath("/auth/confirm/")).toBe("confirm-page");
    for (const p of ["/login", "/auth/set-password", "/forgot-password"]) {
      expect(headerKindForAuthPath(p)).toBe("auth-page");
    }
  });
  it("redirects and errors send no referrer at all", () => {
    expect(securityHeadersFor("redirect")).toEqual({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
  });
});

describe("classifySignInError (three classes, PR 4b)", () => {
  it("a 400 invalid_credentials is a password failure", () => {
    expect(classifySignInError({ status: 400, code: "invalid_credentials", message: "x" })).toBe(
      "invalid_credentials"
    );
    // Older servers without a code: the fixed GoTrue message.
    expect(classifySignInError({ status: 400, message: "Invalid login credentials" })).toBe(
      "invalid_credentials"
    );
  });
  it.each([
    ["unconfirmed email", { status: 400, code: "email_not_confirmed" }],
    [
      "400 with another code",
      { status: 400, code: "validation_failed", message: "Invalid login credentials" },
    ],
    ["invalid_credentials with a 401", { status: 401, code: "invalid_credentials" }],
    ["banned user", { status: 403, code: "user_banned" }],
    ["422", { status: 422, code: "weak_password" }],
  ])("%s is `rejected`: counted and audited, shown the generic message", (_l, err) => {
    expect(classifySignInError(err)).toBe("rejected");
  });
  it.each([
    ["rate limited", { status: 429, code: "over_request_rate_limit" }],
    ["server error", { status: 500, code: "unexpected_failure" }],
    ["gateway", { status: 502 }],
    ["network (no status)", { message: "fetch failed" }],
    ["string status", { status: "400", code: "invalid_credentials" }],
    ["3xx", { status: 302 }],
    ["null", null],
    ["a string", "Invalid login credentials"],
  ])("%s is unavailable, not a counted failure", (_l, err) => {
    expect(classifySignInError(err)).toBe("unavailable");
  });
});

describe("signInErrorLogFields", () => {
  it("logs only a shape-checked status and GoTrue code, never the message", () => {
    expect(
      signInErrorLogFields({ status: 503, code: "unexpected_failure", message: "a@b.c secret" })
    ).toEqual({ status: "503", code: "unexpected_failure" });
    expect(signInErrorLogFields({ status: "x", code: "has space" })).toEqual({
      status: "-",
      code: "-",
    });
    expect(signInErrorLogFields(new Error("boom a@b.c"))).toEqual({ status: "-", code: "-" });
    expect(signInErrorLogFields(null)).toEqual({ status: "-", code: "-" });
    expect(JSON.stringify(signInErrorLogFields({ status: 500, code: "A@B" }))).not.toContain("@");
  });
});
