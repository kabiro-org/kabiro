import { expect, test } from "bun:test";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { prepareBuildRun } from "../../apps/kabiro/src/agents/agent/prepare-run";
import {
  createIdleCompute,
  executionIdleMS,
  executionQuietMS,
  executionReviewMS,
} from "../../apps/kabiro/src/coding/runtime/idle";
import { seedTicketWorkspace, sha, uid, withTestDb } from "../fixtures/integration-helpers";

const buildModelID = process.env["KABIRO_AGENT_MODEL_ID"] ?? "kabiro-coding-model";

test(
  "idle compute retains active/pending work, pauses ready workspaces under singleflight, and respects env windows",
  () =>
    withTestDb(
      async (database) => {
        const owned = await seedTicketWorkspace(database);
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
              await database.client`UPDATE kabiro.workspace SET state='paused' WHERE id=${id}`;
              pauses++;
            },
          },
          1,
          1,
          0,
        );
        try {
          const prepared = await prepareBuildRun(
            database,
            owned.changeID,
            owned.userID,
            { kind: "change-prompt", commandId: uid(), text: "Work" },
            { model: buildModelID },
          );
          activeRuns.start(prepared.run);
          await guard.sweep();
          expect(claims).toBe(0);
          activeRuns.finish(prepared.run.id);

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
          activeRuns.clearProject(owned.projectID);
          await guard.close();
          await idle.close();
        }
      },
      { endTimeout: 2 },
    ),
  30_000,
);

test(
  "submitted Change idle sweep enforces review warmth, pending verification retention, and failed-pause retry",
  () =>
    withTestDb(async (database) => {
      const f = await seedTicketWorkspace(database);
      const commit = sha("d");
      await database.client`UPDATE kabiro.ticket SET head_sha=${commit}, delivery_state='verifying', updated_at=now() WHERE id=${f.changeID}`;
      await database.client`INSERT INTO kabiro.verification(id,ticket_id,commit_sha,pr_number,action_run_id,created_by,state,summary,completed_at,review_id,review_state) VALUES(${uid()},${f.changeID},${commit},1,1,${f.userID},'succeeded','Owned exact CI',now(),${uid()},'pending')`;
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
          .client`UPDATE kabiro.ticket SET updated_at=now()-interval '31 minutes' WHERE id=${f.changeID}`;
        await f.database
          .client`UPDATE kabiro.verification SET updated_at=now()-interval '31 minutes' WHERE ticket_id=${f.changeID}`;
        await f.database
          .client`INSERT INTO kabiro.verification(id,ticket_id,commit_sha,pr_number,created_by,state) SELECT ${uid()},${f.changeID},${sha("a")},1,created_by,'pending' FROM kabiro.ticket WHERE id=${f.changeID}`;
        await warm.sweep();
        expect(paused).toEqual([]);
        await f.database
          .client`UPDATE kabiro.verification SET state='cancelled',completed_at=now(),updated_at=now()-interval '31 minutes' WHERE ticket_id=${f.changeID}`;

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
