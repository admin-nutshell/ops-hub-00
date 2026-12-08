import { setPasswordGate } from "@/lib/auth";
import { SetPasswordForm } from "./SetPasswordForm";

// ADR-0011 PR 4b — set a password after an invite or recovery link. The N9
// gate (src/http/dashboardEmailLink.ts checkSetPasswordGate) runs here AND in
// the setPassword action: only a session just created by our own POST
// /auth/confirm (amr `otp` only, recent, marker cookie bound to its
// session_id) may set a password without the current one.
export const dynamic = "force-dynamic";

export const metadata = { title: "Set password — Ops Hub" };

export default async function SetPasswordPage() {
  const gate = await setPasswordGate();
  return (
    <main className="mx-auto flex max-w-[380px] flex-col gap-5 px-8 pt-24">
      <div>
        <h1 className="text-[17px] font-[650]">Ops Hub</h1>
        <p className="text-[13px] text-text-faint">Choose a password (at least 14 characters).</p>
      </div>
      {gate.ok ? (
        <SetPasswordForm />
      ) : (
        <p className="text-[14px] text-text-faint">
          This page needs a fresh link from your email. Open the newest link and try again.
        </p>
      )}
    </main>
  );
}
