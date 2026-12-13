import "server-only";
import type { Pool } from "pg";
// Cross-package import, same convention as web/lib/queries.ts (T-59): all
// write SQL and all payload validation lives in src/, never here. This file
// only binds the shared write functions to a request's origin headers +
// server-pinned scope, and re-exports the error type routes need for status
// mapping — route.ts files should import ONLY from this module, never reach
// across the package boundary themselves.
import { createLazyPool } from "../../src/inngest/utils";
import {
  parseAllowedOrigins,
  resolveWriteScope,
  resolveProductWriteScope,
  type OriginCheckInput,
} from "../../src/http/dashboardWriteGuards";
import {
  updateSlaConfig,
  validateSlaPatch,
  upsertModelRouting,
  validateModelRoutingInput,
  toggleFeatureFlag,
  validateFeatureFlagInput,
  SettingsWriteError,
  ValidationError,
} from "../../src/metrics/settingsWrite";
import { triggerRepoInspect } from "../../src/metrics/repoInspect";
import { triggerVulnDetect } from "../../src/metrics/vulnDetect";
import { triggerFixAuthor, validateFixAuthorTriggerInput } from "../../src/metrics/fixAuthor";
import { isTrustedAuthOrigin, parseAuthMode } from "../../src/http/dashboardAuth";
import {
  DISPLAY_NAME_MESSAGES,
  ProfileNotMemberError,
  updateDisplayName,
  validateDisplayName,
} from "../../src/http/dashboardProfile";
import { resolveWriteActor } from "../../src/http/dashboardAuditActor";
import { requireMember } from "./auth";

export { SettingsWriteError, ValidationError };

const _pool = createLazyPool("OPS_HUB_APP_LOGIN_URL");
function pool(): Pool {
  return _pool.get();
}

// CSRF/Origin defense — 403 as a SettingsWriteError so route handlers use one
// error-mapping code path for every failure mode (origin, scope, validation,
// not-found, schema-not-ready all funnel through SettingsWriteError).
class OriginRejectedError extends SettingsWriteError {
  constructor() {
    super("request origin is not trusted", 403);
    this.name = "OriginRejectedError";
  }
}

class ScopeUnavailableError extends SettingsWriteError {
  constructor() {
    super(
      "dashboard write scope is not configured (POLLING_PROJECT_ID / POLLING_TENANT_ID unset)",
      503
    );
    this.name = "ScopeUnavailableError";
  }
}

class ProductScopeUnavailableError extends SettingsWriteError {
  constructor() {
    super("dashboard product write scope is not configured (DASHBOARD_PRODUCT_ID unset)", 503);
    this.name = "ProductScopeUnavailableError";
  }
}

export type RequestOriginInfo = Pick<
  OriginCheckInput,
  "originHeader" | "refererHeader" | "requestHost"
>;

// ADR-0011 C5: under DASHBOARD_AUTH=enforce the origin allowlist is
// mandatory (no same-host fallback; unset means every write is refused).
// Under `off` this is exactly today's isTrustedOrigin check.
function assertTrustedOrigin(origin: RequestOriginInfo): void {
  const allowed = isTrustedAuthOrigin(
    parseAuthMode(process.env.DASHBOARD_AUTH),
    origin,
    parseAllowedOrigins(process.env.DASHBOARD_ALLOWED_ORIGINS)
  );
  if (!allowed) {
    throw new OriginRejectedError();
  }
}

// ADR-0011 §1 — the membership gate on every route-handler binding (a proxy
// can be bypassed). Under DASHBOARD_AUTH=off requireMember() returns at once
// with no lookup, so writes behave exactly as today.
//
// ADR-0011 PR 6 — returns the audit actor for the write: "dashboard" under
// `off` (unchanged), `user:<uuid>` for a signed-in member. It is derived ONLY
// from the server-verified session (requireMember), never from the request
// body or headers.
async function assertMember(): Promise<string> {
  const decision = resolveWriteActor(await requireMember());
  if (!decision.ok) throw new SettingsWriteError(decision.message, decision.status);
  return decision.actor;
}

function requireScope() {
  const scope = resolveWriteScope();
  if (!scope) {
    throw new ScopeUnavailableError();
  }
  return scope;
}

function requireProductScope() {
  const scope = resolveProductWriteScope();
  if (!scope) {
    throw new ProductScopeUnavailableError();
  }
  return scope;
}

