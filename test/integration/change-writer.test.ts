import { describe, expect, test } from "bun:test";
import { runtimeIdentity } from "#domain/runtime";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentController } from "../../apps/kabiro/src/agents/agent/controller";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import type { RuntimeAttemptView } from "../../apps/kabiro/src/coding/runtime/types";
import { createChangeWriterController } from "../../apps/kabiro/src/coding/writer/writer-controller";
import {
  claimAgentWriterIn,
  workspaceWriteAuthorityIn,
} from "../../apps/kabiro/src/platform/access/change-writer";
import { buildModelID, fixture, guardWriterCoordination } from "../fixtures/change-agent-turns";
import { envForgejoClient } from "../fixtures/forge";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";
import { fixtureValue } from "../fixtures/value";

type OwnedFixture = Awaited<ReturnType<typeof fixture>>;
type WriterOptions = Parameters<typeof createChangeWriterController>[0];

const uid = () => crypto.randomUUID();

async function withOwned<T>(fn: (owned: OwnedFixture) => Promise<T>) {
  const owned = await fixture();
  try {
    return await fn(owned);
  } finally {
    await owned.dispose();
  }
}

async function withIsolatedOwned<T>(fn: (owned: OwnedFixture) => Promise<T>) {
  const processFixture = await kabiroProcess();
  const owned = await fixture(undefined, undefined, processFixture.connect());
  try {
    return await fn(owned);
  } finally {
    try {
      await owned.dispose();
    } finally {
      await processFixture.dispose();
    }
  }
}

function writerOpts(
  owned: OwnedFixture,
  overrides: {
    [K in keyof Omit<WriterOptions, "database" | "agentUsername">]?:
      | Omit<WriterOptions, "database" | "agentUsername">[K]
      | undefined;
  } = {},
): WriterOptions {
  const opts: WriterOptions = {
    database: owned.database,
    agentUsername: "owned-control",
    stopDeadlineMs: 1,
    runtime: { stop: async () => {}, get: async () => ({ state: "stopped" }) },
    stopAgent: async () => {},
    protect: async () => {},
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete opts[key as keyof WriterOptions];
    else (opts as Record<string, unknown>)[key] = value;
  }
  return opts;
}

test(
  "Agent writer claim shares rollback and increments the native epoch without losing its retained fence",
  () =>
    withOwned(async (owned) => {
      const sql = owned.database.client;
      await sql`UPDATE kabiro.change SET writer_epoch=9007199254740993,
      meta=meta || jsonb_build_object('writerFenceRequired', true),writer_fence_attempt_id=${owned.attemptID},
      writer_updated_at='2026-11-20 00:00:00.000123+00' WHERE id=${owned.changeID}`;
      const read =
        () => sql`SELECT writer_state AS state,writer_epoch::text AS epoch,meta->>'writerTurnId' AS turn_id,COALESCE((meta->>'writerFenceRequired')::boolean, false) AS fence_required,writer_fence_attempt_id AS fence_attempt_id,writer_updated_at::text AS updated_at
      FROM kabiro.change WHERE id=${owned.changeID}`;
      const before = await read();
      const turnID = uid();
      await expect(
        sql.begin(async (tx) => {
          await claimAgentWriterIn(tx, owned.changeID, turnID, owned.userID);
          const [writer] =
            await tx`SELECT writer_state AS state,writer_epoch::text AS epoch,meta->>'writerTurnId' AS turn_id,COALESCE((meta->>'writerFenceRequired')::boolean, false) AS fence_required,writer_fence_attempt_id AS fence_attempt_id
          FROM kabiro.change WHERE id=${owned.changeID}`;
          expect(writer).toMatchObject({
            state: "agent-preparing",
            epoch: "9007199254740994",
            turn_id: turnID,
            fence_required: true,
            fence_attempt_id: owned.attemptID,
          });
          throw new Error("Owned writer rollback");
        }),
      ).rejects.toThrow("Owned writer rollback");
      expect(await read()).toEqual(before);
      expect(owned.requests()).toBe(0);
    }),
  30_000,
);

