/**
 * ADR-0011 PR 3 — pure checks for the dashboard's Supabase Auth configuration.
 *
 * Two jobs, both fail-closed:
 *
 * 1. `validateSupabaseUrl` / `classifySupabaseKey` — used by the provisioning
 *    workflow BEFORE it writes anything to Coolify. The dashboard must only ever
 *    receive the project URL and the PUBLIC (publishable / legacy anon) key.
 *    A `sb_secret_…` key or a `service_role` JWT is rejected, so a wrong paste
 *    can never put a privileged key into the dashboard env (CLAUDE.md
 *    non-negotiable #3; ADR-0011 §4 "Not needed: the service_role/secret key").
 *
 * 2. `evaluateAuthSettings` — used by the scheduled settings check. It reads
 *    the public `GET <SUPABASE_URL>/auth/v1/settings` response and asserts the
 *    ADR-0011 §3 Supabase-side controls that this endpoint can show
 *    (§4 "scheduled pass/fail check"): sign-up disabled, email the only
 *    provider, anonymous sign-ins off — plus "Confirm email" on
 *    (`mailer_autoconfirm === false`, §3 "Email verification"), which this
 *    endpoint also exposes.
 *
 * Response shape: field names were confirmed against the `supabase/auth`
 * (GoTrue) source, `internal/api/settings.go` on master (2026-12-07):
 *   { external: { anonymous_users, email, phone, apple, …, zoom },
 *     disable_signup, mailer_autoconfirm, phone_autoconfirm, sms_provider,
 *     saml_enabled, saml_private_key_next_configured, passkeys_enabled }
 * `passkeys_enabled` is checked only when present (newer field); any other
 * unrecognised top-level `*_enabled` flag that is not exactly false fails.
 * The hosted version can differ. Every check is fail-closed (a missing or
 * non-boolean field FAILS), so a shape mismatch shows up as a failure, never
 * as a false pass.
 *
 * Nothing here logs or returns a key value: results carry only kinds,
 * lengths and field names.
 */

/** `https://<20-char project ref>.supabase.co`, nothing else (no path, no trailing slash). */
const SUPABASE_URL_RE = /^https:\/\/([a-z0-9]{20})\.supabase\.co$/;

export type UrlCheck = { ok: true; projectRef: string } | { ok: false; reason: string };

export function validateSupabaseUrl(raw: string | undefined): UrlCheck {
  if (!raw) return { ok: false, reason: "SUPABASE_URL is empty" };
  const m = SUPABASE_URL_RE.exec(raw);
  if (!m) {
    return {
      ok: false,
      reason:
        "SUPABASE_URL must look exactly like https://<20-character project ref>.supabase.co (no path, no trailing slash)",
    };
  }
  return { ok: true, projectRef: m[1] };
}

export type KeyKind = "publishable" | "legacy-anon";
export type KeyCheck = { ok: true; kind: KeyKind } | { ok: false; reason: string };

const PUBLISHABLE_RE = /^sb_publishable_[A-Za-z0-9_-]{10,}$/;
const JWT_RE = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/;

