/**
 * ADR-0011 PR 5 — the Profile page's pure logic and its one database write.
 *
 * - `validateDisplayName`: the only free-text field a member can edit. Bounded
 *   (80 code points = the `profiles.display_name` check constraint, which uses
 *   `char_length`), normalised, and restricted to printable characters so the
 *   value is safe to render, audit and (later) put in an email.
 * - `buildProfileAuditRow`: the `profile.update` audit row with `{before, after}`
 *   of `display_name` (ADR §3 "Audit"). Deliberately NOT `buildAuthAuditRow`,
 *   whose allowlist strips free text so no email or token can reach an auth
 *   audit row. Display names are not secrets, but this builder takes only the
 *   two validated names, never an arbitrary detail bag.
 * - `readDisplayName` / `updateDisplayName`: run as `ops_hub_app` (unchanged
 *   role). Each transaction sets the transaction-local GUCs, so the PR 2 RLS
 *   policies decide visibility (`profiles`: `user_id = current_dashboard_user_id()`).
 *   The update re-checks membership in the SAME transaction (a member disabled
 *   a moment ago cannot write) and writes the audit row in that same
 *   transaction: if the audit insert fails, the change is rolled back.
 *
 * The user id always comes from the validated session, never from a request.
 */

import type { Pool, PoolClient } from "pg";

export const DISPLAY_NAME_MAX_CHARS = 80;
/** Raw input above this is refused before any normalisation work. */
const RAW_INPUT_CAP = 400;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DisplayNameError = "not_text" | "too_long" | "invalid_chars";

/** Fixed, human-written messages. The input is never echoed. */
export const DISPLAY_NAME_MESSAGES: Record<DisplayNameError, string> = {
  not_text: "Enter your name as plain text.",
  too_long: `Use at most ${DISPLAY_NAME_MAX_CHARS} characters.`,
  invalid_chars:
    "Use letters, numbers, punctuation and single spaces only (no line breaks, no < or >).",
};

/**
 * Normalise (NFC), trim, collapse runs of spaces, then allow only letters,
 * marks, numbers, punctuation, symbols and the ASCII space. That rejects
 * control characters, line breaks, tabs, non-breaking and other exotic spaces,
 * and invisible format characters (zero-width, bidi overrides). `<` and `>` are
 * refused too, as defence in depth for any future HTML or email use. An empty
 * result is allowed: it clears the name.
 */
export function validateDisplayName(
  raw: unknown
): { ok: true; value: string } | { ok: false; reason: DisplayNameError } {
  if (typeof raw !== "string") return { ok: false, reason: "not_text" };
  if (raw.length > RAW_INPUT_CAP) return { ok: false, reason: "too_long" };
  const value = raw.normalize("NFC").trim().replace(/ {2,}/g, " ");
  if (!/^[\p{L}\p{M}\p{N}\p{P}\p{S} ]*$/u.test(value) || /[<>]/.test(value)) {
    return { ok: false, reason: "invalid_chars" };
  }
  // Postgres char_length counts code points, exactly like the spread below.
  if ([...value].length > DISPLAY_NAME_MAX_CHARS) return { ok: false, reason: "too_long" };
  return { ok: true, value };
}

const EMAIL_MAX = 254;

/**
 * Shape-only check of the address typed on /forgot-password. Returns the
 * trimmed, lower-cased address, or null. Nothing here (or after it) may tell
 * the caller whether an account exists. Never echoes the input.
 */
export function parseResetEmail(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > EMAIL_MAX + 64) return null;
  const e = raw.trim().toLowerCase();
  if (e.length < 3 || e.length > EMAIL_MAX || !/^[^\s@]+@[^\s@]+$/.test(e)) return null;
  return e;
}

