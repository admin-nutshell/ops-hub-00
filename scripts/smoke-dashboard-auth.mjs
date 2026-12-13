#!/usr/bin/env node
// ADR-0011 PR 4a/4b — four-mode smoke test of the BUILT dashboard (standalone
// output, the same `node web/server.js` the Docker image runs).
//
// It starts the server once per mode with fake, non-secret config (no
// database, no reachable Supabase) and checks the proxy-level behaviour:
// status codes, redirect targets, and that no Set-Cookie is ever sent.
//
// Usage (from the repo root, after building the dashboard):
//   pnpm --filter ops-hub-dashboard build
//   cp -r web/.next/static web/.next/standalone/web/.next/static
//   node scripts/smoke-dashboard-auth.mjs [path/to/standalone]
// Inside the Docker image (no repo needed beyond this file):
//   docker run --rm -v "$PWD/scripts:/s:ro" --entrypoint node <image> /s/smoke-dashboard-auth.mjs /app
//
// Exit code 0 = every expectation met; 1 = a mismatch (printed); 2 = setup error.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? "web/.next/standalone");
const server = join(root, "web", "server.js");
if (!existsSync(server)) {
  console.error(`setup: ${server} not found (build the dashboard first)`);
  process.exit(2);
}

const PORT = Number(process.env.SMOKE_PORT ?? 3999);
const BASE = `http://127.0.0.1:${PORT}`;
const PUBLIC = "https://ops-dashboard-staging.inatechshell.ca";
// Fake, obviously non-secret values, assembled at runtime.
const FAKE_KEY = "sb_" + "publishable_" + "SMOKETESTONLY0000";
const FAKE_PROJECT = "11111111-2222-3333-4444-555555555555";

const MODES = {
  "off (today: nothing else set)": {
    env: { DASHBOARD_AUTH: "off" },
    expect: {
      "/": [200],
      "/settings": [200],
      "/login": [404],
      "/?token_hash=x&type=recovery": [200],
      "/auth/confirm?token_hash=x": [404],
      "/auth/set-password": [404],
      "/forgot-password": [404],
      "/profile": [200],
      "POST /api/settings/sla": [400],
      "POST /api/profile/display-name": [403],
    },
  },
  "off + staging-like config": {
    env: {
      DASHBOARD_AUTH: "off",
      DASHBOARD_PUBLIC_URL: PUBLIC,
      SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co",
      SUPABASE_PUBLISHABLE_KEY: FAKE_KEY,
      POLLING_PROJECT_ID: FAKE_PROJECT,
    },
    expect: {
      "/": [200],
      "/settings": [200],
      "/login": [200, undefined, "same-origin"],
      "/?token_hash=x&type=recovery": [303, "/login", "no-referrer"],
      "/auth/confirm?token_hash=x": [200, undefined, "strict-origin"],
      "/auth/set-password": [200, undefined, "same-origin"],
      "/forgot-password": [200, undefined, "same-origin"],
      "/profile": [200],
      "POST /api/settings/sla": [400],
      "POST /api/profile/display-name": [403],
    },
  },
  "unset flag (= enforce), no config": {
    env: {},
    expect: {
      "/": [503],
      "/settings": [503],
      "/login": [503],
      "/?token_hash=x&type=recovery": [503],
      "/auth/confirm?token_hash=x": [503],
      "/auth/set-password": [503],
      "/forgot-password": [503],
      "/profile": [503],
      "POST /api/settings/sla": [503],
      "POST /api/profile/display-name": [503],
    },
  },
  "enforce, full config": {
    env: {
      DASHBOARD_AUTH: "enforce",
      DASHBOARD_PUBLIC_URL: PUBLIC,
      DASHBOARD_ALLOWED_ORIGINS: PUBLIC,
      SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co",
      SUPABASE_PUBLISHABLE_KEY: FAKE_KEY,
      POLLING_PROJECT_ID: FAKE_PROJECT,
    },
    expect: {
      "/": [303, "/login", "no-referrer"],
      "/settings": [303, "/login?next=%2Fsettings", "no-referrer"],
      // same-origin on auth pages: under no-referrer the sign-in POST would
      // carry `Origin: null` and be refused (ADR-0011 PR 4 notes, F5).
      "/login": [200, undefined, "same-origin"],
      "/?token_hash=x&type=recovery": [303, "/login", "no-referrer"],
      // PR 4b: the email-link page renders (never consumes the token) with
      // strict-origin; a shape-invalid and a well-shaped hash both get 200.
      "/auth/confirm?token_hash=x": [200, undefined, "strict-origin"],
      "/auth/confirm?token_hash=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&type=invite":
        [200, undefined, "strict-origin"],
      // No session, no marker: the N9 gate refuses, the page still renders.
      "/auth/set-password": [200, undefined, "same-origin"],
      // PR 5: the request page is public (and reveals nothing); the profile
      // and its write route are behind the session check.
      "/forgot-password": [200, undefined, "same-origin"],
      "/profile": [303, "/login?next=%2Fprofile", "no-referrer"],
      "POST /api/settings/sla": [401],
      "POST /api/profile/display-name": [401],
    },
  },
};

