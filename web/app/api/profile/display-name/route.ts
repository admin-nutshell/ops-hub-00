import { NextRequest, NextResponse } from "next/server";
import { writeDisplayName } from "../../../../lib/writeQueries";
import { originInfoFrom, parseJsonBody, errorResponse } from "../../../../lib/apiRoute";

// ADR-0011 PR 5 — the signed-in member's display name.
// POST-only by construction (no other method is exported, so Next answers 405).
// Request body: { "display_name": string } (validated in src/http/dashboardProfile.ts).
// The user is the validated session's, never the body's.
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body = await parseJsonBody(request);
    const result = await writeDisplayName(body, originInfoFrom(request));
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return errorResponse(err);
  }
}
