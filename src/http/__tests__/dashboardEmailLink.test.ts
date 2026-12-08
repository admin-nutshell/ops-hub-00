import { describe, expect, it } from "vitest";
import {
  SET_PASSWORD_WINDOW_SECONDS,
  buildSetPasswordMarker,
  checkSetPasswordGate,
  classifyPasswordUpdateError,
  decideEmailLinkOutcome,
  markerCookieNameFor,
  parseEmailLinkInput,
  parseSetPasswordMarker,
  validateNewPassword,
} from "../dashboardEmailLink";

const SID = "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b";
const OTHER_SID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const NOW = 2_000_000_000;
const HASH = "a".repeat(56);

function claims(amr: unknown, sessionId: unknown = SID) {
  return { sub: "u", session_id: sessionId, amr };
}
const otpNow = [{ method: "otp", timestamp: NOW - 60 }];

describe("parseEmailLinkInput", () => {
  it("accepts invite and recovery links with a token-hash-shaped value", () => {
    expect(parseEmailLinkInput(HASH, "invite")).toEqual({
      ok: true,
      value: { tokenHash: HASH, type: "invite" },
    });
    expect(parseEmailLinkInput("pkce_" + HASH, "recovery").ok).toBe(true);
  });
  it.each([
    ["signup type", HASH, "signup"],
    ["magiclink type", HASH, "magiclink"],
    ["email_change type", HASH, "email_change"],
    ["missing type", HASH, undefined],
    ["array type", HASH, ["invite"]],
    ["too short", "abc", "invite"],
    ["url characters", "a".repeat(20) + "/../x", "invite"],
    ["query injection", "a".repeat(20) + "&type=signup", "invite"],
    ["too long", "a".repeat(257), "invite"],
    ["missing hash", undefined, "invite"],
  ])("refuses %s", (_l, hash, type) => {
    expect(parseEmailLinkInput(hash, type)).toEqual({ ok: false });
  });
});

describe("marker cookie", () => {
  it("is a __Host- cookie of its own, not an auth-cookie chunk", () => {
    expect(markerCookieNameFor("__Host-ops-dash-staging-auth")).toBe(
      "__Host-ops-dash-staging-setpw"
    );
  });
  it("round-trips type and session id; refuses anything else", () => {
    const m = buildSetPasswordMarker("recovery", SID.toUpperCase());
    expect(m).toBe(`recovery.${SID}`);
    expect(parseSetPasswordMarker(m)).toEqual({ type: "recovery", sessionId: SID });
    expect(buildSetPasswordMarker("invite", "not-a-uuid")).toBeNull();
    for (const bad of [null, "", "signup." + SID, "invite." + SID + "x", "invite:" + SID]) {
      expect(parseSetPasswordMarker(bad)).toBeNull();
    }
  });
});

describe("checkSetPasswordGate (N9)", () => {
  const marker = `invite.${SID}`;

  it("passes a fresh otp-only session whose marker names it", () => {
    expect(checkSetPasswordGate({ claims: claims(otpNow), marker, nowSeconds: NOW })).toEqual({
      ok: true,
      type: "invite",
      sessionId: SID,
    });
  });

  it.each([
    ["no session", null, marker, "no_session"],
    ["no session id", claims(otpNow, null), marker, "no_session"],
    ["no marker", claims(otpNow), null, "no_marker"],
    ["malformed marker", claims(otpNow), "invite." + SID.slice(1), "no_marker"],
    ["marker for another session", claims(otpNow), `invite.${OTHER_SID}`, "marker_mismatch"],
    ["password sign-in", claims([{ method: "password", timestamp: NOW - 60 }]), marker, "not_otp"],
    [
      "otp mixed with password",
      claims([...otpNow, { method: "password", timestamp: NOW - 30 }]),
      marker,
      "not_otp",
    ],
    ["empty amr", claims([]), marker, "not_otp"],
    ["malformed amr", claims("otp"), marker, "not_otp"],
    [
      "otp older than the window",
      claims([{ method: "otp", timestamp: NOW - SET_PASSWORD_WINDOW_SECONDS - 1 }]),
      marker,
      "stale",
    ],
    ["otp from the future", claims([{ method: "otp", timestamp: NOW + 3600 }]), marker, "stale"],
  ])("refuses %s", (_l, c, m, reason) => {
    expect(checkSetPasswordGate({ claims: c, marker: m, nowSeconds: NOW })).toEqual({
      ok: false,
      reason,
    });
  });

  it("accepts the window's edge and refuses one second past it", () => {
    const edge = claims([{ method: "otp", timestamp: NOW - SET_PASSWORD_WINDOW_SECONDS }]);
    expect(checkSetPasswordGate({ claims: edge, marker, nowSeconds: NOW }).ok).toBe(true);
    expect(checkSetPasswordGate({ claims: edge, marker, nowSeconds: NOW + 1 }).ok).toBe(false);
  });
});