/** "2026-12-12 14:03 UTC", or a fixed phrase when Supabase gave no usable timestamp. */
export function formatLastSignIn(iso: string | null | undefined): string {
  if (!iso) return "Not available";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Not available";
  return d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export type ProfileAuditRow = {
  projectId: string;
  actor: string;
  action: "profile.update";
  resourceId: string;
  payload: { before: string; after: string };
};

function clip(s: string): string {
  return [...s].slice(0, DISPLAY_NAME_MAX_CHARS).join("");
}

export function buildProfileAuditRow(input: {
  projectId: string;
  userId: string;
  before: string;
  after: string;
}): ProfileAuditRow {
  if (!UUID_RE.test(input.userId)) throw new Error("buildProfileAuditRow: userId must be a uuid");
  const userId = input.userId.toLowerCase();
  return {
    projectId: input.projectId,
    actor: `user:${userId}`,
    action: "profile.update",
    resourceId: userId,
    payload: { before: clip(input.before), after: clip(input.after) },
  };
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

export type ProfileScope = { projectId: string; userId: string };

export class ProfileNotMemberError extends Error {
  constructor() {
    super("not an active member of this dashboard");
    this.name = "ProfileNotMemberError";
  }
}

function assertScope(scope: ProfileScope): void {
  if (!UUID_RE.test(scope.projectId) || !UUID_RE.test(scope.userId)) {
    throw new Error("profile scope must be uuids");
  }
}

async function setGucs(client: PoolClient, scope: ProfileScope): Promise<void> {
  await client.query("SELECT set_config('app.current_project', $1, true)", [scope.projectId]);
  await client.query("SELECT set_config('app.current_dashboard_user', $1, true)", [scope.userId]);
}

async function endTransaction(client: PoolClient, sql: "COMMIT" | "ROLLBACK"): Promise<void> {
  await client.query(sql);
  client.release();
}

async function failTransaction(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
    client.release();
  } catch (rollbackErr) {
    // A connection that cannot roll back is broken: destroy it, do not pool it.
    client.release(rollbackErr instanceof Error ? rollbackErr : true);
  }
}

/** The member's display name ("" when no profile row exists yet). */
export async function readDisplayName(pool: Pool, scope: ProfileScope): Promise<string> {
  assertScope(scope);
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setGucs(client, scope);
    const r = await client.query<{ display_name: string }>(
      "SELECT display_name FROM profiles WHERE user_id = $1",
      [scope.userId]
    );
    await endTransaction(client, "COMMIT");
    return r.rows[0]?.display_name ?? "";
  } catch (err) {
    await failTransaction(client);
    throw err;
  }
}

/**
 * Set the member's display name. One transaction: GUCs, membership re-check
 * (the policy enforces project + `disabled_at is null`), lock and read the old
 * value, write, audit. Returns `changed: false` (and writes nothing, audits
 * nothing) when the name is already that value.
 */
export async function updateDisplayName(
  pool: Pool,
  scope: ProfileScope,
  newName: string
): Promise<{ changed: boolean; before: string; after: string }> {
  assertScope(scope);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await setGucs(client, scope);

    const member = await client.query(
      `SELECT 1 FROM dashboard_members
        WHERE user_id = $1 AND project_id = $2 AND disabled_at IS NULL`,
      [scope.userId, scope.projectId]
    );
    if (member.rowCount !== 1) {
      await endTransaction(client, "ROLLBACK");
      throw new ProfileNotMemberError();
    }

    const current = await client.query<{ display_name: string }>(
      "SELECT display_name FROM profiles WHERE user_id = $1 FOR UPDATE",
      [scope.userId]
    );
    const exists = current.rowCount === 1;
    const before = exists ? current.rows[0].display_name : "";
    if (exists && before === newName) {
      await endTransaction(client, "ROLLBACK");
      return { changed: false, before, after: newName };
    }

    if (exists) {
      await client.query("UPDATE profiles SET display_name = $2 WHERE user_id = $1", [
        scope.userId,
        newName,
      ]);
    } else {
      // The sign-in path normally creates the row; this covers a member who
      // somehow has none. The member check above already passed (F11).
      await client.query(
        `INSERT INTO profiles (user_id, display_name) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name`,
        [scope.userId, newName]
      );
    }

    const row = buildProfileAuditRow({
      projectId: scope.projectId,
      userId: scope.userId,
      before,
      after: newName,
    });
    // Same transaction, errors NOT swallowed: no audit row, no change.
    await client.query(
      `INSERT INTO audit_log (project_id, tenant_id, actor, action, resource_type, resource_id, payload)
       VALUES ($1, NULL, $2, $3, 'dashboard_profile', $4, $5)`,
      [row.projectId, row.actor, row.action, row.resourceId, JSON.stringify(row.payload)]
    );
    await endTransaction(client, "COMMIT");
    return { changed: true, before, after: newName };
  } catch (err) {
    if (err instanceof ProfileNotMemberError) throw err; // already rolled back and released
    await failTransaction(client);
    throw err;
  }
}
