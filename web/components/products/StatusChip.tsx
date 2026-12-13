import type { Tone } from "../../../src/metrics/productsHome";

// Bold status chip. Colour is never the only signal: every chip carries a
// words-first label plus a distinct shape glyph per tone (WCAG 1.4.1).
const TONE_CLASS: Record<Tone, string> = {
  good: "border-good/50 bg-good/[0.14] text-good",
  warn: "border-warn/50 bg-warn/[0.14] text-warn",
  critical: "border-critical/50 bg-critical/[0.14] text-critical",
  neutral: "border-border bg-surface-raised text-text-muted",
};

const TONE_GLYPH: Record<Tone, string> = {
  good: "✓",
  warn: "▲",
  critical: "■",
  neutral: "●",
};

export function StatusChip({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12.5px] font-[650] ${TONE_CLASS[tone]}`}
    >
      <span aria-hidden="true" className="text-[10px]">
        {TONE_GLYPH[tone]}
      </span>
      {children}
    </span>
  );
}
