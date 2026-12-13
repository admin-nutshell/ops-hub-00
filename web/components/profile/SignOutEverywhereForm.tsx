"use client";

import { useActionState } from "react";
import { signOutEverywhere, type SignOutEverywhereState } from "@/lib/authActions";

const initial: SignOutEverywhereState = { error: null };

// On success the action redirects to /login. On failure the member stays
// signed in here and sees why, so they can try again.
export function SignOutEverywhereForm() {
  const [state, action, pending] = useActionState(signOutEverywhere, initial);
  return (
    <form action={action} className="flex flex-col gap-2">
      <div>
        <button
          type="submit"
          disabled={pending}
          className="rounded-lg border border-critical/40 bg-critical/[0.12] px-3 py-1.5 text-[12.5px] font-[600] text-critical hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
        >
          {pending ? "Signing out…" : "Sign out of every device"}
        </button>
      </div>
      <p className="text-[11.5px] text-text-faint">
        Ends every session for your account, including this one. Use it if you lost a device or
        think someone else has your password.
      </p>
      {state.error ? (
        <p role="alert" className="text-[13px] text-critical">
          {state.error}
        </p>
      ) : null}
    </form>
  );
}
