import { expect, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import {
  createIdleCompute,
  executionIdleMS,
  executionQuietMS,
  executionReviewMS,
} from "../../apps/kabiro/src/coding/runtime/idle";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { sha, uid, withOwnedResource, withTestDb } from "../fixtures/integration-helpers";

test(
  "idle compute retains active/pending work, pauses ready workspaces under singleflight, and respects env windows",
  () =>
    withTestDb(
      async (database) => {
        const owned = await fixture(undefined, undefined, database);
        let [claims, pauses] = [0, 0];
        const guard = createIdleCompute(
          database,
          {
            isIdle: () => {
              claims++;
              return true;
            },
          },
          {
            pause: async () => {
              throw new Error("Active work must not stop");
            },
          },
          1,
          1,
          0,
        );
        const idle = createIdleCompute(
          database,
          { isIdle: () => true },
          {
            pause: async (id) => {
              expect(id).toBe(owned.attemptID);
              await database.client`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${id}`;
              pauses++;
            },
          },
          1,
          1,
          0,
        );
        try {
          await database.client`UPDATE kabiro.change SET session_state='working' WHERE id=${owned.changeID}`;
          await guard.sweep();
          await database.client`UPDATE kabiro.change SET session_state='committed' WHERE id=${owned.changeID}`;
          const commandId = uid();
          await createChangeAdmission(database, buildModelID).admit(owned.changeID, owned.userID, {
            kind: "change-prompt",
            commandId,
            text: "Work",
          });
          for (const state of ["pending", "dispatching", "running"] as const) {
            await database.client`UPDATE kabiro.agent_turn SET state=${state} WHERE command_id=${commandId}`;
            await guard.sweep();
          }
          expect(claims).toBe(0);
          await database.client`UPDATE kabiro.agent_turn SET state='completed' WHERE command_id=${commandId}`;

          // Singleflight pause leaves workspace source & approval intact.
          await Promise.all([idle.sweep(), idle.sweep()]);
          expect(pauses).toBe(1);
          expect([
            executionIdleMS({}),
            executionQuietMS({}),
            executionQuietMS({ KABIRO_EXECUTION_IDLE_MINUTES: "1" }),
            executionReviewMS({}),
          ]).toEqual([15 * 60_000, 5 * 60_000, 60_000, 10 * 60_000]);
          expect(() => executionIdleMS({ KABIRO_EXECUTION_IDLE_MINUTES: "1441" })).toThrow(
            "0–1440",
          );
        } finally {
          await guard.close();
          await idle.close();
          owned.restoreEnvironment();
        }
      },
      { endTimeout: 2 },
    ),
  30_000,
);

test(
  "submitted Change idle sweep enforces review warmth, pending verification retention, and failed-pause retry",
  () =>
    withOwnedResource(candidateReviewFixture, async (f) => {
      const paused: string[] = [];
      let [rejectPause, activeUse] = [false, false];
      const makeIdle = (reviewMS = 0) =>
        createIdleCompute(
          f.database,
          { isIdle: () => !activeUse },
          {
            async pause(id) {
              paused.push(id);
              if (rejectPause) throw new Error("Pause unavailable");
            },
          },
          1,
          1,
          reviewMS,
        );
      const [warm, cold] = [makeIdle(30 * 60_000), makeIdle(0)];
      try {
        await warm.sweep();
        expect(paused).toEqual([]);
        await f.database
          .client`UPDATE kabiro.change SET committed_at=now()-interval '31 minutes', session_updated_at=now()-interval '31 minutes' WHERE id=${f.changeID}`;
        await f.database
          .client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,created_by,state) SELECT ${uid()},${f.changeID},${sha("a")},1,created_by,'pending' FROM kabiro.change WHERE id=${f.changeID}`;
        await warm.sweep();
        expect(paused).toEqual([]);
        await f.database
          .client`UPDATE kabiro.verification SET state='cancelled',completed_at=now(),updated_at=now()-interval '31 minutes' WHERE change_id=${f.changeID}`;

        rejectPause = true;
        await expect(cold.sweep()).rejects.toThrow("Pause unavailable");
        rejectPause = false;
        paused.length = 0;
        await Promise.all([cold.sweep(), cold.sweep()]);
        expect(paused).toEqual([f.attemptID]);

        paused.length = 0;
        activeUse = true;
        await cold.sweep();
        expect(paused).toEqual([]);
      } finally {
        await warm.close();
        await cold.close();
      }
    }),
  30_000,
);
