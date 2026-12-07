import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * ADR-0011 PR 2 — static checks on the dashboard-accounts migration pair.
 *
 * The founder applies these files by hand in the Supabase SQL Editor and CI has
 * no database, so this test cannot run them. Instead it reads the SQL text and
 * asserts the properties ADR-0011 §2 / §8 require:
 *   - RLS enabled on the new tables (in the SAME file that creates them);
 *   - no grant to anon / authenticated / PUBLIC anywhere;
 *   - new-table grants and policies exactly as specified (ops_hub_app only);
 *   - every existing policy that names `authenticated` (replayed across ALL
 *     migration files, in order) ends up naming only ops_hub_app;
 *   - per-schema AND global default-privilege revokes for role postgres;
 *   - FreeScout objects are never touched (only excluded);
 *   - LiteLLM roles / schemas / tables are never touched;
 *   - the post-apply verification file carries Appendix (a)/(b)/(d) verbatim.
 * The live behaviour is proven by the founder-run verification file and the
 * RLS integration tests in ADR-0011 §8, not here.
 */

const ROOT = process.cwd();
const MIGRATIONS_DIR = join(ROOT, "supabase", "migrations");
const SCHEMA_FILE = "20261207120000_dashboard_accounts_schema.sql";
const RLS_FILE = "20261207120100_dashboard_accounts_rls_policies.sql";
const VERIFY_PATH = join(ROOT, "supabase", "ops", "0011_dashboard_accounts_verify.sql");
const BOOTSTRAP_PATH = join(ROOT, "supabase", "ops", "0011_bootstrap_dashboard_owner.sql");
const ADR_PATH = join(ROOT, "docs", "adr", "0011-dashboard-user-accounts.md");

