import { createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, count, desc, eq, inArray, sql as query } from "drizzle-orm";
import type { z } from "zod";
import {
  type createDatabase,
  type DatabaseTransaction,
  drizzleTransaction,
  isUniqueViolation,
} from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { monitoringHook, monitoringIncident, project, projectAgentRun } from "#db/schema";
import {
  defaultInputInstructions,
  type MonitoringView,
  monitoringChange,
  monitoringSave,
} from "#domain/monitoring";
import { slugifyAgentName } from "#domain/project-agents";
import { projectAuthorityIn } from "../../platform/access/authority";
import { type BlobRef, storeJsonBlob, storeTextBlob } from "../../platform/storage/objects";
import { CommandError, parseBoundedCommand } from "../../shared/command-error";
import {
  ACTIVE_INCIDENT_STATES,
  inputAssignmentsIn,
  manageMonitoringIn,
  monitoringAuthorityIn,
  retainedInputAssignments,
} from "./authority";
import {
  mergeObservedOtelTopology,
  type OtelAgentTrace,
  type OtelServiceTopologyDelta,
  parseOtlpTraces,
} from "./otel";
import { type MonitoringSignal, monitoringDigest } from "./payload";
import { createMonitoringRateLimiter, type MonitoringRateLimiter } from "./rate-limit";

type MonitoringDatabase = ReturnType<typeof createDatabase>;
type DrizzleTx = ReturnType<typeof drizzleTransaction>;

export type MonitoringControllerOptions = { rateLimiter?: MonitoringRateLimiter };
export type AuthenticatedHookPreview = {
  readonly projectId: string;
  readonly captureOtelPayloads: boolean;
};

const ZERO_DIGEST = "0".repeat(64);
const matchesDigest = (expectedHex: string, presented: string) =>
  timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(monitoringDigest(presented), "hex"));

const monitoringScopes = (
  projectId: string,
  scopes: readonly ("inbox" | "agents" | "system" | "inputs")[],
) => scopes.map((scope) => ({ projectId, scope }));

async function loadAuthenticatedHookIn(db: DrizzleTx, id: string, presented: string) {
  const [hook] = await db
    .select({
      projectId: monitoringHook.projectId,
      policyId: monitoringHook.policyId,
      version: monitoringHook.version,
      digest: monitoringHook.secretDigest,
      enabled: monitoringHook.enabled,
      delegatedBy: monitoringHook.delegatedBy,
      instructions: monitoringHook.instructions,
      captureOtelPayloads: monitoringHook.captureOtelPayloads,
      sourceAssignments: monitoringHook.sourceAssignments,
    })
    .from(monitoringHook)
    .where(eq(monitoringHook.id, id));
  if (!hook?.enabled || !matchesDigest(hook.digest, presented)) {
    throw new CommandError("not-found", "Webhook not found");
  }
  return hook;
}

async function prepareNewSignalContexts(
  database: MonitoringDatabase,
  hookId: string,
  signals: readonly MonitoringSignal[],
): Promise<Map<string, string>> {
  const unique = new Map<string, MonitoringSignal>();
  for (const s of signals) {
    if (!s.ignored && !unique.has(s.fingerprint)) unique.set(s.fingerprint, s);
  }
  if (unique.size === 0) return new Map();
  const existing = new Set(
    (
      await database.db
        .select({ fingerprint: monitoringIncident.fingerprint })
        .from(monitoringIncident)
        .where(
          and(
            eq(monitoringIncident.hookId, hookId),
            inArray(monitoringIncident.fingerprint, [...unique.keys()]),
          ),
        )
    ).map((r) => r.fingerprint),
  );
  const toStore = [...unique.values()].filter((s) => !existing.has(s.fingerprint));
  if (toStore.length === 0) return new Map();
  return new Map(
    await Promise.all(
      toStore.map(
        async (s) => [s.fingerprint, await storeTextBlob("monitoring-context", s.context)] as const,
      ),
    ),
  );
}

