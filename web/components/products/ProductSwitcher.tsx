import Link from "next/link";

export type SwitcherOption = { id: string; name: string };

// Product switcher: plain server-rendered links to "/?product=<id>" (no client
// state, works without JavaScript, keyboard-operable). The id in each link is
// one the SERVER already listed as visible; the page re-validates whatever
// arrives in the query string against that same list (resolveSelectedProduct)
// and fails closed, so editing the URL cannot reach any other product.
export function ProductSwitcher({
  options,
  selected,
}: {
  options: SwitcherOption[];
  /** "all", a visible product id, or "invalid" (shows no active option). */
  selected: string;
}) {
  const itemClass = (active: boolean) =>
    `inline-flex min-h-[36px] items-center rounded-lg border px-3 text-[12.5px] font-[600] ${
      active
        ? "border-text bg-surface-raised text-text"
        : "border-border bg-surface text-text-muted hover:text-text"
    }`;

  return (
    <nav aria-label="Product" className="flex flex-wrap items-center gap-2">
      <span className="text-[12.5px] font-[600] text-text-muted">Product:</span>
      <Link
        href="/"
        className={itemClass(selected === "all")}
        aria-current={selected === "all" ? "true" : undefined}
      >
        All products
      </Link>
      {options.map((option) => (
        <Link
          key={option.id}
          href={`/?product=${encodeURIComponent(option.id)}`}
          className={itemClass(selected === option.id)}
          aria-current={selected === option.id ? "true" : undefined}
        >
          {option.name}
        </Link>
      ))}
    </nav>
  );
}
