import { gatePage } from "@/components/AuthGate";

// ADR-0011 §1 — every page under (protected) is behind the membership gate.
// The public auth pages live in the separate (auth) group with no gate.
// Under DASHBOARD_AUTH=off gatePage() returns null without any lookup, so this
// layout renders its children exactly as before.
export default async function ProtectedLayout({ children }: { children: React.ReactNode }) {
  const blocked = await gatePage();
  if (blocked) return blocked;
  return <>{children}</>;
}
