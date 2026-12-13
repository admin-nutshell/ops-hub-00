import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { PUBLIC_AUTH_PATHS } from "../dashboardAuth";

/**
 * ADR-0011 PR 4a — static checks over web/ (it has no test runner of its own;
 * the decisions themselves are unit-tested in dashboardAuth.test.ts etc.).
 *
 * These pin the structural properties a reviewer would otherwise have to
 * re-check by hand on every later PR:
 *  - every page is either behind the membership gate or a listed public auth page;
 *  - every API route goes through a writeQueries binding that gates first;
 *  - under DASHBOARD_AUTH=off nothing new runs (proxy passthrough before any
 *    client; requireMember returns before any lookup; TopBar markup unchanged);
 *  - no browser Supabase client and no NEXT_PUBLIC_* Supabase config exist.
 */

const WEB = join(process.cwd(), "web");
const APP = join(WEB, "app");

function read(p: string): string {
  return readFileSync(p, "utf8").replace(/\r\n/g, "\n");
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

const webFiles = walk(WEB).filter((p) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(p));
const appFiles = walk(APP);
const rel = (p: string) => relative(APP, p).split(sep).join("/");

/** URL path of an app/ file: route groups `(x)` are dropped. */
function urlPathOf(file: string): string {
  const segs = rel(file)
    .split("/")
    .slice(0, -1)
    .filter((s) => !/^\(.*\)$/.test(s));
  return "/" + segs.join("/");
}

describe("route coverage: gated or explicitly public", () => {
  const posix = (p: string) => p.split(sep).join("/");
  // Any file Next would render as a page, whatever the extension (F7).
  const pages = appFiles.filter((p) => /\/page\.(ts|tsx|js|jsx|mdx)$/.test(posix(p)));
  const routes = appFiles.filter((p) => /\/route\.(ts|tsx|js|jsx)$/.test(posix(p)));
  // Parallel-route fallbacks and templates also render content.
  const otherRenderers = appFiles.filter((p) =>
    /\/(default|template)\.(ts|tsx|js|jsx|mdx)$/.test(posix(p))
  );

  it("found the pages and routes (guards against a vacuous pass)", () => {
    expect(pages.length).toBeGreaterThanOrEqual(3);
    expect(routes.length).toBeGreaterThanOrEqual(6);
  });

  it("has no Pages Router directory (it would bypass the app/ route groups)", () => {
    for (const d of ["pages", join("src", "pages")]) {
      let exists = false;
      try {
        exists = statSync(join(WEB, d)).isDirectory();
      } catch {
        exists = false;
      }
      expect(exists, d).toBe(false);
    }
  });

  it("any default.* or template.* sits inside (protected)", () => {
    for (const p of otherRenderers) expect(rel(p).startsWith("(protected)/"), rel(p)).toBe(true);
  });

  it.each(pages.map((p) => [rel(p), p]))(
    "page %s is in (protected) or is a public auth page in (auth)",
    (_r, p) => {
      const r = rel(p);
      if (r.startsWith("(auth)/")) {
        expect(PUBLIC_AUTH_PATHS).toContain(urlPathOf(p));
        // Auth pages read cookies/tokens per request: never pre-rendered.
        expect(read(p)).toContain('export const dynamic = "force-dynamic";');
      } else {
        expect(r.startsWith("(protected)/")).toBe(true);
        // Page-level gate too (a layout is not guaranteed to re-run on every navigation).
        const src = read(p);
        expect(src).toContain("const blocked = await gatePage();");
        expect(src).toContain("if (blocked) return blocked;");
        expect(src.indexOf("if (blocked) return blocked;")).toBeLessThan(src.indexOf("return ("));
        // Never statically pre-rendered (a build-time render would skip the gate).
        expect(src).toContain('export const dynamic = "force-dynamic";');
      }
    }
  );

  it("the (protected) layout gates its children", () => {
    const src = read(join(APP, "(protected)", "layout.tsx"));
    expect(src).toContain("const blocked = await gatePage();");
    expect(src).toContain("if (blocked) return blocked;");
  });

  it("no page or route sits outside a route group except the API routes", () => {
    for (const p of [...pages, ...routes]) {
      const r = rel(p);
      expect(r.startsWith("(protected)/") || r.startsWith("(auth)/") || r.startsWith("api/")).toBe(
        true
      );
    }
  });

  it.each(routes.map((p) => [rel(p), p]))(
    "API route %s only calls writeQueries bindings",
    (_r, p) => {
      const src = read(p);
      expect(src).toMatch(/from "(\.\.\/)+lib\/writeQueries"/);
      // Import allowlist (F7, widened in PR 4b): every module specifier in the
      // file, in either quote style, from `import … from`, a side-effect
      // `import "x"`, or an `export … from` re-export.
      const imports = [
        ...src.matchAll(/\bfrom\s*["']([^"']+)["']/g),
        ...src.matchAll(/\bimport\s*["']([^"']+)["']/g),
      ].map((m) => m[1]);
      // Every import / export-from statement must be one of those collected.
      const statements = [
        ...src.matchAll(/^\s*import\b/gm),
        ...src.matchAll(/^\s*export\b[^;]*\bfrom\b/gm),
      ].length;
      expect(imports.length).toBeGreaterThan(0);
      expect(imports.length).toBe(statements);
      for (const spec of imports) {
        expect(
          spec === "next/server" || /^(\.\.\/)+lib\/(writeQueries|apiRoute)$/.test(spec),
          spec
        ).toBe(true);
      }
      expect(src).not.toMatch(/\brequire\(|import\(/);
    }
  );

  it('"use server" appears only in lib/authActions.ts', () => {
    const users = webFiles
      .filter((p) => /["']use server["']/.test(read(p)))
      .map((p) => relative(WEB, p).split(sep).join("/"));
    expect(users).toEqual(["lib/authActions.ts"]);
  });

  it("every exported writeQueries binding runs the membership gate first", () => {
    const src = read(join(WEB, "lib", "writeQueries.ts"));
    const fns = [...src.matchAll(/export async function (\w+)\([^)]*\) \{\n {2}(.*)\n/g)];
    expect(fns.length).toBeGreaterThanOrEqual(6);
    // PR 6: the three audited writes take the audit actor from the gate's return value.
    const gated = (line: string) =>
      line === "await assertMember();" || line === "const actor = await assertMember();"
        ? "await assertMember();"
        : line;
    for (const m of fns) expect([m[1], gated(m[2])]).toEqual([m[1], "await assertMember();"]);
  });

  it("PR 6: audited writes pass the gate-derived actor, never request input", () => {
    const src = read(join(WEB, "lib", "writeQueries.ts"));
    for (const [fn, call] of [
      ["writeSlaConfig", "updateSlaConfig(pool(), scope, patch, actor)"],
      [
        "writeModelRouting",
        "upsertModelRouting(pool(), { projectId: scope.projectId }, input, actor)",
      ],
      [
        "writeFeatureFlagToggle",
        "toggleFeatureFlag(pool(), { projectId: scope.projectId }, input, actor)",
      ],
    ] as const) {
      const start = src.indexOf(`export async function ${fn}(`);
      const body = src.slice(start, src.indexOf("\n}\n", start));
      expect(body).toContain("const actor = await assertMember();");
      expect(body).toContain(call);
      expect(body.match(/\bactor\s*=/g)).toHaveLength(1);
      expect(body).not.toMatch(/(rawPayload|origin)[^;\n]*actor/i);
    }
  });

  it("writeQueries' origin check uses the enforce-aware allowlist rule", () => {
    const src = read(join(WEB, "lib", "writeQueries.ts"));
    expect(src).toContain("isTrustedAuthOrigin(");
    expect(src).not.toMatch(/\bisTrustedOrigin\(/);
  });
});

describe("DASHBOARD_AUTH=off changes nothing on non-auth paths", () => {
  it("proxy returns NextResponse.next() for passthrough before any Supabase client exists", () => {
    const src = read(join(WEB, "proxy.ts"));
    const pass = src.indexOf('case "passthrough":\n      return NextResponse.next();');
    expect(pass).toBeGreaterThan(0);
    expect(src.indexOf("createAuthClient(cfg")).toBeGreaterThan(pass);
    expect(src.indexOf("validateSession(")).toBeGreaterThan(src.indexOf("createAuthClient(cfg"));
  });

  it("auth pages get the auth-page headers (Referrer-Policy same-origin, F5)", () => {
    const src = read(join(WEB, "proxy.ts"));
    expect(src).toContain(
      'case "auth-page":\n      // /auth/confirm gets strict-origin, the other auth pages same-origin.\n      return withHeaders(NextResponse.next(), headerKindForAuthPath(pathname));'
    );
  });

  it("a client constructor failure is a 503 / UNAVAILABLE, never an unhandled 500 (F1)", () => {
    const proxy = read(join(WEB, "proxy.ts"));
    expect(proxy).toMatch(/try \{\n\s+supabase = createAuthClient\(cfg,/);
    expect(proxy).toMatch(/\} catch \{\n[^}]*return unavailable\(pathname\);/);
    const actions = read(join(WEB, "lib", "authActions.ts"));
    const calls = [...actions.matchAll(/createAuthClient\(/g)].length;
    const guarded = [
      ...actions.matchAll(
        /try \{\n(\s+jar = await requestCookieJar\(\);\n)?\s+supabase = createAuthClient\(/g
      ),
    ].length;
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(guarded).toBe(calls);
  });

  it("every Supabase call has a 10 s timeout (Fable F2 on 19cd4a4)", () => {
    const core = read(join(WEB, "lib", "authCore.ts"));
    expect(core).toContain("global: { fetch: fetchWithTimeout },");
    expect(core).toContain("const SUPABASE_TIMEOUT_MS = 10_000;");
    expect(core).toContain("AbortSignal.timeout(SUPABASE_TIMEOUT_MS)");
  });

  it("revocation uses the strictly classified server call, never auth.signOut()", () => {
    const core = read(join(WEB, "lib", "authCore.ts"));
    const body = core.slice(core.indexOf("export async function revokeSession("));
    expect(body).toContain("return revokeSessionStrict({");
    expect(body).toContain('supabase.auth.admin.signOut(token, "local")');
    expect(body).toContain("clearLocal: () => clearAuthCookies(cfg, jar),");
    expect(core).not.toMatch(/\.auth\.signOut\(/);
  });

  it("revocation outcomes are audited as they happened, never assumed (CodeRabbit)", () => {
    for (const f of ["proxy.ts", "lib/authActions.ts"]) {
      const src = read(join(WEB, f));
      // Every revoke goes through revokeSession(), which reports the server's answer.
      expect(src, f).not.toMatch(/\.auth\.signOut\(/);
      expect(src, f).toContain("revokeSession(supabase, cfg, jar)");
    }
    expect(read(join(WEB, "proxy.ts"))).toMatch(
      /revoked \? "auth\.session_expired_revoked" : "auth\.session_revoke_failed"/
    );
    expect(read(join(WEB, "lib", "authActions.ts"))).toMatch(
      /revoked \? "auth\.sign_out" : "auth\.sign_out_failed"/
    );
  });

  it("an audit pool that cannot be created never replaces the action's result", () => {
    const src = read(join(WEB, "lib", "authCore.ts"));
    const body = src.slice(src.indexOf("export async function auditAuth("));
    expect(body).toMatch(/try \{\n\s+pool = authPool\(\);\n\s+\} catch \{/);
    expect(body.slice(0, body.indexOf("export async function revokeSession"))).not.toMatch(
      /writeAuthAudit\(\s*authPool\(\)/
    );
  });

  it("sign-in admits attempts with the atomic reserve() and always settles (F3)", () => {
    const src = read(join(WEB, "lib", "authActions.ts"));
    expect(src).toContain("if (!throttle.reserve(eKey, ipKey).allowed) {");
    expect(src).not.toMatch(/throttle\.(check|recordFailure|recordSuccess)\(/);
    expect(src).toMatch(/\} finally \{\n[^}]*throttle\.settle\(eKey, ipKey, attempt\.outcome\);/);
  });

  it("requireMember returns { kind: 'off' } as its first decision, before any client or query", () => {
    const src = read(join(WEB, "lib", "auth.ts"));
    const body = src.slice(src.indexOf("export const requireMember = cache(async"));
    const lines = body
      .split("\n")
      .slice(1, 3)
      .map((l) => l.trim());
    expect(lines).toEqual([
      "const cfg = getAuthConfig();",
      'if (cfg.mode === "off") return { kind: "off" };',
    ]);
  });

  it("the per-request gate never writes; only sign-in ensures the profile row (F8)", () => {
    const auth = read(join(WEB, "lib", "auth.ts"));
    expect(auth).toMatch(/checkMembershipAndEnsureProfile\([^;]*\{ ensureProfile: false \}/);
    expect(auth).not.toContain("ensureProfile: true");
    const actions = read(join(WEB, "lib", "authActions.ts"));
    expect(actions).toMatch(/checkMembershipAndEnsureProfile\([^;]*\{ ensureProfile: true \}/);
  });

  it("TopBar renders today's exact markup unless a member is signed in", () => {
    const src = read(join(WEB, "components", "TopBar.tsx"));
    expect(src).toContain(
      `) : (\n        <div className="text-right font-mono text-[11px] text-text-faint">\n          Read-only console · Sprint 6 (T-59)\n        </div>\n      )}`
    );
    expect(src).toMatch(/gate\.kind === "member" \?/);
  });
});

describe("PR 4b: email links and set-password (N9)", () => {
  const actions = () => read(join(WEB, "lib", "authActions.ts"));
  const confirmPage = () => read(join(APP, "(auth)", "auth", "confirm", "page.tsx"));
  const setPwPage = () => read(join(APP, "(auth)", "auth", "set-password", "page.tsx"));
  const flow = () => read(join(process.cwd(), "src", "http", "dashboardEmailLinkFlow.ts"));

  it("GET /auth/confirm never consumes the token (no verifyOtp, no action call)", () => {
    // Code only: the page's own comments name the action to explain the flow.
    const src = confirmPage()
      .split("\n")
      .filter((l) => !l.trim().startsWith("//"))
      .join("\n");
    expect(src).not.toMatch(/verifyOtp|confirmEmailLink|createAuthClient|console\./);
    // The only way in is the hydrated form.
    const form = read(join(APP, "(auth)", "auth", "confirm", "ConfirmForm.tsx"));
    expect(form.startsWith('"use client";')).toBe(true);
    expect(form).toContain("useActionState(confirmEmailLink, initial)");
  });

  it("verifyOtp is only ever called with a validated invite/recovery input", () => {
    const src = actions();
    // The action passes verifyOtp to the flow as a dependency; nothing else calls it.
    expect([...src.matchAll(/verifyOtp\(/g)]).toHaveLength(1);
    const body = src.slice(src.indexOf("export async function confirmEmailLink("));
    expect(body.indexOf("parseEmailLinkInput(")).toBeLessThan(body.indexOf("verifyOtp("));
    expect(body.indexOf("await originOk()")).toBeLessThan(body.indexOf("verifyOtp("));
    expect(body.indexOf("parseEmailLinkInput(")).toBeLessThan(body.indexOf("runConfirmEmailLink("));
    expect(body).toContain('if (result.kind === "redirect") redirect(result.to);');
    // The flow reaches Supabase only through the injected dependency.
    expect(flow()).not.toMatch(/supabase\./);
  });

  it("the N9 gate runs on the page AND in the action, before updateUser", () => {
    expect(setPwPage()).toContain("const gate = await setPasswordGate();");
    const src = actions();
    const body = src.slice(src.indexOf("export async function setPassword("));
    expect(body.indexOf("await setPasswordGate()")).toBeGreaterThan(0);
    expect(body.indexOf("await setPasswordGate()")).toBeLessThan(body.indexOf("updateUser("));
    expect(body.indexOf("await originOk()")).toBeLessThan(body.indexOf("updateUser("));
  });

  it("the set-password page always mounts the form so the action's answer is never discarded", () => {
    const page = setPwPage();
    // No server-side swap of the form for a bare message.
    expect(page).toContain("<SetPasswordForm gateOk={gate.ok} />");
    expect(page).not.toMatch(/gate\.ok \?/);
    const form = read(join(APP, "(auth)", "auth", "set-password", "SetPasswordForm.tsx"));
    expect(form).toContain("gateOk: boolean");
    // The form is only usable when the gate passed and the action did not refuse.
    expect(form).toContain('if (state.done === "no_access" || !gateOk) {');
    expect(form.indexOf("!gateOk")).toBeLessThan(form.indexOf("<form action={action}"));
    // The no-access message is a fixed string that says what happened in plain words.
    const msg = actions().match(/const SETPW_NO_ACCESS =\s*"([^"]+)"/)?.[1] ?? "";
    expect(msg).toMatch(/password is set/);
    expect(msg).toMatch(/does not have access/);
    expect(msg).toMatch(/Ask the owner/);
  });

  it("after the password is set, membership is checked and the profile ensured", () => {
    const body = actions().slice(actions().indexOf("export async function setPassword("));
    expect(body).toMatch(
      /checkMembershipAndEnsureProfile\([^;]*\{ projectId, userId \},\s*\{ ensureProfile: true \}/
    );
    expect(body.indexOf("await setPasswordGate()")).toBeLessThan(body.indexOf("runSetPassword("));
    expect(body).toContain("consumed: consumedSessions(),");
    // The ordering itself (update, consume, revoke others, audit, membership)
    // is asserted behaviourally in dashboardEmailLinkFlow.test.ts.
  });

  it("the N9 gate itself lives in server-only code, not in a callable Server Action", () => {
    expect(actions()).not.toContain("export async function setPasswordGate");
    const auth = read(join(WEB, "lib", "auth.ts"));
    expect(auth.startsWith('import "server-only";')).toBe(true);
    expect(auth).toContain("checkSetPasswordGate({");
    // Every export of the "use server" file is an async function (or a type).
    for (const m of actions().matchAll(/^export (\w+(?: \w+)?)/gm)) {
      expect([
        "async function",
        "type LoginState",
        "type ConfirmState",
        "type SetPasswordState",
        "type ChangePasswordState",
        "type SignOutEverywhereState",
        "type ForgotPasswordState",
      ]).toContain(m[1].startsWith("async") ? "async function" : `type ${m[1].split(" ")[1]}`);
    }
  });

  it("the revoke adapter confirms an AuthSessionMissingError (Fable fast-follow (a))", () => {
    const core = read(join(WEB, "lib", "authCore.ts"));
    expect(core).toContain("return { error: revokeErrorFrom(error) };");
  });

  it("the flows' wiring: real revoke, cookie and throttle functions are passed in", () => {
    const src = actions();
    // Each slice is exactly one function: from its export to the next export
    // (CodeRabbit #611 e: the confirm slice used to run on into setPassword).
    const fnSlice = (name: string) => {
      const start = src.indexOf(`export async function ${name}(`);
      expect(start, name).toBeGreaterThan(-1);
      const next = src.indexOf("\nexport ", start + 1);
      return src.slice(start, next === -1 ? undefined : next);
    };
    const confirm = fnSlice("confirmEmailLink");
    expect(confirm).not.toContain("export async function setPassword(");
    expect(confirm).toContain("revokeSession: () => revokeSession(supabase, cfg, jar),");
    expect(confirm).toContain("clearAuthCookies: () => clearAuthCookies(cfg, jar),");
    expect(confirm).toContain("throttle: authThrottle(),");
    expect(confirm).toMatch(
      /setMarker: \(value\) => \{\s*jar\.set\(\s*markerName,\s*value,\s*hardenCookieOptions\(\{ maxAge: SET_PASSWORD_WINDOW_SECONDS \}/
    );
    // A marker that did not land throws, so the flow revokes the new session.
    expect(confirm).toContain(
      "if (!jar.getAll().some((c) => c.name === markerName && c.value === value)) {"
    );
    expect(confirm).toContain('throw new Error("marker not written");');
    const setpw = fnSlice("setPassword");
    expect(setpw).toContain("revokeOtherSessions: () => revokeOtherSessions(supabase),");
    expect(setpw).toContain("revokeSession: () => revokeSession(supabase, cfg, jar),");
  });

  it("the flow module has no I/O of its own (everything is injected)", () => {
    const src = flow();
    expect(src).not.toMatch(/from "(next|react|pg|@supabase)/);
    expect(src).not.toMatch(/console\.|process\.env|fetch\(/);
  });

  it("revoking the other sessions gets two attempts (F8)", () => {
    const core = read(join(WEB, "lib", "authCore.ts"));
    const fn = core.slice(core.indexOf("export async function revokeOtherSessions("));
    expect(fn.slice(0, fn.indexOf("export async function revokeSession("))).toMatch(
      /clearLocal: \(\) => undefined,\s*\},\s*2\s*\);/
    );
  });

  it("rejected sign-ins are logged as status and code only (F7)", () => {
    expect(actions()).toContain(
      'console.error("[dashboard-auth] sign-in rejected: status " + f.status + " code " + f.code);'
    );
  });
});

describe("PR 5: profile page, change password, sign out everywhere, /forgot-password", () => {
  const actions = () => read(join(WEB, "lib", "authActions.ts"));
  const core = () => read(join(WEB, "lib", "authCore.ts"));
  const fnSlice = (src: string, name: string) => {
    const start = src.indexOf(`export async function ${name}(`);
    expect(start, name).toBeGreaterThan(-1);
    const next = src.indexOf("\nexport ", start + 1);
    return src.slice(start, next === -1 ? undefined : next);
  };

  it("/forgot-password is a public auth page in (auth), built exactly once", () => {
    const pages = appFiles.filter((p) => urlPathOf(p) === "/forgot-password" && /page\./.test(p));
    expect(pages.map(rel)).toEqual(["(auth)/forgot-password/page.tsx"]);
  });

  it("the profile flow module logs only fixed text (F10), and has no I/O of its own", () => {
    const src = read(join(process.cwd(), "src", "http", "dashboardProfileFlow.ts"));
    const calls = [...src.matchAll(/\blog\(([^;]*?)\);/gs)].map((m) => m[1]);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const arg of calls) expect(arg).not.toMatch(/email|password|token|cookie|\$\{/i);
    expect(src).not.toMatch(/from "(next|react|pg|@supabase)/);
    expect(src).not.toMatch(/console\.|process\.env|fetch\(/);
  });

  it("every profile action checks the origin before anything else", () => {
    for (const name of ["changePassword", "signOutEverywhere", "requestPasswordReset"]) {
      const body = fnSlice(actions(), name);
      expect(body, name).toContain("await originOk()");
      const first = body.indexOf("await originOk()");
      for (const later of [
        "requireMember()",
        "profileMember()",
        "runChangePassword(",
        "runSignOutEverywhere(",
        "runForgotPassword(",
      ]) {
        const at = body.indexOf(later);
        if (at !== -1) expect(first, name + " " + later).toBeLessThan(at);
      }
    }
  });

  it("change password: the account's email and user id come from the session, never from the form", () => {
    const body = fnSlice(actions(), "changePassword");
    expect(body).toContain("const me = await profileMember();");
    expect(body).toContain("const email = me.email;");
    expect(body).not.toMatch(/form\.get\("(email|user_id|userId)"\)/);
    expect(body).toContain(
      "verifyCurrent: (password) => verifyCurrentPassword(cfg, email, password),"
    );
    expect(body).toContain("revokeOtherSessions: () => revokeOtherSessions(supabase),");
    expect(body).toContain("throttle: authThrottle(),");
  });

  it("the current-password re-check uses a detached client and never the cookie jar", () => {
    const c = core();
    const fn = c.slice(c.indexOf("export async function verifyCurrentPassword("));
    const body = fn.slice(0, fn.indexOf("\nexport ", 10));
    expect(body).toContain("createDetachedAuthClient(cfg)");
    expect(body).not.toMatch(/createAuthClient\(|requestCookieJar|jar\./);
    // ... and the throwaway session it creates is revoked, strictly, twice.
    expect(body).toContain('detached.auth.admin.signOut(t, "local")');
    expect(body).toMatch(/\},\s*2\s*\);\s*return \{ kind: "ok", userId, tempRevoked \}/);
    const det = c.slice(c.indexOf("export function createDetachedAuthClient("));
    const detBody = det.slice(0, det.indexOf("\nexport ", 10));
    expect(detBody).toContain("persistSession: false,");
    expect(detBody).toContain("autoRefreshToken: false,");
    expect(detBody).toContain("global: { fetch: fetchWithTimeout },");
  });

  it("sign out everywhere: global scope, only a clean answer counts, cookies cleared only after confirmation", () => {
    const c = core();
    const fn = c.slice(c.indexOf("export async function revokeAllSessions("));
    const body = fn.slice(0, fn.indexOf("\nexport ", 10));
    expect(body).toContain('supabase.auth.admin.signOut(token, "global")');
    expect(body).toContain('code: "global_failed"');
    expect(body).not.toContain("revokeErrorFrom"); // session_not_found must NOT count as confirmed
    expect(body).toContain("clearLocal: () => undefined,");
    const act = fnSlice(actions(), "signOutEverywhere");
    expect(act).toContain("revokeAll: () => revokeAllSessions(supabase),");
    expect(act).toContain("clearCookies: () => clearAuthCookies(cfg, jar),");
    expect(act).toContain('if (result.kind === "signed_out") redirect("/login");');
  });

  it("forgot password: redirectTo from the server constant only; detached client; no header-derived URL", () => {
    const body = fnSlice(actions(), "requestPasswordReset");
    expect(body).toContain('buildRedirectTo(cfg.publicUrl, "/auth/confirm")');
    expect(body).not.toMatch(
      /createAuthClient\(|requestCookieJar|get\("(host|origin|referer|x-forwarded-host)"\)/
    );
    expect(body).toContain("sendReset: (email) => sendRecoveryEmail(cfg, email, redirectTo),");
    expect(body).toContain("minDurationMs: FORGOT_MIN_DURATION_MS,");
    // Supabase, the audit write and the throttle settle run after the answer
    // (response time must not depend on them).
    expect(body).toMatch(
      /background: \(task\) =>\s*after\(async \(\) => \{\s*try \{\s*await task\(\);/
    );
    // The only header it reads is the client address chain, for the throttle.
    expect([...body.matchAll(/h\.get\("([^"]+)"\)/g)].map((m) => m[1])).toEqual([
      "x-forwarded-for",
    ]);
    const c = core();
    const send = c.slice(c.indexOf("export async function sendRecoveryEmail("));
    expect(send).toContain("createDetachedAuthClient(cfg)");
    expect(send).toContain("resetPasswordForEmail(email, { redirectTo })");
  });

  it("the forgot-password page reveals nothing about accounts and is never pre-rendered", () => {
    const page = read(join(APP, "(auth)", "forgot-password", "page.tsx"));
    expect(page).toContain('export const dynamic = "force-dynamic";');
    expect(page).not.toMatch(/searchParams|cookies\(|headers\(/);
    const form = read(join(APP, "(auth)", "forgot-password", "ForgotPasswordForm.tsx"));
    expect(form).toContain("If an account exists for that address");
    expect(form).toContain("useActionState(requestPasswordReset, initial)");
  });

  it("the display-name write: user from the validated session, behind the gate, origin-checked", () => {
    const src = read(join(WEB, "lib", "writeQueries.ts"));
    const body = src.slice(src.indexOf("export async function writeDisplayName("));
    expect(body.indexOf("await assertMember();")).toBeGreaterThan(0);
    expect(body.indexOf("await assertMember();")).toBeLessThan(
      body.indexOf("assertTrustedOrigin(origin);")
    );
    expect(body.indexOf("assertTrustedOrigin(origin);")).toBeLessThan(
      body.indexOf("updateDisplayName(")
    );
    expect(body).toContain("userId: gate.userId");
    expect(body).not.toMatch(/rawPayload[^;]*user/i);
    expect(body).toContain('gate.kind !== "member"');
  });

  it("the Profile link only appears for a signed-in member (the off-mode markup is untouched)", () => {
    const src = read(join(WEB, "components", "TopBar.tsx"));
    const member = src.indexOf('gate.kind === "member" ?');
    const link = src.indexOf('href="/profile"');
    const off = src.indexOf(") : (", member);
    expect(member).toBeGreaterThan(0);
    expect(link).toBeGreaterThan(member);
    expect(link).toBeLessThan(off);
  });

  it("the profile page loads identity from getUser() and must match the membership gate's user", () => {
    const auth = read(join(WEB, "lib", "auth.ts"));
    const body = auth.slice(auth.indexOf("export async function loadAccountView("));
    expect(body).toContain("readAccountDetails(supabase)");
    expect(body).toContain("account.userId !== expectedUserId");
    const page = read(join(APP, "(protected)", "profile", "page.tsx"));
    expect(page).toContain("loadAccountView(userId)");
    // Email and last sign-in are rendered as text, never as inputs.
    expect(page).not.toMatch(/<input/);
  });
});

describe("server-side only (ADR §1)", () => {
  it("has no browser Supabase client and no NEXT_PUBLIC_* Supabase config", () => {
    for (const p of webFiles) {
      const src = read(p);
      expect(src, relative(WEB, p)).not.toContain("createBrowserClient");
      expect(src, relative(WEB, p)).not.toMatch(/NEXT_PUBLIC_[A-Z_]*(SUPABASE|DASHBOARD)/);
    }
  });

  it("imports @supabase/* only from the server-only auth core", () => {
    const importers = webFiles
      .filter((p) => /from "@supabase\//.test(read(p)))
      .map((p) => relative(WEB, p).split(sep).join("/"));
    expect(importers).toEqual(["lib/authCore.ts"]);
    expect(read(join(WEB, "lib", "authCore.ts")).startsWith('import "server-only";')).toBe(true);
  });

  it("every auth cookie write goes through hardenCookieOptions", () => {
    const src = read(join(WEB, "lib", "authCore.ts"));
    expect(src).toContain(
      "jar.set(name, value, hardenCookieOptions(options as CookieOpts, cfg.maxAgeSeconds));"
    );
    expect(src).toContain("if (!isAuthCookieName(name, cookieName)) continue;");
  });

  it("auth code never logs or echoes credentials (F10)", () => {
    for (const f of ["lib/auth.ts", "lib/authCore.ts", "lib/authActions.ts", "proxy.ts"]) {
      const src = read(join(WEB, f));
      for (const line of src
        .split("\n")
        .filter((l) => /console\.(log|info|warn|error|debug)/.test(l))) {
        expect(line, f).not.toMatch(/email|password|token|cookie|\$\{/i);
      }
    }
    // PR 4b-ii (F9): the flow module logs through its injected `log`.
    const flowSrc = read(join(process.cwd(), "src", "http", "dashboardEmailLinkFlow.ts"));
    const flowLogs = flowSrc.split("\n").filter((l) => /\.log\(/.test(l));
    expect(flowLogs.length).toBeGreaterThanOrEqual(2);
    for (const line of flowLogs) {
      expect(line, "dashboardEmailLinkFlow.ts").not.toMatch(/email|password|token|cookie|\$\{/i);
    }
    const actions = read(join(WEB, "lib", "authActions.ts"));
    // Every error returned to the browser is one of the fixed generic messages.
    const returned = [...actions.matchAll(/return \{ error: ([^}]+) \}/g)].map((m) => m[1].trim());
    expect(returned.length).toBeGreaterThanOrEqual(5);
    for (const r of returned)
      expect([
        "GENERIC_FAIL",
        "THROTTLED",
        "UNAVAILABLE",
        "NO_ACCESS",
        "LINK_INVALID",
        "LINK_UNAVAILABLE",
        "SETPW_REFUSED",
        "SETPW_TOO_SHORT",
        "SETPW_TOO_LONG",
        "SETPW_MISMATCH",
        "SETPW_REJECTED",
        'SETPW_NO_ACCESS, done: "no_access"',
        // PR 5: every new message is a fixed constant or a fixed-constant carrier.
        "PROFILE_UNAVAILABLE",
        "PW_SAME",
        "PW_CURRENT_WRONG",
        "PW_REAUTH",
        "PW_REFUSED",
        "PW_UNAVAILABLE",
        "SIGNOUT_ALL_FAILED",
        "me.error",
        'null, done: result.othersRevoked ? "changed" : "changed_others_unconfirmed"',
        'null, done: "sent"',
      ]).toContain(r);
  });

  it("web/tsconfig.json type-checks the new src/http files it imports", () => {
    const ts = read(join(WEB, "tsconfig.json"));
    for (const f of [
      "dashboardAuth",
      "authThrottle",
      "dashboardAuthAudit",
      "dashboardMembership",
      "dashboardRevoke",
      "dashboardEmailLink",
    ]) {
      expect(ts).toContain(`"../src/http/${f}.ts"`);
    }
  });
});
