import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifySupabaseKey,
  evaluateAuthSettings,
  validateSupabaseUrl,
} from "../supabaseAuthConfig";
import { runCli } from "../supabaseAuthConfigCli";

// Obviously fake test values, assembled at runtime so no secret scanner sees a
// key-shaped literal in the source.
const REF = "abcdefghijklmnopqrst"; // 20 chars
const URL_OK = `https://${REF}.supabase.co`;
const PUBLISHABLE = "sb_" + "publishable_" + "TESTONLY0123456789abcdef";
const SECRET = "sb_" + "secret_" + "TESTONLY0123456789abcdef";

function fakeJwt(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc(payload)}.${"x".repeat(16)}`;
}

/** A settings body that satisfies ADR-0011 §3 (shape per supabase/auth settings.go). */
function goodSettings(): Record<string, unknown> {
  return {
    external: {
      anonymous_users: false,
      apple: false,
      azure: false,
      github: false,
      google: false,
      email: true,
      phone: false,
      zoom: false,
    },
    disable_signup: true,
    mailer_autoconfirm: false,
    phone_autoconfirm: false,
    sms_provider: "",
    saml_enabled: false,
    saml_private_key_next_configured: false,
    passkeys_enabled: false,
  };
}

describe("validateSupabaseUrl", () => {
  it("accepts exactly https://<20-char ref>.supabase.co and returns the ref", () => {
    expect(validateSupabaseUrl(URL_OK)).toEqual({ ok: true, projectRef: REF });
  });

  it.each([
    undefined,
    "",
    `http://${REF}.supabase.co`,
    `${URL_OK}/`,
    `${URL_OK}/auth/v1`,
    `https://${REF}.supabase.co.evil.example`,
    `https://short.supabase.co`,
    `https://${REF.toUpperCase()}.supabase.co`,
    `https://evil.example/?x=${REF}.supabase.co`,
  ])("rejects %s", (raw) => {
    expect(validateSupabaseUrl(raw).ok).toBe(false);
  });
});

describe("classifySupabaseKey", () => {
  it("accepts a publishable key", () => {
    expect(classifySupabaseKey(PUBLISHABLE)).toEqual({ ok: true, kind: "publishable" });
  });

  it("accepts a legacy anon JWT for the same project", () => {
    expect(classifySupabaseKey(fakeJwt({ role: "anon", ref: REF }), REF)).toEqual({
      ok: true,
      kind: "legacy-anon",
    });
  });

  it("rejects a secret key", () => {
    const r = classifySupabaseKey(SECRET);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/SECRET key/);
  });

  it("rejects a service_role JWT", () => {
    const r = classifySupabaseKey(fakeJwt({ role: "service_role", ref: REF }), REF);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/SERVICE_ROLE/);
  });

  it("rejects an anon JWT for a different project", () => {
    expect(classifySupabaseKey(fakeJwt({ role: "anon", ref: "t".repeat(20) }), REF).ok).toBe(false);
  });

  it.each([
    undefined,
    "",
    "anything-else",
    "sb_publishable_",
    "a.b",
    "abc.%%%.def",
    fakeJwt({ role: "authenticated" }),
  ])("rejects %s", (raw) => {
    expect(classifySupabaseKey(raw, REF).ok).toBe(false);
  });

  it("rejects a legacy anon JWT that has no ref claim", () => {
    const r = classifySupabaseKey(fakeJwt({ role: "anon" }), REF);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/no project ref claim/);
  });

  it("rejects a legacy anon JWT when no expected project ref is given", () => {
    expect(classifySupabaseKey(fakeJwt({ role: "anon", ref: REF })).ok).toBe(false);
  });

  it.each([
    ["a trailing newline", `${PUBLISHABLE}\n`],
    ["a leading space", ` ${PUBLISHABLE}`],
    ["an upper-case prefix", PUBLISHABLE.replace("sb_publishable_", "SB_PUBLISHABLE_")],
    ["an upper-case secret prefix", SECRET.replace("sb_secret_", "SB_SECRET_")],
  ])("rejects a key with %s", (_label, raw) => {
    expect(classifySupabaseKey(raw, REF).ok).toBe(false);
  });

  it("never puts the key value into the rejection reason", () => {
    for (const raw of [SECRET, fakeJwt({ role: "service_role" }), "anything-else"]) {
      const r = classifySupabaseKey(raw);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).not.toContain(raw);
    }
  });
});

