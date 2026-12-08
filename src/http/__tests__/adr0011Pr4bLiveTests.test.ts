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
  /\$\{?(QA_PASSWORD|QA_EMAIL|QA_TOKEN|QA_USER_ID|AT|UID_|LOGIN|PID|SB_KEY|SB_URL|OPS_HUB_APP_LOGIN_URL|PROJECT_ID|TOKEN|DBPW_RAW|DBPW_DEC)\b/;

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
    for (const v of ["SB_URL", "SB_KEY", "LOGIN", "PID", "AT", "UID_", "DBPW_RAW"]) {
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

  it("B1: masks the DB password on its own, raw and URL-decoded, before anything can print it", () => {
    expect(wf).toContain("new URL(process.env.LOGIN).password");
    expect(wf).toContain("decodeURIComponent(new URL(process.env.LOGIN).password)");
    expect(wf).toContain('echo "::add-mask::$DBPW_DEC"');
    // The DSN reaches node through the environment, never argv.
    expect(wf).not.toMatch(/node -e [^\n]*"\$LOGIN"/);
    // Refuses to run when it cannot find a password to mask.
    expect(wf).toContain('[ -n "$DBPW_RAW" ] || {');
    // Masked before the DSN is first used by psql.
    expect(wf.indexOf('echo "::add-mask::$DBPW_RAW"')).toBeLessThan(wf.indexOf("psql "));
  });

  it("B1: every psql call discards stderr or passes it through the fixed-message filter", () => {
    // From each psql call up to the next statement of the script: the stderr
    // handling must appear inside that span.
    const NEXT_STATEMENT = /\n\s+(echo|if|\[|for|done|TOTAL=|N=|FAIL=|BASE=|ROWS=)\b/;
    const starts = [...wf.matchAll(/psql "\$OPS_HUB_APP_LOGIN_URL"/g)].map((m) => m.index ?? 0);
    expect(starts.length).toBe(4);
    for (const s of starts) {
      const rest = wf.slice(s);
      const end = rest.search(NEXT_STATEMENT);
      const span = end === -1 ? rest : rest.slice(0, end);
      expect(/2>\/dev\/null/.test(span) || /2>&1 \\\n\s+\| sed -n /.test(span), span).toBe(true);
    }
  });

  it("writes token-bearing values to GITHUB_ENV only after masking them", () => {
    expect(wf.indexOf('echo "::add-mask::$AT"')).toBeLessThan(wf.indexOf('echo "QA_TOKEN=$AT"'));
    expect(wf.indexOf('echo "::add-mask::$LOGIN"')).toBeLessThan(
      wf.indexOf('echo "OPS_HUB_APP_LOGIN_URL=$LOGIN"')
    );
  });

  it("B4: runs only as an ops_hub_app member with no superuser, BYPASSRLS or CREATEROLE, never a service key", () => {
    expect(wf).toContain(
      "select rolsuper::text || ',' || rolbypassrls::text || ',' || rolcreaterole::text || ',' || pg_has_role(current_user, 'ops_hub_app', 'USAGE')::text from pg_roles where rolname = current_user"
    );
    expect(wf).toContain('[ "$ROLE" = "false,false,false,true" ]');
    expect(wf).not.toContain('[ "$ROLE" = "false,true" ]');
    expect(wf).not.toMatch(/service_role|SERVICE_ROLE|SUPABASE_SECRET/);
  });

  it("B6: the Appendix and table-listing queries run in a read-only transaction (pooler-safe); the probe file does not", () => {
    // No startup options: the pooler may not pass them through.
    expect(wf).not.toContain("PGOPTIONS");
    expect([...wf.matchAll(/-c "begin read only"/g)]).toHaveLength(2);
    const guc =
      /- name: GUC positive and negative controls[\s\S]*?\n {6}- name:/.exec(wf)?.[0] ?? "";
    expect(guc).toContain("0011_dashboard_rls_live_tests.sql");
    expect(guc).not.toContain("begin read only");
    const appendix =
      /- name: ADR Appendix \(a\) and \(b\)[\s\S]*?\n {6}- name:/.exec(wf)?.[0] ?? "";
    expect(appendix).toMatch(
      /-v ON_ERROR_STOP=1 \\\n\s+-c "begin read only" -c "\$Q" -c "rollback" 2>\/dev\/null/
    );
    const api = /- name: Data API denies[\s\S]*?\n {6}- name:/.exec(wf)?.[0] ?? "";
    expect(api).toContain('-v ON_ERROR_STOP=1 -c "begin read only" -c');
    expect(api).toContain('order by 1" -c "rollback" > /tmp/tables.txt 2>/dev/null');
  });

  it("CodeRabbit (a): the GUC filter prints only fixed test ids and PASS/SKIP/INCONCLUSIVE notices", () => {
    const sed = /\| sed -n '([^']*)'/.exec(wf)?.[1] ?? "";
    expect(sed).toContain("s/^.*NOTICE:  \\(\\(PASS\\|SKIP\\|INCONCLUSIVE\\) .*\\)$/\\1/p");
    expect(sed).toContain(
      "s/^.*ERROR:  rlstest_fail \\([A-Za-z0-9=-]*\\) : .*$/FAIL \\1 (details withheld;"
    );
    // The old rule copied the whole exception text (which named tables).
    expect(sed).not.toContain("\\(rlstest_fail.*\\)");
    expect(sed).not.toMatch(/s\/\^\.\*NOTICE: {2}\/\/p/);
  });

  it("CodeRabbit (b): the QA sign-out fails the run unless it is confirmed", () => {
    const step = /- name: Sign the QA session out[\s\S]*?\n {6}- name:/.exec(wf)?.[0] ?? "";
    expect(step).toContain("200|204) ;;");
    expect(step).toMatch(/\*\) echo "::error::QA sign-out was not confirmed[^\n]*; exit 1 ;;/);
  });

  it("B7: actions/checkout is SHA-pinned like the rest of the repo", () => {
    const uses = [...wf.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u, u).toMatch(/@[0-9a-f]{40}$/);
    expect(wf).toContain("actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5");
  });

  it("withholds non-test database errors from the public log", () => {
    expect(wf).toContain("FAIL other database error (details withheld from the public log)");
  });

  it("treats anything but a denial from the Data API as a failure; QA-less runs are inconclusive", () => {
    expect(wf).toContain('*" $http/$pcode "*) ;;');
    expect(wf).toContain('[ "$DENIED42501" -gt 0 ]');
    // The response body is read for its error code only, never printed.
    expect(wf).not.toMatch(/cat \/tmp\/pgrst\.json|\.(message|details|hint)\b/);
    expect(wf).toContain("INCONCLUSIVE");
  });

  it("B5: anon may be denied with 401 or 403; the QA JWT leg never accepts 401", () => {
    expect(wf).toContain('probe "anon" "" "401/42501 403/42501 404/PGRST205"');
    expect(wf).toContain(
      'probe "authenticated (QA JWT)" "Bearer $QA_TOKEN" "403/42501 404/PGRST205"'
    );
    expect(wf).not.toContain("401/42501|403/42501|404/PGRST205) ;;");
  });

  it("B3: a FAIL prints counts only, never a table or object name", () => {
    // The old per-object outputs are gone.
    expect(wf).not.toMatch(/awk '\{print "  " \$1 "\." \$2/);
    expect(wf).not.toMatch(/FAIL \[\$label\] \$t\b/);
    // No printed line mentions the loop's table variable or the query rows.
    for (const line of wf.split("\n").filter((l) => /\b(echo|printf)\b/.test(l))) {
      for (const m of line.matchAll(/\b(?:echo|printf)\b([^;|}]*)(\|?)/g)) {
        if (m[2] === "|" && /\|\s*grep -c \./.test(line)) continue; // counted, not printed
        expect(m[1], line).not.toMatch(/\$\{?(t|ROWS|enc)\b/);
      }
    }
    expect(wf).not.toMatch(/printf '%s\\n' "\$ROWS"/);
    expect(wf).toContain("names withheld");
  });

  it("B2: T7 without a QA profile makes the verdict INCONCLUSIVE, never PASS", () => {
    expect(wf).toContain("grep -q '^INCONCLUSIVE T7' /tmp/guc.txt");
    expect(wf).toContain('echo "T7_INCONCLUSIVE=1" >> "$GITHUB_ENV"');
    const verdict = /- name: Verdict[\s\S]*$/.exec(wf)?.[0] ?? "";
    // The inconclusive-T7 branch is checked before the PASS branch.
    const t7 = verdict.indexOf('"${T7_INCONCLUSIVE:-}" = "1"');
    const pass = verdict.indexOf("RESULT: PASS");
    expect(t7).toBeGreaterThan(-1);
    expect(pass).toBeGreaterThan(t7);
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
    expect(sql).toContain(
      "raise exception 'rlstest_fail P%-not-refused : write probe was NOT refused', i;"
    );
    // The not-refused failure is raised OUTSIDE the probe's exception block,
    // so it is not swallowed and re-raised as "got P0001".
    expect(sql).toMatch(
      /end;\n\s+if not refused then\n\s+raise exception 'rlstest_fail P%-not-refused/
    );
  });

  it("CodeRabbit (a): every failure carries a fixed id the workflow filter can extract", () => {
    const raises = [...sql.matchAll(/raise exception '([^']*)'/g)].map((m) => m[1]);
    expect(raises.length).toBe(11);
    for (const r of raises) expect(r, r).toMatch(/^rlstest_fail [A-Za-z0-9=%-]+ : /);
    const ids = raises.map((r) => r.split(" ")[1]);
    expect(new Set(ids).size).toBe(ids.length);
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

  it("B2: T7 with no profile row reports INCONCLUSIVE, and only a real update reports PASS", () => {
    const t7 = /-- T7:[\s\S]*?end \$\$;/.exec(sqlRaw)?.[0] ?? "";
    expect(t7).toMatch(/if prof = 0 then\n\s+raise notice 'INCONCLUSIVE T7 /);
    expect(t7).not.toContain("not created yet");
    // PASS is only in the else branch, after the own-profile update has run.
    expect(t7.indexOf("raise notice 'PASS T7")).toBeGreaterThan(t7.indexOf("if prof = 0 then"));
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
