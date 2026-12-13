import Link from "next/link";

export type NavTab = "products" | "findings" | "tickets" | "settings";

// Primary sections first (Products is the home), then the secondary legacy
// ticket area, then Settings. A plain server-rendered nav: no client state,
// keyboard/focus behavior comes for free from <a> semantics; the current page
// is exposed with aria-current, not colour alone.
const TABS: { id: NavTab; href: string; label: string }[] = [
  { id: "products", href: "/", label: "Products" },
  { id: "findings", href: "/findings", label: "Findings" },
  { id: "tickets", href: "/tickets", label: "Tickets (legacy)" },
  { id: "settings", href: "/settings", label: "Settings" },
];

export function NavTabs({ active }: { active: NavTab }) {
  const tabClass = (tab: NavTab) =>
    `rounded-lg px-3 py-1.5 text-[12.5px] font-[600] transition-colors ${
      active === tab
        ? "bg-surface-raised text-text underline decoration-2 underline-offset-[6px]"
        : "text-text-muted hover:text-text"
    }`;

  return (
    <nav aria-label="Dashboard sections" className="flex flex-wrap items-center gap-1.5">
      {TABS.map((tab) => (
        <Link
          key={tab.id}
          href={tab.href}
          className={tabClass(tab.id)}
          aria-current={active === tab.id ? "page" : undefined}
        >
          {tab.label}
        </Link>
      ))}
    </nav>
  );
}
