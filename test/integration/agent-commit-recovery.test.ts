import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { runtimeIdentity } from "#domain/runtime/identity";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentCommitTransport } from "../../apps/kabiro/src/agents/agent/commit-transport";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import { createChangeWriterController } from "../../apps/kabiro/src/coding/writer/writer-controller";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { eventually } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();

function openParentSocket(
  hub: RuntimeHub,
  attemptID: string,
  generation: number,
  replyFor: (frame: { operationId: string; action: string }) => Record<string, unknown> | null,
) {
  const parent = {
    data: { kind: "connector", role: "parent", attemptID, generation },
    close() {},
    send(raw: string) {
      const frame = JSON.parse(raw) as { operationId: string; action: string };
      const reply = replyFor(frame);
      if (reply) {
        queueMicrotask(() =>
          hub.message(
            parent,
            JSON.stringify({
              type: "operation-response",
              operationId: frame.operationId,
              action: frame.action,
              ...reply,
            }),
          ),
        );
      }
      return 1;
    },
  } as unknown as ServerWebSocket<RuntimeSocketData>;
  hub.open(parent);
  return parent;
}

test.each(["same Workspace", "Stop"])(
  "replacement checkout observation is read-only and scoped: %s",
  async (boundary) => {
    const owned = await fixture();
    const sql = owned.database.client;
    const controller = owned.controller();
    const replacementID = runtimeIdentity(owned.workspaceID, 2).attemptID;
    const actions: string[] = [];
    try {
      const accepted = await controller.prompt(
        owned.changeID,
        "Owned absent commit",
        owned.userID,
        uid(),
      );
      await owned.requested;
      owned.finish();
      owned.release();
      await eventually(
        async () => (await controller.get(owned.changeID)).state,
        (state) => state === "committed",
        "Original commit did not settle",
      );
      await controller.shutdown();
      const turnID = accepted.turn?.id;
      if (!turnID) throw new Error("Retained commit turn missing");
      const [original] = await sql<Array<{ workspace: string; sha: string }>>`
        SELECT workspace_id AS workspace, revision AS sha FROM kabiro.runtime_attempt WHERE id = ${owned.attemptID}`;
      if (!original) throw new Error("Original Workspace missing");
      await sql`UPDATE kabiro.change_commit_operation SET state = 'commit-intended', commit_sha = NULL, meta = meta || jsonb_build_object('observedRemoteSha', NULL::text), completed_at = NULL WHERE id = ${turnID}`;
      await sql`UPDATE kabiro.runtime_attempt SET state = 'failed' WHERE id = ${owned.attemptID}`;
      await sql.begin(async (tx) => {
        await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,change_id,workspace_id,generation,revision,state,
          created_by,atespace,meta)
          SELECT ${replacementID},project_id,change_id,${original.workspace}::uuid,2,revision,'create-intended',
            created_by,${`fa-${replacementID.replaceAll("-", "")}`},
            jsonb_build_object(
              'parentConnectorTokenHash', meta->>'parentConnectorTokenHash',
              'createIntendedAt', now()::text,
              'actorName', ${`runtime-${replacementID.replaceAll("-", "")}`}::text,
              'bindingIntent', meta->'bindingIntent'
            )
          FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`;
        await tx`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${replacementID}`;
      });
      await sql`UPDATE kabiro.change
        SET runtime_attempt_id = ${replacementID},
          session_state = ${boundary === "Stop" ? "stopped" : "waiting"}::kabiro.change_agent_state,
          session_stop_pending = ${boundary === "Stop"},
          meta = meta || jsonb_build_object('sessionStopId', ${boundary === "Stop" ? uid() : null}::text)
        WHERE id = ${owned.changeID}`;
      const hub = new RuntimeHub(async () => {});
      openParentSocket(hub, replacementID, 2, (frame) => {
        actions.push(frame.action);
        return {
          error: "the exact prepared commit was not found; current files were not committed",
        };
      });
      try {
        await expect(
          createAgentCommitTransport(owned.database, hub).observeRetainedCheckout(owned.attemptID, {
            operationId: turnID,
            action: "git-observe-commit",
            expectedSha: original.sha,
            commitMessage: "Owned Build regression",
            authorName: "Kabiro",
            authorEmail: "kabiro@localhost",
          }),
        ).rejects.toThrow();
        expect(actions).toEqual(boundary === "same Workspace" ? ["git-observe-commit"] : []);
        expect(
          (
            await sql<
              Array<{ runtime: string }>
            >`SELECT runtime_attempt_id AS runtime FROM kabiro.change_commit_operation WHERE id = ${turnID}`
          )[0]?.runtime,
        ).toBe(owned.attemptID);
      } finally {
        hub.revoke(replacementID);
      }
    } finally {
      await controller.shutdown();
      await sql`UPDATE kabiro.change SET runtime_attempt_id = ${owned.attemptID} WHERE id = ${owned.changeID}`;
      await owned.dispose();
    }
  },
);

test.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])(
  "empty implementation never restores earlier completion, recovery=%s previousCommit=%s",
  async (recovering, previousCommit) => {
    const owned = await fixture();
    const sql = owned.database.client;
    const controller = owned.controller();
    const recovery = owned.controller();
    const actions: string[] = [];
    owned.hub.parentOperation = RuntimeHub.prototype.parentOperation.bind(owned.hub);
    openParentSocket(owned.hub, owned.attemptID, 1, (frame) => {
      actions.push(frame.action);
      return {
        error:
          frame.action === "git-observe-commit"
            ? "the exact prepared commit was not found; current files were not committed"
            : "workspace has no changes to commit",
      };
    });
    try {
      if (previousCommit) {
        await sql`INSERT INTO kabiro.change_commit_operation(
          id, change_id, runtime_attempt_id, sequence, commit_sha, idempotency_key, state, created_by, completed_at, meta
        ) SELECT ${uid()}, id, runtime_attempt_id, 1,
          ${"e".repeat(40)}, ${uid()}, 'succeeded', created_by, now(),
          jsonb_build_object('branchName', branch_name, 'expectedParentSha', base_sha, 'observedRemoteSha', ${"e".repeat(40)}::text, 'commitMessage', 'Earlier implementation')
        FROM kabiro.change WHERE id = ${owned.changeID}`;
      }
      const accepted = await controller.prompt(
        owned.changeID,
        "Inspect without changes",
        owned.userID,
        uid(),
      );
      await owned.requested;
      owned.finish();
      owned.release();
      await eventually(
        async () =>
          (
            await sql<
              Array<{ state: string }>
            >`SELECT state FROM kabiro.change_commit_operation WHERE id = ${accepted.turn?.id ?? ""}`
          )[0],
        Boolean,
        "Empty turn commit intent absent",
      );
      await controller.shutdown();
      if (recovering) {
        await sql`UPDATE kabiro.change_commit_operation SET state = 'commit-intended', completed_at = NULL,
          meta = meta || jsonb_build_object('lastError', 'Commit outcome not confirmed. New Build waits for recovery. workspace has no changes to commit')
          WHERE id = ${accepted.turn?.id ?? ""}`;
        await sql`UPDATE kabiro.change SET session_state = 'waiting' WHERE id = ${owned.changeID}`;
        await recovery.recover();
        await recovery.shutdown();
      }
      const view = await recovery.get(owned.changeID);
      expect(view.commitOperation).toBeUndefined();
      expect(view.state).toBe(recovering ? "failed" : "waiting");
      expect(view.lastError).toContain(
        recovering ? "Files were left untouched" : "nothing new to submit",
      );
      expect(view.turn?.state).toBe("completed");
      expect(
        (
          await sql<
            Array<{ state: string; sha: string | null }>
          >`SELECT state, commit_sha AS sha FROM kabiro.change_commit_operation WHERE id = ${accepted.turn?.id ?? ""}`
        )[0],
      ).toEqual({ state: "failed", sha: null });
      expect(actions).not.toContain("git-push");
      expect(owned.requests()).toBe(1);
      if (!recovering) {
        const admission = createChangeAdmission(owned.database, buildModelID);
        const [context] = await sql<
          { id: string | null }[]
        >`SELECT active_coding_context_id AS id FROM kabiro.ticket_conversation WHERE ticket_id=${owned.ticketID}`;
        const nextInput = {
          kind: "change-prompt" as const,
          text: "Continue the retained implementation after the empty turn",
          ...(context?.id ? { contextId: context.id } : {}),
        };
        await sql`UPDATE kabiro.change_commit_operation SET state='commit-intended',completed_at=NULL WHERE id=${accepted.turn?.id ?? ""}`;
        await expect(
          admission.admit(owned.changeID, owned.userID, { ...nextInput, commandId: uid() }),
        ).rejects.toThrow();
        await sql`UPDATE kabiro.change_commit_operation SET state='failed',completed_at=now() WHERE id=${accepted.turn?.id ?? ""}`;
        await sql`UPDATE kabiro.change SET session_state='stopped',session_stop_pending=true,meta=meta || jsonb_build_object('sessionStopId', ${uid()}::text) WHERE id=${owned.changeID}`;
        await expect(
          admission.admit(owned.changeID, owned.userID, { ...nextInput, commandId: uid() }),
        ).rejects.toThrow();
        await sql`UPDATE kabiro.change SET session_state='waiting',session_stop_pending=false,meta=meta || jsonb_build_object('sessionStopId', NULL::text) WHERE id=${owned.changeID}`;
        const next = await admission.admit(owned.changeID, owned.userID, {
          ...nextInput,
          commandId: uid(),
        });
        expect(next.turn.id).not.toBe(accepted.turn?.id);
        expect(next.turn.state).toBe("pending");
        const [writer] = await sql<{ turn: string; required: boolean; attempt: string }[]>`
          SELECT meta->>'writerTurnId' AS turn,COALESCE((meta->>'writerFenceRequired')::boolean, false) AS required,writer_fence_attempt_id AS attempt FROM kabiro.change WHERE id=${owned.changeID}`;
        expect(writer).toEqual({ turn: next.turn.id, required: true, attempt: owned.attemptID });
        const events: string[] = [];
        let stopped = false;
        const writers = createChangeWriterController({
          database: owned.database,
          agentUsername: "owned-control",
          stopDeadlineMs: 1,
          runtime: {
            stop: async (id) => {
              expect(id).toBe(owned.attemptID);
              events.push("compute-stop");
            },
            get: async () => ({ state: stopped ? "stopped" : "stopping" }),
          },
          stopAgent: async () => {},
          fenceSource: async () => {
            events.push("source-fenced");
          },
          protect: async (_changeID, granted) => {
            events.push(granted.length ? "agent-granted" : "branch-fenced");
          },
        });
        expect(await writers.prepareAgent(owned.changeID, next.turn.id)).toBe(false);
        expect(events).toEqual(["source-fenced", "branch-fenced", "compute-stop"]);
        expect(owned.requests()).toBe(1);
        stopped = true;
        await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
        expect(await writers.prepareAgent(owned.changeID, next.turn.id)).toBe(true);
        expect(events.at(-1)).toBe("agent-granted");
        expect((await writers.view(owned.changeID, owned.userID)).state).toBe("agent");
        expect(owned.requests()).toBe(1);
      }
    } finally {
      owned.hub.revoke(owned.attemptID);
      await Promise.all([controller.shutdown(), recovery.shutdown()]);
      await owned.dispose();
    }
  },
);

const actions = ["git-prepare-commit", "git-push"] as const;
const boundaries = ["restore", "Stop", "mode", "runtime", "Session"] as const;
const cases = actions.flatMap((action) => [
  ...boundaries.map((boundary) => [action, boundary, "disconnect"] as const),
  ...boundaries.map((boundary) => [action, boundary, "crash before outcome persistence"] as const),
  [action, "restore", "reported error"] as const,
  [action, "restore", "missing identity"] as const,
]);

test.each(cases)(
  "%s under %s recovery retains intent after %s",
  async (lostAction, boundary, fault) => {
    const owned = await fixture();
    const sql = owned.database.client;
    const entered = Promise.withResolvers<void>();
    const frames: Array<{ operationId: string; action: string }> = [];
    let losing = true;
    owned.hub.parentOperation = RuntimeHub.prototype.parentOperation.bind(owned.hub);
    openParentSocket(owned.hub, owned.attemptID, 1, (frame) => {
      frames.push(frame);
      const unresolved = losing && frame.action === lostAction;
      if (unresolved) entered.resolve();
      if (unresolved && ["disconnect", "crash before outcome persistence"].includes(fault))
        return null;
      return unresolved
        ? fault === "reported error"
          ? { error: "Git observation failed after mutation" }
          : {}
        : { commitSha: "d".repeat(40), remoteSha: "d".repeat(40) };
    });
    const [controller, recovery, follower] = [
      owned.controller(),
      owned.controller(),
      owned.controller(),
    ];
    const conversationID = uid();
    try {
      await sql`INSERT INTO kabiro.ticket_conversation(id, project_id, ticket_id, mode, created_by) VALUES (${conversationID}, ${owned.projectID}, ${owned.ticketID}, 'build', ${owned.userID})`;
      await controller.prompt(owned.changeID, "Owned lost commit response", owned.userID, uid());
      await owned.requested;
      owned.finish();
      owned.release();
      await entered.promise;
      if (["disconnect", "crash before outcome persistence"].includes(fault))
        owned.hub.suspend(owned.attemptID);
      await controller.shutdown();
      const readOp = () =>
        sql<Array<{ id: string; state: string; error: string | null }>>`
          SELECT id, state, meta->>'lastError' AS error FROM kabiro.change_commit_operation WHERE change_id = ${owned.changeID}`;
      const [record] = await readOp();
      if (!record) throw new Error("Owned commit intent is missing");
      expect(record.state).toBe(lostAction === "git-push" ? "push-intended" : "commit-intended");
      expect(record.error).toContain("not confirmed");
      const view = await recovery.get(owned.changeID);
      expect(view.commitOperation?.id).toBe(record.id);
      expect(view.commitOperation?.lastError).toContain("not confirmed");
      await expect(
        recovery.prompt(owned.changeID, "Do not overlap unresolved commit", owned.userID, uid()),
      ).rejects.toThrow("current commit operation");
      if (fault === "crash before outcome persistence")
        await sql`UPDATE kabiro.change_commit_operation SET meta = meta || jsonb_build_object('lastError', NULL::text) WHERE id = ${record.id}`;
      if (boundary === "Stop")
        await createChangeAgentStop(owned.database, owned.hub).persist(owned.changeID);
      if (boundary === "mode")
        await sql`UPDATE kabiro.ticket_conversation SET mode = 'plan', version = version + 1 WHERE id = ${conversationID}`;
      if (boundary === "runtime")
        await sql`UPDATE kabiro.change SET runtime_attempt_id = NULL WHERE id = ${owned.changeID}`;
      if (boundary === "Session") {
        await sql`UPDATE kabiro.change SET opencode_session_id = 'ses_owned_replacement', meta = meta || jsonb_build_object('sessionLastError', 'Retain replacement Session'::text) WHERE id = ${owned.changeID}`;
      }
      const before = frames.length;
      losing = false;
      await Promise.all([recovery.recover(), follower.recover()]);
      await Promise.all([recovery.shutdown(), follower.shutdown()]);
      const [settled] = await readOp();
      expect(settled?.id).toBe(record.id);
      expect(settled?.state).toBe(boundary === "restore" ? "succeeded" : record.state);
      if (boundary === "restore") {
        expect(settled?.error).toBeNull();
        expect((await recovery.get(owned.changeID)).state).toBe("committed");
        expect((await recovery.get(owned.changeID)).commitOperation).toBeUndefined();
        expect(frames.slice(before).every(({ action }) => action !== "git-prepare-commit")).toBe(
          true,
        );
      } else {
        expect(settled?.error).toContain("not confirmed");
        expect(frames).toHaveLength(before);
        if (boundary === "Session")
          expect((await recovery.get(owned.changeID)).lastError).toBe("Retain replacement Session");
      }
      expect(frames.every(({ operationId }) => operationId === record.id)).toBe(true);
      expect(owned.requests()).toBe(1);
    } finally {
      owned.hub.revoke(owned.attemptID);
      await Promise.all([controller.shutdown(), recovery.shutdown(), follower.shutdown()]);
      await owned.dispose();
    }
  },
);