test.each(["continue", "stop"] as const)(
  "an admitted Build waits for previous writer teardown before %s without a new command",
  (action) =>
    withIsolatedOwned(async (owned) => {
      const sql = owned.database.client;
      const admission = createChangeAdmission(owned.database, buildModelID);
      const turns = createAgentTurnStore(owned.database);
      let stopped = false;
      let stopCalls = 0;
      let starts = 0;
      const grants: string[][] = [];
      const writers = createChangeWriterController(
        writerOpts(owned, {
          runtime: {
            stop: async () => {
              stopCalls++;
              await sql`UPDATE kabiro.runtime_attempt SET state='stopping' WHERE id=${owned.attemptID} AND state='ready'`;
            },
            get: async () => ({ state: stopped ? "stopped" : "stopping" }),
          },
          fenceSource: async () => {},
          protect: async (_changeID, w) => {
            grants.push([...w]);
          },
        }),
      );
      const replacementID = runtimeIdentity(owned.workspaceID, 2).attemptID;
      const controller = createAgentController(
        owned.database,
        owned.hub,
        {
          startPersisted: async () => {
            starts++;
            expect(
              await recordUncreatedWorkspaceAttempt(owned.database, {
                workspaceID: owned.workspaceID,
                generation: 2,
                createdBy: owned.userID,
                parentHash: "b".repeat(64),
                childHash: "c".repeat(64),
                connectorURL: "wss://owned-build.kabiro.invalid/internal/runtime-connect",
              }),
            ).toBe(replacementID);
            await sql`UPDATE kabiro.change SET runtime_attempt_id=${replacementID} WHERE id=${owned.changeID}`;
            return null;
          },
        },
        undefined,
        writers,
      );
      try {
        const first = await admission.admit(owned.changeID, owned.userID, {
          kind: "change-start",
          commandId: uid(),
        });
        await owned.writers.prepareAgent(owned.changeID, first.turn.id);
        const claimed = await turns.claimPending(first.turn.id);
        if (!claimed?.ownerToken) throw Error("Owned predecessor lease missing");
        await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${first.turn.id}`;
        expect(
          await turns.failPending(first.turn.id, claimed.ownerToken, "Owned known failure"),
        ).toBe(true);
        await sql`UPDATE kabiro.change SET session_state='failed',session_active_turn_id=${first.turn.id},meta=meta || jsonb_build_object('sessionLastError', 'Owned known failure'::text) WHERE id=${owned.changeID}`;
        const commandID = uid();
        await controller.prompt(
          owned.changeID,
          "Continue the retained source",
          owned.userID,
          commandID,
        );
        const pending = await eventually(
          async () =>
            (
              await sql<{ id: string; state: string; owner: string | null }[]>`
                SELECT id,state,owner_token AS owner FROM kabiro.agent_turn WHERE command_id=${commandID}`
            )[0],
          (turn) => stopCalls > 0 && !!turn && turn.owner === null,
          "Writer handoff did not release its bounded observation",
        );
        expect(pending?.state).toBe("pending");
        expect(await controller.get(owned.changeID, undefined, false)).toMatchObject({
          state: "starting",
          lastError: null,
        });
        expect(owned.requests()).toBe(0);
        expect(starts).toBe(0);
        expect(grants.at(-1)).toEqual([]);
        await controller.dispatchReadyPending();
        expect(owned.requests()).toBe(0);
        expect(stopCalls).toBe(1);
        if (action === "stop") await controller.stop(owned.changeID);
        stopped = true;
        await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
        owned.acceptResponse();
        owned.release();
        await controller.dispatchReadyPending();
        if (action === "stop") {
          expect((await owned.turn(commandID))?.state).toBe("stopped");
          expect(owned.requests()).toBe(0);
          expect(starts).toBe(0);
          return;
        }
        await eventually(
          async () => owned.requests(),
          (count) => count === 1,
          "Confirmed teardown did not continue the same admitted Build",
        );
        expect((await owned.turn(commandID))?.id).toBe(pending?.id);
        expect(starts).toBe(1);
        expect(grants.at(-1)).toEqual(["owned-control"]);
        await controller.dispatchReadyPending();
        expect(owned.requests()).toBe(1);
      } finally {
        owned.release();
        await controller.shutdown();
      }
    }),
  30_000,
);

test.each(["active", "failed"] as const)(
  "retrying an assigned startup failure on a %s Change fences its old Sandbox before granting a new Agent writer",
  (changeState) =>
    withIsolatedOwned(async (owned) => {
      const sql = owned.database.client;
      const turns = createAgentTurnStore(owned.database);
      const admission = createChangeAdmission(owned.database, "kabiro-coding-model");
      const grants: string[][] = [];
      const stops: string[] = [];
      let stopped = false;
      const options = writerOpts(owned, {
        runtime: {
          stop: async (attemptID) => {
            stops.push(attemptID);
          },
          get: async () => ({ state: stopped ? "stopped" : "stopping" }),
        },
        protect: async (_changeID, w) => {
          grants.push([...w]);
        },
      });
      const first = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-start",
        commandId: uid(),
      });
      await createChangeWriterController(options).prepareAgent(owned.changeID, first.turn.id);
      const claimed = await turns.claimPending(first.turn.id);
      if (!claimed?.ownerToken) throw new Error("Owned startup turn lease missing");
      await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${first.turn.id}`;
      expect(
        await turns.failPending(first.turn.id, claimed.ownerToken, "Owned Sandbox startup failed"),
      ).toBe(true);
      await sql`UPDATE kabiro.change SET session_state='failed',session_active_turn_id=${first.turn.id},meta=meta || jsonb_build_object('sessionLastError', 'Owned Sandbox startup failed'::text) WHERE id=${owned.changeID}`;
      if (changeState === "failed") {
        await sql`INSERT INTO kabiro.operation(
          id,kind,scope_type,scope_id,idempotency_key,state,payload,result,completed_at)
          SELECT ${uid()},'delivery.branch_create','change',id::text,
            'delivery.branch_create:change:'||id::text||':create-branch','succeeded',
            jsonb_build_object(
              'changeId',id::text,'repositoryOwner','owned','repositoryName','retry',
              'branchName',branch_name,'startSha',base_sha,'attemptCount',1,'leaseGeneration',0,'reconcileAfter',NULL),
            jsonb_build_object('observedHeadSha',base_sha),now() FROM kabiro.change WHERE id=${owned.changeID}`;
        await sql`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${owned.attemptID}`;
        await sql`UPDATE kabiro.change SET state='failed' WHERE id=${owned.changeID}`;
      }
      const retry = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-start",
        commandId: uid(),
      });
      const controller = createChangeWriterController(options);
      expect(await controller.prepareAgent(owned.changeID, retry.turn.id)).toBe(false);
      expect(stops).toEqual([owned.attemptID]);
      expect(grants.at(-1)).toEqual([]);
      expect((await turns.get(first.turn.id))?.state).toBe("failed");
      expect((await turns.get(retry.turn.id))?.state).toBe("pending");
      expect((await controller.view(owned.changeID, owned.userID)).state).toBe("agent-preparing");
      stopped = true;
      await createChangeWriterController(options).prepareAgent(owned.changeID, retry.turn.id);
      expect(grants.at(-1)).toEqual(["owned-control"]);
      expect(stops.every((id) => id === owned.attemptID)).toBe(true);
      expect((await controller.view(owned.changeID, owned.userID)).state).toBe("agent");
    }),
  30_000,
);

