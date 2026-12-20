import { expect, test } from "bun:test";
import { runtimeIdentity } from "#domain/runtime";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import {
  createIdleCompute,
  executionIdleMS,
  executionQuietMS,
  executionReviewMS,
} from "../../apps/kabiro/src/coding/runtime/idle";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import {
  sha,
  type TestDb,
  uid,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";

type Owned = Awaited<ReturnType<typeof fixture>>;

function withIdleHost<T>(
  run: (ctx: {
    database: TestDb;
    owned: Owned;
    track: (idle: ReturnType<typeof createIdleCompute>) => ReturnType<typeof createIdleCompute>;
  }) => Promise<T>,
): Promise<T> {
  return withTestDb(
    async (database) => {
      const tracked: ReturnType<typeof createIdleCompute>[] = [];
      let owned: Owned | undefined;
      try {
        owned = await fixture(undefined, undefined, database);
        return await run({
          database,
          owned,
          track: (idle) => {
            tracked.push(idle);
            return idle;
          },
        });
      } finally {
        for (const idle of tracked) await idle.close();
        owned?.restoreEnvironment();
      }
    },
    { endTimeout: 2 },
  );
}

test(
  "idle compute retains active/pending work, pauses ready workspaces under singleflight, and paginates fairly",
  () =>
    withIdleHost(async ({ database, owned, track }) => {
      let [claims, pauses] = [0, 0];
      const guardIdle = track(
        createIdleCompute(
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
        ),
      );
      await database.client`UPDATE kabiro.change SET session_state='working' WHERE id=${owned.changeID}`;
      await guardIdle.sweep();
      await database.client`UPDATE kabiro.change SET session_state='committed' WHERE id=${owned.changeID}`;
      const commandId = uid();
      await createChangeAdmission(database, buildModelID).admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId,
        text: "Work",
      });
      for (const state of ["pending", "dispatching", "running"] as const) {
        await database.client`UPDATE kabiro.agent_turn SET state=${state} WHERE command_id=${commandId}`;
        await guardIdle.sweep();
      }
      expect(claims).toBe(0);
      expect(
        (
          await database.client<
            { state: string }[]
          >`SELECT state FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`
        )[0]?.state,
      ).toBe("ready");
      await database.client`UPDATE kabiro.agent_turn SET state='completed' WHERE command_id=${commandId}`;
      await guardIdle.close();

      // Singleflight pause leaves Workspace source/approval intact + env window parsing.
      let idle = track(
        createIdleCompute(
          database,
          { isIdle: () => true },
          {
            async pause(id) {
              expect(id).toBe(owned.attemptID);
              await database.client`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${id}`;
              pauses++;
            },
          },
          1,
          1,
          0,
        ),
      );
      await Promise.all([idle.sweep(), idle.sweep()]);
      expect(pauses).toBe(1);
      expect(
        await database.client`SELECT id FROM kabiro.development_workspace WHERE change_id=${owned.changeID}`,
      ).toHaveLength(1);
      expect(
        await database.client`SELECT approved_requirement_revision_id FROM kabiro.ticket WHERE id=${owned.ticketID} AND approved_requirement_revision_id IS NOT NULL`,
      ).toHaveLength(1);
      expect([
        executionIdleMS({}),
        executionQuietMS({}),
        executionQuietMS({ KABIRO_EXECUTION_IDLE_MINUTES: "1" }),
        executionReviewMS({}),
        executionIdleMS({ KABIRO_EXECUTION_IDLE_MINUTES: "0" }),
      ]).toEqual([15 * 60_000, 5 * 60_000, 60_000, 10 * 60_000, 0]);
      expect(() => executionIdleMS({ KABIRO_EXECUTION_IDLE_MINUTES: "1441" })).toThrow("0–1440");

      // Pagination reaches the 65th attempt fairly.
      const tail = uid();
      await database.client`WITH users AS (
      INSERT INTO auth."user"(id,name,email,email_verified)
      SELECT gen_random_uuid(),'fairness-' || n,${owned.projectID} || '-' || n || '@fairness.test',true
      FROM generate_series(1,65) n RETURNING id,name
    ), workspaces AS (
      INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      SELECT gen_random_uuid(),${owned.projectID},'personal',users.id,'main',${sha("a")},${owned.userID} FROM users RETURNING id,owner_user_id
    ), prepared AS (
      SELECT CASE WHEN users.name='fairness-65' THEN ${tail}::uuid ELSE gen_random_uuid() END AS id,
        workspaces.id AS workspace_id, CASE WHEN users.name='fairness-65' THEN now() ELSE now()-interval '1 minute' END AS updated_at
      FROM workspaces JOIN users ON users.id=workspaces.owner_user_id
    )
    INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,generation,revision,state,created_by,updated_at,atespace,actor_name)
      SELECT id,${owned.projectID},workspace_id,1,${sha("a")},'ready',${owned.userID},updated_at,'fa-' || replace(id::text,'-',''),'runtime-' || replace(id::text,'-','') FROM prepared`;
      await idle.close();
      const checked = new Set<string>();
      idle = track(
        createIdleCompute(
          database,
          {
            isIdle: (id) => {
              checked.add(id);
              return id === tail;
            },
          },
          { pause: async (id) => expect(id).toBe(tail) },
          1,
          1,
          0,
        ),
      );
      await idle.sweep();
      await idle.sweep();
      expect([checked.has(tail), checked.size]).toEqual([true, 65]);
    }),
  60_000,
);

