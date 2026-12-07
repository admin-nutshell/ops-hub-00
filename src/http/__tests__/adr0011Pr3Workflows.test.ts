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

/** The text of one job's own `env:` block (4-space-indented keys under it). */
function jobEnvBlock(yaml: string, job: string): string {
  const header = `\n  ${job}:\n`;
  const jobStart = yaml.indexOf(header);
  if (jobStart < 0) return "";
  const rest = yaml.slice(jobStart + header.length);
  const head = rest.slice(0, rest.search(/^ {4}steps:/m));
  const m = /^ {4}env:\n((?: {6}.*\n)*)/m.exec(head);
  return m ? m[1] : "";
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

  it("installs dependencies without running lifecycle scripts", () => {
    expect(wf).toContain("pnpm install --frozen-lockfile --ignore-scripts");
    expect(wf).not.toMatch(/pnpm install --frozen-lockfile\s*\n/);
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

  it("refuses to run if any existing DASHBOARD_AUTH row is not `off` (finding 1)", () => {
    const guard =
      'jq \'[.[] | select(.key=="DASHBOARD_AUTH" and .value!="off")] | length\' /tmp/envs.json';
    expect(provision).toContain(guard);
    const g = provision.indexOf(guard);
    const tail = provision.slice(g, g + 400);
    expect(tail).toMatch(/if \[ "\$N" != "0" \]; then\n[^\n]*nothing was changed[^\n]*\n\s+exit 1/);
    // Guard runs in the pre-check step, before the set step writes anything.
    expect(g).toBeLessThan(provision.indexOf("set_env() {"));
    expect(g).toBeLessThan(provision.indexOf("-X POST"));
  });

  it("keeps the Coolify token out of job-level env and out of argv", () => {
    const jobEnv = jobEnvBlock(provision, "provision");
    expect(jobEnv).toContain("SB_URL:");
    expect(jobEnv).not.toContain("TOKEN");
    expect(jobEnv).not.toContain("COOLIFY_API_TOKEN");
    const stepTokens =
      provision.match(/^ {10}TOKEN: \$\{\{ secrets\.COOLIFY_API_TOKEN \}\}$/gm) ?? [];
    expect(stepTokens).toHaveLength(3);
    expect(provision.match(/secrets\.COOLIFY_API_TOKEN/g)).toHaveLength(3);
    expect(provision).not.toContain('Bearer $TOKEN"');
    expect(provision).toContain(`printf 'Authorization: Bearer %s\\n' "$TOKEN" > "$AUTH_H"`);
    expect(provision).not.toMatch(/-H "Authorization/);
  });

  it("set_env requires HTTP 200 and a JSON array before deleting/POSTing", () => {
    const body = provision.slice(
      provision.indexOf("set_env() {"),
      provision.indexOf("provision() {")
    );
    const get = body.indexOf("-o /tmp/set_envs.json");
    const need200 = body.indexOf('[ "$http" = "200" ] || {');
    const needArray = body.indexOf("jq -e 'type==\"array\"' /tmp/set_envs.json");
    expect(get).toBeGreaterThan(0);
    expect(need200).toBeGreaterThan(get);
    expect(needArray).toBeGreaterThan(need200);
    expect(body.indexOf("-X DELETE")).toBeGreaterThan(needArray);
    // F3: the DASHBOARD_AUTH guard is re-asserted inside set_env, after the
    // array check and before any DELETE/POST.
    const reGuard = body.indexOf(
      `[ "$key" = "DASHBOARD_AUTH" ] && [ "$(jq '[.[] | select(.key=="DASHBOARD_AUTH" and .value!="off")] | length' /tmp/set_envs.json)" != "0" ]`
    );
    const refuse = body.indexOf("::error::DASHBOARD_AUTH changed since pre-check; refusing");
    expect(reGuard).toBeGreaterThan(needArray);
    expect(refuse).toBeGreaterThan(reGuard);
    expect(body.slice(refuse, refuse + 120)).toMatch(/\n\s+return 1/);
    expect(body.indexOf("-X DELETE")).toBeGreaterThan(refuse);
    // No GET inside a for-loop command substitution (a failure there is swallowed).
    expect(body).not.toMatch(/for \w+ in \$\(curl/);
    // POST body piped on stdin, not in argv.
    expect(body).toContain("--data-binary @-");
    expect(body).not.toMatch(/-d "\{/);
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

  it("sends the key via a header file, not argv", () => {
    expect(settings).not.toContain('-H "apikey: $SB_KEY"');
    expect(settings).toContain(`printf 'apikey: %s\\n' "$SB_KEY" > "$KEY_H"`);
    expect(settings).toContain('-H @"$KEY_H"');
  });

  it("opens/updates an issue on failure, with issues: write on that job only", () => {
    expect(settings).toMatch(/^permissions:\n {2}contents: read\n/m);
    const alertAt = settings.indexOf("\n  alert:\n");
    expect(alertAt).toBeGreaterThan(0);
    const alert = settings.slice(alertAt);
    expect(alert).toContain("needs: check");
    expect(alert).toContain("if: failure()");
    expect(alert).toMatch(/permissions:\n\s+issues: write/);
    // Keyed on a repo label outsiders cannot apply, not on a title search.
    expect(alert).toContain('LABEL="adr-0011-auth-check"');
    expect(alert).toContain('gh label create "$LABEL" --color B60205 --force');
    expect(alert).toContain('gh issue list --state open --label "$LABEL"');
    expect(alert).not.toMatch(/--search/);
    expect(alert).toContain('gh issue create --title "$TITLE" --label "$LABEL"');
    expect(alert).toContain("gh issue comment");
    expect(alert).toContain("drift, or the check itself broke");
    expect(alert).not.toContain("secrets.");
    const check = settings.slice(0, alertAt);
    expect(check).not.toContain("issues: write");
    expect(settings.match(/issues: write/g)).toHaveLength(1);
  });

  it("fails closed on a non-200 and evaluates with the tested CLI", () => {
    expect(settings).toContain('[ "$HTTP" = "200" ] || {');
    expect(settings).toContain(
      "node dist/http/supabaseAuthConfigCli.js check-settings /tmp/settings.json"
    );
  });
});
