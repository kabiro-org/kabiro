import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { createDatabase } from "#db/client";
import { nativeLifecycleWindowMS, runtimeModelToken } from "#domain/runtime";
import { createAgentController } from "../../apps/kabiro/src/agents/agent/controller";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { terminalOutcomeInput } from "../../apps/kabiro/src/agents/agent/turn-lifecycle";
import { createModelRelay } from "../../apps/kabiro/src/agents/models/relay";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { runCommand } from "../../scripts/kubernetes/command";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import {
  ownedPostgresServer,
  ownedTestDatabase,
  type PostgresIdentity,
} from "../fixtures/postgres-server";
import { cleanupPeer } from "../fixtures/terminal-cleanup-peer";

type Database = ReturnType<typeof createDatabase>;
type Owned = Awaited<ReturnType<typeof fixture>>;

let identity: PostgresIdentity;
let sharedServer: Awaited<ReturnType<typeof ownedPostgresServer>> | undefined;
let noChangeDatabaseURL: string;
let disposeNoChangeDatabase: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const supplied = process.env["KABIRO_TEST_POSTGRES"];
  if (supplied) {
    identity = JSON.parse(supplied) as PostgresIdentity;
    const db = await ownedTestDatabase(identity, crypto.randomUUID());
    noChangeDatabaseURL = db.url;
    disposeNoChangeDatabase = db.dispose;
  } else {
    sharedServer = await ownedPostgresServer();
    identity = sharedServer.identity;
    noChangeDatabaseURL = sharedServer.identity.url;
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
  const previous = process.env["DATABASE_URL"];
  try {
    process.env["DATABASE_URL"] = url;
    return createDatabase(connections);
  } finally {
    if (previous === undefined) delete process.env["DATABASE_URL"];
    else process.env["DATABASE_URL"] = previous;
  }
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
  owned.hub.parentOperation = async (attempt, op, beforeSend) => {
    if (op.action !== "git-prepare-commit") return originalOperation(attempt, op, beforeSend);
    let sent = !beforeSend;
    await beforeSend?.(() => {
      sent = true;
    });
    if (opts.checkAdmitted && !sent) throw new Error("Owned commit frame was not admitted");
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
                    get(t, prop, rec) {
                      if (prop !== "values") return Reflect.get(t, prop, rec);
                      return async () => {
                        const rows = await t.values();
                        await settleBetweenReads();
                        return rows;
                      };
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
                  return Response.json({ data: { [owned.sessionID]: { type: "running" } } });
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
                await sql<
                  {
                    state: string;
                    owner: string | null;
                    summary: string | null;
                    stopPending: boolean;
                  }[]
                >`
                  SELECT turn.state,turn.owner_token AS owner,turn.outcome_summary AS summary,
                    session.session_stop_pending AS "stopPending"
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
                  (r) => r?.state === "uncertain",
                  "Lost receipt was not retained",
                );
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
                    ? { state: "stopped", owner: null, stopPending: true }
                    : { state: "running", owner: replacementOwner },
                );
              } else {
                const settled = await eventually(
                  turn,
                  (r) =>
                    r?.state === "uncertain" &&
                    r.owner === null &&
                    r.summary?.includes("could not be observed") === true,
                  "Unobservable execution kept renewing as running",
                  2_500,
                );
                expect(settled).toMatchObject({
                  state: "uncertain",
                  owner: null,
                  stopPending: false,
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

describe("Terminal checkpoint restore", () => {
  async function until(read: () => Promise<boolean>, wake: () => void, label: string) {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      wake();
      if (await read()) return;
      await Bun.sleep(20);
    }
    throw new Error(`Owned terminal restore did not reach ${label}`);
  }

  async function snapshot(database: Database, changeID: string, commandID: string) {
    const [row] = await database.client<
      {
        state: string;
        input: unknown;
        authority: unknown;
        intent: { terminal_outcome: unknown; prompt_id: string; prompt_text: string };
        epoch: string;
        session: unknown;
        runtime: unknown;
        workspace: unknown;
      }[]
    >`
      SELECT turn.state,turn.input,turn.authority,
        jsonb_build_object(
          'turn_id',turn.id,
          'change_id',turn.change_id,
          'session_id',turn.coding_session_id,
          'prompt_id',turn.coding_prompt_id,
          'prompt_text',turn.meta->>'codingPromptText',
          'bootstrap',(turn.meta->>'codingBootstrap')::boolean,
          'session_title',turn.meta->>'codingSessionTitle',
          'runtime_attempt_id',turn.coding_runtime_attempt_id,
          'created_at',turn.meta->>'codingIntentCreatedAt',
          'skill_attachments',COALESCE(turn.meta->'codingSkillAttachments', '[]'::jsonb),
          'model_request_epoch',COALESCE((turn.meta->>'codingModelRequestEpoch')::bigint, 0),
          'terminal_outcome',NULLIF(turn.meta->'codingTerminalOutcome', 'null'::jsonb)
        ) AS intent,
        COALESCE((turn.meta->>'codingModelRequestEpoch')::bigint, 0)::text AS epoch,to_jsonb(session) AS session,
        to_jsonb(attempt) AS runtime,to_jsonb(workspace) AS workspace
      FROM kabiro.agent_turn turn
      JOIN kabiro.change session ON session.session_active_turn_id=turn.id
        AND session.id=turn.change_id
      JOIN kabiro.runtime_attempt attempt ON attempt.id=turn.coding_runtime_attempt_id
      JOIN kabiro.development_workspace workspace ON workspace.id=attempt.workspace_id
      WHERE turn.change_id=${changeID} AND turn.command_id=${commandID}
        AND turn.coding_prompt_id IS NOT NULL`;
    if (!row) throw new Error("Exact owned controller input and terminal checkpoint are missing");
    return row;
  }

  function relay(database: Database, attemptID: string) {
    const secret = "owned-terminal-restore-not-an-installation-credential";
    const send = createModelRelay(database, secret, {
      baseURL: "https://owned-terminal-restore.invalid/v1",
      apiKey: "owned-controlled-provider-key",
    });
    return () =>
      send(
        new Request("http://kabiro.invalid/internal/model", {
          method: "POST",
          headers: { authorization: `Bearer ${runtimeModelToken(secret, attemptID, 1)}` },
          body: JSON.stringify({ model: buildModelID, reasoning: { effort: "medium" }, input: [] }),
        }),
        attemptID,
        "responses",
      );
  }

  function databaseName(url: string) {
    const name = new URL(url).pathname.slice(1);
    if (!/^owned_[a-f0-9]{32}$/.test(name)) throw new Error("Disposable owned database required");
    return name;
  }

  test("pg_dump restore preserves a running terminal checkpoint, immutable input and closed relay", async () => {
    let source: Awaited<ReturnType<typeof ownedTestDatabase>> | undefined;
    let target: Awaited<ReturnType<typeof ownedTestDatabase>> | undefined;
    let sourceDatabase: Database | undefined;
    let restored: Database | undefined;
    let owned: Owned | undefined;
    let controller: ReturnType<typeof createAgentController> | undefined;
    let peer: ReturnType<typeof cleanupPeer> | undefined;
    // Only the provider boundary is controlled. Admission, monitor, checkpoint,
    // relay epoch, PostgreSQL dump/restore and immutable triggers are real.
    const provider = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ ownedTerminalRestoreProvider: true }),
    );
    try {
      source = await ownedTestDatabase(identity, crypto.randomUUID());
      sourceDatabase = connectDatabase(source.url, 3);
      owned = await fixture(undefined, undefined, sourceDatabase);
      const retained = owned;
      controller = createAgentController(
        owned.database,
        owned.hub,
        { startPersisted: async () => null },
        undefined,
      );
      const originalRequest = owned.hub.request.bind(owned.hub);
      peer = cleanupPeer(
        owned.sessionID,
        "cleanup-abort",
        (request, path) => originalRequest(retained.attemptID, "agent", request, path),
        owned.publishActivity,
      );
      const native = peer;
      owned.hub.request = async (attempt, channel, request, path) => {
        if (attempt !== retained.attemptID || channel !== "agent")
          throw new Error("Terminal restore transport escaped its owned attempt");
        return native.transport(request, path);
      };
      const commandID = crypto.randomUUID();
      owned.acceptResponse();
      await controller.prompt(
        owned.changeID,
        "Preserve this exact terminal checkpoint through the owned database restore",
        owned.userID,
        commandID,
      );
      await until(
        async () => retained.requests() === 1,
        owned.publishActivity,
        "one native prompt",
      );
      peer.begin();
      owned.release();
      await until(
        async () => (await retained.turn(commandID))?.state === "running",
        owned.publishActivity,
        "the real running turn",
      );
      // A nonzero epoch catches a restore that silently replaces the new field
      // with its default. This is one controlled reply, never a paid model call.
      const admitted = await relay(owned.database, owned.attemptID)();
      expect(admitted.status).toBe(200);
      await admitted.body?.cancel();
      expect(provider.mock.calls).toHaveLength(1);
      peer.finish();
      owned.finish();
      await until(
        async () => native.snapshot().removals === 1,
        owned.publishActivity,
        "checkpointed cleanup with its acknowledgement held",
      );
      const held = await snapshot(owned.database, owned.changeID, commandID);
      const checkpoint = terminalOutcomeInput.parse(held.intent.terminal_outcome);
      expect(held.state).toBe("running");
      expect(held.epoch).toBe("1");
      expect(checkpoint).toMatchObject({
        attemptID: owned.attemptID,
        sessionID: owned.sessionID,
        promptID: (owned.payloads[0] as { id: string }).id,
        modelRequestEpoch: "1",
        outcome: { state: "succeeded" },
      });
      expect(owned.commitCalls).toEqual([]);
      expect((await relay(owned.database, owned.attemptID)()).status).toBe(403);
      expect(provider.mock.calls).toHaveLength(1);

      // No original controller may observe or settle work while the target exists.
      const stopping = controller.shutdown();
      peer.releaseRemoval();
      await stopping;
      await owned.shutdown();
      const before = await snapshot(owned.database, owned.changeID, commandID);
      expect(before.state).toBe("running");
      expect(before.intent).toEqual(held.intent);
      expect(before.input).toEqual(held.input);
      expect(before.epoch).toBe("1");
      const container = `kabiro-test-postgres-${identity.owner}`;
      const dump = await runCommand(
        [
          "docker",
          "exec",
          container,
          "pg_dump",
          "-U",
          "kabiro",
          "-d",
          databaseName(source.url),
          "--no-owner",
          "--no-acl",
        ],
        undefined,
        { timeoutMS: 30_000, outputBytes: 8 * 1024 ** 2 },
      );
      expect(dump.exitCode).toBe(0);
      expect(dump.stdout.length).toBeGreaterThan(0);
      target = await ownedTestDatabase(identity, crypto.randomUUID(), false, "template0");
      expect(target.url).not.toBe(source.url);
      restored = connectDatabase(target.url, 3);
      expect(
        await restored.client`SELECT nspname FROM pg_namespace
        WHERE nspname IN ('kabiro','auth')`,
      ).toHaveLength(0);
      // Same pinned server supplies pg_dump and psql. Restore the dump's schema,
      // rows and post-data triggers; do not migrate/reinitialize over its data.
      const restore = await runCommand(
        [
          "docker",
          "exec",
          "-i",
          container,
          "psql",
          "-X",
          "-U",
          "kabiro",
          "-d",
          databaseName(target.url),
          "--single-transaction",
          "--set",
          "ON_ERROR_STOP=1",
        ],
        dump.stdout,
        { timeoutMS: 30_000, outputBytes: 1024 * 1024 },
      );
      if (restore.exitCode !== 0)
        throw new Error(`Owned terminal restore failed: ${restore.stderr}`);
      expect(await snapshot(restored, owned.changeID, commandID)).toEqual(before);
      // An expired lease would make 403 vacuous. Never extend or rewrite the
      // restored owner; require this bounded round-trip to preserve live authority.
      const [authority] = await restored.client<{ otherwiseActive: boolean }[]>`
        SELECT turn.state='running' AND turn.owner_token IS NOT NULL
          AND turn.owner_expires_at>clock_timestamp() AND session.session_state='working'
          AND NOT session.session_stop_pending AND attempt.state='ready' AS "otherwiseActive"
        FROM kabiro.agent_turn turn
        JOIN kabiro.change session ON session.session_active_turn_id=turn.id
        JOIN kabiro.runtime_attempt attempt ON attempt.id=session.session_runtime_attempt_id
        WHERE turn.id=${checkpoint.turnID}`;
      expect(authority?.otherwiseActive).toBe(true);
      expect((await relay(restored, owned.attemptID)()).status).toBe(403);
      expect(provider.mock.calls).toHaveLength(1);
      expect(await snapshot(restored, owned.changeID, commandID)).toEqual(before);
      expect(await snapshot(owned.database, owned.changeID, commandID)).toEqual(before);
      expect(owned.requests()).toBe(1);
      expect(owned.commitCalls).toEqual([]);
    } finally {
      peer?.disable();
      for (const cleanup of [
        () => controller?.shutdown(),
        () => restored?.client.end({ timeout: 2 }),
        () => target?.dispose(),
        () => (owned ? owned.dispose() : sourceDatabase?.client.end({ timeout: 2 })),
        () => source?.dispose(),
        () => provider.mockRestore(),
      ]) {
        try {
          await cleanup();
        } catch {
          /* Best-effort teardown so every subsequent resource still releases. */
        }
      }
    }
  }, 180_000);
});
