/**
 * ADR-0011 PR 4a — server-side revocation of ONE dashboard session, with a
 * strict reading of the server's answer (CodeRabbit + Fable F1 on 19cd4a4).
 *
 * The result is `true` only when GoTrue itself confirmed the revocation:
 *  - `POST /logout?scope=local` answered without an error, or
 *  - it answered `session_not_found` / `user_not_found` (the session is
 *    already gone on the server: an earlier request revoked it and only its
 *    answer was lost).
 * Everything else is `false`: no access token to revoke with, `bad_jwt`, a
 * 401/5xx/429, a network error, a thrown error. A caller never records a
 * `false` as a completed sign-out or revocation.
 *
 * The local cookies are cleared separately and always, whatever the server
 * said, so the browser is signed out in every case.
 *
 * Pure (an injected client), so it is unit-tested without a network.
 */

export type RevokeError = { status?: unknown; code?: unknown } | null;

export type RevokeClient = {
  /** The session's access token, or null when there is none. May throw. */
  getAccessToken: () => Promise<string | null>;
  /** `POST /logout?scope=local` with that token as the bearer. May throw. */
  revoke: (accessToken: string) => Promise<{ error: RevokeError }>;
  /** Delete this app's auth cookies. Never contacts the server. May throw. */
  clearLocal: () => Promise<void> | void;
};

const ALREADY_GONE = new Set(["session_not_found", "user_not_found"]);

/**
 * Map an auth-js error to the shape `isConfirmedRevocation` reads. auth-js
 * reports a session that no longer exists locally as an
 * `AuthSessionMissingError` (no `code`); that is the same fact as GoTrue's
 * `session_not_found`, so it is confirmed (Fable fast-follow (a), PR 4b).
 */
export function revokeErrorFrom(error: unknown): RevokeError {
  if (error === null || error === undefined) return null;
  if (typeof error !== "object") return {};
  const e = error as { name?: unknown; status?: unknown; code?: unknown };
  if (e.name === "AuthSessionMissingError") return { status: e.status, code: "session_not_found" };
  return { status: e.status, code: e.code };
}

/** Did the server confirm the session is revoked? Strictly by error code. */
export function isConfirmedRevocation(error: RevokeError): boolean {
  if (error === null) return true;
  return typeof error.code === "string" && ALREADY_GONE.has(error.code);
}

/** Up to `attempts` server calls (each strictly classified), then local cleanup. */
export async function revokeSessionStrict(client: RevokeClient, attempts = 2): Promise<boolean> {
  let confirmed = false;
  let token: string | null = null;
  try {
    token = await client.getAccessToken();
  } catch {
    token = null;
  }
  if (token) {
    for (let i = 0; i < attempts && !confirmed; i += 1) {
      try {
        const { error } = await client.revoke(token);
        confirmed = isConfirmedRevocation(error);
      } catch {
        confirmed = false;
      }
    }
  }
  try {
    await client.clearLocal();
  } catch {
    // The caller still denies the request; a failed cookie write is not a revocation result.
  }
  return confirmed;
}
