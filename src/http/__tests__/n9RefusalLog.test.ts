import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatN9RefusalLine, N9_LOG_STAGES } from "../dashboardEmailLink";
import { AuthThrottle, DEFAULT_LIMITS } from "../authThrottle";

const WEB = join(__dirname, "..", "..", "..", "web");
const read = (p: string) => readFileSync(join(WEB, p), "utf8").replace(/\r\n/g, "\n");

const base = {
  reason: "no_marker",
  stage: "ok",
  status: "-",
  code: "-",
  sessionParts: 2,
  markerPresent: false,
};

describe("formatN9RefusalLine", () => {
  it("renders the exact fixed shape", () => {
    expect(formatN9RefusalLine(base)).toBe(
      "[dashboard-auth] N9 gate refused: reason no_marker stage ok status - code - session_parts 2 marker absent"
    );
    expect(
      formatN9RefusalLine({
        ...base,
        reason: "no_session",
        stage: "user_check_refused",
        status: "401",
        code: "bad_jwt",
        markerPresent: true,
      })
    ).toBe(
      "[dashboard-auth] N9 gate refused: reason no_session stage user_check_refused status 401 code bad_jwt session_parts 2 marker present"
    );
  });

  it("accepts every known stage word", () => {
    for (const stage of N9_LOG_STAGES) {
      expect(formatN9RefusalLine({ ...base, stage })).toContain(` stage ${stage} `);
    }
  });

  it("never emits free text, tokens, cookie values, emails or ids, whatever it is handed", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig";
    const uid = "123e4567-e89b-12d3-a456-426614174000";
    const line = formatN9RefusalLine({
      reason: `${uid} a@b.c`,
      stage: jwt,
      status: "401 a@b.c",
      code: "Bad Code a@b.c",
      sessionParts: Number.NaN,
      markerPresent: true,
    });
    expect(line).toBe(
      "[dashboard-auth] N9 gate refused: reason other stage other status - code - session_parts - marker present"
    );
    expect(line).not.toMatch(/@|eyJ|123e4567/);
    expect(line.split("\n")).toHaveLength(1);
  });

  it("rejects newline injection in every field", () => {
    const line = formatN9RefusalLine({
      reason: "stale\nforged line",
      stage: "ok\nx",
      status: "5\n0",
      code: "a\nb",
      sessionParts: 1,
      markerPresent: false,
    });
    expect(line).not.toContain("\n");
  });
});

describe("N9 refusal log rate limiting (same call web/lib/auth.ts makes)", () => {
  it("logs once per reason per window, independently per reason, and again after the window", () => {
    let now = 1_000_000;
    const t = new AuthThrottle(DEFAULT_LIMITS, () => now);
    expect(t.shouldAudit("n9_refused", "no_marker")).toBe(true);
    expect(t.shouldAudit("n9_refused", "no_marker")).toBe(false);
    expect(t.shouldAudit("n9_refused", "stale")).toBe(true);
    expect(t.shouldAudit("n9_refused", "stale")).toBe(false);
    now += 24 * 60 * 60 * 1000;
    expect(t.shouldAudit("n9_refused", "no_marker")).toBe(true);
  });

  it("keys on reason|stage so anonymous no-cookie traffic cannot mask informative stages (R1)", () => {
    const t = new AuthThrottle(DEFAULT_LIMITS, () => 1_000_000);
    expect(t.shouldAudit("n9_refused", "no_session|no_stored_session")).toBe(true);
    // Flood of anonymous traffic: same key, suppressed.
    expect(t.shouldAudit("n9_refused", "no_session|no_stored_session")).toBe(false);
    // The informative stage for the same reason still logs.
    expect(t.shouldAudit("n9_refused", "no_session|user_check_refused")).toBe(true);
    expect(t.shouldAudit("n9_refused", "no_session|claims_unreadable")).toBe(true);
    expect(t.shouldAudit("n9_refused", "no_session|thrown")).toBe(true);
  });
});

describe("wiring (source checks; web/ is not importable under root vitest)", () => {
  const auth = read("lib/auth.ts");
  const core = read("lib/authCore.ts");
  const gateBody = auth.slice(auth.indexOf("export async function setPasswordGate"));

  it("logs only inside the refusal branch, behind the throttle, via the formatter", () => {
    expect(gateBody.match(/console\.error\(/g)).toHaveLength(1);
    expect(gateBody).toMatch(
      /if \(authThrottle\(\)\.shouldAudit\("n9_refused", reason \+ "\|" \+ stage\)\) \{\n\s+console\.error\(\n\s+formatN9RefusalLine\(/
    );
    expect(gateBody.indexOf("formatN9RefusalLine(")).toBeGreaterThan(
      gateBody.indexOf("if (!gate.ok || !v) {")
    );
  });

  it("pins the refusal condition and the call-site arguments (R2)", () => {
    expect(gateBody).toContain("if (!gate.ok || !v) {");
    expect(gateBody).toContain('const stage = read.ok ? "ok" : read.stage;');
    // code/status come only from the read result, never from the marker or a cookie.
    expect(gateBody).toContain('status: read.ok ? "-" : read.status,');
    expect(gateBody).toContain('code: read.ok ? "-" : read.code,');
    expect(gateBody).toContain("markerPresent: !!marker,");
    expect(gateBody).not.toMatch(/(?:code|status|reason|stage):\s*marker/);
    const core2 = core.slice(core.indexOf("export async function readValidatedClaimsDetailed"));
    expect(core2).toContain("claims.sub !== data.user.id");
  });

  it("the gate decision is unchanged: same refusal and success returns", () => {
    expect(gateBody).toContain("return { ok: false, reason, userId: v?.userId ?? null };");
    expect(gateBody).toContain(
      "return { ok: true, type: gate.type, userId: v.userId, sessionId: gate.sessionId };"
    );
  });

  it("the detailed claims read only surfaces shape-checked status/code, never a message", () => {
    const body = core.slice(core.indexOf("export async function readValidatedClaimsDetailed"));
    expect(body).toContain("...signInErrorLogFields(error)");
    expect(body).toContain("...signInErrorLogFields(err)");
    expect(body).not.toMatch(/\.message/);
  });
});