// Strip anything from the parent environment that could change the result.
const STRIP = /^(DASHBOARD_|SUPABASE_|POLLING_|OPS_HUB_APP_LOGIN_URL$|NEXT_PUBLIC_)/;
function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!STRIP.test(k)) env[k] = v;
  return {
    ...env,
    ...extra,
    PORT: String(PORT),
    HOSTNAME: "127.0.0.1",
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listening() {
  try {
    await fetch(`${BASE}/_next/static/does-not-exist`, { redirect: "manual" });
    return true;
  } catch {
    return false;
  }
}

async function waitUp() {
  for (let i = 0; i < 60; i += 1) {
    try {
      await fetch(`${BASE}/_next/static/does-not-exist`, { redirect: "manual" });
      return true;
    } catch {
      await sleep(250);
    }
  }
  return false;
}

let failures = 0;
let setupFailed = false;
for (const [label, mode] of Object.entries(MODES)) {
  // Never test a server this script did not start (a leftover on the port).
  if (await listening()) {
    console.error(`setup: something is already listening on port ${PORT} (set SMOKE_PORT)`);
    process.exit(2);
  }
  const child = spawn(process.execPath, [server], {
    cwd: root,
    env: cleanEnv(mode.env),
    stdio: "ignore",
  });
  try {
    if (!(await waitUp())) {
      console.error(`setup: server did not start for mode "${label}"`);
      setupFailed = true;
      break; // the finally below stops the child before we exit
    }
    for (const [req, [wantStatus, wantLoc, wantReferrer]] of Object.entries(mode.expect)) {
      const [method, path] = req.startsWith("POST ") ? ["POST", req.slice(5)] : ["GET", req];
      // The profile write gets valid JSON and a same-host Origin, so under `off`
      // it reaches its own "needs a signed-in member" 403 (not a 400 on an empty body).
      const init =
        path === "/api/profile/display-name"
          ? {
              method,
              redirect: "manual",
              headers: { "content-type": "application/json", origin: BASE },
              body: JSON.stringify({ display_name: "Smoke" }),
            }
          : { method, redirect: "manual" };
      const res = await fetch(`${BASE}${path}`, init);
      const loc = res.headers.get("location");
      const locPath = loc ? new URL(loc, BASE).pathname + new URL(loc, BASE).search : null;
      const cookies = res.headers.getSetCookie?.() ?? [];
      const ok =
        res.status === wantStatus &&
        (wantLoc === undefined || locPath === wantLoc) &&
        (wantReferrer === undefined || res.headers.get("referrer-policy") === wantReferrer) &&
        cookies.length === 0;
      if (!ok) failures += 1;
      console.log(
        `${ok ? "ok  " : "FAIL"} [${label}] ${method} ${path} -> ${res.status}${locPath ? ` ${locPath}` : ""} referrer-policy=${res.headers.get("referrer-policy") ?? "-"} set-cookie=${cookies.length}` +
          (ok
            ? ""
            : `  (want ${wantStatus}${wantLoc ? ` ${wantLoc}` : ""}${wantReferrer ? ` ${wantReferrer}` : ""}, set-cookie=0)`)
      );
    }
  } finally {
    // Wait for the server to exit so the next mode never talks to this one.
    const exited = new Promise((r) => child.once("exit", r));
    child.kill();
    await Promise.race([exited, sleep(5000)]);
  }
}

if (setupFailed) process.exit(2);
console.log(
  failures === 0 ? "smoke: all four modes as expected" : `smoke: ${failures} mismatch(es)`
);
process.exit(failures === 0 ? 0 : 1);
