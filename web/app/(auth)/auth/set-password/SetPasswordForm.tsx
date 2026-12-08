"use client";

import { useActionState } from "react";
import { setPassword, type SetPasswordState } from "@/lib/authActions";

const initial: SetPasswordState = { error: null };

// No client-side Supabase (ADR §1): this form only posts to the setPassword
// Server Action, which re-checks N9. Passwords are never echoed back.
export function SetPasswordForm() {
  const [state, action, pending] = useActionState(setPassword, initial);
  if (state.done === "no_access") {
    return <p className="text-[14px] text-text-faint">{state.error}</p>;
  }
  return (
    <form action={action} className="flex flex-col gap-3" autoComplete="on">
      <label className="flex flex-col gap-1 text-[13px]">
        New password
        <input
          name="password"
          type="password"
          required
          minLength={14}
          autoComplete="new-password"
          className="rounded-md border border-border-soft bg-surface px-3 py-2"
        />
      </label>
      <label className="flex flex-col gap-1 text-[13px]">
        Repeat it
        <input
          name="confirm"
          type="password"
          required
          minLength={14}
          autoComplete="new-password"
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
        {pending ? "Saving…" : "Set password"}
      </button>
    </form>
  );
}
