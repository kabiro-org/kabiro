import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import {
  cancelQueuedOpenCodeInput,
  confirmSettledOpenCodeInput,
  createOpenCodeClient,
  decodeOpenCodeAdmission,
  ensureOpenCodeMessageBoundary,
  interruptOpenCodeSession,
  observeOpenCodeWork,
  promptRecordedOpenCodeInput,
} from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { classifyAgentTurn } from "../../apps/kabiro/src/agents/agent/turn-lifecycle";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import upstream from "../../upstream.json";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { connectorBoundary, observe, pinnedOpenCode } from "../fixtures/pinned-opencode";

type Owned = Awaited<ReturnType<typeof fixture>>;
type Process = Awaited<ReturnType<typeof pinnedOpenCode>>;
type Boundary = Awaited<ReturnType<typeof connectorBoundary>>;

const until = <T>(check: () => Promise<T>, accepts: (v: T) => boolean) =>
  observe(check, accepts, "Pinned process observation timed out", 30_000);

const sessionInput = (id: string, title?: string, allowAll = false) => ({
  id,
  ...(title ? { title } : {}),
  location: { directory: "/workspace/project" },
  model: { providerID: "kabiro", id: buildModelID },
  ...(allowAll ? { permissions: [{ action: "*", resource: "*", effect: "allow" as const }] } : {}),
});

async function killAndRestart(
  proc: Process,
  client: Pick<Process["client"], "server">,
  timeout = 45_000,
) {
  await proc.control("/kill", "POST");
  await proc.control("/restart", "POST");
  await observe(
    () => client.server.info().catch(() => null),
    Boolean,
    "Owned native restart did not become ready",
    timeout,
  );
}

const mapTurnMessages = (
  messages: Awaited<ReturnType<Process["client"]["message"]["list"]>>["data"],
) =>
  messages.map((m) => ({
    id: m.id,
    type: m.type,
    created: m.time.created,
    ...(m.type === "assistant"
      ? { completed: m.time.completed, finish: m.finish, error: m.error }
      : {}),
  }));