describe("validateNewPassword", () => {
  const good = "correct horse battery";
  it("accepts 14+ characters within 72 bytes when both fields match", () => {
    expect(validateNewPassword(good, good)).toEqual({ ok: true, value: good });
  });
  it("refuses short, over-long, mismatched or missing input with a fixed reason", () => {
    expect(validateNewPassword("short", "short")).toEqual({ ok: false, reason: "too_short" });
    const long = "é".repeat(40); // 40 chars, 80 bytes
    expect(validateNewPassword(long, long)).toEqual({ ok: false, reason: "too_long" });
    expect(validateNewPassword(good, good + "x")).toEqual({ ok: false, reason: "mismatch" });
    expect(validateNewPassword(null, good)).toEqual({ ok: false, reason: "mismatch" });
  });
});

describe("decideEmailLinkOutcome (F2/F4)", () => {
  it("a created session that passes our check is ok; one that fails must be revoked", () => {
    expect(decideEmailLinkOutcome({ error: null, sessionCreated: true, markerOk: true })).toEqual({
      kind: "ok",
    });
    expect(decideEmailLinkOutcome({ error: null, sessionCreated: true, markerOk: false })).toEqual({
      kind: "session_check_failed",
    });
    // A throw after the session was created still revokes it.
    expect(
      decideEmailLinkOutcome({ error: new Error("x"), sessionCreated: true, markerOk: false })
    ).toEqual({ kind: "session_check_failed" });
  });
  it("Supabase unable to judge the link is 'unavailable', not a failed link", () => {
    for (const error of [
      { status: 429, code: "over_request_rate_limit" },
      { status: 503 },
      new Error("network"),
    ]) {
      expect(decideEmailLinkOutcome({ error, sessionCreated: false, markerOk: false })).toEqual({
        kind: "unavailable",
      });
    }
  });
  it("a refused link, or no error and no session, is 'invalid'", () => {
    expect(
      decideEmailLinkOutcome({
        error: { status: 403, code: "otp_expired" },
        sessionCreated: false,
        markerOk: false,
      })
    ).toEqual({ kind: "invalid" });
    expect(decideEmailLinkOutcome({ error: null, sessionCreated: false, markerOk: false })).toEqual(
      {
        kind: "invalid",
      }
    );
  });
});

describe("classifyPasswordUpdateError (F5)", () => {
  it.each([
    [{ status: 422, code: "weak_password" }, "password"],
    [{ status: 422, code: "same_password" }, "password"],
    [{ status: 401, code: "reauthentication_needed" }, "refused"],
    [{ status: 403, code: "session_not_found" }, "refused"],
    [{ status: 400 }, "refused"],
    [{ status: 429, code: "over_request_rate_limit" }, "unavailable"],
    [{ status: 500 }, "unavailable"],
    [new Error("network"), "unavailable"],
    [null, "unavailable"],
  ])("%j → %s", (err, want) => {
    expect(classifyPasswordUpdateError(err)).toBe(want);
  });
});
