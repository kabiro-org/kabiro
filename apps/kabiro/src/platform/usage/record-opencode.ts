import { and, asc, desc, eq, gt, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase } from "#db/client";
import { agentTurn, modelSettings, usageOperation } from "#db/schema";
import type { ModelProvider } from "#domain/models";
import { unknownCounters } from "#domain/usage";
import type { createOpenCodeClient } from "../../agents/agent/api";
import { createContractRates } from "./contract-rates";
import { createUsageJournal, drainOpenCodeUsage, listOpenCodeSessionTree } from "./journal";

type Database = ReturnType<typeof createDatabase>;
type Client = ReturnType<typeof createOpenCodeClient>;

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

  async function captureBaselines(client: Client, root: string) {
    const baselines: Array<{ sessionID: string; sequence: number }> = [];
    for (const sessionID of await listOpenCodeSessionTree(client, root)) {
      const sequence = await drainOpenCodeUsage({
        sessionID,
        after: 0,
        log: sessionLog(client, sessionID),
        record: async () => {},
        advance: async () => {},
      });
      baselines.push({ sessionID, sequence });
    }
    return baselines;
  }

  async function drain(
    turnID: string,
    client: Client,
    root: string,
    sessionIDs?: readonly string[],
  ) {
    const operationID = `turn:${turnID}`;
    if (!(await operationExists(operationID))) return;
    const current = alias(usageOperation, "current");
    const currentTurn = alias(agentTurn, "current_turn");
    const [next] = await database.db
      .select({
        createdAt: usageOperation.createdAt,
        replayCursors: usageOperation.replayCursors,
      })
      .from(usageOperation)
      .innerJoin(agentTurn, sql`${usageOperation.id}='turn:'||${agentTurn.id}`)
      .innerJoin(current, eq(current.id, operationID))
      .innerJoin(currentTurn, sql`${currentTurn.id}::text=substring(${current.id} from 6)`)
      .where(
        and(
          isNotNull(agentTurn.codingPromptId),
          isNotNull(currentTurn.codingPromptId),
          eq(agentTurn.changeId, currentTurn.changeId),
          gt(usageOperation.createdAt, current.createdAt),
        ),
      )
      .orderBy(asc(usageOperation.createdAt))
      .limit(1);
    for (const sessionID of sessionIDs ?? (await listOpenCodeSessionTree(client, root))) {
      const boundary = next?.replayCursors?.[sessionID];
      const ceiling = boundary ? Number(boundary.startSequence) : null;
      await drainOpenCodeUsage({
        sessionID,
        after: await journal.cursor(operationID, sessionID),
        log: sessionLog(client, sessionID),
        record: (entry, sequence) => {
          if (
            (ceiling !== null && sequence > ceiling) ||
            (next && !boundary && Date.parse(entry.occurredAt) >= next.createdAt.getTime())
          )
            return Promise.resolve();
          return journal.record(operationID, entry, { sessionID, sequence });
        },
        advance: (sequence) =>
          journal.advance(
            operationID,
            sessionID,
            ceiling === null ? sequence : Math.min(sequence, ceiling),
          ),
      });
    }
  }

  return {
    drain,
    async prepare(turnID: string, client: Client, root: string) {
      const operationID = `turn:${turnID}`;
      if (await operationExists(operationID)) return;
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
      const provider = turn.provider ?? "openai";
      // Finish the previous owner before freezing the next turn's baseline, including late titles.
      const current = alias(agentTurn, "current");
      const [previous] = await database.db
        .select({ turnID: agentTurn.id })
        .from(agentTurn)
        .innerJoin(usageOperation, sql`${usageOperation.id}='turn:'||${agentTurn.id}`)
        .innerJoin(current, eq(current.id, turnID))
        .where(
          and(
            isNotNull(agentTurn.codingPromptId),
            isNotNull(current.codingPromptId),
            eq(agentTurn.changeId, current.changeId),
            eq(agentTurn.codingSessionId, root),
            ne(agentTurn.id, turnID),
          ),
        )
        .orderBy(desc(usageOperation.createdAt))
        .limit(1);
      if (previous) await drain(previous.turnID, client, root);
      // Capture prior Session watermarks before this turn can dispatch paid inference.
      await journal.begin(
        {
          id: operationID,
          projectID: turn.projectID,
          userID: turn.createdBy,
          purpose: "coding",
          engine: "opencode",
          provider,
          model: turn.model,
          rate: await createContractRates(database).get(provider, turn.model),
        },
        await captureBaselines(client, root),
      );
    },
    async settle(
      turnID: string,
      outcome: "completed" | "failed" | "interrupted" | "unknown",
      locallyDenied = false,
    ) {
      const operationID = `turn:${turnID}`;
      const [operation] = await database.db
        .select({ createdAt: usageOperation.createdAt })
        .from(usageOperation)
        .where(and(eq(usageOperation.id, operationID), isNull(usageOperation.settledAt)));
      if (!operation) return;
      if (outcome !== "completed" && !locallyDenied)
        await journal.record(operationID, {
          eventID: "unobserved",
          source: "unobserved",
          outcome,
          counters: unknownCounters(),
          occurredAt: operation.createdAt.toISOString(),
        });
      await journal.settle(operationID, outcome);
    },
    async preparePersonal(input: {
      operationID: string;
      projectID: string;
      userID: string;
      modelID: string;
      modelConnection?: { connectionID: string; version: number } | undefined;
      client: Client;
      root: string;
    }) {
      if (await operationExists(input.operationID)) return;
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
      await journal.begin(
        {
          id: input.operationID,
          projectID: input.projectID,
          userID: input.userID,
          purpose: "coding",
          engine: "opencode",
          provider,
          model: input.modelID,
          rate: await createContractRates(database).get(provider, input.modelID),
        },
        await captureBaselines(input.client, input.root),
      );
    },
    async settlePersonal(
      operationID: string,
      client: Client,
      root: string,
      outcome: "completed" | "failed" | "interrupted" | "unknown",
    ) {
      const [admitted] = await database.db
        .select({ id: usageOperation.id, settledAt: usageOperation.settledAt })
        .from(usageOperation)
        .where(eq(usageOperation.id, operationID));
      if (!admitted || admitted.settledAt !== null) return;
      try {
        for (const sessionID of await listOpenCodeSessionTree(client, root)) {
          await drainOpenCodeUsage({
            sessionID,
            after: await journal.cursor(operationID, sessionID),
            log: sessionLog(client, sessionID),
            record: (entry, sequence) =>
              journal.record(operationID, entry, { sessionID, sequence }),
            advance: (sequence) => journal.advance(operationID, sessionID, sequence),
          });
        }
      } catch {
        // Best-effort log drain before settlement; settlement marks unknown if unobserved.
      }
      await journal.settle(operationID, outcome);
    },
    async drainAttempt(attemptID: string, client: Client) {
      for (const op of await attemptOperations(attemptID))
        await drain(op.turnID, client, op.sessionID);
    },
    async markUnavailable(attemptID: string) {
      for (const op of await attemptOperations(attemptID)) {
        await journal.record(op.id, {
          eventID: "storage-unavailable",
          source: "unobserved",
          outcome: "unknown",
          counters: unknownCounters(),
          occurredAt: op.createdAt.toISOString(),
        });
        await journal.settle(op.id, "unknown");
      }
    },
  };
}
