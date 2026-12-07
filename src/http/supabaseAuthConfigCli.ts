/**
 * ADR-0011 PR 3 — CLI wrapper around `supabaseAuthConfig.ts`, run by two
 * GitHub Actions workflows after `pnpm build`:
 *
 *   node dist/http/supabaseAuthConfigCli.js check-key
 *     env: CHECK_SUPABASE_URL, CHECK_SUPABASE_KEY
 *     -> exit 0 only for a well-formed project URL + a PUBLIC key.
 *   node dist/http/supabaseAuthConfigCli.js check-settings <file.json>
 *     -> exit 0 only if the saved /auth/v1/settings response passes.
 *
 * Output is safe for public CI logs: never a key value or URL, only
 * pass/fail, key kind, lengths and settings field names.
 */
import { readFileSync } from "node:fs";
import {
  classifySupabaseKey,
  evaluateAuthSettings,
  validateSupabaseUrl,
} from "./supabaseAuthConfig";

export function runCli(
  argv: string[],
  env: NodeJS.ProcessEnv,
  out: (line: string) => void
): number {
  const [cmd, file] = argv;

  if (cmd === "check-key") {
    const url = validateSupabaseUrl(env.CHECK_SUPABASE_URL);
    if (!url.ok) {
      out(`FAIL url: ${url.reason}`);
      return 1;
    }
    out("OK   url: well-formed Supabase project URL");
    const key = classifySupabaseKey(env.CHECK_SUPABASE_KEY, url.projectRef);
    if (!key.ok) {
      out(`FAIL key: ${key.reason}`);
      return 1;
    }
    out(`OK   key: public key, kind=${key.kind}, length=${env.CHECK_SUPABASE_KEY?.length ?? 0}`);
    return 0;
  }

  if (cmd === "check-settings") {
    if (!file) {
      out("FAIL usage: check-settings <file.json>");
      return 2;
    }
    let body: unknown;
    try {
      body = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      out("FAIL settings: response is not valid JSON");
      return 1;
    }
    const result = evaluateAuthSettings(body);
    if (result.ok) {
      out(
        "PASS settings: sign-up disabled, email is the only provider, anonymous sign-ins off, confirm email on"
      );
      return 0;
    }
    for (const f of result.failures) out(`FAIL ${f}`);
    return 1;
  }

  out("FAIL usage: check-key | check-settings <file.json>");
  return 2;
}

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2), process.env, (line) => console.log(line));
}