function read(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

/** Strip SQL comments (line and block) and collapse whitespace; lower-case. */
function code(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .trim();
}

/** Top-level-ish statements: split on `;` (good enough for policy/grant parsing). */
function statements(sql: string): string[] {
  return code(sql)
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const schemaSql = read(join(MIGRATIONS_DIR, SCHEMA_FILE));
const rlsSql = read(join(MIGRATIONS_DIR, RLS_FILE));
const schemaCode = code(schemaSql);
const rlsCode = code(rlsSql);
const bothCode = `${schemaCode} ${rlsCode}`;
const bothStatements = [...statements(schemaSql), ...statements(rlsSql)];

/** Blank out single-quoted literals (e.g. RAISE messages) so prose can't false-match. */
function noStrings(c: string): string {
  return c.replace(/'[^']*'/g, "''");
}

/** The 12 existing policies that name `authenticated` (ADR-0011 §2, C1). */
const C1_POLICIES: ReadonlyArray<[policy: string, table: string]> = [
  ["projects_select", "projects"],
  ["tenants_select", "tenants"],
  ["tickets_select", "tickets"],
  ["tickets_insert", "tickets"],
  ["tickets_update", "tickets"],
  ["audit_log_select", "audit_log"],
  ["feature_flags_select", "feature_flags"],
  ["kb_articles_select", "kb_articles"],
  ["agent_cost_events_select", "agent_cost_events"],
  ["eval_gate_runs_select", "eval_gate_runs"],
  ["amr_select", "agent_model_routing"],
  ["products_select", "products"],
];

describe("ADR-0011 PR 2 migration files", () => {
  it("are adjacent (schema first) and sort after the last pre-ADR-0011 migration", () => {
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const i = files.indexOf(SCHEMA_FILE);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(files[i + 1]).toBe(RLS_FILE);
    expect(SCHEMA_FILE > "20260718170100_s3_agent_routing_rls_policies.sql").toBe(true);
  });

  it("each file is one explicit transaction (begin ... commit)", () => {
    for (const c of [schemaCode, rlsCode]) {
      expect(c.startsWith("begin;")).toBe(true);
      expect(c.endsWith("commit;")).toBe(true);
    }
  });
});

describe("schema file: new tables and helper", () => {
  it("creates profiles as specified", () => {
    expect(schemaCode).toContain(
      "create table if not exists public.profiles ( user_id uuid primary key references auth.users(id) on delete cascade, display_name text not null default '' check (char_length(display_name) <= 80), created_at timestamptz not null default now(), updated_at timestamptz not null default now() )"
    );
    expect(schemaCode).toContain(
      "create trigger profiles_set_updated_at before update on public.profiles for each row execute function public.set_updated_at()"
    );
  });

  it("creates dashboard_members as specified (owner-only role, composite PK)", () => {
    expect(schemaCode).toContain("create table if not exists public.dashboard_members (");
    expect(schemaCode).toContain(
      "user_id uuid not null references auth.users(id) on delete cascade"
    );
    expect(schemaCode).toContain(
      "project_id uuid not null references public.projects(id) on delete cascade"
    );
    expect(schemaCode).toContain("role text not null check (role in ('owner'))");
    expect(schemaCode).toContain("disabled_at timestamptz null");
    expect(schemaCode).toContain("primary key (user_id, project_id)");
  });

  it("locks both new tables in the SAME file that creates them (RLS on + revoke)", () => {
    for (const t of ["profiles", "dashboard_members"]) {
      expect(schemaCode).toContain(`alter table public.${t} enable row level security`);
      expect(schemaCode).toContain(
        `revoke all on public.${t} from anon, authenticated, ops_hub_app`
      );
      // RLS must be enabled before the transaction commits, i.e. before `commit`.
      expect(schemaCode.indexOf(`alter table public.${t} enable row level security`)).toBeLessThan(
        schemaCode.lastIndexOf("commit;")
      );
    }
  });

  it("defines current_dashboard_user_id() as SQL, STABLE, search_path '', invoker", () => {
    expect(schemaCode).toContain(
      "create or replace function public.current_dashboard_user_id() returns uuid language sql stable set search_path = '' as $$ select nullif(current_setting('app.current_dashboard_user', true), '')::uuid; $$"
    );
    expect(schemaCode).toContain(
      "revoke all on function public.current_dashboard_user_id() from public, anon, authenticated"
    );
    expect(schemaCode).toContain(
      "grant execute on function public.current_dashboard_user_id() to ops_hub_app"
    );
  });

  it("does not ship the pg_cron session cleanup (that is a PR 4 decision)", () => {
    expect(bothCode).not.toMatch(/\bcron\./);
    expect(bothCode).not.toContain("auth.sessions");
  });
});

describe("rls file: grants and policies on the new tables", () => {
  it("re-enables RLS on both new tables", () => {
    expect(rlsCode).toContain("alter table public.profiles enable row level security");
    expect(rlsCode).toContain("alter table public.dashboard_members enable row level security");
  });

  it("grants exactly what ADR-0011 §2 allows, to ops_hub_app only", () => {
    const grants = bothStatements.filter((s) => s.startsWith("grant "));
    expect(grants.sort()).toEqual(
      [
        "grant execute on function public.current_dashboard_user_id() to ops_hub_app",
        "grant select, insert (user_id, display_name), update (display_name) on public.profiles to ops_hub_app",
        "grant select on public.dashboard_members to ops_hub_app",
      ].sort()
    );
  });

  it("never grants anything to anon, authenticated or PUBLIC (incl. default privileges)", () => {
    for (const s of bothStatements) {
      const m = noStrings(s).match(/\bgrant\b[\s\S]*?\bto\b([\s\S]*)$/);
      if (m) {
        expect(m[1]).not.toMatch(/\b(anon|authenticated|public)\b/);
      }
    }
  });

  it("in the RLS file, revokes on each new table come before its grants", () => {
    for (const t of ["profiles", "dashboard_members"]) {
      const revokeAt = rlsCode.indexOf(
        `revoke all on public.${t} from anon, authenticated, ops_hub_app`
      );
      const grantAt = rlsCode.indexOf(`on public.${t} to ops_hub_app`);
      expect(revokeAt).toBeGreaterThanOrEqual(0);
      expect(grantAt).toBeGreaterThan(revokeAt);
      expect(
        rlsCode.lastIndexOf(`revoke all on public.${t} from anon, authenticated, ops_hub_app`)
      ).toBeLessThan(grantAt);
    }
  });

  it("sets a lock_timeout right after begin in both files", () => {
    expect(rlsCode.startsWith("begin; set local lock_timeout = '5s';")).toBe(true);
    expect(schemaCode.startsWith("begin; set local lock_timeout = '5s';")).toBe(true);
  });

  it("grants no DELETE and no write on dashboard_members", () => {
    for (const s of bothStatements.filter((x) => x.startsWith("grant "))) {
      expect(s).not.toMatch(/\bdelete\b/);
      if (s.includes("dashboard_members")) {
        expect(s).not.toMatch(/\b(insert|update|truncate|all)\b/);
      }
    }
  });

  it("defines exactly the four specified policies, ops_hub_app only", () => {
    const created = bothStatements.filter((s) => s.startsWith("create policy "));
    expect(created.sort()).toEqual(
      [
        "create policy profiles_select on public.profiles for select to ops_hub_app using (user_id = public.current_dashboard_user_id())",
        "create policy profiles_insert on public.profiles for insert to ops_hub_app with check (user_id = public.current_dashboard_user_id())",
        "create policy profiles_update on public.profiles for update to ops_hub_app using (user_id = public.current_dashboard_user_id()) with check (user_id = public.current_dashboard_user_id())",
        "create policy dashboard_members_select on public.dashboard_members for select to ops_hub_app using ( user_id = public.current_dashboard_user_id() and project_id = public.current_project_id() and disabled_at is null )",
      ].sort()
    );
    for (const s of created) {
      const name = s.split(" ")[2];
      expect(rlsCode).toContain(`drop policy if exists ${name} on `);
    }
  });
});

/**
 * Replay every migration in order to compute each policy's final role list,
 * then check none names anon / authenticated / public. This also catches a
 * FUTURE migration that re-adds `authenticated` (or omits `to`, which means
 * PUBLIC) without updating this PR's cleanup.
 */
function replayPolicyRoles(): { roles: Map<string, string[]>; unparsed: string[] } {
  const roles = new Map<string, string[]>();
  const unparsed: string[] = [];
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const f of files) {
    for (const s of statements(read(join(MIGRATIONS_DIR, f)))) {
      let m = s.match(/^drop policy (?:if exists )?(\w+) on (?:public\.)?(\w+)/);
      if (m) {
        roles.delete(`${m[1]} on ${m[2]}`);
        continue;
      }
      m = s.match(
        /^create policy (\w+) on (?:public\.)?(\w+)(?: as \w+)?(?: for \w+)?(?: to ([\w, ]+?))?(?: using| with check|$)/
      );
      if (m) {
        const list = m[3] ? m[3].split(",").map((r) => r.trim()) : ["public"];
        roles.set(`${m[1]} on ${m[2]}`, list);
        continue;
      }
      m = s.match(
        /^alter policy (\w+) on (?:public\.)?(\w+) to ([\w, ]+?)(?: using| with check|$)/
      );
      if (m) {
        roles.set(
          `${m[1]} on ${m[2]}`,
          m[3].split(",").map((r) => r.trim())
        );
        continue;
      }
      // Any policy statement the patterns above did not understand would be
      // silently skipped; record it so the test fails instead.
      if (/^(create|alter|drop) policy /.test(s)) {
        unparsed.push(`${f}: ${s.slice(0, 120)}`);
      }
    }
  }
  return { roles, unparsed };
}

describe("C1: existing policies naming `authenticated`", () => {
  it("alters exactly the 12 known policies to ops_hub_app (keeps USING/CHECK intact)", () => {
    const altered = statements(rlsSql).filter((s) => s.startsWith("alter policy "));
    expect(altered.sort()).toEqual(
      C1_POLICIES.map(([p, t]) => `alter policy ${p} on public.${t} to ops_hub_app`).sort()
    );
  });

  it("before this PR, exactly those 12 policies named `authenticated`", () => {
    const before = new Map<string, string[]>();
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql") && f !== RLS_FILE && f !== SCHEMA_FILE)
      .sort();
    for (const f of files) {
      for (const s of statements(read(join(MIGRATIONS_DIR, f)))) {
        const d = s.match(/^drop policy (?:if exists )?(\w+) on (?:public\.)?(\w+)/);
        if (d) before.delete(`${d[1]} on ${d[2]}`);
        const m = s.match(
          /^create policy (\w+) on (?:public\.)?(\w+)(?: as \w+)?(?: for \w+)?(?: to ([\w, ]+?))?(?: using| with check|$)/
        );
        if (m)
          before.set(
            `${m[1]} on ${m[2]}`,
            m[3] ? m[3].split(",").map((r) => r.trim()) : ["public"]
          );
      }
    }
    const naming = [...before.entries()]
      .filter(([, r]) => r.some((x) => ["anon", "authenticated", "public"].includes(x)))
      .map(([k]) => k)
      .sort();
    expect(naming).toEqual(C1_POLICIES.map(([p, t]) => `${p} on ${t}`).sort());
  });

  it("parses every create/alter/drop policy statement in every migration (no silent skip)", () => {
    const { roles, unparsed } = replayPolicyRoles();
    expect(unparsed).toEqual([]);
    const createCount = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .flatMap((f) => statements(read(join(MIGRATIONS_DIR, f))))
      .filter((s) => s.startsWith("create policy ")).length;
    expect(createCount).toBeGreaterThan(0);
    expect(roles.size).toBeLessThanOrEqual(createCount);
  });

  it("after replaying all migrations, no policy names anon, authenticated or PUBLIC", () => {
    const { roles: finalRoles } = replayPolicyRoles();
    expect(finalRoles.size).toBeGreaterThan(12);
    for (const [key, r] of finalRoles) {
      expect({
        key,
        roles: r.filter((x) => ["anon", "authenticated", "public"].includes(x)),
      }).toEqual({ key, roles: [] });
    }
  });

  it("asserts (e) inside the transaction so a miss rolls everything back", () => {
    expect(rlsCode).toContain("roles && array['anon', 'authenticated', 'public']::name[]");
    expect(rlsCode).toMatch(/raise exception 'adr-0011 c1 self-check: % policy/);
  });
});

describe("C1: privilege revokes on existing objects", () => {
  it("revokes tables/views/sequences and routines from anon, authenticated", () => {
    expect(rlsCode).toContain("c.relkind in ('r', 'p', 'v', 'm', 'f', 's')");
    expect(rlsCode).toContain("revoke all on sequence %i.%i from anon, authenticated");
    expect(rlsCode).toContain("revoke all on table %i.%i from anon, authenticated");
    expect(rlsCode).toContain("revoke all on routine %s from anon, authenticated");
  });

  it("revokes default privileges for role postgres per-schema AND globally, incl. PUBLIC", () => {
    for (const obj of ["tables", "sequences", "functions", "types"]) {
      expect(rlsCode).toContain(
        `alter default privileges for role postgres in schema public revoke all on ${obj} from anon, authenticated, public`
      );
    }
    for (const obj of ["tables", "sequences", "functions", "types", "schemas"]) {
      expect(rlsCode).toContain(
        `alter default privileges for role postgres revoke all on ${obj} from anon, authenticated, public`
      );
    }
    // Every ALTER DEFAULT PRIVILEGES names the role explicitly.
    for (const s of bothStatements.filter((x) => x.startsWith("alter default privileges"))) {
      expect(s.startsWith("alter default privileges for role postgres ")).toBe(true);
    }
  });

  it("compensates ONLY ops_hub_app for future functions/types in public", () => {
    const grants = bothStatements.filter(
      (s) => s.startsWith("alter default privileges") && / grant /.test(s)
    );
    expect(grants.sort()).toEqual(
      [
        "alter default privileges for role postgres in schema public grant execute on functions to ops_hub_app",
        "alter default privileges for role postgres in schema public grant usage on types to ops_hub_app",
      ].sort()
    );
  });

  it("only ever revokes from anon/authenticated/PUBLIC (ops_hub_app only on the new tables)", () => {
    const revokeTargets = [...bothCode.matchAll(/\brevoke all on ([^;']+?) from ([\w, ]+)/g)];
    expect(revokeTargets.length).toBeGreaterThan(0);
    for (const [, object, grantees] of revokeTargets) {
      const list = grantees.split(",").map((g) => g.trim());
      for (const g of list) {
        expect(["anon", "authenticated", "public", "ops_hub_app"]).toContain(g);
      }
      if (list.includes("ops_hub_app")) {
        expect(["public.profiles", "public.dashboard_members"]).toContain(object.trim());
      }
    }
  });

  it("creates no SECURITY DEFINER function and never uses service_role", () => {
    expect(noStrings(bothCode)).not.toContain("security definer");
    expect(bothCode).not.toContain("service_role");
    expect(rlsCode).toContain("p.prosecdef");
  });
});

describe("FreeScout tables are not touched (and so not regressed)", () => {
  it("only references freescout_user as an exclusion filter", () => {
    const refs = [...bothCode.matchAll(/[^\s]*freescout_user[^\s]*/g)].map((m) => m[0]);
    expect(refs.length).toBeGreaterThanOrEqual(3);
    for (const r of refs) {
      expect(r).toBe("'freescout_user'");
    }
    expect((bothCode.match(/<> 'freescout_user'/g) ?? []).length).toBe(refs.length);
  });

  it("never names a FreeScout table", () => {
    for (const t of ["conversations", "threads", "customers"]) {
      expect(bothCode).not.toMatch(new RegExp(`\\b${t}\\b`));
    }
  });
});

describe("LiteLLM is not touched (role-agnostic)", () => {
  it("never names a LiteLLM role, schema or table", () => {
    expect(bothCode).not.toContain("litellm");
    expect(bothCode).not.toContain("_prisma_migrations");
  });

  it("drops nothing except its own policies/trigger (no table, schema or role drops)", () => {
    const drops = bothStatements.filter((s) => /^drop /.test(s));
    for (const s of drops) {
      expect(s).toMatch(
        /^drop (policy|trigger) if exists \w+ on public\.(profiles|dashboard_members)$/
      );
    }
    expect(bothCode).not.toMatch(/\b(alter|drop|create) (role|schema|user)\b/);
    expect(bothCode).not.toContain("reassign owned");
  });
});

describe("post-apply verification and bootstrap files", () => {
  const adr = read(ADR_PATH);
  const verify = read(VERIFY_PATH);
  const appendix = adr.match(/```sql\n([\s\S]*?)```/);

  it("carries the whole ADR-0011 Appendix SQL block verbatim", () => {
    expect(appendix).not.toBeNull();
    expect(verify).toContain(appendix![1]);
  });

  it.each(["a", "b", "d"])("contains Appendix query (%s) byte-for-byte", (letter) => {
    const block = appendix![1];
    const start = block.indexOf(`-- (${letter}) `);
    expect(start).toBeGreaterThanOrEqual(0);
    const next = block.indexOf("\n-- (", start + 1);
    const query = block.slice(start, next === -1 ? undefined : next).trim();
    expect(query.length).toBeGreaterThan(50);
    expect(verify).toContain(query);
  });

  it("verification file is read-only (no DDL/DML outside comments)", () => {
    const c = code(verify);
    expect(c).not.toMatch(/\b(insert|update|delete|alter|drop|create|grant|revoke|truncate)\b /);
  });

  it("bootstrap template commits no email or uuid and refuses unedited placeholders", () => {
    const b = read(BOOTSTRAP_PATH);
    expect(b).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/);
    expect(b).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    const c = code(b);
    expect(c).toContain("raise exception 'edit the two placeholder values at the top first");
    expect(c).toContain("on conflict (user_id, project_id) do nothing");
    expect(c).toContain("values (v_user_ids[1], v_project_ids[1], 'owner')");
    expect(c).toContain(
      "and u.email_confirmed_at is not null and u.deleted_at is null and (u.banned_until is null or u.banned_until < now())"
    );
    expect(c).toContain(
      "if v_inserted = 1 then insert into public.audit_log (project_id, tenant_id, actor, action, resource_type, resource_id, payload) values (v_project_ids[1], null, 'founder:sql-editor', 'dashboard_member.granted', 'dashboard_member', v_user_ids[1], jsonb_build_object('role', 'owner'))"
    );
    expect(
      c.endsWith(
        "select count(*) as active_memberships from public.dashboard_members where disabled_at is null;"
      )
    ).toBe(true);
  });

  it("verification file carries the PR 2 pre-checks (owner inventory, name collision, (e))", () => {
    const c = code(verify);
    expect(c).toContain("group by 1, 2 order by 1, 2");
    expect(c).toContain(
      "select pg_get_userbyid(p.proowner) as owner, count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' group by 1 order by 1"
    );
    expect(c).toContain(
      "select to_regclass('public.profiles') as profiles, to_regclass('public.dashboard_members') as dashboard_members"
    );
  });
});
