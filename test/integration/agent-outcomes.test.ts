import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { sql as expression } from "drizzle-orm";
import { createDatabase } from "#db/client";
import { agentTurn, libraryItem } from "#db/schema";
import { canonicalRequirementContent } from "#domain/requirement";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { readTurnObservation } from "../../apps/kabiro/src/agents/agent/turn-observation";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { createModelConnections } from "../../apps/kabiro/src/agents/models/connections";
import type { StoredModelConnection } from "../../apps/kabiro/src/agents/models/secrets";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import {
  createMemorySecrets,
  uid,
  withEnvSync,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import {
  ownedTestDatabase,
  type PostgresIdentity,
  resolveTestPostgres,
} from "../fixtures/postgres-server";

type Owned = Awaited<ReturnType<typeof fixture>>;

let identity: PostgresIdentity;
let sharedServer: Awaited<ReturnType<typeof resolveTestPostgres>> | undefined;
let noChangeDatabaseURL: string;
let disposeNoChangeDatabase: (() => Promise<void>) | undefined;

beforeAll(async () => {
  sharedServer = await resolveTestPostgres();
  identity = sharedServer.identity;
  if (process.env["KABIRO_TEST_POSTGRES"]) {
    const db = await ownedTestDatabase(identity, crypto.randomUUID());
    noChangeDatabaseURL = db.url;
    disposeNoChangeDatabase = db.dispose;
  } else {
    noChangeDatabaseURL = identity.url;
  }
}, 60_000);

afterAll(async () => {
  try {
    await disposeNoChangeDatabase?.();
  } finally {
    await sharedServer?.dispose();
  }
}, 60_000);

function connectDatabase(url: string, connections = 3) {
  return withEnvSync({ DATABASE_URL: url }, () => createDatabase(connections));
}

async function runEarlierSubmission(owned: Owned, controller: ReturnType<Owned["controller"]>) {
  const earlier = await controller.prompt(
    owned.changeID,
    "Implement the approved change",
    owned.userID,
    crypto.randomUUID(),
  );
  await owned.requested;
  owned.finish("Implemented the approved change and ran its checks.");
  owned.release();
  const submitted = await eventually(
    () => controller.get(owned.changeID),
    (view) => view.state === "committed",
    "Earlier submission did not settle",
  );
  await owned.nextInput();
  return { turnID: earlier.turn?.id, summary: submitted.turn?.summary };
}

const noChangeDiagnostic = (previousSubmission: boolean) =>
  "This turn changed no files, so there is nothing new to submit." +
  (previousSubmission ? " The earlier submission is unchanged." : "");

async function startHeldNoChangeTurn(
  owned: Owned,
  controller: ReturnType<Owned["controller"]>,
  opts: {
    promptText: string;
    onPrepare?: (attempt: string, action: string) => void;
    checkAdmitted?: boolean;
  },
) {
  const [prepareEntered, prepareResult] = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  const originalOperation = owned.hub.parentOperation.bind(owned.hub);
  owned.hub.parentOperation = async (attempt, op) => {
    if (op.action !== "git-prepare-commit") return originalOperation(attempt, op);
    opts.onPrepare?.(attempt, op.action);
    prepareEntered.resolve();
    await prepareResult.promise;
    throw new RuntimeParentOperationError(
      "git-prepare-commit",
      "workspace has no changes to commit",
    );
  };
  const commandID = crypto.randomUUID();
  const accepted = await controller.prompt(
    owned.changeID,
    opts.promptText,
    owned.userID,
    commandID,
  );
  await owned.requested;
  owned.finish("Inspected the repository. No files were changed.");
  owned.release();
  await prepareEntered.promise;
  return {
    commandID,
    accepted,
    prepareResult,
    restoreOperation: () => {
      owned.hub.parentOperation = originalOperation;
    },
  };
}

describe("Agent no-change outcome", () => {
  for (const previousSubmission of [false, true]) {
    const suffix = previousSubmission ? "an earlier submission" : "no earlier submission";

    test.each(["before Session read", "during native history read"] as const)(
      `no-change projection captures one outcome with ${suffix}: %s`,
      (boundary) =>
        withOwnedResource(
          () => fixture(undefined, undefined, connectDatabase(noChangeDatabaseURL, 1)),
          async (owned) => {
            const controller = owned.controller();
            const originalClient = owned.database.client;
            const originalUnsafe = originalClient.unsafe;
            const originalRequest = owned.hub.request.bind(owned.hub);
            let armed = false;
            let injected = false;
            let releasePrepare: (() => void) | undefined;
            let restoreOperation: (() => void) | undefined;
            try {
              const earlier = previousSubmission
                ? await runEarlierSubmission(owned, controller)
                : undefined;
              const held = await startHeldNoChangeTurn(owned, controller, {
                promptText: "Read the repository without changing files.",
              });
              releasePrepare = () => held.prepareResult.resolve();
              restoreOperation = held.restoreOperation;
              const pending = await controller.get(owned.changeID);
              expect(pending.state).toBe("waiting");
              const terminal = await owned.turn(held.commandID);

              const settleBetweenReads = async () => {
                armed = false;
                injected = true;
                held.prepareResult.resolve();
                await controller.shutdown();
                const [settled] = await originalClient<{ summary: string | null }[]>`
                  SELECT meta->>'emptyCommitSummary' AS summary FROM kabiro.agent_turn WHERE id=${held.accepted.turn?.id ?? ""}`;
                expect(settled?.summary).toBe(noChangeDiagnostic(previousSubmission));
              };
              originalClient.unsafe = new Proxy(originalUnsafe, {
                apply(target, receiver, args) {
                  const result = Reflect.apply(target, receiver, args);
                  const query = String(args[0]);
                  if (
                    !armed ||
                    boundary !== "before Session read" ||
                    !query.includes('from "kabiro"."agent_turn"') ||
                    !query.includes('"kabiro"."agent_turn"."coding_prompt_id"') ||
                    !query.includes('"kabiro"."agent_turn"."input"')
                  )
                    return result;
                  return new Proxy(result, {
                    get(t, prop) {
                      if (prop === "values" || prop === "raw") {
                        return async () => {
                          const rows = await (
                            t[prop as "values" | "raw"] as () => Promise<unknown>
                          )();
                          await settleBetweenReads();
                          return rows;
                        };
                      }
                      const value = Reflect.get(t, prop, t);
                      return typeof value === "function" ? value.bind(t) : value;
                    },
                  });
                },
              });
              owned.hub.request = async (...args) => {
                if (
                  armed &&
                  boundary === "during native history read" &&
                  args[2].method === "GET" &&
                  new URL(args[2].url).pathname.endsWith("/message")
                )
                  await settleBetweenReads();
                return originalRequest(...args);
              };
              armed = true;
              const captured = await controller.get(owned.changeID);
              expect(injected).toBe(true);
              const diagnostic = noChangeDiagnostic(previousSubmission);
              expect({
                state: captured.state,
                summary: captured.turn?.summary,
                lastError: captured.lastError,
              }).toEqual(
                boundary === "before Session read"
                  ? { state: "waiting", summary: diagnostic, lastError: diagnostic }
                  : {
                      state: "waiting",
                      summary: pending.turn?.summary,
                      lastError: pending.lastError,
                    },
              );
              expect(await owned.turn(held.commandID)).toEqual(terminal);
              expect((await controller.get(owned.changeID, undefined, false)).turn?.summary).toBe(
                diagnostic,
              );
              if (earlier?.turnID)
                expect(
                  (await controller.get(owned.changeID, earlier.turnID, false)).turn?.summary,
                ).toBe(earlier.summary ?? null);
              expect(owned.requests()).toBe(previousSubmission ? 2 : 1);
              expect(owned.interrupts()).toBe(0);
              expect(
                await originalClient`SELECT id FROM kabiro.verification WHERE change_id=${owned.changeID}`,
              ).toHaveLength(0);
            } finally {
              armed = false;
              originalClient.unsafe = originalUnsafe;
              owned.database.client = originalClient;
              owned.hub.request = originalRequest;
              restoreOperation?.();
              releasePrepare?.();
              await controller.shutdown();
            }
          },
        ),
    );

    test(`a native read-only turn reports no submission with ${suffix}`, () =>
      withOwnedResource(
        () => fixture(undefined, undefined, connectDatabase(noChangeDatabaseURL, 3)),
        async (owned) => {
          const sql = owned.database.client;
          const controller = owned.controller();
          const actions: string[] = [];
          let releasePrepare: (() => void) | undefined;
          try {
            const earlier = previousSubmission
              ? await runEarlierSubmission(owned, controller)
              : undefined;
            const [retainedHead] = await sql<{ head: string | null }[]>`
              SELECT head_sha AS head FROM kabiro.change WHERE id=${owned.changeID}`;
            const retainedTurns =
              await sql`SELECT row_to_json(turn) AS turn FROM kabiro.agent_turn turn WHERE turn.change_id=${owned.changeID} ORDER BY turn.id`;
            expect(Boolean(retainedHead?.head)).toBe(previousSubmission);
            const held = await startHeldNoChangeTurn(owned, controller, {
              promptText: "Read the repository and report its current state. Do not change files.",
              checkAdmitted: true,
              onPrepare: (attempt, action) => {
                expect(attempt).toBe(owned.attemptID);
                actions.push(action);
              },
            });
            releasePrepare = () => held.prepareResult.resolve();
            const pending = await controller.get(owned.changeID);
            expect(pending.turn?.state).toBe("completed");
            expect(pending.state).toBe("waiting");
            const prematureSummary = pending.turn?.summary;
            const terminal = await owned.turn(held.commandID);
            held.prepareResult.resolve();
            const diagnostic = noChangeDiagnostic(previousSubmission);
            const view = await eventually(
              () => controller.get(owned.changeID),
              (current) => current.lastError === diagnostic,
              "Read-only turn did not settle its empty commit result",
            );
            await controller.shutdown();
            expect(view.state).toBe("waiting");
            const stored = await owned.turn(held.commandID);
            expect({ lastError: view.lastError, summary: view.turn?.summary }).toEqual({
              lastError: diagnostic,
              summary: diagnostic,
            });
            expect(stored).toEqual(terminal);
            expect(stored?.summary).toBe(prematureSummary ?? null);
            expect((await controller.get(owned.changeID, undefined, false)).turn?.summary).toBe(
              diagnostic,
            );
            if (earlier?.turnID)
              expect((await controller.get(owned.changeID, earlier.turnID)).turn?.summary).toBe(
                earlier.summary ?? null,
              );
            expect(view.turn).toMatchObject({
              id: held.accepted.turn?.id,
              state: "completed",
              summary: diagnostic,
            });
            expect(prematureSummary).not.toContain("Changed source is submitted");
            expect(prematureSummary).not.toContain("ready for Verification");
            expect(
              (
                await sql`SELECT meta->>'committedSha' AS sha, meta->>'emptyCommitSummary' AS error FROM kabiro.agent_turn WHERE id=${held.accepted.turn?.id ?? ""}`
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
              await sql`SELECT row_to_json(turn) AS turn FROM kabiro.agent_turn turn WHERE turn.change_id=${owned.changeID} AND turn.id<>${held.accepted.turn?.id ?? ""} ORDER BY turn.id`,
            ).toEqual(retainedTurns);
            expect(
              await sql`SELECT id FROM kabiro.verification WHERE change_id=${owned.changeID}`,
            ).toHaveLength(0);
            expect(
              await sql`SELECT id FROM kabiro.candidate_review WHERE change_id=${owned.changeID}`,
            ).toHaveLength(0);
            expect(actions).toEqual(["git-prepare-commit"]);
            expect(owned.requests()).toBe(previousSubmission ? 2 : 1);
            expect(owned.interrupts()).toBe(0);
          } finally {
            releasePrepare?.();
            await controller.shutdown();
          }
        },
      ));
  }
});

describe("Agent observation loss", () => {
  const scenarios = [
    "work",
    "history",
    "disconnected",
    "not-ready",
    "reset",
    "healthy",
    "Stop",
    "owner",
  ] as const;

  for (const phase of ["monitor", "recovery"] as const) {
    test.each(scenarios)(
      `${phase} bounds continuous exact-execution observation loss: %s`,
      (scenario) =>
        withOwnedResource(
          () => ownedTestDatabase(identity, crypto.randomUUID()),
          async (isolated) => {
            const database = connectDatabase(isolated.url, 3);
            const sql = database.client;
            const owned = await fixture(undefined, undefined, database);
            const controller = owned.controller();
            const originalRequest = owned.hub.request.bind(owned.hub);
            const originalConnected = owned.hub.connected.bind(owned.hub);
            const context = new AsyncLocalStorage<{ now: number }>();
            const realNow = performance.now.bind(performance);
            const clock = { now: realNow() };
            const time = spyOn(performance, "now").mockImplementation(
              () => context.getStore()?.now ?? realNow(),
            );
            const [commandID, replacementOwner] = [crypto.randomUUID(), crypto.randomUUID()];
            let observing = false;
            let reads = 0;
            let healthyReads = 0;
            let raceApplied = false;
            const fault = async () => {
              reads++;
              clock.now += nativeLifecycleWindowMS / 2;
              owned.publishActivity();
              if (scenario === "healthy" || (scenario === "reset" && reads === 2)) {
                healthyReads++;
                return;
              }
              if (reads === 2 && scenario === "Stop") {
                await createChangeAgentStop(database, owned.hub).persist(owned.changeID);
                raceApplied = true;
              }
              if (reads === 2 && scenario === "owner") {
                await sql`UPDATE kabiro.agent_turn SET owner_token=${replacementOwner} WHERE command_id=${commandID}`;
                raceApplied = true;
              }
              throw new DOMException(
                "Owned exact-execution observation unavailable",
                "TimeoutError",
              );
            };
            owned.hub.connected = (attemptID) => {
              if (observing && scenario === "disconnected") {
                reads++;
                clock.now += nativeLifecycleWindowMS / 2;
                return false;
              }
              return originalConnected(attemptID);
            };
            owned.hub.request = async (...args) => {
              const req = args[2];
              const path = new URL(req.url).pathname;
              if (observing && req.method === "GET") {
                if (path === "/api/session/active") {
                  if (scenario !== "history" && scenario !== "not-ready") await fault();
                  return Response.json({
                    data:
                      phase === "monitor" && scenario === "history"
                        ? {}
                        : { [owned.sessionID]: { type: "running" } },
                  });
                }
                if (path.endsWith("/message")) {
                  if (scenario === "history") await fault();
                  const input = owned.payloads.at(-1) as { id: string; text: string };
                  return Response.json({
                    data: [{ id: input.id, type: "user", text: input.text, time: { created: 1 } }],
                    cursor: {},
                  });
                }
              }
              return originalRequest(...args);
            };
            const turn = async () =>
              (
                await sql<{ state: string; owner: string | null; summary: string | null }[]>`
                  SELECT turn.state,turn.owner_token AS owner,turn.outcome_summary AS summary
                  FROM kabiro.agent_turn turn JOIN kabiro.change session
                    ON session.session_active_turn_id=turn.id WHERE turn.command_id=${commandID}`
              )[0];
            const realSleep = Bun.sleep;
            const sleep = spyOn(Bun, "sleep").mockImplementation(async (duration) => {
              if (context.getStore() === clock && observing && duration === 1_000) {
                if (scenario === "not-ready") {
                  reads++;
                  clock.now += nativeLifecycleWindowMS / 2;
                }
                return realSleep(1);
              }
              return realSleep(duration);
            });
            try {
              if (phase === "monitor") owned.acceptResponse();
              await context.run(clock, () =>
                controller.prompt(
                  owned.changeID,
                  "Observe this exact admitted execution",
                  owned.userID,
                  commandID,
                ),
              );
              await owned.requested;
              if (phase === "monitor") {
                observing = true;
                owned.release();
              } else {
                owned.release();
                await eventually(
                  turn,
                  (r) => r?.state === "failed",
                  "Lost receipt was not retained",
                );
                await sql`UPDATE kabiro.agent_turn SET state='dispatching',owner_token=NULL,owner_expires_at=NULL WHERE command_id=${commandID}`;
                await sql`UPDATE kabiro.change SET session_state='starting' WHERE id=${owned.changeID}`;
                observing = true;
              }
              if (scenario === "not-ready")
                await sql`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${owned.attemptID}`;
              if (phase === "recovery") await context.run(clock, () => controller.recover());
              if (scenario === "healthy") {
                await eventually(
                  () => Promise.resolve(healthyReads),
                  (n) => n >= 4,
                  "Healthy reads stopped",
                );
                expect((await turn())?.state).toBe("running");
                expect(clock.now - realNow()).toBeGreaterThan(nativeLifecycleWindowMS);
              } else if (scenario === "Stop" || scenario === "owner") {
                await eventually(
                  () => Promise.resolve(raceApplied),
                  Boolean,
                  "Observation race was not reached",
                );
                await controller.shutdown();
                expect(await turn()).toMatchObject(
                  scenario === "Stop"
                    ? { state: "stopped", owner: null }
                    : { state: "running", owner: replacementOwner },
                );
              } else {
                const settled = await eventually(
                  turn,
                  (r) =>
                    r?.state === "failed" &&
                    r.owner === null &&
                    r.summary?.includes("could not be observed") === true,
                  "Unobservable execution kept renewing as running",
                  2_500,
                );
                expect(settled).toMatchObject({
                  state: "failed",
                  owner: null,
                  summary: expect.stringContaining("could not be observed"),
                });
                if (scenario === "reset") {
                  expect(healthyReads).toBe(1);
                  expect(reads).toBeGreaterThanOrEqual(4);
                }
                expect(owned.interrupts()).toBe(0);
                expect((await controller.get(owned.changeID, undefined, false)).state).toBe(
                  "failed",
                );
              }
              expect(owned.requests()).toBe(1);
              expect(owned.commitCalls).toEqual([]);
            } finally {
              observing = false;
              owned.hub.request = originalRequest;
              owned.hub.connected = originalConnected;
              try {
                await controller.shutdown();
                await owned.dispose();
              } finally {
                sleep.mockRestore();
                time.mockRestore();
                context.disable();
              }
            }
          },
        ),
      30_000,
    );
  }
});

describe("Change Agent turns admission, observation & transport", () => {
  test("readTurnObservation preserves pinned provider/skill order, admission replays/guards requirements, and prompt commits or stops cleanly", () => {
    const longCriteria = Array.from({ length: 5 }, (_, idx) =>
      `Criterion ${idx + 1}: ${"Preserve complete approved requirement criteria. ".repeat(35)}`.trim(),
    );
    const canonical = canonicalRequirementContent({
      summary: "Large specification",
      acceptanceCriteria: longCriteria,
      nonGoals: [],
    });
    return withOwnedResource(
      () => fixture(canonical),
      async (owned) => {
        const sql = owned.database.client;
        const admission = createChangeAdmission(owned.database, buildModelID);
        const until = (check: () => Promise<boolean>) =>
          eventually(check, Boolean, "Owned Build assertion did not become true", 5_000);

        // 1. Bootstrap intent retains full requirement without truncation & replays idempotently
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
        for (const criterion of longCriteria) expect(intent.text).toContain(criterion);
        const store = createAgentTurnStore(owned.database);
        const lease = await store.claimPending(first.turn.id);
        if (!lease?.ownerToken) throw new Error("Missing claim");
        await store.beginDispatch(first.turn.id, lease.ownerToken);
        await store.settle(first.turn.id, lease.ownerToken, "completed", "Done");

        // 2. readTurnObservation keeps pinned provider & skill order without leaking private fields
        const [existingConv] = await sql<
          { id: string }[]
        >`SELECT id FROM kabiro.ticket_conversation WHERE ticket_id = ${owned.ticketID} LIMIT 1`;
        const conversationID = existingConv?.id ?? uid();
        if (!existingConv)
          await sql`INSERT INTO kabiro.ticket_conversation(id, project_id, ticket_id, mode, created_by) VALUES (${conversationID}, ${owned.projectID}, ${owned.ticketID}, 'build', ${owned.userID})`;
        const [connectionID, skillA, skillB, turnID] = [uid(), uid(), uid(), uid()];
        const [manager] = await sql<
          { id: string }[]
        >`SELECT id FROM auth."user" WHERE administrator_since IS NOT NULL LIMIT 1`;
        if (!manager) throw new Error("Missing manager");
        const models = createModelConnections(
          owned.database,
          createMemorySecrets(new Map<string, StoredModelConnection>()),
          "owned-projection-key",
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
            storageKey: `proj-${i}-${id}`,
            scope: "personal" as const,
            ownerId: owned.userID,
            latestRevision: i + 1,
            currentRevisionId: id,
            currentContent: { name: `Public Skill ${i}`, instructions: "private-skill-body" },
            currentContentDigest: "a".repeat(64),
            currentCreatedBy: owned.userID,
            currentCreatedAt: new Date(),
          })),
        );
        await owned.database.db.insert(agentTurn).values({
          id: turnID,
          commandId: uid(),
          projectId: owned.projectID,
          ticketId: owned.ticketID,
          conversationId: conversationID,
          changeId: owned.changeID,
          createdBy: owned.userID,
          state: "running",
          ownerToken: uid(),
          ownerExpiresAt: expression`clock_timestamp() + interval '1 minute'`,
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
        await sql`UPDATE kabiro.agent_turn SET state='stopped', owner_token=NULL, owner_expires_at=NULL WHERE id=${turnID}`;

        // 3. Prompt dispatches, settles on completion, and commits candidate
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

        // 4. Stop persists intent, confirms interruption, and settles turn as stopped
        await owned.nextInput();
        const stopCmd = uid();
        await ctl.prompt(owned.changeID, "Long turn", owned.userID, stopCmd);
        await owned.requested;
        expect((await ctl.stop(owned.changeID)).state).toBe("stopped");
        owned.release();
        await until(async () => (await owned.turn(stopCmd))?.state === "stopped");
        await createChangeAgentStop(owned.database, owned.hub).confirm(owned.changeID);

        // 5. Unapproved newer requirement blocks admission
        const newer = canonicalRequirementContent({
          summary: "New",
          acceptanceCriteria: ["Approval"],
          nonGoals: [],
        });
        await sql`INSERT INTO kabiro.ticket_revision(id, ticket_id, kind, ordinal, canonical_content, content_digest, created_by)
            SELECT ${uid()}, ticket_id, 'requirement', ordinal + 1, ${newer}, ${createHash("sha256").update(newer).digest("hex")}, created_by
            FROM kabiro.ticket_revision WHERE id = ${owned.revisionID} AND kind = 'requirement'`;
        await expect(
          admission.admit(owned.changeID, owned.userID, {
            kind: "change-prompt",
            commandId: uid(),
            text: "Blocked",
          }),
        ).rejects.toMatchObject({ code: "conflict" });
      },
    );
  }, 30_000);

  test(
    "Agent turn store enforces atomic admission, single active owner, lease fencing, quarantine, and read fallback",
    () =>
      withOwnedResource(fixture, async (owned) => {
        const sql = owned.database.client;
        const store = createAgentTurnStore(owned.database);
        const convID = uid();
        await sql`INSERT INTO kabiro.ticket_conversation(id, project_id, created_by) VALUES (${convID}, ${owned.projectID}, ${owned.userID})`;
        const cmd = {
          kind: "project-message" as const,
          commandId: uid(),
          projectId: owned.projectID,
          createdBy: owned.userID,
          conversationId: convID,
          ticketId: null,
          text: "Investigate project",
        };
        const auth = {
          mode: "plan" as const,
          conversationVersion: 1,
          modelId: "owned-model",
          skillRevisionIds: [],
          requiredSkillRevisionIds: [],
        };
        const addEntry = async (tx: Parameters<typeof appendConversationEntry>[0]) => {
          await appendConversationEntry(tx, convID, {
            kind: "user-message",
            actor: "user",
            mode: "plan",
            body: cmd.text,
            payload: {},
            citations: [],
            inReplyToEntryId: null,
            requirementRevisionId: null,
            createdBy: owned.userID,
          });
        };

        // Atomic rollback + idempotent replay + single active owner
        await expect(
          store.admit(cmd, auth, async (tx) => {
            await addEntry(tx);
            throw new Error("Injected failure");
          }),
        ).rejects.toThrow("Injected failure");
        expect(await store.getByCommand(cmd.commandId)).toBeNull();
        const admissions = await Promise.all(
          Array.from({ length: 4 }, () => store.admit(cmd, auth, addEntry)),
        );
        expect(new Set(admissions.map((r) => r.turn.id)).size).toBe(1);
        expect(admissions.filter((r) => !r.replayed)).toHaveLength(1);
        await expect(store.admit({ ...cmd, commandId: uid() }, auth)).rejects.toThrow();

        // Exclusive claim, expiry takeover, stale-owner fencing, and completion
        const turnID = admissions[0]?.turn.id ?? "";
        const claims = await Promise.all(
          Array.from({ length: 4 }, () => store.claimPending(turnID)),
        );
        const first = claims.find((c) => c !== null);
        expect(claims.filter((c) => c !== null)).toHaveLength(1);
        if (!first?.ownerToken) throw new Error("Missing owner");
        await sql`UPDATE kabiro.agent_turn SET owner_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${turnID}`;
        const recovered = await store.claimPending(turnID);
        if (!recovered?.ownerToken) throw new Error("Missing recovered owner");
        expect(await store.beginDispatch(turnID, first.ownerToken)).toBeNull();
        expect(await store.beginDispatch(turnID, recovered.ownerToken)).toMatchObject({
          state: "dispatching",
        });
        expect(await store.markRunning(turnID, recovered.ownerToken, async () => {})).toBe(true);
        expect(await store.settle(turnID, first.ownerToken, "completed", "Stale")).toBe(false);
        expect(await store.settle(turnID, recovered.ownerToken, "completed", "Owned result")).toBe(
          true,
        );

        // Quarantine expired Project turn and allow follow-up
        const next = await store.admit({ ...cmd, commandId: uid() }, auth);
        const nextLease = await store.claimPending(next.turn.id);
        if (!nextLease?.ownerToken) throw new Error("Missing lease");
        await store.beginDispatch(next.turn.id, nextLease.ownerToken);
        expect(await store.quarantineExpiredProject(next.turn.id)).toBe(false);
        await sql`UPDATE kabiro.agent_turn SET owner_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${next.turn.id}`;
        expect(await store.quarantineExpiredProject(next.turn.id)).toBe(true);
        expect(await store.get(next.turn.id)).toMatchObject({ state: "failed", ownerToken: null });

        // Read projection keeps admitted human inputs readable when runtime history returns 503
        const origReq = owned.hub.request.bind(owned.hub);
        try {
          const admission = createChangeAdmission(owned.database, buildModelID);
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
          expect(await owned.controller().get(owned.changeID)).toMatchObject({
            messagesAvailable: false,
            admittedMessages: [
              { id: pIntent.promptID, role: "user", text: "Prüfe 界 exact human input" },
            ],
          });
        } finally {
          owned.hub.request = origReq;
        }
      }),
    30_000,
  );
});
