import { NextResponse, type NextRequest } from "next/server";
import {
  resolveAuthConfig,
  decideProxyPre,
  isApiPath,
  headerKindForAuthPath,
  loginRedirectPath,
  securityHeadersFor,
  type HeaderKind,
} from "../src/http/dashboardAuth";
import {
  auditAuth,
  createAuthClient,
  revokeSession,
  validateSession,
  type CookieAdapter,
} from "./lib/authCore";

// ADR-0011 §1 — first of two fail-closed layers (Next 16 renamed
// middleware.ts to proxy.ts; it runs in the Node.js runtime). The second
// layer is requireMember() in the protected layout, pages and route bindings,
// because a proxy can be bypassed.
//
// DASHBOARD_AUTH=off: every non-auth path returns NextResponse.next() BEFORE
// any Supabase client exists — no network call, no cookie, no database query.
// That is exactly today's behaviour (basic auth only).

// Cache-Control: no-store everywhere here. Referrer-Policy is `same-origin`
// on the auth pages (a form POST under `no-referrer` is sent with
// `Origin: null`, which the Server Action origin check and
// isTrustedAuthOrigin would both refuse) and `no-referrer` on redirects and
// errors. See securityHeadersFor in src/http/dashboardAuth.ts.
function withHeaders(res: NextResponse, kind: HeaderKind = "redirect"): NextResponse {
  for (const [k, v] of Object.entries(securityHeadersFor(kind))) res.headers.set(k, v);
  return res;
}

function unavailable(pathname: string): NextResponse {
  return isApiPath(pathname)
    ? withHeaders(NextResponse.json({ ok: false, error: "auth unavailable" }, { status: 503 }))
    : withHeaders(new NextResponse("Service Unavailable", { status: 503 }));
}

export async function proxy(request: NextRequest): Promise<NextResponse> {
  const cfg = resolveAuthConfig(process.env);
  const { pathname, search } = request.nextUrl;
  const pre = decideProxyPre(cfg, pathname, search);

  switch (pre.kind) {
    case "passthrough":
      return NextResponse.next();
    case "not-found":
      return new NextResponse("Not Found", { status: 404 });
    case "redirect-clean-login":
      // 303 to a clean URL; the token never reaches a page, a log line or a Referer.
      return withHeaders(NextResponse.redirect(new URL("/login", request.url), 303));
    case "unavailable":
      return unavailable(pathname);
    case "auth-page":
      // /auth/confirm gets strict-origin, the other auth pages same-origin.
      return withHeaders(NextResponse.next(), headerKindForAuthPath(pathname));
    case "check-session":
      break;
  }

  // enforce + protected path: refresh the session (cookies written to BOTH the
  // request, so Server Components see fresh tokens, and the response).
  let response = NextResponse.next({ request });
  let supabase: ReturnType<typeof createAuthClient>;
  const jar: CookieAdapter = {
    getAll: () => request.cookies.getAll().map((c) => ({ name: c.name, value: c.value })),
    set: (name, value, options) => {
      request.cookies.set(name, value);
      // Re-create the response so it forwards the updated request cookies,
      // carrying over every Set-Cookie already added (a session is several
      // chunked cookies; dropping one would corrupt it).
      const already = response.cookies.getAll();
      response = NextResponse.next({ request });
      for (const c of already) response.cookies.set(c);
      response.cookies.set(name, value, options);
    },
  };
  try {
    supabase = createAuthClient(cfg, jar);
  } catch {
    // A client that cannot be built (bad URL/key shape) is a 503, never an
    // unhandled 500 and never a pass.
    console.error("[dashboard-auth] proxy could not create the auth client (denying)");
    return unavailable(pathname);
  }

  const session = await validateSession(supabase, cfg);
  const deny = (): NextResponse => {
    const res = isApiPath(pathname)
      ? NextResponse.json({ ok: false, error: "unauthenticated" }, { status: 401 })
      : NextResponse.redirect(new URL(loginRedirectPath(pathname, search), request.url), 303);
    for (const c of response.cookies.getAll()) res.cookies.set(c);
    return withHeaders(res);
  };

  if (!session) return deny();

  if (session.expired) {
    // 7-day absolute max (ADR §3): revoke server-side (scope local), not just
    // drop the cookie. Deny and delete the cookies whatever the outcome; audit
    // only what actually happened (a failed revocation is never "revoked").
    // A refresh token the server kept stays useless here: this same check
    // denies that session again on every later request.
    const revoked = await revokeSession(supabase, cfg, jar);
    await auditAuth(
      cfg,
      revoked ? "auth.session_expired_revoked" : "auth.session_revoke_failed",
      session.userId,
      { reason: "max_age" }
    );
    // revokeSession() always clears every auth cookie through `jar` (into
    // `response`), and deny() copies those deletions onto the redirect/401,
    // so no second deletion loop is needed here (Fable fast-follow (d)).
    return deny();
  }

  return response;
}

export const config = {
  // Everything except Next's static assets and image optimisation. Kept as a
  // constant (Next analyses it at build time).
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