test(
  "an uncertain predecessor cannot be replaced even when its Session reports failure",
  () =>
    withIsolatedOwned(async (owned) => {
      const turns = createAgentTurnStore(owned.database);
      const admission = createChangeAdmission(owned.database, "kabiro-coding-model");
      const first = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-start",
        commandId: uid(),
      });
      await owned.writers.prepareAgent(owned.changeID, first.turn.id);
      const claimed = await turns.claimPending(first.turn.id);
      if (!claimed?.ownerToken) throw new Error("Owned turn lease missing");
      expect(await turns.beginDispatch(first.turn.id, claimed.ownerToken)).not.toBeNull();
      expect(
        await turns.settle(
          first.turn.id,
          claimed.ownerToken,
          "uncertain",
          "Owned ambiguous outcome",
        ),
      ).toBe(true);
      await owned.database
        .client`UPDATE kabiro.change SET session_state='failed',session_active_turn_id=${first.turn.id} WHERE id=${owned.changeID}`;
      await expect(
        admission.admit(owned.changeID, owned.userID, { kind: "change-start", commandId: uid() }),
      ).rejects.toThrow();
      expect((await turns.get(first.turn.id))?.state).toBe("uncertain");
      expect(
        (
          await owned.database
            .client`SELECT meta->>'writerTurnId' AS turn_id FROM kabiro.change WHERE id=${owned.changeID}`
        )[0]?.["turn_id"],
      ).toBe(first.turn.id);
    }),
  30_000,
);