async function prepareNewProductionTraces(
  database: MonitoringDatabase,
  projectId: string,
  agentTraces: readonly OtelAgentTrace[],
): Promise<Map<string, { outputText: string; steps: OtelAgentTrace["steps"] }>> {
  const unique = new Map<string, OtelAgentTrace>();
  for (const trace of agentTraces) {
    if (!unique.has(trace.traceId)) unique.set(trace.traceId, trace);
  }
  if (unique.size === 0) return new Map();
  const existing = new Set(
    (
      await database.db
        .select({ traceId: projectAgentRun.traceId })
        .from(projectAgentRun)
        .where(
          and(
            eq(projectAgentRun.projectId, projectId),
            eq(projectAgentRun.source, "production"),
            inArray(projectAgentRun.traceId, [...unique.keys()]),
          ),
        )
    )
      .map((r) => r.traceId)
      .filter((v): v is string => Boolean(v)),
  );
  const toStore = [...unique.values()].filter((trace) => !existing.has(trace.traceId));
  if (toStore.length === 0) return new Map();
  return new Map(
    await Promise.all(
      toStore.map(async (trace) => {
        const [outputText, steps] = await Promise.all([
          storeTextBlob("agent-run-output", trace.outputText),
          storeJsonBlob("agent-run-steps", trace.steps) as Promise<
            BlobRef | OtelAgentTrace["steps"]
          >,
        ]);
        return [
          trace.traceId,
          { outputText, steps: steps as unknown as OtelAgentTrace["steps"] },
        ] as const;
      }),
    ),
  );
}

async function bumpExistingIncidentsIn(
  db: DrizzleTx,
  hookId: string,
  increments: ReadonlyMap<string, number>,
): Promise<void> {
  if (increments.size === 0) return;
  const byIncrement = new Map<number, string[]>();
  for (const [fp, inc] of increments) {
    const group = byIncrement.get(inc);
    if (group) group.push(fp);
    else byIncrement.set(inc, [fp]);
  }
  await Promise.all(
    [...byIncrement.entries()].map(([inc, fps]) =>
      db
        .update(monitoringIncident)
        .set({
          occurrences: query<number>`${monitoringIncident.occurrences}+${inc}`,
          lastSeenAt: query<Date>`now()`,
        })
        .where(
          and(eq(monitoringIncident.hookId, hookId), inArray(monitoringIncident.fingerprint, fps)),
        ),
    ),
  );
}

function partitionIncidentSignals(
  activeSignals: readonly MonitoringSignal[],
  existingSet: ReadonlySet<string>,
) {
  const existingIncrements = new Map<string, number>();
  const newCandidates = new Map<string, { signal: MonitoringSignal; extraOccurrences: number }>();
  let duplicates = 0;

  for (const signal of activeSignals) {
    if (existingSet.has(signal.fingerprint)) {
      existingIncrements.set(
        signal.fingerprint,
        (existingIncrements.get(signal.fingerprint) ?? 0) + 1,
      );
      duplicates++;
      continue;
    }
    const pending = newCandidates.get(signal.fingerprint);
    if (pending) pending.extraOccurrences++;
    else newCandidates.set(signal.fingerprint, { signal, extraOccurrences: 0 });
  }
  return { existingIncrements, newCandidates, duplicates };
}

