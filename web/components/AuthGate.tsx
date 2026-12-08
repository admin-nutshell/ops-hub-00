import "server-only";
import { redirect } from "next/navigation";
import { requireMember } from "@/lib/auth";

// ADR-0011 §1 — the second fail-closed layer for pages. Used by the
// (protected) layout AND each protected page (a layout is not guaranteed to
// re-run on every client navigation). Returns null when the page may render;
// otherwise the replacement to render (or a redirect).
//
// Under DASHBOARD_AUTH=off requireMember() returns { kind: "off" } without any
// lookup, so this returns null and the page renders exactly as today.
export async function gatePage(): Promise<React.ReactNode | null> {
  const gate = await requireMember();
  switch (gate.kind) {
    case "off":
    case "member":
      return null;
    case "unauthenticated":
      redirect("/login");
    case "forbidden":
      return (
        <Notice title="No access">
          This account is signed in but is not a member of this dashboard.{" "}
          <a className="underline" href="/login">
            Sign in with another account
          </a>
          .
        </Notice>
      );
    case "unavailable":
      return <Notice title="Unavailable">Sign-in is not available right now.</Notice>;
  }
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="mx-auto flex max-w-[480px] flex-col gap-3 px-8 pt-24">
      <h1 className="text-[17px] font-[650]">{title}</h1>
      <p className="text-[14px] text-text-faint">{children}</p>
    </main>
  );
}