export async function writeSlaConfig(rawPayload: unknown, origin: RequestOriginInfo) {
  const actor = await assertMember();
  assertTrustedOrigin(origin);
  const scope = requireScope();
  const patch = validateSlaPatch(rawPayload);
  return updateSlaConfig(pool(), scope, patch, actor);
}

export async function writeModelRouting(rawPayload: unknown, origin: RequestOriginInfo) {
  const actor = await assertMember();
  assertTrustedOrigin(origin);
  const scope = requireScope();
  const input = validateModelRoutingInput(rawPayload);
  return upsertModelRouting(pool(), { projectId: scope.projectId }, input, actor);
}

export async function writeFeatureFlagToggle(rawPayload: unknown, origin: RequestOriginInfo) {
  const actor = await assertMember();
  assertTrustedOrigin(origin);
  const scope = requireScope();
  const input = validateFeatureFlagInput(rawPayload);
  return toggleFeatureFlag(pool(), { projectId: scope.projectId }, input, actor);
}

// Product-domain reboot (S1) — dispatches ops-hub/repo.inspect.requested for
// the dashboard's configured pilot product. No request body (no client input
// at all — the product id is server-pinned, never client-supplied) and no
// DB pool: see triggerRepoInspect's doc comment for why this path never
// touches the database directly.
export async function triggerRepoInspectRequest(origin: RequestOriginInfo) {
  await assertMember();
  assertTrustedOrigin(origin);
  const scope = requireProductScope();
  return triggerRepoInspect(scope.productId);
}

// Product-domain reboot (S2) — dispatches ops-hub/vuln.detect.requested for
// the dashboard's configured pilot product. Same shape as
// triggerRepoInspectRequest above (no request body, product id server-pinned
// via resolveProductWriteScope, no DB pool — see triggerVulnDetect's doc
// comment for why this path never touches the database directly).
export async function triggerVulnDetectRequest(origin: RequestOriginInfo) {
  await assertMember();
  assertTrustedOrigin(origin);
  const scope = requireProductScope();
  return triggerVulnDetect(scope.productId);
}

// Product-domain reboot (S3) — dispatches ops-hub/fix.author.requested for
// one finding. Unlike the two triggers above, this one carries a request
// body (the finding to propose a fix for) — validated in
// src/metrics/fixAuthor.ts, never trusted raw. Product id is still
// server-pinned via resolveProductWriteScope, same as every other write
// surface; a forged/foreign finding id is a no-op skip inside the Inngest
// function, not a cross-product read from this route.
export async function triggerFixAuthorRequest(rawPayload: unknown, origin: RequestOriginInfo) {
  await assertMember();
  assertTrustedOrigin(origin);
  const scope = requireProductScope();
  const input = validateFixAuthorTriggerInput(rawPayload);
  return triggerFixAuthor(scope.productId, input.findingId);
}

// ADR-0011 PR 5 — the Profile page's display-name write. The user id comes
// ONLY from the validated session (requireMember), never from the body; the
// project is the server-pinned one. Under DASHBOARD_AUTH=off there is no
// user, so the write is refused (stricter than a no-op). The body must be
// exactly { "display_name": string }.
export async function writeDisplayName(rawPayload: unknown, origin: RequestOriginInfo) {
  await assertMember();
  assertTrustedOrigin(origin);
  const gate = await requireMember();
  if (gate.kind !== "member") {
    throw new SettingsWriteError("the profile needs a signed-in member", 403);
  }
  const scope = requireScope();
  if (
    typeof rawPayload !== "object" ||
    rawPayload === null ||
    Array.isArray(rawPayload) ||
    Object.keys(rawPayload).length !== 1 ||
    !("display_name" in rawPayload)
  ) {
    throw new ValidationError('body must be exactly { "display_name": string }');
  }
  const name = validateDisplayName((rawPayload as { display_name: unknown }).display_name);
  if (!name.ok) throw new ValidationError(DISPLAY_NAME_MESSAGES[name.reason]);
  try {
    const r = await updateDisplayName(
      pool(),
      { projectId: scope.projectId, userId: gate.userId },
      name.value
    );
    return { changed: r.changed, display_name: r.after };
  } catch (err) {
    if (err instanceof ProfileNotMemberError) throw new SettingsWriteError("forbidden", 403);
    throw err;
  }
}
