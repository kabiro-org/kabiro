import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { agentTurn, modelSettings, usageOperation } from "#db/schema";
import type { ModelProvider } from "#domain/models";
import type { createOpenCodeClient } from "../../agents/agent/api";
import { runBounded } from "../../shared/run-bounded";
import { createUsageJournal, drainOpenCodeUsage, listOpenCodeSessionTree } from "./journal";

type Database = ReturnType<typeof createDatabase>;
type Client = ReturnType<typeof createOpenCodeClient>;

const USAGE_SESSION_CONCURRENCY = 4;

const sessionLog = (client: Client, sessionID: string) => (after: number) =>
  client.session.log({ sessionID, after, follow: false }, { signal: AbortSignal.timeout(5000) });

export function createRecordedOpenCodeUsage(database: Database) {
  const journal = createUsageJournal(database);

  const attemptOperations = (attemptID: string) =>
    database.db
      .select({
        id: usageOperation.id,
        createdAt: usageOperation.createdAt,
        turnID: agentTurn.id,
        sessionID: sql<string>`${agentTurn.codingSessionId}`,
      })
      .from(agentTurn)
      .innerJoin(usageOperation, sql`${usageOperation.id}='turn:'||${agentTurn.id}`)
      .where(
        and(isNotNull(agentTurn.codingPromptId), eq(agentTurn.codingRuntimeAttemptId, attemptID)),
      )
      .orderBy(asc(usageOperation.createdAt));

  const operationExists = async (operationID: string) =>
    (
      await database.db
        .select({ id: usageOperation.id })
        .from(usageOperation)
        .where(eq(usageOperation.id, operationID))
    ).length > 0;

  async function drainSessions(
    operationID: string,
    client: Client,
    root: string,
    sessionIDs?: readonly string[],
  ) {
    if (!(await operationExists(operationID))) return;
    const sessions = sessionIDs ?? (await listOpenCodeSessionTree(client, root));
    await runBounded(sessions, USAGE_SESSION_CONCURRENCY, async (sessionID) => {
      const after = await journal.cursor(operationID, sessionID);
      await drainOpenCodeUsage({
        sessionID,
        after,
        log: sessionLog(client, sessionID),
        record: (entry, sequence) => journal.record(operationID, entry, { sessionID, sequence }),
        advance: (sequence) => journal.advance(operationID, sessionID, sequence),
      });
    });
  }

  async function drain(
    turnID: string,
    client: Client,
    root: string,
    sessionIDs?: readonly string[],
  ) {
    await drainSessions(`turn:${turnID}`, client, root, sessionIDs);
  }

  return {
    drain,
    async prepare(turnID: string, _client: Client, _root: string) {
      const operationID = `turn:${turnID}`;
      const [turn] = await database.db
        .select({
          projectID: agentTurn.projectId,
          createdBy: agentTurn.createdBy,
          provider: sql<ModelProvider | null>`${modelSettings.settings}->>'provider'`,
          model: sql<string>`${agentTurn.authority}->>'modelId'`,
        })
        .from(agentTurn)
        .leftJoin(
          modelSettings,
          and(
            eq(modelSettings.scopeType, "connection"),
            sql`${modelSettings.connectionId}=(${agentTurn.authority}->'modelConnection'->>'connectionID')::uuid
              AND ${modelSettings.connectionVersion}=(${agentTurn.authority}->'modelConnection'->>'version')::bigint`,
          ),
        )
        .where(eq(agentTurn.id, turnID));
      if (!turn) throw new Error("Usage needs an admitted Build turn");
      await journal.begin({
        id: operationID,
        projectID: turn.projectID,
        userID: turn.createdBy,
        purpose: "coding",
        engine: "opencode",
        provider: turn.provider ?? "openai",
        model: turn.model,
      });
    },
    async settle(
      turnID: string,
      outcome: "completed" | "failed" | "interrupted" | "unknown",
      locallyDenied = false,
    ) {
      await journal.settle(`turn:${turnID}`, outcome, outcome !== "completed" && !locallyDenied);
    },
    async preparePersonal(input: {
      operationID: string;
      projectID: string;
      userID: string | null;
      purpose?: "coding" | "learning" | undefined;
      modelID: string;
      modelConnection?: { connectionID: string; version: number } | undefined;
      client: Client;
      root: string;
    }) {
      const [connRow] = input.modelConnection
        ? await database.db
            .select({
              provider: sql<ModelProvider | null>`${modelSettings.settings}->>'provider'`,
            })
            .from(modelSettings)
            .where(
              and(
                eq(modelSettings.scopeType, "connection"),
                eq(modelSettings.connectionId, input.modelConnection.connectionID),
                eq(modelSettings.connectionVersion, input.modelConnection.version),
              ),
            )
        : [];
      const provider =
        connRow?.provider || process.env["KABIRO_MODEL_PROVIDER"]?.trim() || "openai";
      await journal.begin({
        id: input.operationID,
        projectID: input.projectID,
        userID: input.userID,
        purpose: input.purpose ?? "coding",
        engine: "opencode",
        provider,
        model: input.modelID,
      });
    },
    async settlePersonal(
      operationID: string,
      client: Client,
      root: string,
      outcome: "completed" | "failed" | "interrupted" | "unknown",
    ) {
      const [admitted] = await database.db
        .select({ id: usageOperation.id })
        .from(usageOperation)
        .where(and(eq(usageOperation.id, operationID), isNull(usageOperation.settledAt)));
      if (!admitted) return;
      let drainFailed = false;
      try {
        await drainSessions(operationID, client, root);
      } catch {
        drainFailed = true;
      }
      await journal.settle(operationID, outcome, drainFailed || outcome !== "completed");
    },
    async drainAttempt(attemptID: string, client: Client) {
      for (const op of await attemptOperations(attemptID))
        await drain(op.turnID, client, op.sessionID);
    },
    async markUnavailable(attemptID: string) {
      for (const op of await attemptOperations(attemptID)) {
        await journal.settle(op.id, "unknown", true);
      }
    },
  };
}
