import { isDeepStrictEqual } from "node:util";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction, withTryAdvisoryLock } from "#db/client";
import {
  agentTurn,
  change,
  conversationContext,
  operation,
  runtimeAttempt,
  substrateProvision,
  ticket,
  ticketConversation,
} from "#db/schema";
import { createPrivateObjects, type PrivateObjects } from "../../platform/storage/objects";
import { projectMessages } from "./message-projection";
import type { createOpenCodeClient } from "./opencode-adapter";
import { readNativeSessionArchive, saveNativeSessionArchive } from "./session-archive";

const SESSION_ARCHIVE_KIND = "coding.session_archive";
const sessionArchiveKey = (turnID: string) => `${SESSION_ARCHIVE_KIND}:${turnID}`;

type Database = ReturnType<typeof createDatabase>;
type ArchiveDb = Database["db"] | ReturnType<typeof drizzleTransaction>;
type Column = Parameters<typeof eq>[0];
type ArchiveState = "pending" | "failed" | "saved";
type Pending = {
  turnID: string;
  runtimeAttemptID: string;
  sessionID: string;
  promptID: string;
  source: Record<string, unknown>;
};
type CurrentTranscript = {
  changeID: string;
  turnID: string;
  runtimeAttemptID: string;
  sessionID: string;
};

const nowSql = sql<Date>`now()`;
const textOf = (value: Column | SQL) => sql<string>`${value}::text`;
const uuidParam = (value: string) => sql<string>`${value}::uuid`;
const jsonText = <T extends string | null = string>(column: Column, key: string) =>
  sql<T>`${column}->>${key}`;
const jsonCast = <T>(column: Column, key: string, pgType: "uuid" | "integer" | "timestamptz") =>
  sql<T>`(${column}->>${key})::${sql.raw(pgType)}`;
const notDistinct = (left: Column | SQL, right: Column | SQL | string | null) =>
  sql<boolean>`${left} IS NOT DISTINCT FROM ${right}`;
const archiveKeyOf = (turnId: Column) => sql<string>`'coding.session_archive:' || ${turnId}::text`;
const turnContextId = (input: Column) => jsonText<string | null>(input, "contextId");
const mergePayload = (patch: SQL) => sql`${operation.payload} || ${patch}`;

const payload = {
  attemptIdText: jsonText(operation.payload, "runtimeAttemptId"),
  attemptId: jsonCast<string>(operation.payload, "runtimeAttemptId", "uuid"),
  sessionId: jsonText(operation.payload, "sessionId"),
  promptId: jsonText(operation.payload, "promptId"),
  sourceRefs: sql<Record<string, unknown>>`${operation.payload}->'sourceRefs'`,
  manifestKey: jsonText(operation.payload, "manifestKey"),
  manifestSha256: jsonText(operation.payload, "manifestSha256"),
  throughMessageId: jsonText(operation.payload, "throughMessageId"),
  attempts: jsonCast<number>(operation.payload, "attempts", "integer"),
  retryAfter: jsonCast<Date>(operation.payload, "retryAfter", "timestamptz"),
};

const isArchiveOperation = () =>
  and(eq(operation.kind, SESSION_ARCHIVE_KIND), eq(operation.scopeType, "agent_turn"));

const asRecord = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const jsonScalarText = (value: unknown): string | null =>
  value === undefined || value === null
    ? null
    : typeof value === "string"
      ? value
      : JSON.stringify(value);

function extractTurnPromptText(input: unknown): string | null {
  const record = asRecord(input);
  if (!record || record["kind"] === "change-start") return null;
  return jsonScalarText(record["text"]);
}