test(
  "observing settled work never takes editing; explicit takeover retains its fences and rejects stale completion",
  () =>
    withIsolatedOwned(async (owned) => {
      let stopping = 0;
      let failProtection = true;
      const options = writerOpts(owned, {
        runtime: {
          stop: async () => {
            stopping++;
          },
          get: async () => ({ state: "stopped" }),
        },
        stopAgent: async () => {
          throw new Error("Completed work needs no Agent Stop");
        },
        protect: async () => {
          if (failProtection) throw new Error("Owned protection response lost");
        },
      });
      const admission = createChangeAdmission(owned.database, "kabiro-coding-model");
      const turns = createAgentTurnStore(owned.database);
      const complete = async (id: string) => {
        const claimed = await turns.claimPending(id);
        if (!claimed?.ownerToken) throw new Error("Owned turn lease missing");
        expect(await turns.beginDispatch(id, claimed.ownerToken)).not.toBeNull();
        expect(await turns.markRunning(id, claimed.ownerToken, async () => {})).toBe(true);
        expect(
          await turns.settle(id, claimed.ownerToken, "completed", "Owned completed work"),
        ).toBe(true);
      };
      const first = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId: uid(),
        text: "First work",
      });
      failProtection = false;
      const controller = createChangeWriterController(options);
      await controller.prepareAgent(owned.changeID, first.turn.id);
      const initialEpoch = String((await controller.view(owned.changeID, owned.userID)).epoch);
      await complete(first.turn.id);
      failProtection = true;
      const observed = await controller.view(owned.changeID, owned.userID);
      expect(observed).toMatchObject({ state: "agent", canWrite: false });
      expect(String(observed.epoch)).toBe(initialEpoch);
      expect(stopping).toBe(0);
      expect(
        await owned.database.client`SELECT id AS command_id FROM kabiro.audit_event
        WHERE kind='access.change_editing_decision' AND scope_type='change' AND scope_id=${owned.changeID}`,
      ).toHaveLength(0);
      await expect(
        controller.takeOver(
          owned.changeID,
          owned.userID,
          uid(),
          undefined,
          undefined,
          observed.epoch,
        ),
      ).rejects.toThrow("protection response lost");
      const pending = await controller.view(owned.changeID, owned.userID);
      expect(pending).toMatchObject({ state: "handoff", canWrite: false });
      expect(stopping).toBe(0);
      failProtection = false;
      const recovered = createChangeWriterController(options);
      expect(
        (
          await recovered.takeOver(
            owned.changeID,
            owned.userID,
            fixtureValue(pending.commandID, "pending.commandID"),
          )
        ).canWrite,
      ).toBe(true);
      expect(stopping).toBe(1);
      const second = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId: uid(),
        text: "Next work",
      });
      await recovered.prepareAgent(owned.changeID, second.turn.id);
      const stopsBeforeStale = stopping;
      expect(
        (await recovered.takeOver(owned.changeID, owned.userID, uid(), initialEpoch)).state,
      ).toBe("agent");
      expect(stopping).toBe(stopsBeforeStale);
      await complete(second.turn.id);
      const guarded = guardWriterCoordination(owned.database.coordination);
      const guardedController = createChangeWriterController({
        ...options,
        database: { ...owned.database, coordination: guarded.coordination },
      });
      const key = `change-writer-operation:${owned.changeID}`;
      const outer = guarded.coordination();
      try {
        await outer`SELECT pg_advisory_lock(hashtextextended(${key}, 0))`;
        await expect(
          guardedController.takeOver(owned.changeID, owned.userID, uid(), initialEpoch),
        ).rejects.toThrow("Reentrant writer coordination lock");
        expect(guarded.heldKeys).toEqual([key]);
      } finally {
        try {
          await outer`SELECT pg_advisory_unlock(hashtextextended(${key}, 0))`;
        } finally {
          await outer.end({ timeout: 1 });
        }
      }
      const beforeStale = guarded.acquisitions;
      expect(
        (await guardedController.takeOver(owned.changeID, owned.userID, uid(), initialEpoch)).state,
      ).toBe("agent");
      expect(guarded.acquisitions).toBe(beforeStale + 1);
      expect(guarded.heldKeys).toEqual([]);
      const latest = await recovered.view(owned.changeID, owned.userID);
      expect(latest).toMatchObject({ state: "agent", canWrite: false });
      expect(stopping).toBe(stopsBeforeStale);
      expect(
        (
          await recovered.takeOver(
            owned.changeID,
            owned.userID,
            uid(),
            undefined,
            undefined,
            latest.epoch,
          )
        ).canWrite,
      ).toBe(true);
      expect(stopping).toBe(stopsBeforeStale + 1);
    }),
  30_000,
);

