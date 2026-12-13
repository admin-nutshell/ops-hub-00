"use client";

import { useActionState } from "react";
import { requestPasswordReset, type ForgotPasswordState } from "@/lib/authActions";

const initial: ForgotPasswordState = { error: null };

// No client-side Supabase (ADR §1): this form only posts to the
// requestPasswordReset Server Action. The answer is the same whether or not
// the address has an account.
export function ForgotPasswordForm() {
  const [state, action, pending] = useActionState(requestPasswordReset, initial);
  if (state.done === "sent") {
    return (
      <p role="status" className="text-[14px] text-text-faint">
        If an account exists for that address, a reset link is on its way. It can take a few
        minutes. Open the newest link; each link works once. If nothing arrives, check your spam
        folder, wait a few minutes and try again.
      </p>
    );
  }
  return (
    <form action={action} className="flex flex-col gap-3" autoComplete="on">
      <label className="flex flex-col gap-1 text-[13px]">
        Email
        <input
          name="email"
          type="email"
          required
          autoComplete="username"
          maxLength={254}
          className="rounded-md border border-border-soft bg-surface px-3 py-2"
        />
      </label>
      {state.error ? (
        <p role="alert" className="text-[13px] text-red-400">
          {state.error}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        className="mt-1 rounded-md bg-accent px-3 py-2 text-[14px] font-[600] text-[#0a0d1a] disabled:opacity-60"
      >
        {pending ? "Sending…" : "Send reset link"}
      </button>
    </form>
  );
}
