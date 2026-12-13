"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { postSettings } from "../../lib/apiClient";
import { WriteStatus, type WriteStatusState } from "../settings/WriteStatus";

// Mirrors DISPLAY_NAME_MAX_CHARS in src/http/dashboardProfile.ts (client-side
// convenience only: the API route is the real gate). Not imported: that module
// carries pg code that has no place in the browser bundle.
const MAX_CHARS = 80;

function friendly(status: number, error: string): string {
  switch (status) {
    case 400:
      return error; // validation messages are already written for a person
    case 401:
      return "Your session has ended. Sign in again.";
    case 403:
      return "This save was blocked. Reload the page and try again.";
    case 0:
      return "Could not reach the server. Check your connection and try again.";
    default:
      return "The name could not be saved right now. Try again in a few minutes.";
  }
}

export function DisplayNameForm({ initialName }: { initialName: string }) {
  const router = useRouter();
  const [name, setName] = useState(initialName);
  const [status, setStatus] = useState<WriteStatusState>({ kind: "idle" });

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if ([...name].length > MAX_CHARS) {
      setStatus({ kind: "error", message: `Use at most ${MAX_CHARS} characters.` });
      return;
    }
    setStatus({ kind: "saving" });
    const result = await postSettings<{ changed: boolean; display_name: string }>(
      "/api/profile/display-name",
      { display_name: name }
    );
    if (result.ok) {
      setName(result.data.display_name);
      setStatus({
        kind: "success",
        message: result.data.changed ? "Saved." : "That is already your display name.",
      });
      router.refresh();
    } else {
      setStatus({ kind: "error", message: friendly(result.status, result.error) });
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-3 px-[22px] py-[17px]">
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs text-text-muted" htmlFor="profile-display-name">
          Display name
          <input
            id="profile-display-name"
            name="display_name"
            type="text"
            autoComplete="name"
            maxLength={MAX_CHARS * 2}
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-describedby="profile-display-name-help"
            className="w-72 rounded-lg border border-border bg-surface-raised px-2.5 py-1.5 text-[13px] text-text focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          />
        </label>
        <button
          type="submit"
          disabled={status.kind === "saving"}
          className="rounded-lg bg-accent px-3 py-1.5 text-[12.5px] font-[600] text-[#0a0d1a] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
        >
          Save
        </button>
      </div>
      <p id="profile-display-name-help" className="text-[11.5px] text-text-faint">
        Letters, numbers, punctuation and single spaces. Leave it empty to clear it.
      </p>
      <WriteStatus state={status} />
    </form>
  );
}
