import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Ops Hub — Daily Console",
  description: "Founder-facing ops dashboard — read-only (Sprint 6, T-59).",
};

// Theme bootstrap: runs before first paint so a returning dark-mode user never
// sees a light flash. Static string (no request input); the choice lives only
// in this browser's localStorage under "oh-theme" ("dark"; anything else or
// storage being blocked means the light default). See ThemeToggle.tsx.
const THEME_BOOTSTRAP =
  'try{if(localStorage.getItem("oh-theme")==="dark"){document.documentElement.setAttribute("data-theme","dark")}}catch(e){}';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // suppressHydrationWarning: the bootstrap script sets data-theme on <html>
    // before React hydrates, which would otherwise log an attribute mismatch.
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP }} />
      </head>
      <body className="min-h-screen bg-bg text-text antialiased">{children}</body>
    </html>
  );
}