async function ingestIncidentSignals(
  db: DrizzleTx,
  hook: Awaited<ReturnType<typeof loadAuthenticatedHookIn>>,
  hookId: string,
  payloadDigest: string,
  signals: readonly MonitoringSignal[],
  storedContexts: ReadonlyMap<string, string>,
  throwOnQueueFull: boolean,
) {
  const activeSignals = signals.filter((s) => !s.ignored);
  const ignored = signals.length - activeSignals.length;
  if (activeSignals.length === 0) return { accepted: 0, duplicates: 0, ignored };

  const fingerprints = [...new Set(activeSignals.map((s) => s.fingerprint))];
  const existingRows = await db
    .select({ fingerprint: monitoringIncident.fingerprint })
    .from(monitoringIncident)
    .where(
      and(
        eq(monitoringIncident.hookId, hookId),
        inArray(monitoringIncident.fingerprint, fingerprints),
      ),
    );
  const {
    existingIncrements,
    newCandidates,
    duplicates: existingDuplicates,
  } = partitionIncidentSignals(activeSignals, new Set(existingRows.map((r) => r.fingerprint)));
  let duplicates = existingDuplicates;

  const toInsert: Array<{ signal: MonitoringSignal; occurrences: number }> = [];
  if (newCandidates.size > 0) {
    const [q] = await db
      .select({ count: count() })
      .from(monitoringIncident)
      .where(
        and(
          eq(monitoringIncident.hookId, hookId),
          inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
        ),
      );
    let queuedCount = Number(q?.count ?? 0);
    for (const candidate of newCandidates.values()) {
      if (queuedCount >= 50) {
        if (throwOnQueueFull) {
          throw new CommandError(
            "conflict",
            "This Input has 50 unsettled requests. Resolve them before sending more",
          );
        }
        break;
      }
      toInsert.push({ signal: candidate.signal, occurrences: 1 + candidate.extraOccurrences });
      duplicates += candidate.extraOccurrences;
      queuedCount++;
    }
  }

  await bumpExistingIncidentsIn(db, hookId, existingIncrements);

  let accepted = 0;
  if (toInsert.length > 0) {
    const policySnapshot = {
      delegatedBy: hook.delegatedBy,
      instructions: hook.instructions,
      captureOtelPayloads: hook.captureOtelPayloads,
      sourceIds: hook.sourceAssignments.map((s) => s.connectionId),
      sourceAssignments: hook.sourceAssignments,
    };
    const rows = await db
      .insert(monitoringIncident)
      .values(
        toInsert.map(({ signal, occurrences }) => ({
          id: crypto.randomUUID(),
          hookId,
          projectId: hook.projectId,
          policyId: hook.policyId,
          hookVersion: hook.version,
          fingerprint: signal.fingerprint,
          title: signal.title,
          reference: signal.reference,
          occurrences,
          meta: {
            policySnapshot,
            payloadDigest,
            context: storedContexts.get(signal.fingerprint) ?? signal.context,
          },
        })),
      )
      .onConflictDoUpdate({
        target: [monitoringIncident.hookId, monitoringIncident.fingerprint],
        set: {
          occurrences: query<number>`${monitoringIncident.occurrences} + excluded.occurrences`,
          lastSeenAt: query<Date>`now()`,
        },
      })
      .returning({ inserted: query<boolean>`(xmax = 0)` });
    for (const row of rows) {
      if (row.inserted) accepted++;
      else duplicates++;
    }
  }

  if (accepted > 0 || duplicates > 0) {
    await notifyInvalidation(db, monitoringScopes(hook.projectId, ["inbox", "system", "inputs"]));
  }
  return { accepted, duplicates, ignored };
}

async function ingestProductionTraces(
  db: DrizzleTx,
  projectId: string,
  agentTraces: readonly OtelAgentTrace[],
  storedTraces: ReadonlyMap<string, { outputText: string; steps: OtelAgentTrace["steps"] }>,
): Promise<number> {
  if (agentTraces.length === 0) return 0;
  const existingRows = await db
    .select({ traceId: projectAgentRun.traceId })
    .from(projectAgentRun)
    .where(
      and(
        eq(projectAgentRun.projectId, projectId),
        eq(projectAgentRun.source, "production"),
        inArray(
          projectAgentRun.traceId,
          agentTraces.map((t) => t.traceId),
        ),
      ),
    );
  const seen = new Set(existingRows.map((r) => r.traceId).filter((v): v is string => Boolean(v)));
  const rows: Array<typeof projectAgentRun.$inferInsert> = [];
  for (const trace of agentTraces) {
    if (seen.has(trace.traceId)) continue;
    seen.add(trace.traceId);
    const agentSlug = slugifyAgentName(trace.entityName);
    const prepared = storedTraces.get(trace.traceId);
    rows.push({
      id: crypto.randomUUID(),
      projectId,
      agentSlug,
      threadId: null,
      source: "production",
      environment: trace.environment,
      promptVersion: trace.promptVersion,
      feedbackScore: trace.feedbackScore,
      traceId: trace.traceId,
      kind: trace.kind,
      entityName: trace.entityName,
      status: trace.status,
      inputText: trace.inputText,
      outputText: prepared?.outputText ?? trace.outputText,
      errorMessage: trace.errorMessage,
      modelId: trace.modelId,
      durationMs: trace.durationMs,
      inputTokens: trace.inputTokens,
      outputTokens: trace.outputTokens,
      steps: prepared?.steps ?? trace.steps,
      createdBy: null,
    });
  }
  if (rows.length === 0) return 0;
  await db.insert(projectAgentRun).values(rows);
  await db.execute(query`
    DELETE FROM kabiro.project_agent_run
    WHERE id IN (
      SELECT id FROM kabiro.project_agent_run
      WHERE project_id = ${projectId} AND source = 'production'
      ORDER BY created_at DESC OFFSET 500
    )`);
  await notifyInvalidation(db, monitoringScopes(projectId, ["agents", "system", "inputs"]));
  return rows.length;
}

