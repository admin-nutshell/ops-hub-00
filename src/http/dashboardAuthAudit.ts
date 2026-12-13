/**
 * ADR-0011 PR 4a — audit rows for dashboard auth events (ADR §3 "Audit").
 *
 * One `audit_log` row per event: the pinned `project_id`, `tenant_id` NULL,
 * actor `user:<uuid>` (or `anonymous` for failed/throttled attempts, written
 * once per throttle window, not per request).
 *
 * "Never log" (ADR §3): passwords, tokens, cookies, `token_hash`, reset
 * links, the `Authorization` header, raw form bodies, the email typed into a
 * failed sign-in, and any key. `buildAuthAuditRow` keeps ONLY an allowlist of
 * detail fields, so a caller cannot leak one of those by mistake.
 *
 * Note (F11): `audit_log_insert` is `with check (true)`, so the actor is
 * asserted by the app, not proven by the database.
 */

import type { Pool, PoolClient } from "pg";

export const AUTH_AUDIT_ACTIONS = [
  "auth.sign_in",
  "auth.sign_in_failed",
  "auth.sign_in_denied",
  "auth.sign_in_throttled",
  "auth.sign_out",
  "auth.sign_out_failed",
  "auth.session_expired_revoked",
  // The server did not confirm a revocation (the cookies were still cleared).
  "auth.session_revoke_failed",
  // PR 4b: email links and set-password.
  "auth.email_link_verified",
  "auth.email_link_failed",
  "auth.set_password_refused",
  "auth.invite_password_set",
  "auth.password_reset_completed",
  // PR 5: profile page and /forgot-password.
  "auth.password_change",
  "auth.password_change_refused",
  "auth.password_reset_requested",
] as const;

export type AuthAuditAction = (typeof AUTH_AUDIT_ACTIONS)[number];

/** The only detail keys that may reach `payload`. Values must be short plain strings/numbers/booleans. */
const ALLOWED_DETAIL_KEYS = ["reason", "mode", "scope", "path_kind"] as const;
type DetailKey = (typeof ALLOWED_DETAIL_KEYS)[number];
export type AuthAuditDetail = Partial<Record<DetailKey, string | number | boolean>>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AuthAuditRow = {
  projectId: string;
  actor: string;
  action: AuthAuditAction;
  resourceId: string | null;
  payload: Record<string, string | number | boolean>;
};

export function buildAuthAuditRow(input: {
  projectId: string;
  action: AuthAuditAction;
  userId?: string | null;
  detail?: Record<string, unknown>;
}): AuthAuditRow {
  const userId = input.userId && UUID_RE.test(input.userId) ? input.userId.toLowerCase() : null;
  const payload: Record<string, string | number | boolean> = {};
  for (const key of ALLOWED_DETAIL_KEYS) {
    const v = input.detail?.[key];
    if (typeof v === "number" || typeof v === "boolean") payload[key] = v;
    // Short identifier-like strings only: no spaces, no '@', no '=', so an
    // email, a token or a URL with a query cannot slip through a known key.
    else if (typeof v === "string" && /^[a-z0-9_.:-]{1,64}$/i.test(v)) payload[key] = v;
  }
  return {
    projectId: input.projectId,
    actor: userId ? `user:${userId}` : "anonymous",
    action: input.action,
    resourceId: userId,
    payload,
  };
}

/**
 * Insert one auth audit row. Errors are swallowed and logged without the row
 * contents: an audit failure must not turn a sign-out into an error page, and
 * must not echo anything sensitive into the server log.
 */
export async function writeAuthAudit(db: Pool | PoolClient, row: AuthAuditRow): Promise<boolean> {
  try {
    await db.query(
      `INSERT INTO audit_log (project_id, tenant_id, actor, action, resource_type, resource_id, payload)
       VALUES ($1, NULL, $2, $3, 'dashboard_auth', $4, $5)`,
      [row.projectId, row.actor, row.action, row.resourceId, JSON.stringify(row.payload)]
    );
    return true;
  } catch {
    console.error(`[dashboard-auth] audit insert failed for action ${row.action}`);
    return false;
  }
}
