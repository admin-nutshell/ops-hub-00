import Link from "next/link";
import { authPagesAvailable, safeNextPath } from "../../../../src/http/dashboardAuth";
import { getAuthConfig } from "@/lib/auth";
import { LoginForm } from "./LoginForm";

// ADR-0011 PR 4a — public sign-in page (no membership gate; the (auth) group
// has none). web/proxy.ts serves it only when DASHBOARD_PUBLIC_URL is set for
// this app (C6), with Cache-Control: no-store and Referrer-Policy: same-origin
// (no-referrer would send `Origin: null` on the sign-in POST; see securityHeadersFor).
export const dynamic = "force-dynamic";

export const metadata = { title: "Sign in — Ops Hub" };

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const rawNext = typeof sp.next === "string" ? sp.next : null;
  const next = safeNextPath(rawNext);
  const available = authPagesAvailable(getAuthConfig());

  return (
    <main className="mx-auto flex max-w-[380px] flex-col gap-5 px-8 pt-24">
      <div>
        <h1 className="text-[17px] font-[650]">Ops Hub</h1>
        <p className="text-[13px] text-text-faint">Sign in to continue.</p>
      </div>
      {available ? (
        <LoginForm next={next} />
      ) : (
        <p className="text-[14px] text-text-faint">Sign-in is not available right now.</p>
      )}
      {available ? (
        <Link href="/forgot-password" className="text-[13px] text-text-faint underline">
          Forgot your password?
        </Link>
      ) : null}
    </main>
  );
}
