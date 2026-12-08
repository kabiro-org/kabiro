import { afterAll, beforeAll, expect, test } from "bun:test";
import { createDatabase } from "#db/client";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { fixture } from "../fixtures/change-agent-turns";
import { eventually } from "../fixtures/kabiro-process";
import {
  ownedPostgresServer,
  ownedTestDatabase,
  type PostgresIdentity,
} from "../fixtures/postgres-server";

type Owned = Awaited<ReturnType<typeof fixture>>;

let databaseURL: string;
let disposeDatabase: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const supplied = process.env["KABIRO_TEST_POSTGRES"];
  if (supplied) {
    const db = await ownedTestDatabase(
      JSON.parse(supplied) as PostgresIdentity,
      crypto.randomUUID(),
    );
    databaseURL = db.url;
    disposeDatabase = db.dispose;
  } else {
    const server = await ownedPostgresServer();
    databaseURL = server.identity.url;
    disposeDatabase = server.dispose;
  }
}, 60_000);

afterAll(async () => {
  await disposeDatabase?.();
}, 60_000);

async function ownedBuild(connections = 3) {
  const previousURL = process.env["DATABASE_URL"];
  try {
    process.env["DATABASE_URL"] = databaseURL;
    return await fixture(undefined, undefined, createDatabase(connections));
  } finally {
    if (previousURL === undefined) delete process.env["DATABASE_URL"];
    else process.env["DATABASE_URL"] = previousURL;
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

for (const previousSubmission of [false, true]) {
  const suffix = previousSubmission ? "an earlier submission" : "no earlier submission";

  test.each(["before Session read", "during native history read"] as const)(
    `no-change projection captures one outcome with ${suffix}: %s`,
    async (boundary) => {
      const owned = await ownedBuild(1);
      const controller = owned.controller();
      const [prepareEntered, prepareResult] = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      const originalClient = owned.database.client;
      const originalUnsafe = originalClient.unsafe;
      const originalRequest = owned.hub.request.bind(owned.hub);
      const originalOperation = owned.hub.parentOperation.bind(owned.hub);
      let armed = false;
      let injected = false;
      try {
        const earlier = previousSubmission
          ? await runEarlierSubmission(owned, controller)
          : undefined;
        owned.hub.parentOperation = async (attempt, op, beforeSend) => {
          if (op.action !== "git-prepare-commit") return originalOperation(attempt, op, beforeSend);
          await beforeSend?.(() => {});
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
          "Read the repository without changing files.",
          owned.userID,
          commandID,
        );
        await owned.requested;
        owned.finish("Inspected the repository. No files were changed.");
        owned.release();
        await prepareEntered.promise;
        const pending = await controller.get(owned.changeID);
        expect(pending.commitOperation?.state).toBe("commit-intended");
        const terminal = await owned.turn(commandID);

        const settleBetweenReads = async () => {
          armed = false;
          injected = true;
          prepareResult.resolve();
          await controller.shutdown();
          const [settled] = await originalClient<{ state: string }[]>`
            SELECT state FROM kabiro.change_commit_operation WHERE id=${accepted.turn?.id ?? ""}`;
          expect(settled?.state).toBe("failed");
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
          commitOperation: captured.commitOperation?.state ?? null,
        }).toEqual(
          boundary === "before Session read"
            ? {
                state: "waiting",
                summary: diagnostic,
                lastError: diagnostic,
                commitOperation: null,
              }
            : {
                state: "waiting",
                summary: pending.turn?.summary,
                lastError: pending.lastError,
                commitOperation: "commit-intended",
              },
        );
        expect(await owned.turn(commandID)).toEqual(terminal);
        expect((await controller.get(owned.changeID, undefined, false)).turn?.summary).toBe(
          diagnostic,
        );
        if (earlier?.turnID)
          expect((await controller.get(owned.changeID, earlier.turnID, false)).turn?.summary).toBe(
            earlier.summary ?? null,
          );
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
        owned.hub.parentOperation = originalOperation;
        prepareResult.resolve();
        await controller.shutdown();
        await owned.dispose();
      }
    },
  );

  test(`a native read-only turn reports no submission with ${suffix}`, async () => {
    const owned = await ownedBuild();
    const sql = owned.database.client;
    const controller = owned.controller();
    const [prepareEntered, prepareResult] = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    const actions: string[] = [];
    try {
      const earlier = previousSubmission
        ? await runEarlierSubmission(owned, controller)
        : undefined;
      const retained =
        await sql`SELECT row_to_json(operation) AS operation FROM kabiro.change_commit_operation operation WHERE operation.change_id=${owned.changeID} ORDER BY operation.sequence`;
      const retainedTurns =
        await sql`SELECT row_to_json(turn) AS turn FROM kabiro.agent_turn turn WHERE turn.change_id=${owned.changeID} ORDER BY turn.id`;
      expect(retained).toHaveLength(previousSubmission ? 1 : 0);
      const parentOperation = owned.hub.parentOperation.bind(owned.hub);
      owned.hub.parentOperation = async (attempt, op, beforeSend) => {
        if (op.action !== "git-prepare-commit") return parentOperation(attempt, op, beforeSend);
        let sent = !beforeSend;
        await beforeSend?.(() => {
          sent = true;
        });
        if (!sent) throw new Error("Owned commit frame was not admitted");
        expect(attempt).toBe(owned.attemptID);
        actions.push(op.action);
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
        "Read the repository and report its current state. Do not change files.",
        owned.userID,
        commandID,
      );
      await owned.requested;
      owned.finish("Inspected the repository. No files were changed.");
      owned.release();
      await prepareEntered.promise;
      const pending = await controller.get(owned.changeID);
      expect(pending.turn?.state).toBe("completed");
      expect(pending.commitOperation?.state).toBe("commit-intended");
      const prematureSummary = pending.turn?.summary;
      const terminal = await owned.turn(commandID);
      const writer =
        await sql`SELECT writer_state,writer_epoch,writer_user_id,writer_fence_attempt_id,writer_requested_by,writer_updated_at,meta->>'writerTurnId' AS writer_turn_id,meta->>'writerFenceRequired' AS writer_fence_required,meta->>'writerRequestId' AS writer_request_id,meta->>'writerHandoffKind' AS writer_handoff_kind FROM kabiro.change WHERE id=${owned.changeID}`;
      prepareResult.resolve();
      const view = await eventually(
        () => controller.get(owned.changeID),
        (current) => !current.commitOperation,
        "Read-only turn did not settle its empty commit result",
      );
      await controller.shutdown();
      const diagnostic = noChangeDiagnostic(previousSubmission);
      expect(view.state).toBe("waiting");
      const stored = await owned.turn(commandID);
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
        id: accepted.turn?.id,
        state: "completed",
        summary: diagnostic,
      });
      expect(prematureSummary).not.toContain("Changed source is submitted");
      expect(prematureSummary).not.toContain("ready for Verification");
      expect(
        (
          await sql`SELECT state,commit_sha AS sha,meta->>'lastError' AS error FROM kabiro.change_commit_operation WHERE id=${accepted.turn?.id ?? ""}`
        )[0],
      ).toEqual({ state: "failed", sha: null, error: diagnostic });
      expect(
        await sql`SELECT row_to_json(operation) AS operation FROM kabiro.change_commit_operation operation WHERE operation.change_id=${owned.changeID} AND operation.id<>${accepted.turn?.id ?? ""} ORDER BY operation.sequence`,
      ).toEqual(retained);
      expect(
        await sql`SELECT row_to_json(turn) AS turn FROM kabiro.agent_turn turn WHERE turn.change_id=${owned.changeID} AND turn.id<>${accepted.turn?.id ?? ""} ORDER BY turn.id`,
      ).toEqual(retainedTurns);
      expect(
        await sql`SELECT writer_state,writer_epoch,writer_user_id,writer_fence_attempt_id,writer_requested_by,writer_updated_at,meta->>'writerTurnId' AS writer_turn_id,meta->>'writerFenceRequired' AS writer_fence_required,meta->>'writerRequestId' AS writer_request_id,meta->>'writerHandoffKind' AS writer_handoff_kind FROM kabiro.change WHERE id=${owned.changeID}`,
      ).toEqual(writer);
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
      prepareResult.resolve();
      await controller.shutdown();
      await owned.dispose();
    }
  });
}