test.each(["pending", "accounting-wait", "recent-verdict", "old-verdict"] as const)(
  "idle review demand preserves active/recent Verification: %s",
  (kind) =>
    withIdleHost(async ({ database, owned, track }) => {
      const [verificationID, pending] = [uid(), kind === "pending" || kind === "accounting-wait"];
      await database.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,state,updated_at,completed_at,created_by,meta)
        VALUES(${verificationID},${owned.changeID},${sha("a")},1,1,${pending ? "pending" : "failed"},
          CASE WHEN ${kind === "recent-verdict"} THEN now() ELSE now()-interval '2 hours' END,
          CASE WHEN ${pending} THEN NULL ELSE now() END,${owned.userID},
          ${JSON.stringify({ runnerUuid: uid(), runnerToken: "tok", runnerJobHandle: `idle-${verificationID}` })}::text::jsonb)`;
      if (kind === "accounting-wait") {
        const attemptID = runtimeIdentity(verificationID, 1).attemptID;
        await database.client.begin(async (sql) => {
          await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,generation,revision,state,created_by,isolated_kind,verification_id,atespace,actor_name,compute_wait_reason)
            VALUES(${attemptID},${owned.projectID},1,${sha("a")},'starting',${owned.userID},'verification',${verificationID},${`fa-${attemptID.replaceAll("-", "")}`},${`runtime-${attemptID.replaceAll("-", "")}`},null)`;
          await sql`UPDATE kabiro.verification SET runtime_attempt_id=${attemptID} WHERE id=${verificationID}`;
        });
      }
      let [claims, pauses] = [0, 0];
      const idle = track(
        createIdleCompute(
          database,
          {
            isIdle: () => {
              claims++;
              return true;
            },
          },
          {
            pause: async (id) => {
              expect(id).toBe(owned.attemptID);
              pauses++;
            },
          },
          1,
          1,
          60_000,
        ),
      );
      await idle.sweep();
      const pausesWhenIdle = kind === "old-verdict";
      expect(claims).toBeGreaterThanOrEqual(pausesWhenIdle ? 1 : 0);
      expect(pauses).toBe(pausesWhenIdle ? 1 : 0);
    }),
  15_000,
);

test(
  "submitted Change idle sweep enforces warmth, failed-pause retry, and active-work guards",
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
          .client`UPDATE kabiro.change SET meta=meta||jsonb_build_object('committedAt',(now()-interval '31 minutes')::text), session_updated_at=now()-interval '31 minutes' WHERE id=${f.changeID}`;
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
        activeUse = false;
        await createChangeAdmission(f.database, buildModelID).admit(f.changeID, f.userID, {
          kind: "change-prompt",
          commandId: uid(),
          text: "New",
        });
        await cold.sweep();
        expect(paused).toEqual([]);
      } finally {
        await warm.close();
        await cold.close();
      }
    }),
  30_000,
);