async function upsertMonitoringHookIn(
  db: DrizzleTx,
  input: {
    id: string;
    projectId: string;
    expectedVersion: number;
    existing: boolean;
    secretDigest: string;
    fields: {
      name: string;
      enabled: boolean;
      policyId: string;
      delegatedBy: string;
      instructions: string | null;
      captureOtelPayloads: boolean;
      sourceAssignments: Awaited<ReturnType<typeof inputAssignmentsIn>>;
    };
  },
) {
  if (input.existing) {
    const [updated] = await db
      .update(monitoringHook)
      .set({ ...input.fields, version: query<number>`${monitoringHook.version}+1` })
      .where(
        and(
          eq(monitoringHook.id, input.id),
          eq(monitoringHook.projectId, input.projectId),
          eq(monitoringHook.version, input.expectedVersion),
        ),
      )
      .returning({ id: monitoringHook.id });
    if (!updated) throw new CommandError("conflict", "Webhook changed. Reload before saving");
    return;
  }
  try {
    await db.insert(monitoringHook).values({
      ...input.fields,
      id: input.id,
      projectId: input.projectId,
      version: 1,
      secretDigest: input.secretDigest,
    });
  } catch (cause) {
    if (isUniqueViolation(cause)) {
      throw new CommandError("conflict", "Webhook changed. Reload before saving");
    }
    throw cause;
  }
}

