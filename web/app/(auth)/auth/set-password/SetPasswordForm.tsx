"use client";

import { useActionState } from "react";
import { setPassword, type SetPasswordState } from "@/lib/authActions";

const initial: SetPasswordState = { error: null };

// No client-side Supabase (ADR §1): this form only posts to the setPassword
// Server Action, which re-checks N9. Passwords are never echoed back.
const REFUSED = "This page needs a fresh link from your email. Open the newest link and try again.";

export function SetPasswordForm({ gateOk }: { gateOk: boolean }) {
  const [state, action, pending] = useActionState(setPassword, initial);
  // The action's own answer wins over the page's gate: after an action that
  // ended the session, the page re-renders with gateOk false, and the fixed
  // message the action returned (never any input) is what the user must see.
  if (state.done === "no_access" || !gateOk) {
    return (
      <p role={state.error ? "alert" : undefined} className="text-body text-text-faint">
        {state.error ?? REFUSED}
      </p>
    );
  }
  return (
    <form action={action} className="flex flex-col gap-3" autoComplete="on">
      <label className="flex flex-col gap-1 text-meta">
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
      <label className="flex flex-col gap-1 text-meta">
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
        <p role="alert" className="text-meta text-red-400">
          {state.error}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        className="mt-1 rounded-md bg-accent px-3 py-2 text-meta font-[600] text-[#0a0d1a] disabled:opacity-60"
      >
        {pending ? "Saving…" : "Set password"}
      </button>
    </form>
  );
}
