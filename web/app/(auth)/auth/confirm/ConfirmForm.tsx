"use client";

import { useActionState } from "react";
import { confirmEmailLink, type ConfirmState } from "@/lib/authActions";

const initial: ConfirmState = { error: null };

// Hydrated Server Action (PR 4a F5 note): the click is a same-origin POST
// with a real Origin header. The token rides only in this form's hidden
// field and the page URL, never in a log line or a Referer.
export function ConfirmForm({ tokenHash, type }: { tokenHash: string; type: string }) {
  const [state, action, pending] = useActionState(confirmEmailLink, initial);
  return (
    <form action={action} className="flex flex-col gap-3">
      <input type="hidden" name="token_hash" value={tokenHash} />
      <input type="hidden" name="type" value={type} />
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
        {pending ? "Checking…" : "Continue"}
      </button>
    </form>
  );
}
