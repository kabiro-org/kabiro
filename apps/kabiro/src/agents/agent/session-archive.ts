import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import type { SessionTransferData } from "@opencode/client";
import { and, asc, desc, eq, inArray, isNotNull, lte, ne, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import {
  agentTurn,
  change,
  runtimeAttempt,
  substrateProvision,
  ticket,
  ticketConversation,
} from "#db/schema";
import {
  createPrivateObjects,
  objectDigest,
  type PrivateObjects,
  readJsonBlob,
} from "../../platform/storage/objects";
import { projectMessages } from "./message-projection";
import { type createOpenCodeClient, readOpenCodeWorkspace } from "./opencode-adapter";

type Client = ReturnType<typeof createOpenCodeClient>;
type Database = ReturnType<typeof createDatabase>;
type ArchiveState = "pending" | "failed" | "saved";
type CurrentTranscript = {
  changeID: string;
  turnID: string;
  runtimeAttemptID: string;
  sessionID: string;
};
type ToolSummary = { name: string; completed: number; failed: number; elapsedMS: number };

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const MAXIMUM_BYTES = 125 * 1024 ** 2;
const ARCHIVE_KEY_PATTERN = /^session-archives\/v1\/[a-f0-9-]{36}\/[a-f0-9]{64}\.json\.gz$/;

const manifestSchema = z.strictObject({
  version: z.literal(1),
  producer: z.strictObject({ name: z.literal("opencode"), version: z.string() }),
  checkpoint: z.strictObject({
    turnID: z.uuid(),
    runtimeAttemptID: z.uuid(),
    sessionID: z.string(),
    promptID: z.string(),
    throughMessageID: z.string(),
  }),
  source: z.record(z.string(), z.unknown()),
  limitations: z.literal(
    "completed-messages-only; external bytes and execution state not checkpointed",
  ),
  bytes: z.number().int().positive().max(MAXIMUM_BYTES),
});

const envelopeSchema = z.strictObject({
  manifest: manifestSchema,
  native: z.looseObject({
    info: z.looseObject({ id: z.string() }),
    messages: z.array(z.looseObject({ id: z.string() })),
  }),
});

export type SessionArchiveCheckpoint = Omit<
  z.infer<typeof manifestSchema>["checkpoint"],
  "throughMessageID"
>;

export async function saveNativeSessionArchive(
  client: Client,
  objects: PrivateObjects,
  checkpoint: SessionArchiveCheckpoint,
  source: Record<string, unknown>,
) {
  const info = await client.server.info({ signal: AbortSignal.timeout(5_000) }).catch(() => null);
  const native = await client.session.export(
    { sessionID: checkpoint.sessionID, sanitize: false },
    { signal: AbortSignal.timeout(30_000) },
  );
  if (native.info.id !== checkpoint.sessionID) {
    throw new Error("Session export returned another Session");
  }
  const start = native.messages.findIndex((m) => m.id === checkpoint.promptID);
  if (start < 0 || native.messages[start]?.type !== "user") {
    throw new Error("Completed checkpoint input is missing from native export");
  }
  let end = native.messages.findIndex((m, i) => i > start && m.type === "user");
  if (end < 0) end = native.messages.length;
  const messages = native.messages.slice(0, end);
  const completed = messages
    .slice(start + 1)
    .some((m) => m.type === "assistant" && m.time.completed !== undefined && m.finish === "stop");
  if (!completed) throw new Error("Native export has no completed turn for this checkpoint");
  const through = messages.at(-1);
  if (!through) throw new Error("Native checkpoint is empty");

  const data: SessionTransferData = { info: native.info, messages };
  const rawBytes = Buffer.byteLength(JSON.stringify(data));
  if (rawBytes > MAXIMUM_BYTES) {
    throw new Error("Native session archive exceeds its storage bound");
  }
  const manifest = manifestSchema.parse({
    version: 1,
    producer: { name: "opencode", version: info?.version ?? "unknown" },
    checkpoint: {
      turnID: checkpoint.turnID,
      runtimeAttemptID: checkpoint.runtimeAttemptID,
      sessionID: checkpoint.sessionID,
      promptID: checkpoint.promptID,
      throughMessageID: through.id,
    },
    source,
    limitations: "completed-messages-only; external bytes and execution state not checkpointed",
    bytes: rawBytes,
  });
  const envelope = Buffer.from(JSON.stringify({ manifest, native: data }), "utf8");
  if (envelope.byteLength > MAXIMUM_BYTES) {
    throw new Error("Native session archive exceeds its storage bound");
  }
  const compressed = new Uint8Array(await gzipAsync(envelope));
  const sha256 = objectDigest(compressed);
  const key = `session-archives/v1/${checkpoint.turnID}/${sha256}.json.gz`;
  await objects.put(key, compressed, "application/gzip");
  return {
    key,
    manifestSHA256: sha256,
    manifest,
    summary: summarizeNativeSession(messages.slice(start)),
  };
}

export async function readNativeSessionArchive(
  objects: PrivateObjects,
  key: string,
  sha256: string,
) {
  if (!ARCHIVE_KEY_PATTERN.test(key)) {
    throw new Error("Session archive pointer is outside private archive storage");
  }
  const compressed = await objects.read(key);
  if (objectDigest(compressed) !== sha256) {
    throw new Error("Session archive checksum differs");
  }
  let parsed: unknown;
  try {
    const decompressed = await gunzipAsync(compressed, { maxOutputLength: MAXIMUM_BYTES });
    parsed = JSON.parse(decompressed.toString("utf8"));
  } catch {
    throw new Error("Session archive payload is invalid");
  }
  const { manifest, native } = envelopeSchema.parse(parsed);
  const transfer = native as SessionTransferData;
  if (
    transfer.info.id !== manifest.checkpoint.sessionID ||
    transfer.messages.at(-1)?.id !== manifest.checkpoint.throughMessageID
  ) {
    throw new Error("Session archive identity differs");
  }
  return { manifest, native: transfer };
}

export async function importNativeSessionArchive(client: Client, native: SessionTransferData) {
  const {
    permissions: _p,
    metadata: _m,
    revert: _r,
    parentID: _pid,
    fork: _f,
    ...info
  } = native.info;
  const { location } = await readOpenCodeWorkspace(client);
  return client.session.import(
    { info: { ...info, location }, messages: native.messages, location },
    { signal: AbortSignal.timeout(30_000) },
  );
}

function recordToolPart(
  tools: Map<string, ToolSummary>,
  part: Extract<SessionTransferData["messages"][number], { type: "assistant" }>["content"][number],
) {
  if (part.type !== "tool") return;
  const name = part.name.slice(0, 200);
  const key = tools.has(name) || tools.size < 32 ? name : "other";
  const entry = tools.get(key) ?? { name: key, completed: 0, failed: 0, elapsedMS: 0 };
  if (part.state.status === "completed") entry.completed++;
  if (part.state.status === "error") entry.failed++;
  if (part.time.completed !== undefined) {
    entry.elapsedMS += Math.max(0, part.time.completed - part.time.created);
  }
  tools.set(key, entry);
}

function summarizeNativeSession(messages: SessionTransferData["messages"]) {
  const tools = new Map<string, ToolSummary>();
  let retries = 0;
  let cost = 0;
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  for (const message of messages) {
    if (message.type !== "assistant") continue;
    cost += message.cost ?? 0;
    retries += message.retry?.attempt ?? 0;
    if (message.tokens) {
      tokens.input += message.tokens.input;
      tokens.output += message.tokens.output;
      tokens.reasoning += message.tokens.reasoning;
      tokens.cacheRead += message.tokens.cache.read;
      tokens.cacheWrite += message.tokens.cache.write;
    }
    for (const part of message.content) recordToolPart(tools, part);
  }
  return { messages: messages.length, tools: [...tools.values()], retries, cost, tokens };
}

const archiveRoot = sql`${agentTurn.meta}->'sessionArchive'`;
const archiveField = <T extends string = string>(key: string) => sql<T>`${archiveRoot}->>${key}`;
const archiveNullable = (key: string) => sql<string | null>`${archiveRoot}->>${key}`;
const hasArchive = sql<boolean>`${agentTurn.meta} ? 'sessionArchive'`;
const asRecord = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const scalarText = (v: unknown): string | null =>
  v === undefined || v === null ? null : typeof v === "string" ? v : JSON.stringify(v);

export function createSessionArchives(
  database: Database,
  client: (attemptID: string) => Client,
  objects: PrivateObjects = createPrivateObjects(),
) {
  let saving: Promise<void> | undefined;

  async function enqueue() {
    const db = database.db;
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
        dbNow: sql<string>`now()::text`,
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
          sql<boolean>`NOT (${hasArchive})`,
        ),
      )
      .orderBy(asc(agentTurn.createdAt), asc(agentTurn.id))
      .limit(16);

    for (const row of candidates) {
      const envIntent = asRecord(row.runtimeMeta?.environmentIntent);
      const binding = asRecord(row.runtimeMeta?.bindingIntent);
      const config = asRecord(asRecord(row.provisionIntent)?.["configuration"]);
      const record = {
        state: "pending",
        turnID: row.turnID,
        runtimeAttemptID: row.runtimeAttemptID,
        sessionID: row.sessionID,
        promptID: row.promptID,
        sourceRefs: {
          projectID: row.projectID,
          workspaceID: row.workspaceID,
          revision: row.revision,
          requirementApprovalID: row.requirementApprovalID,
          branch: row.branchName,
          runtimeArtifacts: scalarText(config?.["workloadImage"]),
          environment: scalarText(envIntent?.["environment"]),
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
        retryAfter: row.dbNow,
      };
      await db
        .update(agentTurn)
        .set({
          meta: sql`${agentTurn.meta} || jsonb_build_object('sessionArchive', ${JSON.stringify(record)}::jsonb)`,
        })
        .where(and(eq(agentTurn.id, row.turnID), sql<boolean>`NOT (${hasArchive})`));
    }
  }

  async function save() {
    const db = database.db;
    await enqueue();
    const pending = await db
      .select({
        turnID: agentTurn.id,
        runtimeAttemptID: archiveField("runtimeAttemptID"),
        sessionID: archiveField("sessionID"),
        promptID: archiveField("promptID"),
        source: sql<Record<string, unknown>>`${archiveRoot}->'sourceRefs'`,
      })
      .from(agentTurn)
      .innerJoin(
        runtimeAttempt,
        eq(runtimeAttempt.id, sql<string>`(${archiveRoot}->>'runtimeAttemptID')::uuid`),
      )
      .where(
        and(
          hasArchive,
          ne(archiveField<ArchiveState>("state"), "saved"),
          lte(sql<Date>`(${archiveRoot}->>'retryAfter')::timestamptz`, sql<Date>`now()`),
          eq(runtimeAttempt.state, "ready"),
        ),
      )
      .orderBy(asc(agentTurn.createdAt), asc(agentTurn.id))
      .limit(4);

    const patchArchive = (turnID: string, patch: SQL) =>
      db
        .update(agentTurn)
        .set({
          meta: sql`${agentTurn.meta} || jsonb_build_object('sessionArchive', COALESCE(${archiveRoot}, '{}'::jsonb) || ${patch})`,
        })
        .where(
          and(
            eq(agentTurn.id, turnID),
            hasArchive,
            ne(archiveField<ArchiveState>("state"), "saved"),
          ),
        );

    for (const checkpoint of pending) {
      await patchArchive(
        checkpoint.turnID,
        sql`jsonb_build_object('attempts', COALESCE((${archiveRoot}->>'attempts')::int, 0) + 1, 'retryAfter', now() + interval '1 minute')`,
      );
      try {
        const saved = await saveNativeSessionArchive(
          client(checkpoint.runtimeAttemptID),
          objects,
          checkpoint,
          checkpoint.source,
        );
        await patchArchive(
          checkpoint.turnID,
          sql`${JSON.stringify({
            state: "saved",
            error: null,
            storageKey: saved.key,
            digest: saved.manifestSHA256,
            sizeBytes: saved.manifest.bytes,
            throughMessageID: saved.manifest.checkpoint.throughMessageID,
            producerVersion: saved.manifest.producer.version,
            summary: saved.summary,
          })}::jsonb || jsonb_build_object('savedAt', now()::text)`,
        );
      } catch {
        await patchArchive(
          checkpoint.turnID,
          sql`jsonb_build_object('state', 'failed', 'error', ${"Transcript archive save could not be confirmed; retry pending. Recovery uses the last successfully saved checkpoint."}::text, 'retryAfter', now() + interval '1 minute')`,
        );
        console.warn("[kabiro] native transcript archive save failed", {
          turnID: checkpoint.turnID,
        });
      }
    }
  }

  async function findSavedCheckpoint(target: string | CurrentTranscript) {
    const attemptUUID = sql<string>`(${archiveRoot}->>'runtimeAttemptID')::uuid`;
    const sessionID = archiveField("sessionID");

    if (typeof target === "string") {
      const [conv] = await database.db
        .select({ contexts: ticketConversation.contexts })
        .from(ticketConversation)
        .where(
          sql<boolean>`${ticketConversation.contexts} @> ${JSON.stringify([{ id: target }])}::jsonb`,
        )
        .limit(1);
      const context = conv?.contexts.find(
        (item) =>
          item.id === target && item.kind === "coding" && item.archivedSession !== undefined,
      );
      if (!context?.changeId || !context.nativeSessionId) return undefined;
      const archived = asRecord(await readJsonBlob(context.archivedSession));
      const activeTurnID =
        typeof archived?.["active_turn_id"] === "string" ? archived["active_turn_id"] : null;
      const archivedAttemptID =
        typeof archived?.["runtime_attempt_id"] === "string"
          ? archived["runtime_attempt_id"]
          : null;
      if (!activeTurnID || !archivedAttemptID) return undefined;
      const [row] = await database.db
        .select({
          turnID: agentTurn.id,
          sessionID,
          key: archiveField("storageKey"),
          sha256: archiveField("digest"),
          changeID: agentTurn.changeId,
          contextID: sql<string | null>`${agentTurn.input}->>'contextId'`,
        })
        .from(agentTurn)
        .where(
          and(
            eq(agentTurn.id, activeTurnID),
            eq(agentTurn.changeId, context.changeId),
            eq(agentTurn.state, "completed"),
            hasArchive,
            eq(archiveField<ArchiveState>("state"), "saved"),
            eq(sessionID, context.nativeSessionId),
            eq(attemptUUID, sql<string>`${archivedAttemptID}::uuid`),
          ),
        );
      return row;
    }

    const [row] = await database.db
      .select({
        turnID: agentTurn.id,
        sessionID,
        key: archiveField("storageKey"),
        sha256: archiveField("digest"),
        changeID: agentTurn.changeId,
        contextID: sql<string | null>`${agentTurn.input}->>'contextId'`,
        activeCodingContextId: ticketConversation.activeCodingContextId,
        contexts: ticketConversation.contexts,
      })
      .from(agentTurn)
      .innerJoin(change, eq(change.id, agentTurn.changeId))
      .innerJoin(ticketConversation, eq(ticketConversation.ticketId, change.ticketId))
      .where(
        and(
          eq(agentTurn.state, "completed"),
          eq(change.id, target.changeID),
          eq(agentTurn.id, target.turnID),
          eq(change.sessionActiveTurnId, agentTurn.id),
          inArray(change.sessionState, ["waiting", "committed", "stopped", "failed"]),
          isNotNull(sql<string | null>`${change.meta}->>'sessionNativeSessionConfirmedAt'`),
          hasArchive,
          eq(archiveField<ArchiveState>("state"), "saved"),
          eq(attemptUUID, sql<string>`${target.runtimeAttemptID}::uuid`),
          eq(attemptUUID, change.sessionRuntimeAttemptId),
          eq(sessionID, target.sessionID),
          eq(sessionID, change.opencodeSessionId),
          sql<boolean>`(${agentTurn.input}->>'contextId') IS NOT DISTINCT FROM ${ticketConversation.activeCodingContextId}::text`,
        ),
      );
    if (!row) return undefined;
    if (row.activeCodingContextId !== null) {
      const active = row.contexts.find((item) => item.id === row.activeCodingContextId);
      if (
        active?.kind !== "coding" ||
        active.nativeSessionId !== row.sessionID ||
        active.archivedSession !== undefined
      ) {
        return undefined;
      }
    }
    return {
      turnID: row.turnID,
      sessionID: row.sessionID,
      key: row.key,
      sha256: row.sha256,
      changeID: row.changeID,
      contextID: row.contextID,
    };
  }

  return {
    async retainedMessages(target: string | CurrentTranscript) {
      const saved = await findSavedCheckpoint(target);
      if (!saved?.changeID) return;
      const { manifest, native } = await readNativeSessionArchive(objects, saved.key, saved.sha256);
      if (
        manifest.checkpoint.turnID !== saved.turnID ||
        manifest.checkpoint.sessionID !== saved.sessionID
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
            sql<boolean>`(${agentTurn.input}->>'contextId') IS NOT DISTINCT FROM ${saved.contextID}`,
          ),
        );
      const promptInputs = new Map<string, string | null>();
      for (const row of inputs) {
        if (!row.promptID) continue;
        const rec = asRecord(row.input);
        promptInputs.set(
          row.promptID,
          !rec || rec["kind"] === "change-start" ? null : scalarText(rec["text"]),
        );
      }
      return {
        messages: projectMessages({ data: native.messages.toReversed() }, promptInputs),
        messagesAvailable: true,
      };
    },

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
      const baseWhere = and(eq(agentTurn.changeId, changeID), hasArchive);
      const [[latest], [checkpoint]] = await Promise.all([
        database.db
          .select({
            turnID: agentTurn.id,
            state: archiveField<ArchiveState>("state"),
            attempts: sql<number>`(${archiveRoot}->>'attempts')::int`,
            lastError: archiveNullable("error"),
          })
          .from(agentTurn)
          .where(baseWhere)
          .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
          .limit(1),
        database.db
          .select({
            turnID: agentTurn.id,
            sessionID: archiveField("sessionID"),
            runtimeAttemptID: archiveField("runtimeAttemptID"),
            savedAt: archiveField("savedAt"),
            throughMessageID: archiveField("throughMessageID"),
          })
          .from(agentTurn)
          .where(and(baseWhere, eq(archiveField<ArchiveState>("state"), "saved")))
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
