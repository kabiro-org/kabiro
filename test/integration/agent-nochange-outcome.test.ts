import { afterAll, beforeAll, expect, test } from "bun:test";
import { createDatabase } from "#db/client";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/runtime/hub";
import { fixture } from "../fixtures/change-agent-turns";
import { eventually } from "../fixtures/factory-process";
import {
  ownedPostgresServer,
  ownedTestDatabase,
  type PostgresIdentity,
} from "../fixtures/postgres-server";

let databaseURL: string;
let disposeDatabase: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const supplied = process.env["KABIRO_TEST_POSTGRES"];
  if (supplied) {
    const database = await ownedTestDatabase(
      JSON.parse(supplied) as PostgresIdentity,
      crypto.randomUUID(),
    );
    databaseURL = database.url;
    disposeDatabase = database.dispose;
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

for (const previousSubmission of [false, true]) {
  test.each(["before Session read", "during native history read"] as const)(
    `no-change projection captures one outcome with ${previousSubmission ? "an earlier submission" : "no earlier submission"}: %s`,
    async (boundary) => {
      // One pooled connection also catches a snapshot held across native history:
      // the real commit settlement must acquire it before that read may return.
      const owned = await ownedBuild(1);
      const controller = owned.controller();
      const prepareEntered = Promise.withResolvers<void>();
      const prepareResult = Promise.withResolvers<void>();
      const originalClient = owned.database.client;
      const originalUnsafe = originalClient.unsafe;
      const originalRequest = owned.hub.request.bind(owned.hub);
      const originalOperation = owned.hub.parentOperation.bind(owned.hub);
      let armed = false;
      let injected = false;
      let earlierTurnID: string | undefined;
      let earlierSummary: string | null | undefined;
      try {
        if (previousSubmission) {
          const earlier = await controller.prompt(
            owned.changeID,
            "Implement the approved change",
            owned.userID,
            crypto.randomUUID(),
          );
          earlierTurnID = earlier.turn?.id;
          await owned.requested;
          owned.finish("Implemented the approved change and ran its checks.");
          owned.release();
          earlierSummary = (
            await eventually(
              () => controller.get(owned.changeID),
              (view) => view.state === "committed",
              "Earlier submission did not settle",
            )
          ).turn?.summary;
          await owned.nextInput();
        }
        owned.hub.parentOperation = async (attempt, operation, beforeSend) => {
          if (operation.action !== "git-prepare-commit")
            return originalOperation(attempt, operation, beforeSend);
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

        async function settleBetweenReads() {
          armed = false;
          injected = true;
          prepareResult.resolve();
          // Join the already running candidate owner, not a retry or a new Turn.
          await controller.shutdown();
          const [settled] = await originalClient<{ state: string }[]>`
            SELECT state FROM kabiro.change_commit_operation WHERE id=${accepted.turn?.id ?? ""}`;
          expect(settled?.state).toBe("failed");
        }
        originalClient.unsafe = new Proxy(originalUnsafe, {
          apply(target, receiver, args) {
            const result = Reflect.apply(target, receiver, args);
            const query = String(args[0]);
            if (
              !armed ||
              boundary !== "before Session read" ||
              !query.includes(
                'from "kabiro"."change_agent_turn_intent" inner join "kabiro"."agent_turn"',
              ) ||
              !query.includes('"kabiro"."agent_turn"."input"')
            )
              return result;
            // Interleave at the real Drizzle driver boundary after the history
            // read finishes, before the getter opens its Session snapshot.
            return new Proxy(result, {
              get(target, property, receiver) {
                if (property !== "values") return Reflect.get(target, property, receiver);
                return async () => {
                  const rows = await target.values();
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
        const diagnostic =
          "This turn changed no files, so there is nothing new to submit." +
          (previousSubmission ? " The earlier submission is unchanged." : "");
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
        if (earlierTurnID)
          expect((await controller.get(owned.changeID, earlierTurnID, false)).turn?.summary).toBe(
            earlierSummary ?? null,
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

  test(`a native read-only turn reports no submission with ${previousSubmission ? "an earlier submission" : "no earlier submission"}`, async () => {
    const owned = await ownedBuild();
    const controller = owned.controller();
    const prepareEntered = Promise.withResolvers<void>();
    const prepareResult = Promise.withResolvers<void>();
    const actions: string[] = [];
    let earlierTurnID: string | undefined;
    let earlierSummary: string | null | undefined;
    try {
      if (previousSubmission) {
        const earlier = await controller.prompt(
          owned.changeID,
          "Implement the approved change",
          owned.userID,
          crypto.randomUUID(),
        );
        earlierTurnID = earlier.turn?.id;
        await owned.requested;
        owned.finish("Implemented the approved change and ran its checks.");
        owned.release();
        const submitted = await eventually(
          () => controller.get(owned.changeID),
          (view) => view.state === "committed",
          "Earlier submission did not settle",
        );
        earlierSummary = submitted.turn?.summary;
        await owned.nextInput();
      }
      const retained = await owned.database.client`
        SELECT row_to_json(operation) AS operation FROM kabiro.change_commit_operation operation
        WHERE operation.change_id=${owned.changeID} ORDER BY operation.sequence`;
      const retainedTurns = await owned.database.client`
        SELECT row_to_json(turn) AS turn FROM kabiro.agent_turn turn
        WHERE turn.change_id=${owned.changeID} ORDER BY turn.id`;
      expect(retained).toHaveLength(previousSubmission ? 1 : 0);
      const parentOperation = owned.hub.parentOperation.bind(owned.hub);
      owned.hub.parentOperation = async (attempt, operation, beforeSend) => {
        if (operation.action !== "git-prepare-commit")
          return parentOperation(attempt, operation, beforeSend);
        let sent = !beforeSend;
        await beforeSend?.(() => {
          sent = true;
        });
        if (!sent) throw new Error("Owned commit frame was not admitted");
        expect(attempt).toBe(owned.attemptID);
        actions.push(operation.action);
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
      const writer = await owned.database.client`
        SELECT row_to_json(writer) AS writer FROM kabiro.change_writer writer
        WHERE writer.change_id=${owned.changeID}`;
      prepareResult.resolve();
      const view = await eventually(
        () => controller.get(owned.changeID),
        (current) => !current.commitOperation,
        "Read-only turn did not settle its empty commit result",
      );
      await controller.shutdown();
      const diagnostic =
        "This turn changed no files, so there is nothing new to submit." +
        (previousSubmission ? " The earlier submission is unchanged." : "");
      expect(view.state).toBe("waiting");
      const stored = await owned.turn(commandID);
      expect({
        lastError: view.lastError,
        summary: view.turn?.summary,
      }).toEqual({ lastError: diagnostic, summary: diagnostic });
      expect(stored).toEqual(terminal);
      expect(stored?.summary).toBe(prematureSummary ?? null);
      expect((await controller.get(owned.changeID, undefined, false)).turn?.summary).toBe(
        diagnostic,
      );
      if (earlierTurnID)
        expect((await controller.get(owned.changeID, earlierTurnID)).turn?.summary).toBe(
          earlierSummary ?? null,
        );
      expect(view.turn).toMatchObject({
        id: accepted.turn?.id,
        state: "completed",
        summary: diagnostic,
      });
      expect(prematureSummary).not.toContain("Changed source is submitted");
      expect(prematureSummary).not.toContain("ready for Verification");
      const [operation] = await owned.database.client`
        SELECT state,commit_sha AS sha,last_error AS error FROM kabiro.change_commit_operation
        WHERE id=${accepted.turn?.id ?? ""}`;
      expect(operation).toEqual({ state: "failed", sha: null, error: diagnostic });
      expect(
        await owned.database.client`
          SELECT row_to_json(operation) AS operation FROM kabiro.change_commit_operation operation
          WHERE operation.change_id=${owned.changeID} AND operation.id<>${accepted.turn?.id ?? ""}
          ORDER BY operation.sequence`,
      ).toEqual(retained);
      expect(
        await owned.database.client`
          SELECT row_to_json(turn) AS turn FROM kabiro.agent_turn turn
          WHERE turn.change_id=${owned.changeID} AND turn.id<>${accepted.turn?.id ?? ""}
          ORDER BY turn.id`,
      ).toEqual(retainedTurns);
      expect(
        await owned.database.client`
          SELECT row_to_json(writer) AS writer FROM kabiro.change_writer writer
          WHERE writer.change_id=${owned.changeID}`,
      ).toEqual(writer);
      expect(
        await owned.database.client`
          SELECT id FROM kabiro.verification WHERE change_id=${owned.changeID}`,
      ).toHaveLength(0);
      expect(
        await owned.database.client`
          SELECT id FROM kabiro.candidate_review WHERE change_id=${owned.changeID}`,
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