test(
  "pinned OpenCode retains exact queued admission across actual process loss",
  () =>
    withOwnedResource(pinnedOpenCode, async (proc) => {
      const id = crypto.randomUUID();
      const { control, transport, scratch } = proc;
      try {
        let losePromptResponse = false;
        const client = createOpenCodeClient(async (request, path) => {
          const response = await transport(request, path);
          if (losePromptResponse && path.endsWith("/prompt") && response.ok) {
            losePromptResponse = false;
            await response.arrayBuffer();
            throw new Error("Owned lost response after real durable admission");
          }
          return response;
        });
        await until(
          () => client.server.info(),
          () => true,
        );
        expect((await client.server.info()).version).toBe(upstream.openCode.version);
        const sessionID = `ses_kabiro_${id.replaceAll("-", "")}`;
        const input = sessionInput(sessionID, "Owned process proof", true);
        expect((await client.session.create(input)).id).toBe(sessionID);
        expect((await client.session.create(input)).id).toBe(sessionID);

        const prompt = {
          sessionID,
          id: `msg_kabiro_${crypto.randomUUID().replaceAll("-", "")}`,
          text: "Reply with the owned process proof only. Do not use tools.",
          delivery: "queue" as const,
          resume: false,
        };
        losePromptResponse = true;
        await expect(client.session.prompt(prompt)).rejects.toThrow("Transport");
        expect(losePromptResponse).toBe(false);
        const queuedAdmission = await client.session.prompt(prompt);
        const recordedInput = {
          sessionID,
          promptID: prompt.id,
          text: prompt.text,
          bootstrap: false,
        };
        expect(decodeOpenCodeAdmission(queuedAdmission, recordedInput).state).toBe("queued");
        expect(queuedAdmission).toMatchObject({ id: prompt.id, sessionID, delivery: "queue" });
        expect(queuedAdmission).not.toHaveProperty("promotedSeq");
        expect((await client.message.list({ sessionID, limit: 100 })).data).toHaveLength(0);
        expect((await control()).providerRequests).toBe(0);
        await expect(
          promptRecordedOpenCodeInput(
            client,
            { ...recordedInput, text: "Conflicting replacement" },
            false,
          ),
        ).rejects.toThrow("does not match its recorded input");
        expect(await client.session.inbox.list({ sessionID })).toMatchObject([
          { id: prompt.id, delivery: "queue", payload: { text: prompt.text } },
        ]);

        const before = await control();
        await killAndRestart(proc, client);
        const after = await control();
        expect(after.generation).toBe(before.generation + 1);
        expect(after.pid).not.toBe(before.pid);
        expect((await client.session.get({ sessionID })).model).toMatchObject(input.model);
        expect(await client.session.prompt(prompt)).toEqual(queuedAdmission);
        expect((await control()).providerRequests).toBe(0);
        expect((await client.message.list({ sessionID, limit: 100 })).data).toHaveLength(0);
        expect(await client.session.inbox.list({ sessionID })).toMatchObject([{ id: prompt.id }]);

        await control("/release", "POST");
        expect((await client.session.prompt({ ...prompt, resume: true })).id).toBe(prompt.id);
        await until(control, (s) => s.providerRequests === 1);
        await until(
          () => client.message.list({ sessionID, limit: 100 }),
          (m) => m.data.some((msg) => msg.type === "assistant" && msg.time.completed !== undefined),
        );
        expect(
          (await client.message.list({ sessionID, limit: 100 })).data.filter(
            (m) => m.type === "user" && m.id === prompt.id,
          ),
        ).toHaveLength(1);
        expect((await client.session.prompt({ ...prompt, resume: true })).id).toBe(prompt.id);
        expect((await control()).providerRequests).toBe(1);
        const completedMessages = await client.message.list({ sessionID, limit: 100 });
        expect(await client.session.prompt(prompt)).toMatchObject({ id: prompt.id, sessionID });
        expect((await promptRecordedOpenCodeInput(client, recordedInput, false)).state).toBe(
          "promoted",
        );
        expect((await control()).providerRequests).toBe(1);
        expect(
          classifyAgentTurn(mapTurnMessages(completedMessages.data), prompt.id, false),
        ).toEqual({
          state: "succeeded",
        });

        await control("/hold", "POST");
        const interrupted = {
          ...prompt,
          id: `msg_kabiro_${crypto.randomUUID().replaceAll("-", "")}`,
          resume: true,
        };
        expect((await client.session.prompt(interrupted)).id).toBe(interrupted.id);
        await until(control, (s) => s.providerRequests === 2);
        const running = await control();
        expect((await client.session.active())[sessionID]).toBeDefined();
        await killAndRestart(proc, client);
        expect((await control()).pid).not.toBe(running.pid);
        const recovered = await client.message.list({ sessionID, limit: 100 });
        await client.session.prompt({ ...interrupted, resume: false });
        expect(
          (
            await promptRecordedOpenCodeInput(
              client,
              { ...recordedInput, promptID: interrupted.id },
              false,
            )
          ).state,
        ).toBe("promoted");
        expect((await control()).providerRequests).toBe(2);
        expect((await client.session.prompt({ ...interrupted, resume: true })).id).toBe(
          interrupted.id,
        );
        await Bun.sleep(150);
        expect((await control()).providerRequests).toBe(2);
        expect((await client.session.active())[sessionID]).toBeUndefined();
        expect(recovered.data.some((m) => m.type === "user" && m.id === interrupted.id)).toBe(true);
        expect(classifyAgentTurn(mapTurnMessages(recovered.data), interrupted.id, false)).toEqual({
          state: "pending",
        });
        expect((await control()).providerRequests).toBe(2);

        await withOwnedResource(fixture, async (owned) => {
          await client.session.create({ ...input, id: owned.sessionID });
          let acceptedControllerPrompts = 0;
          let loseControllerResponse = true;
          owned.hub.request = async (_attemptID, _channel, request, path) => {
            const response = await transport(request, path);
            if (path.endsWith("/prompt") && response.ok) {
              acceptedControllerPrompts += 1;
              if (loseControllerResponse) {
                loseControllerResponse = false;
                await response.arrayBuffer();
                throw new Error("Owned Kabiro response loss after actual OpenCode admission");
              }
            }
            return response;
          };
          const commandID = crypto.randomUUID();
          await owned
            .controller()
            .prompt(
              owned.changeID,
              "Reply with the owned process proof only. Do not use tools.",
              owned.userID,
              commandID,
            );
          await until(
            () => owned.turn(commandID),
            (t) => t?.state === "uncertain",
          );
          await until(control, (s) => s.providerRequests === 3);
          await owned.controller().recover();
          await until(
            () => owned.controller().get(owned.changeID),
            (v) => v.state === "working" && v.turn?.state === "running",
          );
          expect(acceptedControllerPrompts).toBe(1);
          expect((await control()).providerRequests).toBe(3);
          await control("/release", "POST");
          await until(
            () => owned.controller().get(owned.changeID),
            (v) => v.state === "committed",
          );
          expect(await owned.turn(commandID)).toMatchObject({ state: "completed" });
          expect(acceptedControllerPrompts).toBe(1);
          expect(owned.commitCalls).toEqual(["git-prepare-commit", "git-push"]);
          expect((await control()).providerRequests).toBe(3);
        });

        await withOwnedResource(fixture, async (queuedOwned) => {
          try {
            await client.session.create({ ...input, id: queuedOwned.sessionID });
            const admission = createChangeAdmission(queuedOwned.database, buildModelID);
            const { turn } = await admission.admit(queuedOwned.changeID, queuedOwned.userID, {
              kind: "change-prompt",
              commandId: crypto.randomUUID(),
              text: "Reply with the queued recovery proof only. Do not use tools.",
            });
            const store = createAgentTurnStore(queuedOwned.database);
            const claimed = await store.claimPending(turn.id);
            if (!claimed?.ownerToken) throw new Error("Owned queued dispatch required");
            await store.beginDispatch(turn.id, claimed.ownerToken);
            await queuedOwned.database
              .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id = ${queuedOwned.attemptID}, owner_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${turn.id}`;
            await queuedOwned.database
              .client`UPDATE kabiro.change SET session_state = 'starting', session_active_turn_id = ${turn.id} WHERE id = ${queuedOwned.changeID}`;
            const intent = await admission.intent(turn.id);
            const queued = await client.session.prompt({
              sessionID: intent.sessionID,
              id: intent.promptID,
              text: intent.text,
              delivery: "queue",
              resume: false,
            });
            expect(decodeOpenCodeAdmission(queued, intent).state).toBe("queued");
            expect(
              (await client.message.list({ sessionID: intent.sessionID, limit: 100 })).data,
            ).toHaveLength(0);
            expect((await control()).providerRequests).toBe(3);
            let recoveryAdmissions = 0;
            let recoveryWakes = 0;
            queuedOwned.hub.request = async (_attemptID, _channel, request, path) => {
              if (path.endsWith("/prompt")) {
                const body = (await request.clone().json()) as { resume: boolean };
                if (body.resume) recoveryWakes += 1;
                else recoveryAdmissions += 1;
              }
              return transport(request, path);
            };
            await Promise.all([
              queuedOwned.controller().recover(),
              queuedOwned.controller().recover(),
            ]);
            await until(
              () => queuedOwned.controller().get(queuedOwned.changeID),
              (v) => v.state === "committed",
            );
            expect((await queuedOwned.turn(turn.commandId))?.state).toBe("completed");
            expect(recoveryAdmissions).toBeGreaterThan(0);
            expect(recoveryWakes).toBe(1);
            expect((await control()).providerRequests).toBe(4);
            expect(queuedOwned.commitCalls).toEqual(["git-prepare-commit", "git-push"]);
            await queuedOwned.controller().recover();
            expect(recoveryWakes).toBe(1);
            expect((await control()).providerRequests).toBe(4);
          } finally {
            await queuedOwned.controller().stop(queuedOwned.changeID);
          }
        });

        await withOwnedResource(fixture, async (stopOwned) => {
          const [interruptEntered, releaseInterrupt] = [
            Promise.withResolvers<void>(),
            Promise.withResolvers<void>(),
          ];
          let heldStop: Promise<unknown> | undefined;
          let interruptHeld = false;
          let stopPrompts = 0;
          try {
            await control("/hold", "POST");
            await client.session.create({ ...input, id: stopOwned.sessionID });
            stopOwned.hub.request = async (_attemptID, _channel, request, path) => {
              if (path.endsWith("/interrupt") && !interruptHeld) {
                interruptHeld = true;
                interruptEntered.resolve();
                await releaseInterrupt.promise;
              }
              if (path.endsWith("/prompt")) stopPrompts += 1;
              return transport(request, path);
            };
            const firstCommand = crypto.randomUUID();
            await stopOwned
              .controller()
              .prompt(
                stopOwned.changeID,
                "Reply with the stopped process proof only. Do not use tools.",
                stopOwned.userID,
                firstCommand,
              );
            await until(control, (s) => s.providerRequests === 5);
            heldStop = stopOwned.controller().stop(stopOwned.changeID);
            await interruptEntered.promise;
            const blockedCommand = crypto.randomUUID();
            await expect(
              stopOwned
                .controller()
                .prompt(
                  stopOwned.changeID,
                  "Must not reach this retained Session",
                  stopOwned.userID,
                  blockedCommand,
                ),
            ).rejects.toMatchObject({ code: "conflict" });
            expect(await stopOwned.turn(blockedCommand)).toBeUndefined();
            expect(stopPrompts).toBe(1);
            expect((await control()).providerRequests).toBe(5);
            releaseInterrupt.resolve();
            await heldStop;
            expect((await stopOwned.controller().get(stopOwned.changeID)).stopPending).toBe(false);
            expect((await stopOwned.turn(firstCommand))?.state).toBe("stopped");
            const nextCommand = crypto.randomUUID();
            await stopOwned
              .controller()
              .prompt(
                stopOwned.changeID,
                "Reply with the resumed process proof only. Do not use tools.",
                stopOwned.userID,
                nextCommand,
              );
            await until(control, (s) => s.providerRequests === 6);
            expect(stopPrompts).toBe(2);
            await control("/release", "POST");
            await until(
              () => stopOwned.controller().get(stopOwned.changeID),
              (v) => v.state === "committed" && v.turn?.commandId === nextCommand,
            );
            expect((await stopOwned.turn(nextCommand))?.state).toBe("completed");
            expect(stopOwned.commitCalls).toEqual(["git-prepare-commit", "git-push"]);
          } finally {
            releaseInterrupt.resolve();
            await heldStop?.catch(() => undefined);
            await control("/release", "POST");
          }
        });
        console.log("Owned pinned process probe passed", {
          scratch,
          generation: (await control()).generation,
          providerRequests: (await control()).providerRequests,
        });
      } catch (cause) {
        console.error("Owned process diagnostics", await proc.diagnostics());
        throw cause;
      }
    }),
  120_000,
);

test(
  "native OpenCode 2 retains queued work through process loss, executes once and cancels without touching files",
  () =>
    withOwnedResource(pinnedOpenCode, async (proc) => {
      const sessionID = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
      const input = {
        sessionID,
        promptID: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
        text: "Reply briefly without tools.",
        bootstrap: false,
      };
      try {
        await proc.client.session.create(sessionInput(sessionID, "Owned native Build proof"));
        expect((await proc.client.session.get({ sessionID })).permissions).toBeUndefined();
        await ensureOpenCodeMessageBoundary(proc.client, sessionID);
        expect((await proc.client.session.get({ sessionID })).permissions).toEqual([
          { action: "question", resource: "*", effect: "deny" },
        ]);
        expect(
          (await proc.client.model.list({})).data.some(
            (m) => m.providerID === "kabiro" && m.id === buildModelID,
          ),
        ).toBe(true);
        expect((await promptRecordedOpenCodeInput(proc.client, input, false)).state).toBe("queued");
        const queued = await proc.client.session.inbox.list({ sessionID });
        expect(queued).toHaveLength(1);
        expect(decodeOpenCodeAdmission(queued[0], input).id).toBe(input.promptID);
        expect((await proc.control()).providerRequests).toBe(0);
        const before = await proc.control();
        await killAndRestart(proc, proc.client);
        await ensureOpenCodeMessageBoundary(proc.client, sessionID);
        expect((await proc.control()).generation).toBe(before.generation + 1);
        expect(await proc.client.session.inbox.list({ sessionID })).toEqual(queued);
        await proc.control("/release", "POST");
        await promptRecordedOpenCodeInput(proc.client, input, true);
        await observe(
          () => proc.client.message.list({ sessionID, limit: 100 }),
          (v) => v.data.some((m) => m.type === "assistant" && m.time.completed),
        );
        expect((await proc.control()).providerRequests).toBe(1);
        expect((await promptRecordedOpenCodeInput(proc.client, input, false)).state).toBe(
          "promoted",
        );
        expect((await proc.control()).providerRequests).toBe(1);
        const pending = { ...input, promptID: `${input.promptID}_cancel` };
        await promptRecordedOpenCodeInput(proc.client, pending, false);
        const manual = resolve(proc.scratch, "project", "manual.txt");
        await Bun.write(manual, "Developer draft must survive cancellation\n");
        expect(await interruptOpenCodeSession(proc.client, sessionID)).toBe("interrupted");
        expect(await cancelQueuedOpenCodeInput(proc.client, sessionID, pending.promptID)).toBe(
          true,
        );
        expect(await readFile(manual, "utf8")).toBe("Developer draft must survive cancellation\n");
        expect(await confirmSettledOpenCodeInput(proc.client, sessionID, pending.promptID)).toBe(
          true,
        );
        expect((await proc.control()).providerRequests).toBe(1);
      } catch (cause) {
        console.log("Owned native recovery diagnostics", await proc.diagnostics());
        throw cause;
      }
    }),
  120_000,
);

test(
  "pinned restart keeps an unrelated synthetic notification as a Stop barrier after exact user-input cancellation",
  () =>
    withOwnedResource(pinnedOpenCode, async (producer) => {
      const sessionID = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
      const queued = {
        sessionID,
        promptID: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
        text: "Keep this user input queued.",
        bootstrap: false,
      };
      await producer.client.session.create(sessionInput(sessionID));
      await ensureOpenCodeMessageBoundary(producer.client, sessionID);
      await producer.client.session.shell({
        sessionID,
        command: "printf 'once\\n' >> synthetic-side-effect.txt; printf 'owned user shell result'",
      });
      const pending = await producer.client.session.inbox.list({ sessionID });
      expect(pending.some((i) => i.type === "synthetic")).toBe(true);
      const syntheticIDs = pending.filter((i) => i.type === "synthetic").map((i) => i.id);
      await promptRecordedOpenCodeInput(producer.client, queued, false);
      expect((await producer.control()).providerRequests).toBe(0);
      await killAndRestart(producer, producer.client);
      await ensureOpenCodeMessageBoundary(producer.client, sessionID);
      expect(await interruptOpenCodeSession(producer.client, sessionID)).toBe("interrupted");
      expect(await cancelQueuedOpenCodeInput(producer.client, sessionID, queued.promptID)).toBe(
        false,
      );
      const retained = await producer.client.session.inbox.list({ sessionID });
      expect(retained.some((i) => i.id === queued.promptID)).toBe(false);
      expect(retained.filter((i) => i.type === "synthetic").map((i) => i.id)).toEqual(syntheticIDs);
      expect(await confirmSettledOpenCodeInput(producer.client, sessionID, queued.promptID)).toBe(
        false,
      );
      expect((await producer.control()).providerRequests).toBe(0);
      expect(
        await readFile(resolve(producer.scratch, "project", "synthetic-side-effect.txt"), "utf8"),
      ).toBe("once\n");
    }),
  180_000,
);

test(
  "pinned cold server restart preserves queued input without treating idle compute as Stop confirmation or replaying completed tools",
  () =>
    withOwnedResource(pinnedOpenCode, async (producer) => {
      const sessionID = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
      const initial = {
        sessionID,
        promptID: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
        text: "Perform the owned shell tool once, then answer briefly.",
        bootstrap: false,
      };
      const queued = {
        ...initial,
        promptID: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
        text: "Queued work must wait for an explicit decision.",
      };
      await producer.client.session.create(sessionInput(sessionID));
      await ensureOpenCodeMessageBoundary(producer.client, sessionID);
      await producer.control("/tool-effect", "POST");
      await producer.control("/release", "POST");
      await promptRecordedOpenCodeInput(producer.client, initial, true);
      await observe(
        () => producer.control(),
        (s) => s.providerRequests > 0,
      );
      await observe(
        () => observeOpenCodeWork(producer.client, sessionID),
        (w) => !w.running,
      );
      await observe(
        () => producer.client.message.list({ sessionID, limit: 100 }),
        (page) =>
          page.data.some(
            (m) =>
              m.type === "assistant" &&
              m.content.some((p) => p.type === "tool" && p.state.status === "completed"),
          ),
      );
      await observe(
        () => observeOpenCodeWork(producer.client, sessionID),
        (w) => !w.running,
      );
      const completed = await producer.client.session.export({ sessionID, sanitize: false });
      expect(await producer.client.session.inbox.list({ sessionID })).toHaveLength(0);
      expect(
        completed.messages.some(
          (m) =>
            m.type === "assistant" &&
            m.content.some(
              (p) =>
                p.type === "tool" &&
                p.state.status === "completed" &&
                JSON.stringify(p.state.content).includes("owned completed tool result"),
            ),
        ),
      ).toBe(true);
      const requests = (await producer.control()).providerRequests;
      expect(requests).toBeGreaterThan(0);
      await producer.control("/hold", "POST");
      expect((await promptRecordedOpenCodeInput(producer.client, queued, false)).state).toBe(
        "queued",
      );
      expect(await confirmSettledOpenCodeInput(producer.client, sessionID, queued.promptID)).toBe(
        false,
      );
      const before = await producer.control();
      expect(before.providerRequests).toBe(requests);
      await killAndRestart(producer, producer.client);
      await ensureOpenCodeMessageBoundary(producer.client, sessionID);
      const after = await producer.control();
      expect(after.generation).toBe(before.generation + 1);
      expect(after.providerRequests).toBe(requests);
      expect((await observeOpenCodeWork(producer.client, sessionID)).running).toBe(false);
      expect(
        (await producer.client.session.inbox.list({ sessionID })).some(
          (i) => i.id === queued.promptID,
        ),
      ).toBe(true);
      expect(await confirmSettledOpenCodeInput(producer.client, sessionID, queued.promptID)).toBe(
        false,
      );
      const history = await producer.client.session.export({ sessionID, sanitize: false });
      expect(history.messages.map((m) => m.id)).toEqual(completed.messages.map((m) => m.id));
      const sideEffect = resolve(producer.scratch, "project", "restart-side-effect.txt");
      expect(await readFile(sideEffect, "utf8")).toBe("once\n");
      expect(await interruptOpenCodeSession(producer.client, sessionID)).toBe("interrupted");
      if (!(await cancelQueuedOpenCodeInput(producer.client, sessionID, queued.promptID))) {
        await observe(
          () => confirmSettledOpenCodeInput(producer.client, sessionID, queued.promptID),
          Boolean,
          "Owned queued input did not settle after its single cancellation",
        );
      }
      expect(await confirmSettledOpenCodeInput(producer.client, sessionID, queued.promptID)).toBe(
        true,
      );
      expect((await producer.control()).providerRequests).toBe(requests);
      await producer.control("/release", "POST");
      await promptRecordedOpenCodeInput(
        producer.client,
        {
          ...initial,
          promptID: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
          text: "Continue explicitly without tools. Preserve the recorded completed result.",
        },
        true,
      );
      await observe(
        () => producer.control(),
        (s) => s.providerRequests === requests + 1,
      );
      await observe(
        () => observeOpenCodeWork(producer.client, sessionID),
        (w) => !w.running,
      );
      expect((await producer.control()).providerRequests).toBe(requests + 1);
      expect(await readFile(sideEffect, "utf8")).toBe("once\n");
    }),
  180_000,
);

async function withEmptySession(
  run: (owned: Owned, boundary: Boundary, proc: Process) => Promise<void>,
) {
  await withOwnedResource(pinnedOpenCode, (proc) =>
    withOwnedResource(fixture, (owned) =>
      withOwnedResource(
        () => connectorBoundary(proc, owned.attemptID),
        async (boundary) => {
          owned.hub.request = boundary.hub.request.bind(boundary.hub);
          const { turn } = await createChangeAdmission(owned.database, buildModelID).admit(
            owned.changeID,
            owned.userID,
            { kind: "change-start", commandId: crypto.randomUUID() },
          );
          const store = createAgentTurnStore(owned.database);
          const claimed = await store.claimPending(turn.id);
          if (!claimed?.ownerToken) throw new Error("Owned empty Session Turn claim required");
          await store.beginDispatch(turn.id, claimed.ownerToken);
          await owned.database
            .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${turn.id}`;
          await owned.database
            .client`UPDATE kabiro.change SET session_state='starting',session_active_turn_id=${turn.id} WHERE id=${owned.changeID}`;
          await observe(
            () => boundary.client.model.list({ location: { directory: "/workspace/project" } }),
            (models) => models.data.some((m) => m.providerID === "kabiro" && m.id === buildModelID),
            "Model unavailable",
          );
          await boundary.client.session.create(sessionInput(owned.sessionID, "Owned Stop"));
          await run(owned, boundary, proc);
        },
      ),
    ),
  );
}

async function completeLaterStart(owned: Owned, proc: Process) {
  expect((await proc.control()).providerRequests).toBe(0);
  await proc.control("/release", "POST");
  const nextCommand = crypto.randomUUID();
  await owned.controller().start(owned.changeID, owned.userID, nextCommand);
  await observe(
    () => owned.controller().get(owned.changeID),
    (c) => c.state === "committed",
    "Later Start did not commit",
  );
  expect((await owned.turn(nextCommand))?.state).toBe("completed");
  expect((await proc.control()).providerRequests).toBe(1);
}

test(
  "Stop on an empty OpenCode Session confirms without inference and permits a later Start",
  () =>
    withEmptySession(async (owned, _boundary, proc) => {
      expect(await owned.controller().stop(owned.changeID)).toMatchObject({
        stopPending: false,
        state: "stopped",
      });
      await completeLaterStart(owned, proc);
    }),
  60_000,
);

test.each(["interrupt-loss", "cancel-loss-after", "cancel-loss-before"] as const)(
  "OpenCode Stop recovers without replaying mutations or losing edits: %s",
  (mode) =>
    withEmptySession(async (owned, boundary, proc) => {
      await ensureOpenCodeMessageBoundary(boundary.client, owned.sessionID);
      const [input] = await owned.database.client<Array<{ promptID: string; text: string }>>`
        SELECT turn.coding_prompt_id AS "promptID", turn.meta->>'codingPromptText' AS text
        FROM kabiro.agent_turn turn JOIN kabiro.change s ON s.session_active_turn_id=turn.id
        WHERE s.id=${owned.changeID} AND turn.coding_prompt_id IS NOT NULL`;
      if (!input) throw new Error("Assigned input required");
      if (mode !== "interrupt-loss")
        await boundary.client.session.prompt({
          sessionID: owned.sessionID,
          id: input.promptID,
          text: input.text,
          delivery: "queue",
          resume: false,
        });
      const retained = resolve(proc.scratch, "project", "retained.txt");
      await Bun.write(retained, "Developer edits survive Stop\n");
      const mutations: string[] = [];
      owned.hub.request = async (...args) => {
        if (["POST", "DELETE"].includes(args[2].method)) mutations.push(args[3]);
        if (
          mode === "cancel-loss-before" &&
          args[2].method === "DELETE" &&
          args[3].endsWith(`/inbox/${input.promptID}`)
        )
          throw new Error("Loss before cancellation");
        const response = await boundary.hub.request(...args);
        if (
          (mode === "interrupt-loss" && args[3].endsWith("/interrupt")) ||
          (mode === "cancel-loss-after" &&
            args[2].method === "DELETE" &&
            args[3].endsWith(`/inbox/${input.promptID}`))
        ) {
          await response.arrayBuffer();
          throw new Error("Loss after acceptance");
        }
        return response;
      };
      const stop = createChangeAgentStop(owned.database, owned.hub);
      await stop.persist(owned.changeID);
      await expect(stop.confirm(owned.changeID)).rejects.toThrow("Transport");
      expect((await owned.controller().get(owned.changeID)).stopPending).toBe(true);
      if (mode === "cancel-loss-before") {
        expect(await stop.confirm(owned.changeID)).toBe(false);
        expect(mutations).toHaveLength(2);
        await expect(
          createChangeAdmission(owned.database, buildModelID).admit(owned.changeID, owned.userID, {
            kind: "change-start",
            commandId: crypto.randomUUID(),
          }),
        ).rejects.toHaveProperty("code", "conflict");
      } else {
        expect(await stop.confirm(owned.changeID)).toBe(true);
        expect(mutations).toHaveLength(mode === "interrupt-loss" ? 1 : 2);
        await completeLaterStart(owned, proc);
      }
      expect(await Bun.file(retained).text()).toBe("Developer edits survive Stop\n");
    }),
  60_000,
);
