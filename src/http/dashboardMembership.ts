/**
 * ADR-0011 PR 4a — the membership gate's database half.
 *
 * Authenticated is not authorized (ADR §1): access needs an active
 * `dashboard_members` row for THIS environment's project. The project id is
 * the no-fallback one (`POLLING_PROJECT_ID`, `resolveWriteScope` semantics),
 * never `web/lib/project.ts`'s placeholder (C5).
 *
 * Runs as `ops_hub_app` (unchanged role; the user's JWT never reaches
 * Postgres). Inside ONE transaction it sets the transaction-local GUCs
 * `app.current_project` and `app.current_dashboard_user`, so the PR 2 RLS
 * policies decide visibility:
 *   dashboard_members_select: user_id = current_dashboard_user_id()
 *                             and project_id = current_project_id()
 *                             and disabled_at is null
 * The WHERE clause repeats those conditions; the policy is the real gate.
 *
 * Only after the check passes is the profile row created lazily (F11):
 * `insert … on conflict do nothing`. Roles never live in `profiles`.
 */

import type { Pool } from "pg";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type MembershipResult = { member: true; role: string } | { member: false };

export async function checkMembershipAndEnsureProfile(
  pool: Pool,
  scope: { projectId: string; userId: string }
): Promise<MembershipResult> {
  // Fail closed on anything that is not a uuid: never let a malformed value
  // reach set_config (where '' would mean "unset" and deny anyway, but be explicit).
  if (!UUID_RE.test(scope.projectId) || !UUID_RE.test(scope.userId)) return { member: false };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.current_project', $1, true)", [scope.projectId]);
    await client.query("SELECT set_config('app.current_dashboard_user', $1, true)", [scope.userId]);
    const r = await client.query<{ role: string }>(
      `SELECT role FROM dashboard_members
        WHERE user_id = $1 AND project_id = $2 AND disabled_at IS NULL`,
      [scope.userId, scope.projectId]
    );
    if (r.rowCount !== 1) {
      await client.query("ROLLBACK");
      return { member: false };
    }
    await client.query(
      "INSERT INTO profiles (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING",
      [scope.userId]
    );
    await client.query("COMMIT");
    return { member: true, role: r.rows[0].role };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