export function createMonitoringController(
  database: MonitoringDatabase,
  signingKey: string,
  origin: string,
  wake: (projectId: string) => void,
  options?: MonitoringControllerOptions,
) {
  const rateLimiter = options?.rateLimiter ?? createMonitoringRateLimiter();
  const authorityIn = (sql: DatabaseTransaction, incidentId: string) =>
    monitoringAuthorityIn(database, sql, incidentId);
  const hookKey = (id: string, commandId: string) =>
    createHmac("sha256", signingKey)
      .update(`kabiro-monitoring-key-v1:${id}:${commandId}`)
      .digest("base64url");
  const hookUrl = (id: string, commandId: string) =>
    `${origin}/hooks/inputs/${id}/${hookKey(id, commandId)}`;

  async function authenticate(
    id: string,
    presented: string,
  ): Promise<AuthenticatedHookPreview | null> {
    const [hook] = await database.db
      .select({
        projectId: monitoringHook.projectId,
        digest: monitoringHook.secretDigest,
        enabled: monitoringHook.enabled,
        captureOtelPayloads: monitoringHook.captureOtelPayloads,
      })
      .from(monitoringHook)
      .where(eq(monitoringHook.id, id));
    return matchesDigest(hook?.digest ?? ZERO_DIGEST, presented) && hook?.enabled
      ? { projectId: hook.projectId, captureOtelPayloads: hook.captureOtelPayloads }
      : null;
  }

  return {
    authorityIn,
    authorize: (incidentId: string) => database.client.begin((sql) => authorityIn(sql, incidentId)),
    authenticate,
    resetRateLimit: (hookId?: string) => rateLimiter.reset(hookId),

    async view(projectId: string, userId: string): Promise<MonitoringView> {
      const manager = await projectAuthorityIn(database.db, userId, projectId);
      const [hooks, incidents, [traceStat]] = await Promise.all([
        database.db
          .select({
            id: monitoringHook.id,
            name: monitoringHook.name,
            version: monitoringHook.version,
            enabled: monitoringHook.enabled,
            captureOtelPayloads: monitoringHook.captureOtelPayloads,
            delegatedBy: monitoringHook.delegatedBy,
            policyId: monitoringHook.policyId,
            sourceAssignments: monitoringHook.sourceAssignments,
            instructions: query<string>`coalesce(${monitoringHook.instructions},${defaultInputInstructions})`,
          })
          .from(monitoringHook)
          .where(eq(monitoringHook.projectId, projectId))
          .orderBy(asc(monitoringHook.name), asc(monitoringHook.id)),
        database.db
          .select({
            id: monitoringIncident.id,
            hookId: monitoringIncident.hookId,
            title: monitoringIncident.title,
            state: monitoringIncident.state,
            occurrences: monitoringIncident.occurrences,
            reason: monitoringIncident.reason,
            ticketId: monitoringIncident.ticketId,
            receivedAt: query<string>`${monitoringIncident.receivedAt}::text`,
            lastSeenAt: query<string>`${monitoringIncident.lastSeenAt}::text`,
          })
          .from(monitoringIncident)
          .where(eq(monitoringIncident.projectId, projectId))
          .orderBy(desc(monitoringIncident.lastSeenAt), asc(monitoringIncident.id))
          .limit(50),
        database.db
          .select({ count: query<number>`count(*)::int` })
          .from(projectAgentRun)
          .where(
            and(eq(projectAgentRun.projectId, projectId), eq(projectAgentRun.source, "production")),
          ),
      ]);
      return {
        canManage: manager,
        canDisable: manager,
        prodTraceCount: traceStat?.count ?? 0,
        hooks: hooks.map(({ sourceAssignments, ...hook }) => {
          const sourceIds = retainedInputAssignments({ sourceAssignments }).map(
            (s) => s.connectionId,
          );
          return {
            ...hook,
            lastReceivedAt: rateLimiter.lastReceivedAt(hook.id),
            sourceIds,
            connectionIds: sourceIds,
          };
        }),
        incidents,
      };
    },

    async save(projectId: string, userId: string, value: z.input<typeof monitoringSave>) {
      const input = monitoringSave.parse(value);
      return database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        await manageMonitoringIn(sql, userId, projectId);
        const [old] = await db
          .select({ projectId: monitoringHook.projectId, version: monitoringHook.version })
          .from(monitoringHook)
          .where(eq(monitoringHook.id, input.id));
        if (old && old.projectId !== projectId) {
          throw new CommandError("not-found", "Webhook not found");
        }
        if ((old?.version ?? 0) !== input.expectedVersion) {
          throw new CommandError("conflict", "Webhook changed. Reload before saving");
        }
        const assignments = await inputAssignmentsIn(
          database,
          sql,
          input.connectionIds,
          projectId,
          userId,
        );
        await upsertMonitoringHookIn(db, {
          id: input.id,
          projectId,
          expectedVersion: input.expectedVersion,
          existing: Boolean(old),
          secretDigest: monitoringDigest(hookKey(input.id, input.commandId)),
          fields: {
            name: input.name,
            enabled: input.enabled,
            policyId: crypto.randomUUID(),
            delegatedBy: userId,
            instructions: input.instructions,
            captureOtelPayloads: input.captureOtelPayloads,
            sourceAssignments: assignments,
          },
        });
        await notifyInvalidation(
          sql,
          monitoringScopes(projectId, ["inbox", "agents", "system", "inputs"]),
        );
        return { url: old ? null : hookUrl(input.id, input.commandId) };
      });
    },

    change(
      projectId: string,
      id: string,
      userId: string,
      action: "disable" | "rotate",
      value: z.input<typeof monitoringChange>,
    ) {
      const input = monitoringChange.parse(value);
      return database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        await projectAuthorityIn(sql, userId, projectId, true);
        const [updated] = await db
          .update(monitoringHook)
          .set({
            enabled: false,
            version: query<number>`${monitoringHook.version}+1`,
            ...(action === "rotate"
              ? { secretDigest: monitoringDigest(hookKey(id, input.commandId)) }
              : {}),
          })
          .where(
            and(
              eq(monitoringHook.id, id),
              eq(monitoringHook.projectId, projectId),
              eq(monitoringHook.version, input.expectedVersion),
            ),
          )
          .returning({ id: monitoringHook.id });
        if (!updated) {
          const [existing] = await db
            .select({ id: monitoringHook.id })
            .from(monitoringHook)
            .where(and(eq(monitoringHook.id, id), eq(monitoringHook.projectId, projectId)));
          if (!existing) throw new CommandError("not-found", "Webhook not found");
          throw new CommandError("conflict", "Webhook changed. Reload before changing it");
        }
        await notifyInvalidation(
          sql,
          monitoringScopes(projectId, ["inbox", "agents", "system", "inputs"]),
        );
        return { url: action === "rotate" ? hookUrl(id, input.commandId) : null };
      });
    },

    async receive(
      id: string,
      presented: string,
      payloadDigest: string,
      signals: MonitoringSignal[],
      preauthenticated?: AuthenticatedHookPreview,
    ) {
      const auth = preauthenticated ?? (await authenticate(id, presented));
      if (!auth) throw new CommandError("not-found", "Webhook not found");
      if (!rateLimiter.consume(id)) {
        return { projectId: auth.projectId, limited: true, accepted: 0, duplicates: 0, ignored: 0 };
      }
      const storedContexts = await prepareNewSignalContexts(database, id, signals);
      const result = await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const hook = await loadAuthenticatedHookIn(db, id, presented);
        const counts = await ingestIncidentSignals(
          db,
          hook,
          id,
          payloadDigest,
          signals,
          storedContexts,
          true,
        );
        return { projectId: hook.projectId, limited: false, ...counts };
      });
      if (result.accepted) wake(result.projectId);
      return result;
    },

    async receiveOtel(
      id: string,
      presented: string,
      payloadDigest: string,
      rawPayload: unknown,
      preauthenticated?: AuthenticatedHookPreview,
    ) {
      const preview = preauthenticated ?? (await authenticate(id, presented));
      if (!preview) throw new CommandError("not-found", "Webhook not found");
      if (!rateLimiter.consume(id)) {
        return {
          projectId: preview.projectId,
          limited: true,
          incidentsAccepted: 0,
          tracesAccepted: 0,
        };
      }
      const parsed = parseOtlpTraces(rawPayload, { capturePayloads: preview.captureOtelPayloads });
      const [storedContexts, storedTraces] = await Promise.all([
        prepareNewSignalContexts(database, id, parsed.signals),
        prepareNewProductionTraces(database, preview.projectId, parsed.agentTraces),
      ]);
      const outcome = await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const hook = await loadAuthenticatedHookIn(db, id, presented);
        const incidentCounts = await ingestIncidentSignals(
          db,
          hook,
          id,
          payloadDigest,
          parsed.signals,
          storedContexts,
          false,
        );
        const tracesAccepted = await ingestProductionTraces(
          db,
          hook.projectId,
          parsed.agentTraces,
          storedTraces,
        );
        if (
          parsed.serviceTelemetry.services.length > 0 ||
          parsed.serviceTelemetry.edges.length > 0
        ) {
          const [existing] = await db
            .select({ otelTopology: project.otelTopology })
            .from(project)
            .where(eq(project.id, hook.projectId))
            .limit(1);
          await db
            .update(project)
            .set({
              otelTopology: mergeObservedOtelTopology(
                (existing?.otelTopology ?? undefined) as OtelServiceTopologyDelta | undefined,
                parsed.serviceTelemetry,
              ),
              updatedAt: new Date(),
            })
            .where(eq(project.id, hook.projectId));
          await notifyInvalidation(db, { projectId: hook.projectId, scope: "system" });
        }
        return {
          projectId: hook.projectId,
          limited: false,
          incidentsAccepted: incidentCounts.accepted,
          tracesAccepted,
        };
      });
      if (outcome.incidentsAccepted > 0) wake(outcome.projectId);
      return outcome;
    },
  };
}

const parseMonitoringInput = <T>(input: unknown, schema: z.ZodType<T>) =>
  parseBoundedCommand(input, schema, 16_000, "Input command");

export function createMonitoringService(
  controller: Pick<ReturnType<typeof createMonitoringController>, "view" | "save" | "change">,
) {
  const change =
    (action: "disable" | "rotate") =>
    (userID: string, projectID: string, id: string, input: z.input<typeof monitoringChange>) =>
      controller.change(
        projectID,
        id,
        userID,
        action,
        parseMonitoringInput(input, monitoringChange),
      );
  return {
    get: (userID: string, projectID: string) => controller.view(projectID, userID),
    save: (userID: string, projectID: string, input: z.input<typeof monitoringSave>) =>
      controller.save(projectID, userID, parseMonitoringInput(input, monitoringSave)),
    disable: change("disable"),
    rotate: change("rotate"),
  };
}
