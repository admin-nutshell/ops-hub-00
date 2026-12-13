import Link from "next/link";
import { authPagesAvailable } from "../../../../src/http/dashboardAuth";
import { getAuthConfig } from "@/lib/auth";
import { ForgotPasswordForm } from "./ForgotPasswordForm";

// ADR-0011 PR 5 — public "forgot password" request page (the only place it is
// built). Served only when DASHBOARD_PUBLIC_URL is set for this app (C6), with
// Cache-Control: no-store and Referrer-Policy: same-origin from web/proxy.ts.
// It never says whether an address has an account.
export const dynamic = "force-dynamic";

export const metadata = { title: "Reset password — Ops Hub" };

export default function ForgotPasswordPage() {
  const available = authPagesAvailable(getAuthConfig());
  return (
    <main className="mx-auto flex max-w-[380px] flex-col gap-5 px-8 pt-24">
      <div>
        <h1 className="text-[17px] font-[650]">Ops Hub</h1>
        <p className="text-[13px] text-text-faint">
          Enter your email address and we will send a link to choose a new password.
        </p>
      </div>
      {available ? (
        <ForgotPasswordForm />
      ) : (
        <p className="text-[14px] text-text-faint">Password reset is not available right now.</p>
      )}
      <Link href="/login" className="text-[13px] text-text-faint underline">
        Back to sign in
      </Link>
    </main>
  );
}
