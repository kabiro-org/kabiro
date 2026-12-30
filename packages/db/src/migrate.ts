import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createDatabase } from "./client";
import { installationSetting } from "./schema";
import { waitForDatabase } from "./wait";

const localBaseline = resolve(import.meta.dir, "../migrations/0001_baseline.sql");
const baselineFile = existsSync(localBaseline)
  ? localBaseline
  : resolve("packages/db/migrations/0001_baseline.sql");

export async function runMigrations() {
  const { client, db } = createDatabase(1);
  try {
    await waitForDatabase(client);
    const [existing] = await client<{ present: boolean }[]>`
      SELECT to_regclass('kabiro.project') IS NOT NULL AS present
    `;
    let applied = false;
    if (!existing?.present) {
      await client.unsafe(await readFile(baselineFile, "utf8"));
      applied = true;
    } else {
      await client.begin(async (tx) => {
        await tx`ALTER TABLE kabiro.ticket ADD COLUMN IF NOT EXISTS criteria_count integer NOT NULL DEFAULT 0`;
        // Invalid historical drafts are not requirements. Guard the cast before parsing them.
        await tx`WITH counts AS (SELECT id, CASE
          WHEN jsonb_typeof((CASE WHEN pg_input_is_valid(current_content, 'jsonb') THEN current_content::jsonb END)->'acceptanceCriteria') = 'array'
          THEN jsonb_array_length(current_content::jsonb->'acceptanceCriteria') ELSE 0 END AS count
          FROM kabiro.ticket WHERE criteria_count = 0 AND current_content IS NOT NULL)
          UPDATE kabiro.ticket SET criteria_count = counts.count FROM counts
          WHERE ticket.id = counts.id AND counts.count > 0`;
        await tx`DROP INDEX IF EXISTS kabiro.ticket_merge_queue_idx`;
        await tx.unsafe(`
          CREATE INDEX IF NOT EXISTS ticket_merge_queue_idx ON kabiro.ticket (project_id, delivery_queued_at, created_at, id) WHERE delivery_approval IS NOT NULL AND delivery_queued_at IS NOT NULL AND merge_sha IS NULL;
          CREATE INDEX IF NOT EXISTS ticket_active_change_idx ON kabiro.ticket (project_id, created_at) WHERE branch_name IS NOT NULL AND merge_sha IS NULL AND trashed_at IS NULL;
          CREATE INDEX IF NOT EXISTS ticket_project_delivered_idx ON kabiro.ticket (project_id, delivered_at, id) WHERE delivered_at IS NOT NULL;
          CREATE INDEX IF NOT EXISTS ticket_project_trashed_idx ON kabiro.ticket (project_id, trashed_at) WHERE trashed_at IS NOT NULL;
          CREATE INDEX IF NOT EXISTS workspace_project_created_idx ON kabiro.workspace (project_id, created_at);
          CREATE INDEX IF NOT EXISTS workspace_active_actor_idx ON kabiro.workspace (project_id, created_at) WHERE actor_uid IS NOT NULL;
          CREATE INDEX IF NOT EXISTS review_feedback_open_ticket_idx ON kabiro.review_feedback (ticket_id) WHERE state <> 'resolved'::text;
          CREATE INDEX IF NOT EXISTS review_feedback_media_idx ON kabiro.review_feedback (media_id) WHERE media_id IS NOT NULL;
          CREATE INDEX IF NOT EXISTS review_media_evidence_idx ON kabiro.review_media (ticket_id, commit_sha, created_at, id) WHERE review_id IS NOT NULL;
          CREATE INDEX IF NOT EXISTS verification_ticket_created_idx ON kabiro.verification (ticket_id, created_at);
          CREATE INDEX IF NOT EXISTS inbox_item_item_key_idx ON kabiro.inbox_item (item_key);
          CREATE INDEX IF NOT EXISTS inbox_item_target_kind_idx ON kabiro.inbox_item (target_id, kind) WHERE target_id IS NOT NULL;
        `);
        const constraints = new Set(
          (
            await tx<{ conname: string }[]>`
          SELECT conname FROM pg_constraint WHERE conrelid = 'kabiro.ticket'::regclass
        `
          ).map((row) => row.conname),
        );
        // Enforce future writes without making upgrades fail on unrelated historical rows.
        for (const [name, predicate] of [
          ["ticket_criteria_count_check", "criteria_count >= 0"],
          [
            "ticket_state_check",
            "state IN ('inbox','backlog','ready','in-progress','cancelled','done')",
          ],
          ["ticket_delivery_pair_check", "(merge_sha IS NULL) = (delivered_at IS NULL)"],
          [
            "ticket_queue_active_check",
            "delivery_queued_at IS NULL OR (delivery_approval IS NOT NULL AND merge_sha IS NULL)",
          ],
          [
            "ticket_queue_pair_check",
            "merge_sha IS NOT NULL OR ((delivery_approval IS NULL) = (delivery_queued_at IS NULL))",
          ],
          [
            "ticket_delivered_state_check",
            "merge_sha IS NULL OR (state = 'done' AND branch_name IS NOT NULL)",
          ],
          [
            "ticket_approved_content_check",
            "requirement_approved_at IS NULL OR current_content IS NOT NULL",
          ],
        ] as const) {
          if (!constraints.has(name))
            await tx.unsafe(
              `ALTER TABLE kabiro.ticket ADD CONSTRAINT ${name} CHECK (${predicate}) NOT VALID`,
            );
        }
      });
    }
    await db
      .insert(installationSetting)
      .values([{ key: "attachment_storage", payload: { id: crypto.randomUUID() } }])
      .onConflictDoNothing();
    return { applied: applied ? ["0001_baseline.sql"] : [], total: 1 };
  } finally {
    await client.end();
  }
}

if (import.meta.main) {
  const result = await runMigrations();
  if (result.applied.length > 0) console.log(`Applied baseline: ${result.applied.join(", ")}`);
}