test.each(["confirmed", "native-running", "generic-paused"] as const)(
  "Ticket writer accepts only independently confirmed native paused compute: %s",
  (observation) =>
    withOwned(async (owned) => {
      const native: NonNullable<RuntimeAttemptView["native"]> = {
        engine: "substrate",
        actorUID: uid(),
        state: observation === "native-running" ? "ACTOR_STATE_RUNNING" : "ACTOR_STATE_SUSPENDED",
        coldRestart: true,
        portable: false,
      };
      const grants: string[][] = [];
      let stops = 0;
      const controller = createChangeWriterController(
        writerOpts(owned, {
          stopDeadlineMs: 0,
          runtime: {
            stop: async () => {
              stops++;
            },
            get: async () => ({
              state: "paused",
              ...(observation === "generic-paused" ? {} : { native }),
            }),
          },
          stopAgent: async () => {
            throw new Error("Settled Session must not be stopped again");
          },
          protect: async (_changeID, w) => {
            grants.push([...w]);
          },
        }),
      );
      const commandID = uid();
      if (observation === "confirmed") {
        expect(await controller.takeOver(owned.changeID, owned.userID, commandID)).toMatchObject({
          state: "human",
          canWrite: true,
          stopPending: false,
        });
        const turnID = uid();
        await owned.database.client.begin((sql) =>
          claimAgentWriterIn(sql, owned.changeID, turnID, owned.userID),
        );
        expect(await controller.prepareAgent(owned.changeID, turnID)).toBe(true);
        expect(grants.at(-1)).toEqual(["owned-control"]);
        expect(stops).toBe(2);
      } else {
        await expect(controller.takeOver(owned.changeID, owned.userID, commandID)).rejects.toThrow(
          "compute has not stopped",
        );
        expect(await controller.status(owned.changeID, owned.userID)).toMatchObject({
          state: "handoff",
          canWrite: false,
        });
        expect(grants.at(-1)).toEqual([]);
      }
      expect(stops).toBeGreaterThan(0);
      expect(owned.requests()).toBe(0);
      expect(owned.interrupts()).toBe(0);
    }),
  60_000,
);

test(
  "native paused compute settles an assigned Agent Stop cleanly during takeover",
  () =>
    withOwned(async (owned) => {
      const admission = createChangeAdmission(owned.database, buildModelID);
      const stop = createChangeAgentStop(owned.database, owned.hub);
      let stopCompute = 0;
      const controller = createChangeWriterController(
        writerOpts(owned, {
          stopDeadlineMs: 0,
          runtime: {
            stop: async () => {
              stopCompute++;
            },
            get: async () => ({
              state: "paused",
              native: {
                engine: "substrate",
                state: "ACTOR_STATE_SUSPENDED",
                coldRestart: true,
                portable: false,
              },
            }),
          },
          stopAgent: async (changeID) => {
            await stop.persist(changeID);
            expect(await stop.confirm(changeID)).toBe(true);
          },
        }),
      );
      const admitted = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId: uid(),
        text: "Assigned input settles cleanly on paused takeover",
      });
      const sql = owned.database.client;
      await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${admitted.turn.id}`;
      await sql`UPDATE kabiro.change SET session_state='working',session_active_turn_id=${admitted.turn.id} WHERE id=${owned.changeID}`;
      await sql`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${owned.attemptID}`;
      expect(await controller.takeOver(owned.changeID, owned.userID, uid())).toMatchObject({
        state: "human",
        canWrite: true,
        stopPending: false,
      });
      expect(stopCompute).toBe(1);
      expect(owned.requests()).toBe(0);
      expect(owned.interrupts()).toBe(0);
      expect(owned.commitCalls).toEqual([]);
    }),
  60_000,
);

test(
  "failed bootstrap takeover tears down exact compute before confirming an unsubmitted Agent Stop",
  () =>
    withIsolatedOwned(async (owned) => {
      const sql = owned.database.client;
      const stop = createChangeAgentStop(owned.database, owned.hub);
      const events: string[] = [];
      await sql`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${owned.attemptID}`;
      await sql`UPDATE kabiro.change SET session_state='failed',meta=meta || jsonb_build_object('sessionNativeSessionConfirmedAt', NULL::text, 'sessionImplementationSessionConfirmedAt', NULL::text) WHERE id=${owned.changeID}`;
      const writers = createChangeWriterController(
        writerOpts(owned, {
          stopDeadlineMs: undefined,
          runtime: {
            stop: async (attemptID) => {
              expect(attemptID).toBe(owned.attemptID);
              events.push("compute-stopped");
              await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${attemptID}`;
            },
            get: async (attemptID) =>
              (
                await sql<
                  { state: string }[]
                >`SELECT state FROM kabiro.runtime_attempt WHERE id=${attemptID}`
              )[0] ?? null,
          },
          stopAgent: async (changeID) => {
            await stop.persist(changeID);
            events.push(
              (await stop.confirm(changeID)) ? "agent-stop-confirmed" : "agent-stop-pending",
            );
          },
          fenceSource: async () => {
            events.push("source-fenced");
          },
          protect: async (_changeID, w) => {
            events.push(w.length ? "human-protected" : "branch-fenced");
          },
        }),
      );
      expect(await writers.takeOver(owned.changeID, owned.userID, uid())).toMatchObject({
        state: "human",
        canWrite: true,
      });
      expect(events.indexOf("source-fenced")).toBeLessThan(events.indexOf("compute-stopped"));
      expect(events.indexOf("branch-fenced")).toBeLessThan(events.indexOf("compute-stopped"));
      expect(events.indexOf("compute-stopped")).toBeLessThan(
        events.indexOf("agent-stop-confirmed"),
      );
      expect(events.indexOf("agent-stop-confirmed")).toBeLessThan(
        events.indexOf("human-protected"),
      );
      expect(owned.requests()).toBe(0);
      expect(owned.interrupts()).toBe(0);
      expect(
        (
          await sql<
            { stop_pending: boolean }[]
          >`SELECT session_stop_pending AS stop_pending FROM kabiro.change WHERE id=${owned.changeID}`
        )[0]?.stop_pending,
      ).toBe(false);
    }),
  60_000,
);

