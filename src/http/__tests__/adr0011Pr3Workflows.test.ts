import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * ADR-0011 PR 3 — static checks on the two new workflows. CI cannot run them
 * (they need the founder's secrets and touch Coolify / Supabase), so these
 * tests assert the §4 secret-handling and "no redeploy" properties from the
 * text. Comment lines are stripped before matching.
 */

const WF = join(process.cwd(), ".github", "workflows");

function read(name: string): string {
  return readFileSync(join(WF, name), "utf8").replace(/\r\n/g, "\n");
}

/** YAML with full-line comments removed (keeps `run:` script bodies). */
function noComments(yaml: string): string {
  return yaml
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
}

/** The top-level `on:` block only. */
function onBlock(yaml: string): string {
  const m = /^on:\n([\s\S]*?)^\S/m.exec(yaml);
  return m ? m[1] : "";
}

const provisionRaw = read("provision-dashboard-auth-env.yml");
const provision = noComments(provisionRaw);
const settingsRaw = read("check-supabase-auth-settings.yml");
const settings = noComments(settingsRaw);

describe.each([
  ["provision-dashboard-auth-env.yml", provision],
  ["check-supabase-auth-settings.yml", settings],
])("%s: secret handling", (_name, wf) => {
  it("never uses set -x / xtrace", () => {
    expect(wf).not.toMatch(/set -[a-z]*x/);
    expect(wf).not.toContain("xtrace");
  });

  it("masks both Supabase values first", () => {
    expect(wf).toContain('echo "::add-mask::$SB_URL"');
    expect(wf).toContain('echo "::add-mask::$SB_KEY"');
    const firstRun = wf.indexOf("run:");
    expect(wf.indexOf("::add-mask::$SB_URL")).toBeGreaterThan(firstRun);
    expect(wf.indexOf("::add-mask::$SB_KEY")).toBeLessThan(wf.indexOf("actions/checkout"));
  });

  it("takes values only from the two dedicated GitHub secrets, never from inputs", () => {
    expect(wf).toContain("${{ secrets.DASHBOARD_SUPABASE_URL }}");
    expect(wf).toContain("${{ secrets.DASHBOARD_SUPABASE_PUBLISHABLE_KEY }}");
    expect(wf).not.toMatch(/inputs\.[a-z_]*(key|url|secret|token)/i);
    expect(wf).not.toMatch(/SERVICE_ROLE|service_role|sb_secret/);
  });

  it("never prints a response body (no cat/head/tail of a response file)", () => {
    expect(wf).not.toMatch(/\b(cat|head|tail|less)\s+\/tmp\//);
    expect(wf).not.toMatch(/jq[^\n|]*\.\s*\/tmp\/[a-z_]+\.json\s*$/m);
  });

  it("validates the key is PUBLIC with the tested CLI before using it", () => {
    expect(wf).toContain("node dist/http/supabaseAuthConfigCli.js check-key");
  });

  it("pins actions to the repo's existing commit SHAs", () => {
    for (const m of wf.matchAll(/uses:\s*(\S+)/g)) {
      expect(m[1]).toMatch(/@[0-9a-f]{40}$/);
    }
  });
});

describe("provision-dashboard-auth-env.yml", () => {
  it("is workflow_dispatch only (no pull_request / push / schedule / repository_dispatch)", () => {
    const on = onBlock(provision);
    expect(on).toContain("workflow_dispatch:");
    expect(on).not.toMatch(/pull_request|push:|schedule:|repository_dispatch/);
  });

  it("never restarts, starts, stops or deploys an app", () => {
    expect(provision).not.toMatch(/\/(restart|start|stop|deploy)\b/);
    expect(provision).not.toMatch(/\/deploy\?/);
  });

  it("pins staging by UUID and blocks prod until a reviewed PR pins its UUID", () => {
    expect(provision).toContain('STAGING_DASHBOARD_UUID: "r14c3p7jzwo4wxyprd4yxyev"');
    expect(provision).toContain('PROD_DASHBOARD_UUID: "__PROD_DASHBOARD_UUID__"');
    expect(provision).toContain(
      '[ "$TARGET" != "staging" ] && [ "$PROD_DASHBOARD_UUID" = "__PROD_DASHBOARD_UUID__" ]'
    );
    // No name-based lookup of applications.
    expect(provision).not.toMatch(/select\(\.name\s*==/);
  });

  it("checks each app's fqdn against its expected host before any write", () => {
    const identity = provision.indexOf("does not serve $HOST");
    const firstPost = provision.indexOf("-X POST");
    expect(identity).toBeGreaterThan(0);
    expect(firstPost).toBeGreaterThan(identity);
  });

  it("sets DASHBOARD_PUBLIC_URL only for staging, and fails if prod already has it", () => {
    const sets = [...provision.matchAll(/set_env "\$2" (\w+)/g)].map((m) => m[1]);
    expect(sets).toEqual([
      "SUPABASE_URL",
      "SUPABASE_PUBLISHABLE_KEY",
      "DASHBOARD_AUTH",
      "DASHBOARD_PUBLIC_URL",
    ]);
    expect(provision).toMatch(
      /if \[ "\$1" = "staging" \]; then\n\s+echo "\[staging\] setting DASHBOARD_PUBLIC_URL \(staging only\)"\n\s+set_env "\$2" DASHBOARD_PUBLIC_URL "\$STAGING_PUBLIC_URL"/
    );
    expect(provision).toContain("DASHBOARD_PUBLIC_URL already exists on prod");
    expect(provision).toContain('set_env "$2" DASHBOARD_AUTH "off"');
  });

  it("does not set DASHBOARD_ALLOWED_ORIGINS (would change live write guards)", () => {
    expect(provision).not.toMatch(/set_env[^\n]*DASHBOARD_ALLOWED_ORIGINS/);
  });

  it("deletes existing rows before POSTing (no Coolify append duplicates)", () => {
    const body = provision.slice(provision.indexOf("set_env() {"));
    expect(body.indexOf("-X DELETE")).toBeLessThan(body.indexOf("-X POST"));
    expect(provision).toContain('-o /dev/null -w "%{http_code}" -X POST');
  });

  it("is a choice input with staging as the default", () => {
    expect(provision).toMatch(/options: \[staging, prod, both\]\n\s+default: staging/);
  });
});

describe("check-supabase-auth-settings.yml", () => {
  it("runs on a schedule and on manual dispatch only", () => {
    const on = onBlock(settings);
    expect(on).toMatch(/schedule:\n\s+- cron: "[^"]+"/);
    expect(on).toContain("workflow_dispatch:");
    expect(on).not.toMatch(/pull_request|push:/);
  });

  it("only calls the public /auth/v1/settings endpoint, and never Coolify", () => {
    expect(settings).toContain('"$SB_URL/auth/v1/settings"');
    expect(settings).not.toContain("coolify");
    expect(settings).not.toMatch(/-X (POST|PUT|PATCH|DELETE)/);
    expect(settings).not.toContain("SUPABASE_ACCESS_TOKEN");
  });

  it("fails closed on a non-200 and evaluates with the tested CLI", () => {
    expect(settings).toContain('[ "$HTTP" = "200" ] || {');
    expect(settings).toContain(
      "node dist/http/supabaseAuthConfigCli.js check-settings /tmp/settings.json"
    );
  });
});