function decodeJwtPayload(segment: string): unknown {
  try {
    const json = Buffer.from(segment, "base64url").toString("utf8");
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/**
 * Accept ONLY a public key: `sb_publishable_…`, or a legacy JWT whose payload
 * says `role: "anon"` AND carries a `ref` claim equal to the project ref of
 * the URL (a legacy anon key without `ref` is rejected). Everything else is rejected — in particular
 * `sb_secret_…` and any `service_role` JWT.
 */
export function classifySupabaseKey(
  raw: string | undefined,
  expectedProjectRef?: string
): KeyCheck {
  if (!raw) return { ok: false, reason: "key is empty" };
  if (raw.startsWith("sb_secret_")) {
    return {
      ok: false,
      reason: "this is a SECRET key (sb_secret_...). Use the publishable key instead",
    };
  }
  if (PUBLISHABLE_RE.test(raw)) return { ok: true, kind: "publishable" };

  const m = JWT_RE.exec(raw);
  if (!m) {
    return {
      ok: false,
      reason: "key is neither a publishable key (sb_publishable_...) nor a legacy anon JWT",
    };
  }
  const payload = decodeJwtPayload(m[1]);
  if (!payload || typeof payload !== "object") {
    return { ok: false, reason: "legacy JWT payload could not be decoded" };
  }
  const { role, ref } = payload as { role?: unknown; ref?: unknown };
  if (role !== "anon") {
    return {
      ok: false,
      reason:
        role === "service_role"
          ? "this is a SERVICE_ROLE key. Use the publishable (or legacy anon) key instead"
          : "legacy JWT is not an anon key",
    };
  }
  if (typeof ref !== "string" || !expectedProjectRef || ref !== expectedProjectRef) {
    return {
      ok: false,
      reason:
        typeof ref !== "string"
          ? "legacy anon JWT has no project ref claim"
          : "legacy anon JWT does not belong to this Supabase project",
    };
  }
  return { ok: true, kind: "legacy-anon" };
}

export type SettingsCheck = { ok: boolean; failures: string[] };

/** `external` keys that MUST be exactly these values; every other key in `external` must be `false`. */
const EXTERNAL_REQUIRED: Readonly<Record<string, boolean>> = {
  email: true,
  anonymous_users: false,
};

/** Top-level booleans that MUST be present with exactly these values. */
const TOP_LEVEL_REQUIRED: Readonly<Record<string, boolean>> = {
  disable_signup: true, // §3: sign-up off (C3)
  mailer_autoconfirm: false, // §3: "Confirm email" on
  saml_enabled: false, // §3: every non-email provider off
};

/**
 * Top-level booleans that MUST have this value WHEN PRESENT. `passkeys_enabled`
 * is newer than some hosted Auth versions, so absence is not a failure; if it
 * is present it must be false (passkeys are not in v1).
 */
const TOP_LEVEL_IF_PRESENT: Readonly<Record<string, boolean>> = {
  passkeys_enabled: false,
};

/**
 * Evaluate a parsed `/auth/v1/settings` response. Fail-closed: anything
 * missing, non-boolean or unexpected is a failure.
 */
export function evaluateAuthSettings(body: unknown): SettingsCheck {
  const failures: string[] = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, failures: ["response is not a JSON object"] };
  }
  const settings = body as Record<string, unknown>;

  for (const [field, want] of Object.entries(TOP_LEVEL_REQUIRED)) {
    const got = settings[field];
    if (typeof got !== "boolean") {
      failures.push(`${field}: missing or not a boolean (expected ${want})`);
    } else if (got !== want) {
      failures.push(`${field}: is ${got}, expected ${want}`);
    }
  }

  for (const [field, want] of Object.entries(TOP_LEVEL_IF_PRESENT)) {
    if (!Object.hasOwn(settings, field)) continue;
    const got = settings[field];
    if (typeof got !== "boolean") {
      failures.push(`${field}: not a boolean (expected ${want} when present)`);
    } else if (got !== want) {
      failures.push(`${field}: is ${got}, expected ${want}`);
    }
  }

  // Any OTHER top-level `*_enabled` flag that is not exactly `false` is a
  // sign-in feature we have not reviewed (e.g. one added upstream later): fail.
  for (const [field, got] of Object.entries(settings)) {
    if (!field.endsWith("_enabled")) continue;
    if (Object.hasOwn(TOP_LEVEL_REQUIRED, field) || Object.hasOwn(TOP_LEVEL_IF_PRESENT, field)) {
      continue;
    }
    if (got !== false) {
      failures.push(`${field}: unrecognised feature flag is not false`);
    }
  }

  const external = settings.external;
  if (!external || typeof external !== "object" || Array.isArray(external)) {
    failures.push("external: missing or not an object");
    return { ok: false, failures };
  }
  const ext = external as Record<string, unknown>;

  for (const [field, want] of Object.entries(EXTERNAL_REQUIRED)) {
    const got = ext[field];
    if (typeof got !== "boolean") {
      failures.push(`external.${field}: missing or not a boolean (expected ${want})`);
    } else if (got !== want) {
      failures.push(`external.${field}: is ${got}, expected ${want}`);
    }
  }

  // Every other provider (phone, google, github, …, and any provider added
  // upstream later) must be off.
  for (const [field, got] of Object.entries(ext)) {
    if (Object.hasOwn(EXTERNAL_REQUIRED, field)) continue;
    if (typeof got !== "boolean") {
      failures.push(`external.${field}: not a boolean (expected false)`);
    } else if (got) {
      failures.push(`external.${field}: provider is ON, expected off (only email is allowed)`);
    }
  }

  return { ok: failures.length === 0, failures };
}