test(
  "Ticket writer fences saves, requires settled Stop and compute teardown, and retains handoff across restart",
  () =>
    withIsolatedOwned(async (owned) => {
      const sql = owned.database.client;
      let stopped = false;
      let stopConfirmed = false;
      let stopping = 0;
      const branches: string[][] = [];
      const options = writerOpts(owned, {
        runtime: {
          stop: async () => {
            stopping++;
          },
          get: async () => ({ state: stopped ? "stopped" : "stopping" }),
        },
        stopAgent: async () => {
          await sql`UPDATE kabiro.change SET session_state='stopped',session_stop_pending=${!stopConfirmed} WHERE id=${owned.changeID}`;
        },
        protect: async (_changeID, w) => {
          branches.push([...w]);
        },
      });
      let controller = createChangeWriterController(options);
      const commandID = uid();
      const [workspace] = await sql<
        { id: string }[]
      >`SELECT id FROM kabiro.development_workspace WHERE change_id=${owned.changeID}`;
      if (!workspace) throw new Error("Owned workspace missing");
      const checkWrite = () =>
        sql.begin((tx) => workspaceWriteAuthorityIn(tx, workspace.id, owned.userID));
      await expect(checkWrite()).rejects.toThrow("observation-only");
      await sql`UPDATE kabiro.change SET session_state='working' WHERE id=${owned.changeID}`;
      await expect(controller.takeOver(owned.changeID, owned.userID, commandID)).rejects.toThrow(
        "confirmed Agent Stop",
      );
      expect(stopping).toBe(0);
      expect(await controller.view(owned.changeID, owned.userID)).toMatchObject({
        state: "handoff",
        canWrite: false,
      });
      controller = createChangeWriterController(options);
      await expect(controller.takeOver(owned.changeID, owned.userID, uid())).rejects.toThrow(
        "already in progress",
      );
      stopConfirmed = true;
      await expect(controller.takeOver(owned.changeID, owned.userID, commandID)).rejects.toThrow(
        "compute has stopped",
      );
      expect(stopping).toBe(1);
      stopped = true;
      await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
      expect(await controller.view(owned.changeID, owned.userID)).toMatchObject({
        state: "human",
        canWrite: true,
      });
      await checkWrite();
      const turnID = uid();
      await sql.begin((tx) => claimAgentWriterIn(tx, owned.changeID, turnID, owned.userID));
      await expect(checkWrite()).rejects.toThrow("observation-only");
      stopped = false;
      expect(await controller.prepareAgent(owned.changeID, turnID)).toBe(false);
      expect(await controller.view(owned.changeID, owned.userID)).toMatchObject({
        state: "agent-preparing",
        canWrite: false,
      });
      stopped = true;
      await controller.prepareAgent(owned.changeID, turnID);
      expect(await controller.view(owned.changeID, owned.userID)).toMatchObject({
        state: "agent",
        canWrite: false,
      });
      expect(branches.at(-1)).toEqual(["owned-control"]);
    }),
  30_000,
);

