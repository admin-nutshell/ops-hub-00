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
        <h1 className="text-page font-[650]">Ops Hub</h1>
        <p className="text-meta text-text-faint">Choose a password (at least 14 characters).</p>
      </div>
      {/*
        Always the same component, never a server-side swap with a bare <p>.
        A setPassword action that revokes the session (password set, but not a
        member; or the membership check failed) clears the cookies, so Next
        re-renders this page inside the action's own response and the gate then
        fails. Swapping the form out here unmounted it and threw away the
        action's own answer, so the user saw "needs a fresh link" for a
        password that HAD been set. The form is still rendered only when the
        gate passes; the action re-checks N9 itself.
      */}
      <SetPasswordForm gateOk={gate.ok} />
    </main>
  );
}
