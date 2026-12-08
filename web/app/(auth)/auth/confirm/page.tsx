import { authPagesAvailable } from "../../../../../src/http/dashboardAuth";
import { parseEmailLinkInput } from "../../../../../src/http/dashboardEmailLink";
import { getAuthConfig } from "@/lib/auth";
import { ConfirmForm } from "./ConfirmForm";

// ADR-0011 PR 4b — GET half of the email-link flow (ADR §3 C4). This page
// NEVER consumes the token: it only renders a "Continue" button, a hydrated
// Server Action (confirmEmailLink) that POSTs from this origin. Link scanners
// and mail previews that fetch the URL therefore cannot burn the link.
// web/proxy.ts serves it with Cache-Control: no-store and
// Referrer-Policy: strict-origin (the POST keeps a real Origin; any Referer
// that leaves is the bare origin, never this URL's token). Nothing here logs.
export const dynamic = "force-dynamic";

export const metadata = { title: "Continue — Ops Hub" };

export default async function ConfirmPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const available = authPagesAvailable(getAuthConfig());
  const input = parseEmailLinkInput(sp.token_hash, sp.type);

  return (
    <main className="mx-auto flex max-w-[380px] flex-col gap-5 px-8 pt-24">
      <div>
        <h1 className="text-[17px] font-[650]">Ops Hub</h1>
        <p className="text-[13px] text-text-faint">
          {input.ok && input.value.type === "invite"
            ? "Accept your invitation and choose a password."
            : "Reset your password."}
        </p>
      </div>
      {!available ? (
        <p className="text-[14px] text-text-faint">This is not available right now.</p>
      ) : !input.ok ? (
        <p className="text-[14px] text-text-faint">
          This link is invalid or has expired. Ask for a new one.
        </p>
      ) : (
        <ConfirmForm tokenHash={input.value.tokenHash} type={input.value.type} />
      )}
    </main>
  );
}
