/**
 * ADR-0011 PR 6 — who an existing dashboard write is attributed to.
 *
 * The actor comes ONLY from the server-verified membership gate
 * (`requireMember()` in web/lib/auth.ts), never from a request body or header.
 * Pure and dependency-free so the decision is unit-testable without Next.
 *
 *  - `off`    : DASHBOARD_AUTH=off, no user exists. The legacy shared actor
 *               `"dashboard"` is kept exactly (FQ-66 Option B behaviour).
 *  - `member` : `user:<uuid>`, the same shape the auth and profile audit rows
 *               already use (`profile.update`, `auth.*`). No email and no
 *               display name: audit rows must stay free of personal data and
 *               a display name is user-editable, so it is not an identity.
 *  - anything else is refused with the same statuses the gate maps today.
 *
 * Note: `audit_log_insert` is `with check (true)`, so the actor is asserted by
 * the app, not proven by the database (ADR §3, F11).
 */

export const LEGACY_DASHBOARD_ACTOR = "dashboard";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The subset of web/lib/auth.ts `GateResult` this decision needs. */
export type ActorGate =
  | { kind: "off" }
  | { kind: "member"; userId: string }
  | { kind: "unauthenticated" }
  | { kind: "forbidden" }
  | { kind: "unavailable" };

export type WriteActorResult =
  { ok: true; actor: string } | { ok: false; status: 401 | 403 | 503; message: string };

export function resolveWriteActor(gate: ActorGate): WriteActorResult {
  switch (gate.kind) {
    case "off":
      return { ok: true, actor: LEGACY_DASHBOARD_ACTOR };
    case "member":
      // Fail closed: a malformed id must never become an audit actor.
      if (typeof gate.userId !== "string" || !UUID_RE.test(gate.userId)) {
        return { ok: false, status: 503, message: "auth unavailable" };
      }
      return { ok: true, actor: `user:${gate.userId.toLowerCase()}` };
    case "unauthenticated":
      return { ok: false, status: 401, message: "unauthenticated" };
    case "forbidden":
      return { ok: false, status: 403, message: "forbidden" };
    case "unavailable":
    default:
      return { ok: false, status: 503, message: "auth unavailable" };
  }
}
