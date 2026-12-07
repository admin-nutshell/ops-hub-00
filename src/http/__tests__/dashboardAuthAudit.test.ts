import { describe, expect, it, vi } from "vitest";
import { buildAuthAuditRow, writeAuthAudit } from "../dashboardAuthAudit";

const PROJECT = "11111111-2222-3333-4444-555555555555";
const USER = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

describe("buildAuthAuditRow (ADR §3 'Never log')", () => {
  it("records a user event with actor user:<uuid> and the pinned project", () => {
    expect(
      buildAuthAuditRow({
        projectId: PROJECT,
        action: "auth.sign_in",
        userId: USER,
        detail: { mode: "enforce" },
      })
    ).toEqual({
      projectId: PROJECT,
      actor: `user:${USER}`,
      action: "auth.sign_in",
      resourceId: USER,
      payload: { mode: "enforce" },
    });
  });

  it("uses actor `anonymous` for failed/throttled attempts and for a non-uuid user id", () => {
    expect(buildAuthAuditRow({ projectId: PROJECT, action: "auth.sign_in_failed" }).actor).toBe(
      "anonymous"
    );
    expect(
      buildAuthAuditRow({ projectId: PROJECT, action: "auth.sign_in", userId: "x@y.z" }).actor
    ).toBe("anonymous");
  });

  it("never emits secret fields, even if a caller passes them", () => {
    const secret = "s3cret-VALUE";
    const row = buildAuthAuditRow({
      projectId: PROJECT,
      action: "auth.sign_in_failed",
      detail: {
        password: secret,
        email: "founder@example.com",
        token: secret,
        access_token: secret,
        refresh_token: secret,
        token_hash: secret,
        cookie: secret,
        authorization: `Basic ${secret}`,
        key: secret,
        body: `email=a&password=${secret}`,
        reason: "invalid_credentials",
      },
    });
    const text = JSON.stringify(row);
    expect(row.payload).toEqual({ reason: "invalid_credentials" });
    expect(text).not.toContain(secret);
    expect(text).not.toContain("founder@example.com");
  });

  it("drops an allowed key whose value looks like an email, URL query or token", () => {
    const row = buildAuthAuditRow({
      projectId: PROJECT,
      action: "auth.sign_in_failed",
      detail: {
        reason: "founder@example.com",
        mode: "a=b",
        scope: "x".repeat(65),
        path_kind: "has space",
      },
    });
    expect(row.payload).toEqual({});
  });
});

describe("writeAuthAudit", () => {
  it("inserts one audit_log row with tenant NULL and resource_type dashboard_auth", async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 1 });
    const row = buildAuthAuditRow({
      projectId: PROJECT,
      action: "auth.sign_out",
      userId: USER,
      detail: { scope: "local" },
    });
    expect(await writeAuthAudit({ query } as never, row)).toBe(true);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toMatch(
      /INSERT INTO audit_log \(project_id, tenant_id, actor, action, resource_type, resource_id, payload\)/
    );
    expect(sql).toMatch(/VALUES \(\$1, NULL, \$2, \$3, 'dashboard_auth', \$4, \$5\)/);
    expect(params).toEqual([
      PROJECT,
      `user:${USER}`,
      "auth.sign_out",
      USER,
      JSON.stringify({ scope: "local" }),
    ]);
  });

  it("swallows an insert error and logs only the action name", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const query = vi
      .fn()
      .mockRejectedValue(new Error(`connection to postgres://u:SECRETPW@h failed`));
    const row = buildAuthAuditRow({ projectId: PROJECT, action: "auth.sign_in", userId: USER });
    expect(await writeAuthAudit({ query } as never, row)).toBe(false);
    const logged = err.mock.calls.flat().join(" ");
    expect(logged).toContain("auth.sign_in");
    expect(logged).not.toContain("SECRETPW");
    expect(logged).not.toContain(USER);
    err.mockRestore();
  });
});
