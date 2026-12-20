import { describe, expect, test } from "bun:test";
import { canonicalRequirementContent } from "#domain/requirement";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createOpenCodeClient } from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { createSessionArchives } from "../../apps/kabiro/src/agents/agent/session-archive";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { sha, sha256, uid, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

describe("Agent outcomes, stop fencing & transcript archives", () => {
  test(
    "read-only turn reports no submission without creating verifications",
    () =>
      withOwnedResource(fixture, async (owned) => {
        const controller = owned.controller();
        try {
          const origOp = owned.hub.parentOperation.bind(owned.hub);
          owned.hub.parentOperation = async (attempt, op) => {
            if (op.action !== "git-prepare-commit") return origOp(attempt, op);
            throw new RuntimeParentOperationError(
              "git-prepare-commit",
              "workspace has no changes to commit",
            );
          };
          const commandID = uid();
          const accepted = await controller.prompt(
            owned.changeID,
            "Read only.",
            owned.userID,
            commandID,
          );
          await owned.requested;
          owned.finish("No files changed.");
          owned.release();
          const diagnostic = "This turn changed no files, so there is nothing new to submit.";
          const view = await eventually(
            () => controller.get(owned.changeID),
            (c) => c.lastError === diagnostic,
            "Did not settle",
          );
          await controller.shutdown();
          expect([view.state, view.lastError]).toEqual(["waiting", diagnostic]);
          expect(
            (
              await owned.database
                .client`SELECT committed_sha AS sha, empty_commit_summary AS error FROM kabiro.agent_turn WHERE id=${accepted.turn?.id ?? ""}`
            )[0],
          ).toEqual({ sha: null, error: diagnostic });
        } finally {
          await controller.shutdown();
        }
      }),
    30_000,
  );

  test("admission, prompt/commit/stop/offline-stop, 503 fallback, turn store fencing, and transcript archives", () => {
    const canonical = canonicalRequirementContent({
      summary: "Large spec",
      acceptanceCriteria: ["Preserve complete approved requirement criteria."],
      nonGoals: [],
    });
    return withOwnedResource(
      () => fixture(canonical),
      async (owned) => {
        const sql = owned.database.client;
        const admission = createChangeAdmission(owned.database, buildModelID);
        const store = createAgentTurnStore(owned.database);
        const until = (check: () => Promise<boolean>) =>
          eventually(check, Boolean, "Assertion did not become true", 5_000);

        // 1. Idempotent bootstrap admission.
        const cmd = uid();
        const first = await admission.admit(owned.changeID, owned.userID, {
          kind: "change-start",
          commandId: cmd,
        });
        expect(
          await admission.admit(owned.changeID, owned.userID, {
            kind: "change-start",
            commandId: cmd,
          }),
        ).toEqual({ turn: first.turn, replayed: true });
        expect((await admission.intent(first.turn.id)).text).toContain(
          "Preserve complete approved",
        );
        await store.getPending(first.turn.id);
        await store.beginDispatch(first.turn.id);
        await store.settle(first.turn.id, "completed", "Done");

        // 2. Prompt dispatches, commits, archives transcript, and Stop confirms interruption.
        const ctl = owned.controller();
        const promptCmd = uid();
        await ctl.prompt(owned.changeID, "Implement requested change", owned.userID, promptCmd);
        await owned.requested;
        owned.acceptResponse();
        owned.release();
        await until(async () => (await owned.turn(promptCmd))?.state === "running");
        owned.finish("Implementation complete.");
        await until(async () => (await ctl.get(owned.changeID)).state === "committed");
        expect(owned.commitCalls).toEqual(["git-prepare-commit", "git-push"]);

        const committedTurnID = (await owned.turn(promptCmd))?.id ?? "";
        expect(
          (
            await sql<
              { sha: string | null }[]
            >`SELECT committed_sha AS sha FROM kabiro.agent_turn WHERE id=${committedTurnID}`
          )[0]?.sha,
        ).toBe(sha("d"));
        const archives = createSessionArchives(owned.database, () =>
          createOpenCodeClient(async () =>
            Response.json({
              data: [
                {
                  id: "m1_res",
                  type: "assistant",
                  finish: "stop",
                  agent: "build",
                  model: { id: "owned", providerID: "kabiro" },
                  content: [{ type: "text", text: "Archived reply" }],
                  time: { created: 2, completed: 3 },
                },
                {
                  id: "m1",
                  type: "user",
                  text: "Implement requested change",
                  time: { created: 1 },
                },
              ],
            }),
          ),
        );
        const ref = {
          changeID: owned.changeID,
          turnID: committedTurnID,
          runtimeAttemptID: owned.attemptID,
          sessionID: owned.sessionID,
        };
        await archives.snapshotTurn(ref);
        expect(await archives.retainedMessages(ref)).toMatchObject({ messagesAvailable: true });
        expect(await archives.retainedMessages({ ...ref, sessionID: "other" })).toBeUndefined();

        await owned.nextInput();
        const stopCmd = uid();
        await ctl.prompt(owned.changeID, "Long turn", owned.userID, stopCmd);
        await owned.requested;
        expect((await ctl.stop(owned.changeID)).state).toBe("stopped");
        owned.release();
        await until(async () => (await owned.turn(stopCmd))?.state === "stopped");
        await createChangeAgentStop(owned.database, owned.hub).confirm(owned.changeID);

        // 3. Offline Stop settles retained turn & usage journal when runtime is stopped.
        const origConnected = owned.hub.connected;
        owned.hub.connected = () => false;
        try {
          const offlineTurn = await admission.admit(owned.changeID, owned.userID, {
            kind: "change-repair",
            commandId: uid(),
            text: "Offline repair",
          });
          await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${offlineTurn.turn.id}`;
          await sql`UPDATE kabiro.change SET session_state='starting',session_active_turn_id=${offlineTurn.turn.id} WHERE id=${owned.changeID}`;
          const stop = createChangeAgentStop(owned.database, owned.hub);
          await stop.persist(owned.changeID);
          await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
          const opID = `turn:${offlineTurn.turn.id}`;
          await createUsageJournal(owned.database).upsert({
            id: opID,
            projectID: owned.projectID,
            userID: owned.userID,
            purpose: "coding",
            provider: "openai",
            model: buildModelID,
          });
          await stop.confirm(owned.changeID);
          expect(
            (
              await sql`SELECT settled_at IS NOT NULL AS settled,steps FROM kabiro.usage_operation WHERE id=${opID}`
            )[0],
          ).toEqual({ settled: true, steps: 0 });
          await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${owned.attemptID}`;
        } finally {
          owned.hub.connected = origConnected;
        }

        // 4. 503 fallback retains admitted human messages; unapproved newer requirement blocks admission.
        const origReq = owned.hub.request.bind(owned.hub);
        try {
          const { turn: pTurn } = await admission.admit(owned.changeID, owned.userID, {
            kind: "change-prompt",
            commandId: uid(),
            text: "Prüfe 界 exact human input",
          });
          owned.hub.request = async (a, ch, req, path) =>
            new URL(req.url).pathname.endsWith("/message")
              ? Response.json({ error: "Unavailable" }, { status: 503 })
              : origReq(a, ch, req, path);
          const fallback = await owned.controller().get(owned.changeID);
          expect([
            fallback.messagesAvailable,
            Boolean(
              fallback.admittedMessages?.some((m) => m.text === "Prüfe 界 exact human input"),
            ),
          ]).toEqual([false, true]);
          await sql`UPDATE kabiro.agent_turn SET state='stopped' WHERE id=${pTurn.id}`;
        } finally {
          owned.hub.request = origReq;
        }

        const newer = canonicalRequirementContent({
          summary: "New",
          acceptanceCriteria: ["Approval"],
          nonGoals: [],
        });
        await sql`INSERT INTO kabiro.ticket_revision(id, ticket_id, kind, ordinal, canonical_content, content_digest, created_by)
          SELECT ${uid()}, ticket_id, 'requirement', ordinal + 1, ${newer}, ${sha256(newer)}, created_by
          FROM kabiro.ticket_revision WHERE id = ${owned.revisionID} AND kind = 'requirement'`;
        await expect(
          admission.admit(owned.changeID, owned.userID, {
            kind: "change-prompt",
            commandId: uid(),
            text: "Blocked",
          }),
        ).rejects.toMatchObject({ code: "conflict" });

        // 5. Turn store enforces atomic admission, single active owner, dispatch fencing, and quarantine.
        const projConvID = uid();
        await sql`INSERT INTO kabiro.ticket_conversation(id, project_id, created_by) VALUES (${projConvID}, ${owned.projectID}, ${owned.userID})`;
        const pCmd = {
          kind: "project-message" as const,
          commandId: uid(),
          projectId: owned.projectID,
          createdBy: owned.userID,
          conversationId: projConvID,
          ticketId: null,
          text: "Investigate",
        };
        const pAuth = {
          mode: "plan" as const,
          conversationVersion: 1,
          modelId: "owned-model",
          skillRevisionIds: [],
          requiredSkillRevisionIds: [],
        };
        const addEntry = async (tx: Parameters<typeof appendConversationEntry>[0]) => {
          await appendConversationEntry(tx, projConvID, {
            kind: "user-message",
            actor: "user",
            mode: "plan",
            body: pCmd.text,
            payload: {},
            citations: [],
            inReplyToEntryId: null,
            requirementRevisionId: null,
            createdBy: owned.userID,
          });
        };
        await expect(
          store.admit(pCmd, pAuth, async (tx) => {
            await addEntry(tx);
            throw new Error("Injected failure");
          }),
        ).rejects.toThrow("Injected failure");
        expect(await store.getByCommand(pCmd.commandId)).toBeNull();
        const admissions = await Promise.all(
          Array.from({ length: 4 }, () => store.admit(pCmd, pAuth, addEntry)),
        );
        expect([
          new Set(admissions.map((r) => r.turn.id)).size,
          admissions.filter((r) => !r.replayed).length,
        ]).toEqual([1, 1]);
        const turnId = admissions[0]?.turn.id ?? "";
        expect(
          (await Promise.all(Array.from({ length: 4 }, () => store.beginDispatch(turnId)))).filter(
            Boolean,
          ),
        ).toHaveLength(1);
        expect(await store.markRunning(turnId, async () => {})).toBe(true);
        expect([
          await store.settle(turnId, "completed", "Ok"),
          await store.settle(turnId, "completed", "Dup"),
        ]).toEqual([true, false]);
        const next = await store.admit({ ...pCmd, commandId: uid() }, pAuth);
        await store.getPending(next.turn.id);
        await store.beginDispatch(next.turn.id);
        expect([
          await store.quarantineExpiredProject(next.turn.id),
          await store.quarantineExpiredProject(next.turn.id),
        ]).toEqual([true, false]);
      },
    );
  }, 45_000);
});
