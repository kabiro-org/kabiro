import { afterAll, beforeAll, expect, test } from "bun:test";
import postgres from "postgres";
import { createDatabase } from "#db/client";
import { verificationEnvironment } from "../../scripts/testing/test-prerequisites";
import {
  seedProjectGraph,
  seedTicket,
  spawnText,
  uid,
  withEnvSync,
} from "../fixtures/integration-helpers";
import { ownedTestDatabase, resolveTestPostgres } from "../fixtures/postgres-server";

let sharedServer: Awaited<ReturnType<typeof resolveTestPostgres>> | undefined;
let schemaTarget: Awaited<ReturnType<typeof ownedTestDatabase>>;
let schemaClient: ReturnType<typeof postgres>;
let projectID: string;
let userID: string;
beforeAll(async () => {
  sharedServer = await resolveTestPostgres();
  schemaTarget = await ownedTestDatabase(sharedServer.identity, uid(), "template0");
  expect((await runMigrate(schemaTarget.url)).exitCode).toBe(0);
  schemaClient = postgres(schemaTarget.url, { max: 1 });
  ({ userId: userID, projectId: projectID } = await seedProjectGraph(schemaClient));
}, 60_000);
afterAll(async () => {
  await schemaClient?.end({ timeout: 2 });
  await schemaTarget?.dispose();
  const server = sharedServer;
  sharedServer = undefined;
  await server?.dispose();
}, 60_000);

test.each([
  ["negative criteria", "criteria_count = -1", "ticket_criteria_count_check"],
  ["unknown state", "state = 'unknown'", "ticket_state_check"],
  [
    "merge without delivery",
    "merge_sha = 'merge', state = 'done', branch_name = 'branch'",
    "ticket_delivery_pair_check",
  ],
  ["delivery without merge", "delivered_at = now()", "ticket_delivery_pair_check"],
  ["queue without approval", "delivery_queued_at = now()", "ticket_queue_active_check"],
  ["approval without queue", "delivery_approval = '{}'::jsonb", "ticket_queue_pair_check"],
  [
    "merged queued change",
    "merge_sha = 'merge', delivered_at = now(), state = 'done', branch_name = 'branch', delivery_approval = '{}'::jsonb, delivery_queued_at = now()",
    "ticket_queue_active_check",
  ],
  [
    "delivered wrong state",
    "merge_sha = 'merge', delivered_at = now(), branch_name = 'branch'",
    "ticket_delivered_state_check",
  ],
  [
    "delivered without branch",
    "merge_sha = 'merge', delivered_at = now(), state = 'done'",
    "ticket_delivered_state_check",
  ],
  ["approved without content", "requirement_approved_at = now()", "ticket_approved_content_check"],
] as const)("Ticket invariant rejects %s", async (_label, patch, constraint) => {
  const id = await seedTicket(schemaClient, projectID, userID);
  try {
    await expect(
      schemaClient.unsafe(`UPDATE kabiro.ticket SET ${patch} WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: "23514", constraint_name: constraint });
  } finally {
    await schemaClient`DELETE FROM kabiro.ticket WHERE id=${id}`;
  }
});

test.each([
  [
    "workspace_project_created_idx",
    "SELECT project_id, created_at FROM kabiro.workspace WHERE project_id = $1 ORDER BY created_at",
  ],
  [
    "ticket_merge_queue_idx",
    "SELECT project_id, delivery_queued_at, created_at, id FROM kabiro.ticket WHERE project_id = $1 AND delivery_approval IS NOT NULL AND delivery_queued_at IS NOT NULL AND merge_sha IS NULL ORDER BY delivery_queued_at, created_at, id",
  ],
  ["inbox_item_item_key_idx", "SELECT item_key FROM kabiro.inbox_item WHERE item_key = $1"],
  [
    "ticket_active_change_idx",
    "SELECT project_id, created_at FROM kabiro.ticket WHERE project_id = $1 AND branch_name IS NOT NULL AND merge_sha IS NULL AND trashed_at IS NULL ORDER BY created_at",
  ],
  [
    "review_feedback_open_ticket_idx",
    "SELECT ticket_id, count(*) FROM kabiro.review_feedback WHERE ticket_id = $1 AND state <> 'resolved' GROUP BY ticket_id",
  ],
] as const)("PostgreSQL recognizes and can use %s", async (index, statement) => {
  await schemaClient.begin(async (tx) => {
    await tx`SET LOCAL enable_seqscan = off`;
    const plan = await tx.unsafe(`EXPLAIN (FORMAT JSON) ${statement}`, [projectID]);
    expect(JSON.stringify(plan)).toContain(index);
  });
});

const runMigrate = (url: string) =>
  spawnText([process.execPath, "--no-env-file", "packages/db/src/migrate.ts"], {
    env: { ...verificationEnvironment(process.env), DATABASE_URL: url },
  });

test("baseline schema applies cleanly and is idempotent", async () => {
  if (!sharedServer) throw new Error("Owned test PostgreSQL server is not initialized");
  const target = await ownedTestDatabase(sharedServer.identity, uid(), "template0");
  const client = postgres(target.url, { max: 1 });
  try {
    const first = await runMigrate(target.url);
    expect(first.exitCode, first.stderr).toBe(0);

    const second = await runMigrate(target.url);
    expect(second.exitCode, second.stderr).toBe(0);

    const rows = await client<{ key: string }[]>`
      SELECT key FROM kabiro.installation_setting ORDER BY key
    `;
    expect(rows.map((r) => r.key)).toEqual(["attachment_storage"]);

    const installed =
      await client`SELECT conname FROM pg_constraint WHERE conrelid='kabiro.ticket'::regclass AND contype='c'`;
    expect(installed).toHaveLength(7);

    const db = withEnvSync({ DATABASE_URL: target.url }, () => createDatabase({ max: 1 }));
    try {
      const ping = await db.client<{ ok: number }[]>`SELECT 1 AS ok`;
      expect(ping[0]?.ok).toBe(1);
    } finally {
      await db.client.end({ timeout: 2 });
    }
  } finally {
    await client.end({ timeout: 2 });
    await target.dispose();
  }
}, 60_000);
