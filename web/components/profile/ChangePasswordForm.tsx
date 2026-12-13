"use client";

import { useActionState } from "react";
import { changePassword, type ChangePasswordState } from "@/lib/authActions";

const initial: ChangePasswordState = { error: null };

// No client-side Supabase (ADR §1): this form only posts to the
// changePassword Server Action. Passwords are never echoed back; the form
// clears itself after the action completes.
export function ChangePasswordForm() {
  const [state, action, pending] = useActionState(changePassword, initial);
  const input =
    "rounded-lg border border-border bg-surface-raised px-2.5 py-1.5 text-[13px] text-text focus:outline-none focus-visible:ring-2 focus-visible:ring-accent";
  return (
    <form action={action} className="flex max-w-[380px] flex-col gap-3 px-[22px] py-[17px]">
      <label className="flex flex-col gap-1 text-xs text-text-muted">
        Current password
        <input
          name="current_password"
          type="password"
          required
          autoComplete="current-password"
          className={input}
        />
      </label>
      <label className="flex flex-col gap-1 text-xs text-text-muted">
        New password (at least 14 characters)
        <input
          name="password"
          type="password"
          required
          minLength={14}
          autoComplete="new-password"
          className={input}
        />
      </label>
      <label className="flex flex-col gap-1 text-xs text-text-muted">
        Repeat the new password
        <input
          name="confirm"
          type="password"
          required
          minLength={14}
          autoComplete="new-password"
          className={input}
        />
      </label>
      {state.error ? (
        <p role="alert" className="text-[13px] text-critical">
          {state.error}
        </p>
      ) : null}
      {state.done === "changed" ? (
        <p role="status" className="text-[13px] text-good">
          Password changed. Your other devices have been signed out.
        </p>
      ) : null}
      {state.done === "changed_others_unconfirmed" ? (
        <p role="status" className="text-[13px] text-warn">
          Password changed. We could not confirm that your other devices were signed out. Use
          &quot;Sign out of every device&quot; below to be sure.
        </p>
      ) : null}
      <div>
        <button
          type="submit"
          disabled={pending}
          className="rounded-lg bg-accent px-3 py-1.5 text-[12.5px] font-[600] text-[#0a0d1a] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
        >
          {pending ? "Changing…" : "Change password"}
        </button>
      </div>
    </form>
  );
}