export function createSessionArchives(
  database: Database,
  client: (attemptID: string) => ReturnType<typeof createOpenCodeClient>,
  objects: PrivateObjects = createPrivateObjects(),
) {
  let saving: Promise<void> | undefined;

  async function enqueue(db: ArchiveDb) {
    // Derive identity and approved Source references from authoritative storage,
    // not caller supplied values. This is read-only with respect to execution.
    const archive = alias(operation, "archive");
    const candidates = await db
      .select({
        turnID: agentTurn.id,
        projectID: agentTurn.projectId,
        runtimeAttemptID: runtimeAttempt.id,
        sessionID: agentTurn.codingSessionId,
        promptID: agentTurn.codingPromptId,
        workspaceID: runtimeAttempt.workspaceId,
        revision: runtimeAttempt.revision,
        actorUID: runtimeAttempt.actorUid,
        runtimeMeta: runtimeAttempt.meta,
        requirementApprovalID: change.requirementApprovalId,
        branchName: change.branchName,
        requirementRevisionID: ticket.approvedRequirementRevisionId,
        provisionIntent: substrateProvision.intent,
        dbNow: textOf(nowSql),
      })
      .from(agentTurn)
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, agentTurn.codingRuntimeAttemptId))
      .innerJoin(
        change,
        and(eq(change.id, agentTurn.changeId), eq(change.id, runtimeAttempt.changeId)),
      )
      .innerJoin(
        ticket,
        and(
          eq(ticket.id, change.ticketId),
          eq(ticket.requirementApprovalId, change.requirementApprovalId),
        ),
      )
      .leftJoin(
        substrateProvision,
        and(
          eq(substrateProvision.ownerId, runtimeAttempt.workspaceId),
          eq(substrateProvision.kind, "workspace"),
          eq(substrateProvision.generation, runtimeAttempt.generation),
        ),
      )
      .where(
        and(
          eq(agentTurn.state, "completed"),
          isNotNull(agentTurn.codingPromptId),
          isNotNull(runtimeAttempt.atespace),
          notExists(
            db
              .select({ id: archive.id })
              .from(archive)
              .where(eq(archive.idempotencyKey, archiveKeyOf(agentTurn.id))),
          ),
        ),
      )
      .orderBy(asc(agentTurn.createdAt), asc(agentTurn.id))
      .limit(16);
    if (candidates.length === 0) return;
    await db
      .insert(operation)
      .values(
        candidates.map((row) => {
          const envIntent = asRecord(row.runtimeMeta?.environmentIntent);
          const binding = asRecord(row.runtimeMeta?.bindingIntent);
          const config = asRecord(asRecord(row.provisionIntent)?.["configuration"]);
          return {
            id: crypto.randomUUID(),
            kind: SESSION_ARCHIVE_KIND,
            scopeType: "agent_turn",
            scopeId: row.turnID,
            idempotencyKey: sessionArchiveKey(row.turnID),
            state: "pending",
            payload: {
              turnId: row.turnID,
              runtimeAttemptId: row.runtimeAttemptID,
              sessionId: row.sessionID,
              promptId: row.promptID,
              sourceRefs: {
                projectID: row.projectID,
                workspaceID: row.workspaceID,
                revision: row.revision,
                requirementApprovalID: row.requirementApprovalID,
                branch: row.branchName,
                runtimeArtifacts: jsonScalarText(config?.["workloadImage"]),
                environment: jsonScalarText(envIntent?.["environment"]),
                environmentVersion: envIntent?.["version"] ?? null,
                requirementRevisionID: row.requirementRevisionID,
                nativeRuntime: {
                  engine: "substrate",
                  profile: binding?.["profile"] ?? null,
                  runtime: binding?.["runtime"] ?? null,
                  actorUID: row.actorUID,
                  templateUID: binding?.["templateUID"] ?? null,
                  templateSHA256: binding?.["templateSHA256"] ?? null,
                },
              },
              attempts: 0,
              manifestKey: null,
              manifestSha256: null,
              throughMessageId: null,
              producerVersion: null,
              summary: null,
              retryAfter: row.dbNow,
            },
          };
        }),
      )
      .onConflictDoNothing({ target: operation.idempotencyKey });
  }

  async function save() {
    await withTryAdvisoryLock(database, "kabiro-session-archive-save", async (connection) => {
      const db = drizzleTransaction(connection);
      await enqueue(db);
      const pending: Pending[] = await db
        .select({
          turnID: operation.scopeId,
          runtimeAttemptID: payload.attemptIdText,
          sessionID: payload.sessionId,
          promptID: payload.promptId,
          source: payload.sourceRefs,
        })
        .from(operation)
        .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, payload.attemptId))
        .where(
          and(
            isArchiveOperation(),
            ne(operation.state, "saved"),
            lte(payload.retryAfter, nowSql),
            eq(runtimeAttempt.state, "ready"),
          ),
        )
        .orderBy(asc(operation.createdAt), asc(operation.scopeId))
        .limit(4);
      const updateArchive = (
        key: string,
        values: Parameters<ReturnType<typeof db.update<typeof operation>>["set"]>[0],
      ) =>
        db
          .update(operation)
          .set({ ...values, updatedAt: nowSql })
          .where(and(eq(operation.idempotencyKey, key), ne(operation.state, "saved")));
      for (const checkpoint of pending) {
        const key = sessionArchiveKey(checkpoint.turnID);
        await updateArchive(key, {
          payload: mergePayload(
            sql`jsonb_build_object('attempts', COALESCE(${payload.attempts}, 0) + 1, 'retryAfter', now() + interval '1 minute')`,
          ),
        });
        try {
          const saved = await saveNativeSessionArchive(
            client(checkpoint.runtimeAttemptID),
            objects,
            checkpoint,
            checkpoint.source,
          );
          await updateArchive(key, {
            state: "saved",
            error: null,
            completedAt: nowSql,
            payload: mergePayload(
              sql`${JSON.stringify({
                manifestKey: saved.key,
                manifestSha256: saved.manifestSHA256,
                throughMessageId: saved.manifest.checkpoint.throughMessageID,
                producerVersion: saved.manifest.producer.version,
                summary: saved.summary,
              })}::jsonb`,
            ),
          });
        } catch {
          // Neither native errors nor object-store errors may leak transcript
          // bytes, credentials or signed URLs into product diagnostics.
          await updateArchive(key, {
            state: "failed",
            error:
              "Transcript archive save could not be confirmed; retry pending. Recovery uses the last successfully saved checkpoint.",
            payload: mergePayload(
              sql`jsonb_build_object('retryAfter', now() + interval '1 minute')`,
            ),
          });
          console.warn("[kabiro] native transcript archive save failed", {
            turnID: checkpoint.turnID,
          });
        }
      }
    });
  }

  async function findSavedCheckpoint(target: string | CurrentTranscript) {
    const query = database.db
      .select({
        turnID: operation.scopeId,
        runtimeAttemptID: payload.attemptIdText,
        sessionID: payload.sessionId,
        promptID: payload.promptId,
        source: payload.sourceRefs,
        // Saved archive/context invariants require these checkpoint fields.
        key: payload.manifestKey,
        sha256: payload.manifestSha256,
        throughMessageID: payload.throughMessageId,
        changeID: agentTurn.changeId,
        contextID: turnContextId(agentTurn.input),
      })
      .from(operation)
      .innerJoin(
        agentTurn,
        and(
          isArchiveOperation(),
          eq(textOf(agentTurn.id), operation.scopeId),
          eq(agentTurn.state, "completed"),
        ),
      );
    if (typeof target === "string") {
      const archived = conversationContext.archivedSession;
      const [row] = await query
        .innerJoin(
          conversationContext,
          and(
            eq(agentTurn.changeId, conversationContext.changeId),
            eq(agentTurn.id, jsonCast<string>(archived, "active_turn_id", "uuid")),
            notDistinct(
              turnContextId(agentTurn.input),
              sql`CASE WHEN ${conversationContext.original} THEN NULL ELSE ${textOf(conversationContext.id)} END`,
            ),
            eq(payload.sessionId, conversationContext.nativeSessionId),
            eq(payload.sessionId, jsonText(archived, "opencode_session_id")),
            eq(payload.attemptId, jsonCast<string>(archived, "runtime_attempt_id", "uuid")),
          ),
        )
        .where(
          and(
            isArchiveOperation(),
            eq(operation.state, "saved"),
            eq(conversationContext.id, target),
            eq(conversationContext.kind, "coding"),
            isNotNull(archived),
          ),
        );
      return row;
    }
    const newer = alias(agentTurn, "newer");
    const [row] = await query
      .innerJoin(change, eq(change.id, agentTurn.changeId))
      .innerJoin(
        ticketConversation,
        and(
          eq(ticketConversation.ticketId, change.ticketId),
          eq(ticketConversation.projectId, change.projectId),
        ),
      )
      .leftJoin(
        conversationContext,
        eq(conversationContext.id, ticketConversation.activeCodingContextId),
      )
      .where(
        and(
          eq(change.id, target.changeID),
          eq(agentTurn.projectId, change.projectId),
          eq(agentTurn.id, target.turnID),
          eq(change.sessionActiveTurnId, agentTurn.id),
          inArray(change.sessionState, ["waiting", "committed", "stopped", "failed"]),
          isNotNull(jsonText(change.meta, "sessionNativeSessionConfirmedAt")),
          isArchiveOperation(),
          eq(operation.idempotencyKey, sessionArchiveKey(target.turnID)),
          eq(operation.state, "saved"),
          eq(payload.attemptId, uuidParam(target.runtimeAttemptID)),
          eq(payload.attemptId, change.sessionRuntimeAttemptId),
          eq(payload.sessionId, target.sessionID),
          eq(payload.sessionId, change.opencodeSessionId),
          eq(
            payload.sessionId,
            sql`COALESCE(${jsonText(change.meta, "sessionImplementationSessionId")}, ${change.opencodeSessionId})`,
          ),
          notDistinct(
            turnContextId(agentTurn.input),
            textOf(ticketConversation.activeCodingContextId),
          ),
          or(
            isNull(ticketConversation.activeCodingContextId),
            and(
              eq(conversationContext.kind, "coding"),
              eq(conversationContext.changeId, change.id),
              eq(conversationContext.conversationId, ticketConversation.id),
              eq(conversationContext.nativeSessionId, payload.sessionId),
              isNull(conversationContext.archivedSession),
            ),
          ),
          notExists(
            database.db
              .select({ id: newer.id })
              .from(newer)
              .where(
                and(
                  eq(newer.changeId, change.id),
                  notDistinct(turnContextId(newer.input), turnContextId(agentTurn.input)),
                  or(
                    gt(newer.createdAt, agentTurn.createdAt),
                    and(eq(newer.createdAt, agentTurn.createdAt), gt(newer.id, agentTurn.id)),
                  ),
                ),
              ),
          ),
        ),
      );
    return row;
  }

  return {
    // The caller authorizes the Change or selects an exact archived context.
    // Current reads require the terminal Turn still selected by that context
    // and its original confirmed Session/runtime. No wake, native request or import.
    // A previous checkpoint cannot stand in for the captured terminal turn, and
    // separate implementation/review Sessions still require their own history.
    async retainedMessages(target: string | CurrentTranscript) {
      const saved = await findSavedCheckpoint(target);
      if (!saved?.changeID) return;
      const { manifest, native } = await readNativeSessionArchive(objects, saved.key, saved.sha256);
      if (
        !isDeepStrictEqual(manifest.checkpoint, {
          turnID: saved.turnID,
          runtimeAttemptID: saved.runtimeAttemptID,
          sessionID: saved.sessionID,
          promptID: saved.promptID,
          throughMessageID: saved.throughMessageID,
        }) ||
        !isDeepStrictEqual(manifest.source, saved.source)
      ) {
        throw new Error("Native transcript checkpoint differs from its retained context");
      }
      const inputs = await database.db
        .select({ promptID: agentTurn.codingPromptId, input: agentTurn.input })
        .from(agentTurn)
        .where(
          and(
            eq(agentTurn.changeId, saved.changeID),
            isNotNull(agentTurn.codingPromptId),
            eq(agentTurn.codingSessionId, saved.sessionID),
            notDistinct(turnContextId(agentTurn.input), saved.contextID),
          ),
        );
      // Object reads release database connections. A context/Turn change during
      // that read must not display the old checkpoint as current activity.
      if (typeof target !== "string" && !(await findSavedCheckpoint(target))) return;
      const promptInputs = new Map<string, string | null>();
      for (const row of inputs) {
        if (row.promptID) promptInputs.set(row.promptID, extractTurnPromptText(row.input));
      }
      return {
        messages: projectMessages({ data: native.messages.toReversed() }, promptInputs),
        messagesAvailable: true,
      };
    },
    // All failures, including unavailable PostgreSQL, remain independent of
    // authoritative turn settlement and external product mutation persistence.
    savePending() {
      saving ??= save()
        .catch(() => {
          console.warn("[kabiro] transcript archive reconciliation unavailable");
        })
        .finally(() => {
          saving = undefined;
        });
      return saving;
    },
    async status(changeID: string) {
      const latestArchiveWhere = (savedOnly = false) =>
        and(
          isArchiveOperation(),
          eq(agentTurn.changeId, changeID),
          ...(savedOnly ? [eq(operation.state, "saved")] : []),
        );
      const [[latest], [checkpoint]] = await Promise.all([
        database.db
          .select({
            turnID: operation.scopeId,
            state: operation.state,
            attempts: payload.attempts,
            lastError: operation.error,
          })
          .from(operation)
          .innerJoin(agentTurn, eq(textOf(agentTurn.id), operation.scopeId))
          .where(latestArchiveWhere())
          .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
          .limit(1),
        database.db
          .select({
            turnID: operation.scopeId,
            sessionID: payload.sessionId,
            runtimeAttemptID: payload.attemptIdText,
            savedAt: textOf(operation.completedAt),
            throughMessageID: payload.throughMessageId,
          })
          .from(operation)
          .innerJoin(agentTurn, eq(textOf(agentTurn.id), operation.scopeId))
          .where(latestArchiveWhere(true))
          .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
          .limit(1),
      ]);
      return {
        latest: latest ? { ...latest, state: latest.state as ArchiveState } : null,
        lastSaved: checkpoint ?? null,
        recovery:
          "Last successfully saved completed-turn transcript only; unsaved work, external files and execution state may be unavailable.",
      };
    },
  };
}
