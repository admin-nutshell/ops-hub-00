import { Pool } from "pg";
import { inngest } from "./client";
import { createLazyPool } from "./utils";

// Project/tenant IDs read from env so the poller works with any project without code changes.
// Defaults are the legacy dev-placeholder UUIDs (ops-hub project / staging-support tenant).
// Production/DNC: set POLLING_PROJECT_ID + POLLING_TENANT_ID in Coolify ops-hub-app env vars.
// Seeded values: tts=00…0002, dnc=00…0020 (migration 20260627000000_t27_dnc_onboarding.sql).
export const STAGING_PROJECT_ID =
  process.env.POLLING_PROJECT_ID ?? "00000000-0000-0000-0000-000000000001";
export const STAGING_TENANT_ID =
  process.env.POLLING_TENANT_ID ?? "00000000-0000-0000-0000-000000000010";

// FreeScout status / state / thread-type constants (FreeScout v1.x Laravel source).
// Verified against: freescout-help-desk/freescout database migrations.
const FS_STATUS_ACTIVE = 1;
const FS_STATE_PUBLISHED = 2;
const FS_THREAD_TYPE_CUSTOMER = 1;

// The "already ingested" filter runs INSIDE the window, before the LIMIT, so the
// newest 100 conversations that still need a ticket are selected. (Filtering after the
// LIMIT meant 100 newer, already-ingested conversations could push an older
// unprocessed one out of the window and strand it; with a slow poll cadence that is
// far more likely.) Id + subject are picked first (cheap); bodies are read only for
// the selected rows, so a poll does not re-download every body (~2 GB/day egress
// when the old 1-minute poll did). A backlog above 100 drains 100 per poll.
export const POLL_CONVERSATIONS_SQL = `
  WITH recent AS (
    SELECT c.id, c.subject
      FROM conversations c
     WHERE c.status = $3
       AND c.state  = $4
       AND NOT EXISTS (
         SELECT 1 FROM tickets tk WHERE tk.freescout_conversation_id = c.id
       )
     ORDER BY c.id DESC
     LIMIT 100
  )
  SELECT
    r.id::text AS conv_id,
    r.subject,
    (SELECT t.body
       FROM threads t
      WHERE t.conversation_id = r.id
        AND t.type  = $1
        AND t.state = $2
      ORDER BY t.id ASC
      LIMIT 1) AS body
  FROM recent r
  ORDER BY r.id DESC
`;

export type InsertedTicket = {
  id: string;
  freescout_conversation_id: string;
};

type PollResult = {
  polled: number;
  inserted: InsertedTicket[];
};

const _opsPool = createLazyPool("OPS_HUB_APP_LOGIN_URL");
export function getPool(): Pool {
  return _opsPool.get();
}
export function _resetPool(mock?: Pool): void {
  _opsPool.reset(mock);
}

export const pollFreeScout = inngest.createFunction(
  // Every 6 hours (was every minute). Inngest's free Hobby plan allows 50,000
  // executions a month and counts every scheduled run, even one that finds
  // nothing; a 1-minute poll on both prod and staging alone used ~half the
  // quota. Trade-off: a support email can wait up to 6 hours before a
  // ticket exists (and before the SLA/triage clocks start). Acceptable only while
  // there are no live customers; tighten to */15 before real support email flows. The selection query is "conversations not yet in tickets",
  // so the cadence does not affect correctness, only latency.
  { id: "freescout-poll", retries: 2, triggers: [{ cron: "0 */6 * * *" }] },
  async ({
    step,
  }: {
    step: Parameters<Parameters<typeof inngest.createFunction>[1]>[0]["step"];
  }) => {
    // Fail-closed: only one ops-hub environment should poll the shared FreeScout
    // mailbox at a time (dedup is on freescout_conversation_id globally, not
    // scoped per environment). Set POLLING_ENABLED=true on exactly one
    // environment's Coolify env vars — currently ops-hub-prod. See T-54.
    if (process.env.POLLING_ENABLED !== "true") {
      return { polled: 0, inserted: 0 };
    }

    const result: PollResult = await step.run("poll-and-insert", async () => {
      const client = await getPool().connect();
      try {
        await client.query("BEGIN");
        // GUC must be transaction-local (is_local=true) for pooler safety.
        await client.query("SELECT set_config('app.current_tenant', $1, true)", [
          STAGING_TENANT_ID,
        ]);
        await client.query("SELECT set_config('app.current_project', $1, true)", [
          STAGING_PROJECT_ID,
        ]);

        // Read the newest 100 active published conversations that have no ticket yet,
        // with the first customer thread body (see POLL_CONVERSATIONS_SQL).
        const { rows: convRows } = await client.query<{
          conv_id: string; // pg returns bigint as string
          subject: string;
          body: string | null;
        }>(POLL_CONVERSATIONS_SQL, [
          FS_THREAD_TYPE_CUSTOMER,
          FS_STATE_PUBLISHED,
          FS_STATUS_ACTIVE,
          FS_STATE_PUBLISHED,
        ]);

        const inserted: InsertedTicket[] = [];
        for (const row of convRows) {
          const { rows: newRows } = await client.query<InsertedTicket>(
            `
            INSERT INTO tickets
              (project_id, tenant_id, title, body, severity, freescout_conversation_id)
            VALUES ($1, $2, $3, $4, 'P3', $5::bigint)
            ON CONFLICT (freescout_conversation_id) DO NOTHING
            RETURNING id, freescout_conversation_id::text
          `,
            [
              STAGING_PROJECT_ID,
              STAGING_TENANT_ID,
              (row.subject ?? "").trim() || "(no subject)",
              row.body ?? null,
              row.conv_id,
            ]
          );
          inserted.push(...newRows);
        }

        await client.query("COMMIT");
        return { polled: convRows.length, inserted };
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    });

    if (result.inserted.length > 0) {
      await step.sendEvent(
        "dispatch-triage-events",
        result.inserted.map((t) => ({
          name: "ops-hub/ticket.triage" as const,
          data: {
            ticket_id: t.id,
            freescout_conversation_id: t.freescout_conversation_id,
            project_id: STAGING_PROJECT_ID,
            tenant_id: STAGING_TENANT_ID,
          },
        }))
      );
    }

    return { polled: result.polled, inserted: result.inserted.length };
  }
);
