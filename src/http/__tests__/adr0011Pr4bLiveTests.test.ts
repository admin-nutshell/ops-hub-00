import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * ADR-0011 PR 4b-ii-b — static checks on the live RLS workflow and its SQL.
 * CI cannot run them (they need the founder's secrets and the shared
 * Supabase project), and this repo is public, so the logging and safety
 * properties are asserted from the text. Full-line comments are stripped.
 */

const ROOT = process.cwd();
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8").replace(/\r\n/g, "\n");
const noComments = (t: string, marker: RegExp) =>
  t
    .split("\n")
    .filter((l) => !marker.test(l))
    .join("\n");

const wfRaw = read(".github", "workflows", "dashboard-auth-live-rls-tests.yml");
const wf = noComments(wfRaw, /^\s*#/);
const sqlRaw = read("supabase", "ops", "0011_dashboard_rls_live_tests.sql");
const sql = noComments(sqlRaw, /^\s*--/);

const SENSITIVE =
  /\$\{?(QA_PASSWORD|QA_EMAIL|QA_TOKEN|QA_USER_ID|AT|UID_|LOGIN|PID|SB_KEY|SB_URL|OPS_HUB_APP_LOGIN_URL|PROJECT_ID|TOKEN)\b/;

describe("dashboard-auth-live-rls-tests.yml", () => {
  it("is dispatch-only with read-only repository permissions and no inputs", () => {
    const on = /^on:\n([\s\S]*?)^\S/m.exec(wf)?.[1] ?? "";
    expect(on.trim()).toBe("workflow_dispatch: {}");
    expect(wf).not.toMatch(/pull_request|schedule:|^\s+push:/m);
    expect(wf).toMatch(/^permissions:\n {2}contents: read\n/m);
  });

  it("never traces, and masks every sensitive value", () => {
    expect(wf).not.toMatch(/set -[a-z]*x/);
    expect(wf).not.toContain("xtrace");
    for (const v of ["SB_URL", "SB_KEY", "LOGIN", "PID", "AT", "UID_"]) {
      expect(wf).toContain(`echo "::add-mask::$${v}"`);
    }
  });

  it("never echoes a secret, a token, the DSN or a user id", () => {
    const lines = wf.split("\n").filter((l) => /\b(echo|printf)\b/.test(l));
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) {
      if (/::add-mask::/.test(line)) continue;
      if (/^\s*echo "(OPS_HUB_APP_LOGIN_URL|PROJECT_ID|QA_TOKEN|QA_USER_ID)=\$\w+"$/.test(line)) {
        continue; // inside a `{ … } >> "$GITHUB_ENV"` group, after masking
      }
      // Only what is printed matters: the text from each echo/printf to the
      // end of that command (a test like `[ -n "$LOGIN" ] ||` prints nothing).
      for (const m of line.matchAll(/\b(?:echo|printf)\b([^;|}]*)/g)) {
        expect(m[1], line).not.toMatch(SENSITIVE);
      }
    }
  });

  it("writes token-bearing values to GITHUB_ENV only after masking them", () => {
    expect(wf.indexOf('echo "::add-mask::$AT"')).toBeLessThan(wf.indexOf('echo "QA_TOKEN=$AT"'));
    expect(wf.indexOf('echo "::add-mask::$LOGIN"')).toBeLessThan(
      wf.indexOf('echo "OPS_HUB_APP_LOGIN_URL=$LOGIN"')
    );
  });

  it("runs the SQL only as a non-superuser ops_hub_app member, never a service key", () => {
    expect(wf).toContain("pg_has_role(current_user, 'ops_hub_app', 'USAGE')");
    expect(wf).toContain('[ "$ROLE" = "false,true" ]');
    expect(wf).not.toMatch(/service_role|SERVICE_ROLE|SUPABASE_SECRET/);
  });

  it("withholds non-test database errors from the public log", () => {
    expect(wf).toContain("FAIL other database error (details withheld from the public log)");
  });

  it("treats anything but a denial from the Data API as a failure; QA-less runs are inconclusive", () => {
    expect(wf).toContain("401/42501|403/42501|404/PGRST205) ;;");
    expect(wf).toContain('[ "$DENIED42501" -gt 0 ]');
    // The response body is read for its error code only, never printed.
    expect(wf).not.toMatch(/cat \/tmp\/pgrst\.json|\.(message|details|hint)\b/);
    expect(wf).toContain("INCONCLUSIVE");
  });

  it("takes Appendix (a) and (b) from the ADR at run time, not a copy", () => {
    expect(wf).toContain('readFileSync("docs/adr/0011-dashboard-user-accounts.md"');
    expect(wf).toContain('for (const l of ["a", "b"])');
  });

  it("signs the QA session out even when a step fails", () => {
    expect(wf).toMatch(
      /- name: Sign the QA session out\n\s+if: always\(\) && env\.QA_MODE == 'on'/
    );
  });
});

describe("0011_dashboard_rls_live_tests.sql", () => {
  it("runs in one transaction that is always rolled back", () => {
    expect(sql.trimStart().startsWith("\\set ON_ERROR_STOP 1\nbegin;")).toBe(true);
    expect(sql.trimEnd().endsWith("rollback;")).toBe(true);
    expect(sql).not.toMatch(/\bcommit\b/i);
  });

  it("asserts denials by SQLSTATE 42501, never by 'any error'", () => {
    expect(sql).toContain("if sqlstate <> '42501' then");
    expect(sql).toContain("raise exception 'rlstest_fail write probe % was NOT refused', i;");
  });

  it("every real write sits in the probe list, each executed in its own exception block", () => {
    const outside = sql.replace(/probes text\[\] := array\[[\s\S]*?\];/, "");
    expect(outside).not.toMatch(/\b(insert into|delete from)\b/i);
    // The only UPDATEs outside the probes are no-op self-updates of display_name.
    for (const m of outside.matchAll(/\bupdate public\.\w+ set [^;]+;/gi)) {
      expect(m[0]).toBe("update public.profiles set display_name = display_name;");
    }
    expect(outside).not.toMatch(/\b(alter|drop|create|grant|revoke|truncate)\s/i);
  });

  it("never prints the psql variables", () => {
    expect(sql).toContain("\\o /dev/null");
    expect(sql).not.toMatch(/raise notice[^;]*current_setting\('rlstest/i);
  });
});

describe("0011_session_timebox_evidence.sql", () => {
  const tb = noComments(read("supabase", "ops", "0011_session_timebox_evidence.sql"), /^\s*--/);

  it("is one read-only, counts-only SELECT over auth.sessions", () => {
    expect(tb.trim().startsWith("select")).toBe(true);
    expect([...tb.matchAll(/;/g)]).toHaveLength(1);
    expect(tb).toContain("from auth.sessions;");
    expect(tb).not.toMatch(/\b(insert|update|delete|alter|drop|create|grant|revoke|truncate)\b/i);
    expect(tb).not.toMatch(/\b(user_id|id|ip|user_agent|refreshed_at)\s*(,|$)/m);
  });
});
