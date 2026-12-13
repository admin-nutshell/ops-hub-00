"use client";

import { useEffect, useState } from "react";

// Light is the default; this switches to dark and remembers the choice in this
// browser's localStorage ("oh-theme"). The attribute is applied to <html> by
// the inline bootstrap in app/layout.tsx before first paint — this component
// only reads it after mount and flips it on click. Purely client-side display
// preference: it never touches the server or any data.
const STORAGE_KEY = "oh-theme";

export function ThemeToggle() {
  // null until the mount effect has read the real theme: the server render and
  // the first client render are identical (a neutral placeholder), so there is
  // no hydration mismatch and no misleading "off" state for a dark-mode user.
  const [dark, setDark] = useState<boolean | null>(null);

  useEffect(() => {
    setDark(document.documentElement.getAttribute("data-theme") === "dark");
  }, []);

  function toggle() {
    if (dark === null) return;
    const next = !dark;
    setDark(next);
    if (next) document.documentElement.setAttribute("data-theme", "dark");
    else document.documentElement.removeAttribute("data-theme");
    try {
      if (next) localStorage.setItem(STORAGE_KEY, "dark");
      else localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Storage blocked: the theme still switches for this page view.
    }
  }

  if (dark === null) {
    return (
      <button
        type="button"
        disabled
        className="inline-flex min-h-[36px] items-center gap-2 rounded-lg border border-border bg-surface px-3 text-[12.5px] font-[600] text-text hover:bg-surface-raised"
      >
        Dark mode
      </button>
    );
  }

  return (
    <button
      type="button"
      role="switch"
      aria-checked={dark}
      onClick={toggle}
      className="inline-flex min-h-[36px] items-center gap-2 rounded-lg border border-border bg-surface px-3 text-[12.5px] font-[600] text-text hover:bg-surface-raised"
    >
      <span aria-hidden="true">{dark ? "☾" : "☀"}</span>
      Dark mode: {dark ? "on" : "off"}
    </button>
  );
}
