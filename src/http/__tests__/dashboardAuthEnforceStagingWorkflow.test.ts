import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * ADR-0011 step 6: static checks on dashboard-auth-enforce-staging.yml. CI
 * cannot run it (it needs the founder's secrets and touches Coolify), so
 * these tests pin its safety properties from the text, like
 * adr0011Pr3Workflows.test.ts. Comment lines are stripped before matching.
 */

const raw = readFileSync(
  join(process.cwd(), ".github", "workflows", "dashboard-auth-enforce-staging.yml"),
  "utf8"
).replace(/\r\n/g, "\n");

const wf = raw
  .split("\n")
  .filter((l) => !/^\s*#/.test(l))
  .join("\n");

function onBlock(yaml: string): string {
  const m = /^on:\n([\s\S]*?)^\S/m.exec(yaml);
  return m ? m[1] : "";
}

describe("dashboard-auth-enforce-staging.yml", () => {
  it("is workflow_dispatch only", () => {
    const on = onBlock(wf);
    expect(on).toMatch(/workflow_dispatch:/);
    for (const t of ["pull_request", "push:", "schedule", "repository_dispatch", "workflow_run"]) {
      expect(on).not.toContain(t);
    }
  });

  it("never issues a DELETE (the Production DASHBOARD_AUTH row must never go away)", () => {
    expect(wf).not.toMatch(/-X\s+DELETE/i);
    expect(wf).not.toMatch(/\bDELETE\b/);
  });

  it("pins the staging dashboard UUID and checks the fqdn before any write", () => {
    expect(wf).toContain('STAGING_DASHBOARD_UUID: "r14c3p7jzwo4wxyprd4yxyev"');
    expect(wf).not.toMatch(/PROD_DASHBOARD_UUID/);
    expect(wf).toMatch(/does not serve \$STAGING_HOST/);
  });

  it("gives the confirm input no default and compares it to the exact literal", () => {
    const m = /^ {6}confirm:\n((?: {8}.*\n)*)/m.exec(
      raw
        .split("\n")
        .filter((l) => !/^\s*#/.test(l))
        .join("\n") + "\n"
    );
    expect(m).not.toBeNull();
    expect(m?.[1]).not.toMatch(/^\s*default:/m);
    expect(wf).toContain('CONFIRM_LITERAL: "enforce-dashboard-auth-on-staging"');
    expect(wf).toMatch(/"\$CONFIRM_INPUT" != "\$CONFIRM_LITERAL"/);
  });

  it("refuses an enforce re-run (attempt must be 1)", () => {
    expect(wf).toMatch(/RUN_ATTEMPT: \$\{\{ github\.run_attempt \}\}/);
    expect(wf).toMatch(/"\$RUN_ATTEMPT" != "1"/);
  });

  it("judges rows per scope and PATCHes with an explicit is_preview=false", () => {
    expect(wf).toMatch(/\.is_preview==\$p/);
    expect(wf).toMatch(/is_preview: false/);
  });

  it("never restarts, stops, starts or deploys", () => {
    expect(wf).not.toMatch(/\/(start|stop|restart|deploy)\b/);
  });

  it("keeps secrets out of job-level env", () => {
    const m = /^ {4}env:\n((?: {6}.*\n)*)/m.exec(wf);
    expect(m).not.toBeNull();
    expect(m?.[1]).not.toMatch(/secrets\./);
  });

  it("checks the settings run on main and asserts the DB role before the membership count", () => {
    expect(wf).toMatch(/--branch main/);
    expect(wf).toMatch(/false,false,false,true/);
  });

  it("never uses set -x", () => {
    expect(wf).not.toMatch(/set -[a-z]*x/);
  });
});