describe("evaluateAuthSettings", () => {
  it("passes the ADR-0011 §3 configuration", () => {
    expect(evaluateAuthSettings(goodSettings())).toEqual({ ok: true, failures: [] });
  });

  it.each<[string, (s: Record<string, unknown>) => void, RegExp]>([
    ["sign-up enabled", (s) => (s.disable_signup = false), /disable_signup/],
    [
      "anonymous sign-ins on",
      (s) => ((s.external as Record<string, unknown>).anonymous_users = true),
      /anonymous_users/,
    ],
    [
      "email provider off",
      (s) => ((s.external as Record<string, unknown>).email = false),
      /external\.email/,
    ],
    [
      "google on",
      (s) => ((s.external as Record<string, unknown>).google = true),
      /external\.google/,
    ],
    ["phone on", (s) => ((s.external as Record<string, unknown>).phone = true), /external\.phone/],
    [
      "a provider added upstream later is on",
      (s) => ((s.external as Record<string, unknown>).brand_new_idp = true),
      /brand_new_idp/,
    ],
    ["SAML on", (s) => (s.saml_enabled = true), /saml_enabled/],
    ["passkeys on", (s) => (s.passkeys_enabled = true), /passkeys_enabled/],
    ["confirm email off (autoconfirm)", (s) => (s.mailer_autoconfirm = true), /mailer_autoconfirm/],
    ["disable_signup missing", (s) => delete s.disable_signup, /disable_signup: missing/],
    ["disable_signup a string", (s) => (s.disable_signup = "true"), /disable_signup: missing/],
    [
      "anonymous_users missing",
      (s) => delete (s.external as Record<string, unknown>).anonymous_users,
      /anonymous_users: missing/,
    ],
    ["external missing", (s) => delete s.external, /external: missing/],
  ])("fails when %s", (_label, mutate, pattern) => {
    const s = goodSettings();
    mutate(s);
    const r = evaluateAuthSettings(s);
    expect(r.ok).toBe(false);
    expect(r.failures.join("\n")).toMatch(pattern);
  });

  it("passes when passkeys_enabled is absent (older hosted Auth)", () => {
    const s = goodSettings();
    delete s.passkeys_enabled;
    expect(evaluateAuthSettings(s)).toEqual({ ok: true, failures: [] });
  });

  it("fails when passkeys_enabled is present but not a boolean", () => {
    const s = goodSettings();
    s.passkeys_enabled = "false";
    expect(evaluateAuthSettings(s).failures.join("\n")).toMatch(/passkeys_enabled: not a boolean/);
  });

  it.each([true, "true", 1, null])(
    "fails when an unrecognised top-level *_enabled flag is %s (not exactly false)",
    (value) => {
      const s = goodSettings();
      s.web3_enabled = value;
      const r = evaluateAuthSettings(s);
      expect(r.ok).toBe(false);
      expect(r.failures.join("\n")).toMatch(/web3_enabled: unrecognised feature flag is not false/);
    }
  );

  it("ignores an unrecognised top-level *_enabled flag that is false", () => {
    const s = goodSettings();
    s.web3_enabled = false;
    expect(evaluateAuthSettings(s).ok).toBe(true);
  });

  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
    "fails when a provider named %s is on (no prototype-chain bypass)",
    (name) => {
      // Built via JSON.parse, as the real response is, so `__proto__` becomes
      // an own key exactly as it would from the network.
      const s = JSON.parse(
        JSON.stringify(goodSettings()).replace('"email":true', `"email":true,"${name}":true`)
      ) as Record<string, unknown>;
      expect(Object.hasOwn(s.external as object, name)).toBe(true);
      const r = evaluateAuthSettings(s);
      expect(r.ok).toBe(false);
      expect(r.failures.join("\n")).toContain(`external.${name}`);
    }
  );

  it.each([null, undefined, "x", 1, []])("fails closed on a non-object body (%s)", (body) => {
    expect(evaluateAuthSettings(body).ok).toBe(false);
  });
});

describe("runCli", () => {
  function run(argv: string[], env: NodeJS.ProcessEnv = {}) {
    const lines: string[] = [];
    const code = runCli(argv, env, (l) => lines.push(l));
    return { code, out: lines.join("\n") };
  }

  it("check-key passes a publishable key and prints no value", () => {
    const r = run(["check-key"], { CHECK_SUPABASE_URL: URL_OK, CHECK_SUPABASE_KEY: PUBLISHABLE });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain(PUBLISHABLE);
    expect(r.out).not.toContain(REF);
  });

  it("check-key fails a secret key and prints no value", () => {
    const r = run(["check-key"], { CHECK_SUPABASE_URL: URL_OK, CHECK_SUPABASE_KEY: SECRET });
    expect(r.code).toBe(1);
    expect(r.out).not.toContain(SECRET);
  });

  it("check-key fails a malformed URL without echoing it", () => {
    const bad = "https://evil.example";
    const r = run(["check-key"], { CHECK_SUPABASE_URL: bad, CHECK_SUPABASE_KEY: PUBLISHABLE });
    expect(r.code).toBe(1);
    expect(r.out).not.toContain(bad);
  });

  it("check-settings passes a good file and fails a bad one or non-JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "adr0011-"));
    const good = join(dir, "good.json");
    const bad = join(dir, "bad.json");
    const junk = join(dir, "junk.json");
    writeFileSync(good, JSON.stringify(goodSettings()));
    writeFileSync(bad, JSON.stringify({ ...goodSettings(), disable_signup: false }));
    writeFileSync(junk, "<html>not json</html>");
    expect(run(["check-settings", good]).code).toBe(0);
    expect(run(["check-settings", bad]).code).toBe(1);
    expect(run(["check-settings", junk]).code).toBe(1);
    expect(run(["check-settings"]).code).toBe(2);
    expect(run(["nope"]).code).toBe(2);
  });
});
