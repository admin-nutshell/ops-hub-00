"use client";

import { useActionState } from "react";
import { signIn, type LoginState } from "@/lib/authActions";

const initial: LoginState = { error: null };

// No client-side Supabase anywhere (ADR §1): this form only posts to the
// signIn Server Action. The password field is never echoed back.
export function LoginForm({ next }: { next: string }) {
  const [state, action, pending] = useActionState(signIn, initial);
  return (
    <form action={action} className="flex flex-col gap-3" autoComplete="on">
      <input type="hidden" name="next" value={next} />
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
      <label className="flex flex-col gap-1 text-[13px]">
        Password
        <input
          name="password"
          type="password"
          required
          autoComplete="current-password"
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
        {pending ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}