test.each(["source", "branch", "compute"] as const)(
  "an interrupted editing release resumes its exact intent after %s recovery without another command",
  (failure) =>
    withIsolatedOwned(async (owned) => {
      const sql = owned.database.client;
      let releasing = false;
      let unavailable = true;
      let stopCalls = 0;
      const fences: string[] = [];
      const interrupt = (stage: string) => {
        if (releasing && unavailable && failure === stage)
          throw new Error(`Owned ${stage} observation unavailable`);
      };
      const options = writerOpts(owned, {
        runtime: {
          stop: async () => {
            interrupt("compute");
            stopCalls++;
          },
          get: async () => ({ state: "stopped" }),
        },
        fenceSource: async (_changeID, epoch, writable) => {
          expect(writable).toBe(false);
          interrupt("source");
          fences.push(epoch);
        },
        protect: async (_changeID, w) => {
          interrupt("branch");
          if (releasing) expect(w).toEqual([]);
        },
      });
      await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${owned.changeID}`;
      const controller = createChangeWriterController(options);
      const human = await controller.takeOver(owned.changeID, owned.userID, uid());
      releasing = true;
      const commandID = uid();
      await expect(
        controller.release(owned.changeID, owned.userID, commandID, human.epoch),
      ).rejects.toThrow(`Owned ${failure} observation unavailable`);
      expect(await controller.status(owned.changeID, owned.userID)).toMatchObject({
        state: "handoff",
        canWrite: false,
        commandID,
        handoffKind: "release",
      });
      unavailable = false;
      const recovered = createChangeWriterController(options);
      const stopsBefore = stopCalls;
      const fencesBefore = fences.length;
      await expect(recovered.view(owned.changeID, uid())).rejects.toThrow();
      expect(stopCalls).toBe(stopsBefore);
      expect(fences).toHaveLength(fencesBefore);
      expect(await recovered.view(owned.changeID, owned.userID)).toMatchObject({
        state: "unassigned",
        canWrite: false,
        epoch: human.epoch + 2,
      });
      const stopped = stopCalls;
      expect(
        await recovered.release(owned.changeID, owned.userID, commandID, human.epoch),
      ).toMatchObject({ state: "unassigned", canWrite: false });
      expect(stopCalls).toBe(stopped);
      expect(fences.at(-1)).toBe(String(human.epoch + 1));
      const [decisions] = await sql<{ count: number }[]>`
        SELECT count(*)::integer AS count FROM kabiro.audit_event
        WHERE kind='access.change_editing_decision' AND id=${commandID}
          AND payload->>'kind'='release' AND (payload->>'fromEpoch')::bigint=${human.epoch}`;
      expect(decisions?.count).toBe(1);
    }),
  30_000,
);

test(
  "duplicate takeover commands cannot stop newly acquired compute, and Agent preparation waits for teardown",
  () =>
    withIsolatedOwned(async (owned) => {
      const sql = owned.database.client;
      let stopping = 0;
      let state = "ready";
      const stopEntered = Promise.withResolvers<void>();
      const releaseStop = Promise.withResolvers<void>();
      const sourceFences: string[] = [];
      const options = writerOpts(owned, {
        stopDeadlineMs: 1_000,
        runtime: {
          stop: async () => {
            stopping++;
            stopEntered.resolve();
            await releaseStop.promise;
            state = "stopped";
          },
          get: async () => ({ state }),
        },
        fenceSource: async (_changeID, epoch) => {
          sourceFences.push(epoch);
        },
      });
      try {
        await sql`UPDATE kabiro.change SET session_state='committed' WHERE id=${owned.changeID}`;
        const controller = createChangeWriterController(options);
        const commandID = uid();
        const first = controller.takeOver(owned.changeID, owned.userID, commandID);
        await stopEntered.promise;
        const duplicate = createChangeWriterController(options).takeOver(
          owned.changeID,
          owned.userID,
          commandID,
        );
        releaseStop.resolve();
        expect((await first).canWrite).toBe(true);
        state = "ready";
        expect((await duplicate).canWrite).toBe(true);
        expect(stopping).toBe(1);
        const turnID = uid();
        await sql.begin((tx) => claimAgentWriterIn(tx, owned.changeID, turnID, owned.userID));
        let observations = 0;
        const waiting = createChangeWriterController({
          ...options,
          runtime: {
            stop: async () => {},
            get: async () => ({ state: ++observations > 2 ? "stopped" : "stopping" }),
          },
        });
        await waiting.prepareAgent(owned.changeID, turnID);
        expect(observations).toBeGreaterThan(2);
        expect((await waiting.view(owned.changeID, owned.userID)).state).toBe("agent");
        expect(sourceFences.length).toBe(2);
      } finally {
        releaseStop.resolve();
      }
    }),
  30_000,
);

describe("Change writer attribution and runtime recovery", () => {
  test("shared writer projection names the Agent commissioner without calling them the human holder", async () => {
    await withOwned(async (owned) => {
      const admitted = await createChangeAdmission(owned.database, buildModelID).admit(
        owned.changeID,
        owned.userID,
        { kind: "change-start", commandId: uid() },
      );
      expect(await owned.writers.view(owned.changeID, owned.userID)).toMatchObject({
        state: "agent-preparing",
        canWrite: false,
        actor: {
          kind: "agent",
          user: { id: owned.userID, name: "Owned Build Admission" },
          delegated: false,
        },
        requester: null,
      });
      await expect(owned.writers.view(owned.changeID, uid())).rejects.toThrow();
      await owned.writers.prepareAgent(owned.changeID, admitted.turn.id);
      const turns = createAgentTurnStore(owned.database);
      const pending = await turns.claimPending(admitted.turn.id);
      if (!pending?.ownerToken) throw new Error("Owned writer attribution lease missing");
      await turns.failPending(pending.id, pending.ownerToken, "Owned settled failure");
      const before = await owned.writers.status(owned.changeID, owned.userID);
      const after = await owned.writers.status(owned.changeID, owned.userID);
      expect(before).toMatchObject({
        state: "agent",
        canWrite: false,
        actor: { workState: "failed", user: { id: owned.userID } },
      });
      expect(after.epoch).toBe(before.epoch);
      const [runtime] = await owned.database.client<{ state: string }[]>`
        SELECT state FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`;
      expect(runtime?.state).toBe("ready");
      expect(owned.requests()).toBe(0);
    });
  });

  test("shared writer reads expose pending Stop without clearing it or offering writing", async () => {
    await withOwned(async (owned) => {
      const admitted = await createChangeAdmission(owned.database, buildModelID).admit(
        owned.changeID,
        owned.userID,
        { kind: "change-start", commandId: uid() },
      );
      await owned.writers.prepareAgent(owned.changeID, admitted.turn.id);
      await createChangeAgentStop(owned.database, owned.hub).persist(owned.changeID);
      const before = await owned.writers.status(owned.changeID, owned.userID);
      const after = await owned.writers.status(owned.changeID, owned.userID);
      expect(before).toMatchObject({
        state: "agent",
        canWrite: false,
        stopPending: true,
        actor: { workState: "stopped", user: { id: owned.userID } },
      });
      expect(after).toEqual(before);
      const [session] = await owned.database.client<{ pending: boolean }[]>`
        SELECT session_stop_pending AS pending FROM kabiro.change
        WHERE id=${owned.changeID}`;
      expect(session?.pending).toBe(true);
      expect(owned.requests()).toBe(0);
      expect(owned.interrupts()).toBe(0);
    });
  });

  test.each([
    "create-intended",
    "starting",
    "ready",
    "stop-intended",
    "stopping",
    "cleanup-failed",
    "failed",
    "stopped",
  ])(
    "Change recovery does not commission compute when its recorded attempt is %s",
    async (state) => {
      const owned = await fixture();
      const previous = new Map<string, string | undefined>();
      const configuration = {
        KABIRO_FORGEJO_API_URL: "https://unused-owned-forge.invalid/api/v1/",
        KABIRO_FORGEJO_TOKEN: "unused-owned-recovery-token",
        KABIRO_FORGEJO_OWNER: "owned",
      };
      let starts = 0;
      try {
        for (const [key, value] of Object.entries(configuration)) {
          previous.set(key, process.env[key]);
          process.env[key] = value;
        }
        await owned.database
          .client`UPDATE kabiro.change SET state='starting' WHERE id=${owned.changeID}`;
        await owned.database
          .client`UPDATE kabiro.runtime_attempt SET state=${state}::kabiro.runtime_attempt_state WHERE id=${owned.attemptID}`;
        const runtime = {
          startPersisted: async () => {
            starts++;
            return null;
          },
          stop: async () => null,
        };
        const changes = createChangeController(
          owned.database,
          runtime,
          undefined,
          undefined,
          envForgejoClient(),
        );
        await changes.recover();
        await changes.recover();
        expect(starts).toBe(0);
        expect(owned.requests()).toBe(0);
        const rows = await owned.database.client`
        SELECT id,generation::int AS generation,state FROM kabiro.runtime_attempt WHERE project_id=${owned.projectID}`;
        expect([...rows]).toEqual([{ id: owned.attemptID, generation: 1, state }]);
      } finally {
        await owned.dispose();
        for (const [key, value] of previous) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    },
    30_000,
  );
});
