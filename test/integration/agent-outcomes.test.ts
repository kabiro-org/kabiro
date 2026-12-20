import { describe, expect, spyOn, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { agentTurn, libraryItem } from "#db/schema";
import { canonicalRequirementContent } from "#domain/requirement";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { readTurnObservation } from "../../apps/kabiro/src/agents/agent/turn-observation";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import {
  createModelConnections,
  type StoredModelConnection,
} from "../../apps/kabiro/src/agents/models/connections";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import {
  createMemorySecrets,
  sha256,
  uid,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

const noChangeDiagnostic = (previousSubmission: boolean) =>
  "This turn changed no files, so there is nothing new to submit." +
  (previousSubmission ? " The earlier submission is unchanged." : "");

describe("Agent outcomes", () => {
  test.each([false, true])(
    "read-only turn reports no submission with previousSubmission=%s",
    (previousSubmission) =>
      withOwnedResource(fixture, async (owned) => {
        const sql = owned.database.client;
        const controller = owned.controller();
        const actions: string[] = [];
        const [prepareEntered, prepareResult] = [
          Promise.withResolvers<void>(),
          Promise.withResolvers<void>(),
        ];
        try {
          let earlier:
            | { turnID: string | undefined; summary: string | null | undefined }
            | undefined;
          if (previousSubmission) {
            const e = await controller.prompt(
              owned.changeID,
              "Implement change",
              owned.userID,
              uid(),
            );
            await owned.requested;
            owned.finish("Implemented change.");
            owned.release();
            const submitted = await eventually(
              () => controller.get(owned.changeID),
              (v) => v.state === "committed",
              "Earlier did not settle",
            );
            await owned.nextInput();
            earlier = { turnID: e.turn?.id, summary: submitted.turn?.summary };
          }
          const [retainedHead] = await sql<
            { head: string | null }[]
          >`SELECT head_sha AS head FROM kabiro.change WHERE id=${owned.changeID}`;
          const retainedTurns =
            await sql`SELECT row_to_json(turn) AS turn FROM kabiro.agent_turn turn WHERE turn.change_id=${owned.changeID} ORDER BY turn.id`;
          expect(Boolean(retainedHead?.head)).toBe(previousSubmission);

          const origOp = owned.hub.parentOperation.bind(owned.hub);
          owned.hub.parentOperation = async (attempt, op) => {
            if (op.action !== "git-prepare-commit") return origOp(attempt, op);
            expect(attempt).toBe(owned.attemptID);
            actions.push(op.action);
            prepareEntered.resolve();
            await prepareResult.promise;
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
          await prepareEntered.promise;

          const pending = await controller.get(owned.changeID);
          expect([pending.turn?.state, pending.state]).toEqual(["completed", "waiting"]);
          const prematureSummary = pending.turn?.summary;
          const terminal = await owned.turn(commandID);
          prepareResult.resolve();

          const diagnostic = noChangeDiagnostic(previousSubmission);
          const view = await eventually(
            () => controller.get(owned.changeID),
            (c) => c.lastError === diagnostic,
            "Did not settle",
          );
          await controller.shutdown();
          expect([view.state, view.lastError, view.turn?.summary]).toEqual([
            "waiting",
            diagnostic,
            diagnostic,
          ]);
          const stored = await owned.turn(commandID);
          expect([stored, stored?.summary]).toEqual([terminal, prematureSummary ?? null]);
          expect((await controller.get(owned.changeID, undefined, false)).turn?.summary).toBe(
            diagnostic,
          );
          if (earlier?.turnID)
            expect((await controller.get(owned.changeID, earlier.turnID)).turn?.summary).toBe(
              earlier.summary ?? null,
            );
          expect(prematureSummary).not.toContain("Changed source is submitted");
          expect(
            (
              await sql`SELECT meta->>'committedSha' AS sha, meta->>'emptyCommitSummary' AS error FROM kabiro.agent_turn WHERE id=${accepted.turn?.id ?? ""}`
            )[0],
          ).toEqual({ sha: null, error: diagnostic });
          expect(
            (
              await sql<
                { head: string | null }[]
              >`SELECT head_sha AS head FROM kabiro.change WHERE id=${owned.changeID}`
            )[0]?.head,
          ).toBe(retainedHead?.head ?? null);
          expect(
            await sql`SELECT row_to_json(turn) AS turn FROM kabiro.agent_turn turn WHERE turn.change_id=${owned.changeID} AND turn.id<>${accepted.turn?.id ?? ""} ORDER BY turn.id`,
          ).toEqual(retainedTurns);
          expect(
            await sql`SELECT id FROM kabiro.verification WHERE change_id=${owned.changeID}`,
          ).toHaveLength(0);
          expect(
            await sql`SELECT id FROM kabiro.candidate_review WHERE change_id=${owned.changeID}`,
          ).toHaveLength(0);
          expect([actions, owned.requests(), owned.interrupts()]).toEqual([
            ["git-prepare-commit"],
            previousSubmission ? 2 : 1,
            0,
          ]);
        } finally {
          prepareResult.resolve();
          await controller.shutdown();
        }
      }),
    30_000,
  );

  test.each(["work", "disconnected", "healthy", "Stop"] as const)(
    "monitor bounds continuous exact-execution observation loss: %s",
    (scenario) =>
      withOwnedResource(fixture, async (owned) => {
        const database = owned.database;
        const sql = database.client;
        const controller = owned.controller();
        const [origReq, origConn] = [
          owned.hub.request.bind(owned.hub),
          owned.hub.connected.bind(owned.hub),
        ];
        const context = new AsyncLocalStorage<{ now: number }>();
        const realNow = performance.now.bind(performance);
        const clock = { now: realNow() };
        const time = spyOn(performance, "now").mockImplementation(
          () => context.getStore()?.now ?? realNow(),
        );
        const realSleep = Bun.sleep;
        let [observing, reads, healthyReads, raceApplied] = [false, 0, 0, false];
        const sleep = spyOn(Bun, "sleep").mockImplementation((d) =>
          realSleep(context.getStore() === clock && observing && d === 1_000 ? 1 : d),
        );
        const commandID = uid();
        owned.hub.connected = (attemptID) => {
          if (observing && scenario === "disconnected") {
            reads++;
            clock.now += nativeLifecycleWindowMS / 2;
            return false;
          }
          return origConn(attemptID);
        };
        owned.hub.request = async (...args) => {
          const path = new URL(args[2].url).pathname;
          if (observing && args[2].method === "GET") {
            if (path === "/api/session/active") {
              reads++;
              clock.now += nativeLifecycleWindowMS / 2;
              owned.publishActivity();
              if (scenario === "healthy") {
                healthyReads++;
                return Response.json({ data: { [owned.sessionID]: { type: "running" } } });
              }
              if (reads === 2 && scenario === "Stop") {
                await createChangeAgentStop(database, owned.hub).persist(owned.changeID);
                raceApplied = true;
              }
              throw new DOMException("Observation unavailable", "TimeoutError");
            }
            if (path.endsWith("/message")) {
              const input = owned.payloads.at(-1) as { id: string; text: string };
              return Response.json({
                data: [{ id: input.id, type: "user", text: input.text, time: { created: 1 } }],
                cursor: {},
              });
            }
          }
          return origReq(...args);
        };
        const turn = async () =>
          (
            await sql<{ state: string; summary: string | null }[]>`
            SELECT turn.state,turn.outcome_summary AS summary FROM kabiro.agent_turn turn
            JOIN kabiro.change session ON session.session_active_turn_id=turn.id WHERE turn.command_id=${commandID}`
          )[0];
        try {
          owned.acceptResponse();
          await context.run(clock, () =>
            controller.prompt(owned.changeID, "Observe", owned.userID, commandID),
          );
          await owned.requested;
          observing = true;
          owned.release();
          if (scenario === "healthy") {
            await eventually(
              async () => healthyReads,
              (n) => n >= 4,
              "Healthy reads stopped",
            );
            expect((await turn())?.state).toBe("running");
            expect(clock.now - realNow()).toBeGreaterThan(nativeLifecycleWindowMS);
          } else if (scenario === "Stop") {
            await eventually(async () => raceApplied, Boolean, "Race not reached");
            await controller.shutdown();
            expect(await turn()).toMatchObject({ state: "stopped" });
          } else {
            const settled = await eventually(
              turn,
              (r) => r?.state === "failed" && r.summary?.includes("could not be observed") === true,
              "Kept running",
              2_500,
            );
            expect(settled).toMatchObject({
              state: "failed",
              summary: expect.stringContaining("could not be observed"),
            });
            expect([
              owned.interrupts(),
              (await controller.get(owned.changeID, undefined, false)).state,
            ]).toEqual([0, "failed"]);
          }
          expect([owned.requests(), owned.commitCalls]).toEqual([1, []]);
        } finally {
          observing = false;
          owned.hub.request = origReq;
          owned.hub.connected = origConn;
          try {
            await controller.shutdown();
          } finally {
            sleep.mockRestore();
            time.mockRestore();
            context.disable();
          }
        }
      }),
    30_000,
  );

  test("admission, readTurnObservation, prompt/stop lifecycle, turn store fencing, and 503 fallback", () => {
    const longCriteria = Array.from({ length: 5 }, (_, i) =>
      `Criterion ${i + 1}: ${"Preserve complete approved requirement criteria. ".repeat(35)}`.trim(),
    );
    const canonical = canonicalRequirementContent({
      summary: "Large spec",
      acceptanceCriteria: longCriteria,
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

        // 1. Bootstrap intent preserves full requirement & replays idempotently.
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
        const intent = await admission.intent(first.turn.id);
        for (const c of longCriteria) expect(intent.text).toContain(c);
        if (!(await store.getPending(first.turn.id))) throw new Error("Missing claim");
        await store.beginDispatch(first.turn.id);
        await store.settle(first.turn.id, "completed", "Done");

        // 2. readTurnObservation keeps pinned provider & skill order without leaking private fields.
        const [existingConv] = await sql<{ id: string }[]>`
          SELECT id FROM kabiro.ticket_conversation WHERE ticket_id = ${owned.ticketID} LIMIT 1`;
        const convID = existingConv?.id ?? uid();
        if (!existingConv)
          await sql`INSERT INTO kabiro.ticket_conversation(id, project_id, ticket_id, mode, created_by) VALUES (${convID}, ${owned.projectID}, ${owned.ticketID}, 'build', ${owned.userID})`;
        const [connectionID, skillA, skillB, turnID] = [uid(), uid(), uid(), uid()];
        const [manager] = await sql<
          { id: string }[]
        >`SELECT id FROM auth."user" WHERE administrator_since IS NOT NULL LIMIT 1`;
        if (!manager) throw new Error("Missing manager");
        const models = createModelConnections(
          owned.database,
          createMemorySecrets(new Map<string, StoredModelConnection>()),
          [],
          async () => {
            throw new Error("No inference");
          },
        );
        await models.save(manager.id, {
          commandID: uid(),
          connectionID,
          version: 0,
          provider: "openai",
          endpoint: null,
          apiKey: "private-key",
        });
        await owned.database.db.insert(libraryItem).values(
          [skillA, skillB].map((id, i) => ({
            id: uid(),
            kind: "skill" as const,
            scope: "personal" as const,
            ownerId: owned.userID,
            latestRevision: i + 1,
            currentRevisionId: id,
            currentContent: { name: `Public Skill ${i}`, instructions: "private-skill-body" },
            currentContentDigest: "a".repeat(64),
            currentCreatedBy: owned.userID,
          })),
        );
        await owned.database.db.insert(agentTurn).values({
          id: turnID,
          commandId: uid(),
          projectId: owned.projectID,
          ticketId: owned.ticketID,
          conversationId: convID,
          changeId: owned.changeID,
          createdBy: owned.userID,
          state: "running",
          input: { kind: "change-prompt", commandId: uid(), text: "private-command-body" },
          authority: {
            mode: "build",
            modelId: buildModelID,
            requirementRevisionId: owned.revisionID,
            codingReasoning: "medium",
            modelConnection: { connectionID, version: 1 },
            skillRevisionIds: [skillB, skillA],
            requiredSkillRevisionIds: [],
          },
          meta: {},
        });
        const obs = await readTurnObservation(owned.database, { changeID: owned.changeID, turnID });
        expect(obs).toMatchObject({
          id: turnID,
          engine: "opencode",
          skills: [
            { id: skillB, name: "Public Skill 1", revision: 2, loaded: false },
            { id: skillA, name: "Public Skill 0", revision: 1, loaded: false },
          ],
        });
        expect(JSON.stringify(obs)).not.toContain("private-");
        await sql`UPDATE kabiro.agent_turn SET state='stopped' WHERE id=${turnID}`;

        // 3. Prompt dispatches, settles, commits; Stop confirms interruption.
        const ctl = owned.controller();
        const promptCmd = uid();
        await ctl.prompt(owned.changeID, "Implement requested change", owned.userID, promptCmd);
        await owned.requested;
        owned.acceptResponse();
        owned.release();
        await until(async () => (await owned.turn(promptCmd))?.state === "running");
        owned.finish("Implementation complete.");
        await until(async () => (await owned.turn(promptCmd))?.state === "completed");
        await until(async () => (await ctl.get(owned.changeID)).state === "committed");
        expect(owned.commitCalls).toEqual(["git-prepare-commit", "git-push"]);

        await owned.nextInput();
        const stopCmd = uid();
        await ctl.prompt(owned.changeID, "Long turn", owned.userID, stopCmd);
        await owned.requested;
        expect((await ctl.stop(owned.changeID)).state).toBe("stopped");
        owned.release();
        await until(async () => (await owned.turn(stopCmd))?.state === "stopped");
        await createChangeAgentStop(owned.database, owned.hub).confirm(owned.changeID);

        // 4. Read projection keeps admitted human inputs readable when runtime history returns 503.
        const origReq = owned.hub.request.bind(owned.hub);
        try {
          const { turn: pTurn } = await admission.admit(owned.changeID, owned.userID, {
            kind: "change-prompt",
            commandId: uid(),
            text: "Prüfe 界 exact human input",
          });
          const pIntent = await admission.intent(pTurn.id);
          owned.hub.request = async (a, ch, req, path) =>
            new URL(req.url).pathname.endsWith("/message")
              ? Response.json({ error: "Unavailable" }, { status: 503 })
              : origReq(a, ch, req, path);
          const fallback = await owned.controller().get(owned.changeID);
          expect(fallback.messagesAvailable).toBe(false);
          expect(fallback.admittedMessages).toContainEqual(
            expect.objectContaining({
              id: pIntent.promptID,
              role: "user",
              text: "Prüfe 界 exact human input",
            }),
          );
          await sql`UPDATE kabiro.agent_turn SET state='stopped' WHERE id=${pTurn.id}`;
        } finally {
          owned.hub.request = origReq;
        }

        // 5. Unapproved newer requirement blocks admission.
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

        // 6. Agent turn store enforces atomic admission, single active owner, dispatch fencing, and quarantine.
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
        await expect(store.admit({ ...pCmd, commandId: uid() }, pAuth)).rejects.toThrow();

        const turnId = admissions[0]?.turn.id ?? "";
        const dispatches = await Promise.all(
          Array.from({ length: 4 }, () => store.beginDispatch(turnId)),
        );
        expect(dispatches.filter((c) => c !== null)).toHaveLength(1);
        expect(await store.markRunning(turnId, async () => {})).toBe(true);
        expect([
          await store.settle(turnId, "completed", "Ok"),
          await store.settle(turnId, "completed", "Dup"),
        ]).toEqual([true, false]);

        const next = await store.admit({ ...pCmd, commandId: uid() }, pAuth);
        if (!(await store.getPending(next.turn.id))) throw new Error("Missing pending");
        await store.beginDispatch(next.turn.id);
        expect([
          await store.quarantineExpiredProject(next.turn.id),
          await store.quarantineExpiredProject(next.turn.id),
        ]).toEqual([true, false]);
        expect(await store.get(next.turn.id)).toMatchObject({ state: "failed" });
      },
    );
  }, 45_000);
});
