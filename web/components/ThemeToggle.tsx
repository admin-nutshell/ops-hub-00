"use client";

import { useEffect, useState } from "react";

// Light is the default; this switches to dark and remembers the choice in this
// browser's localStorage ("oh-theme"). The attribute is applied to <html> by
// the inline bootstrap in app/layout.tsx before first paint — this component
// only reads it after mount and flips it on click. Purely client-side display
// preference: it never touches the server or any data.
const STORAGE_KEY = "oh-theme";

export function ThemeToggle() {
  const [dark, setDark] = useState(false);

  useEffect(() => {
    setDark(document.documentElement.getAttribute("data-theme") === "dark");
  }, []);

  function toggle() {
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
