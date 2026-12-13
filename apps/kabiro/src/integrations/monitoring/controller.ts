import { createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, count, desc, eq, inArray, sql as query } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import {
  monitoringHook,
  monitoringIncident,
  project,
  projectAgent,
  projectAgentRun,
} from "#db/schema";
import {
  defaultInputInstructions,
  type MonitoringView,
  monitoringChange,
  monitoringSave,
} from "#domain/monitoring";
import { slugifyAgentName } from "#domain/project-agents";
import type { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { type BlobRef, storeJsonBlob, storeTextBlob } from "../../platform/storage/objects";
import { CommandError, parseBoundedCommand } from "../../shared/command-error";
import {
  ACTIVE_INCIDENT_STATES,
  inputAssignmentsIn,
  manageMonitoringIn,
  monitoringAuthorityIn,
  preloadConnectionTools,
  retainedInputAssignments,
  StalePreloadedConnectionTools,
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

type MonitoringControllerDeps = {
  database: MonitoringDatabase;
  signingKey: string;
  origin: string;
  wake: (projectId: string) => void;
  rateLimiter: MonitoringRateLimiter;
};

export type MonitoringControllerOptions = {
  rateLimiter?: MonitoringRateLimiter;
};

type DrizzleTx = ReturnType<typeof drizzleTransaction>;

export type AuthenticatedHookPreview = {
  readonly projectId: string;
  readonly captureOtelPayloads: boolean;
};

const ZERO_DIGEST = "0".repeat(64);

function matchesDigest(expectedHex: string, presented: string): boolean {
  return timingSafeEqual(
    Buffer.from(expectedHex, "hex"),
    Buffer.from(monitoringDigest(presented), "hex"),
  );
}

async function findAuthenticatedHook(
  database: MonitoringDatabase,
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

async function authenticateHook(
  database: MonitoringDatabase,
  id: string,
  presented: string,
): Promise<AuthenticatedHookPreview | null> {
  return findAuthenticatedHook(database, id, presented);
}

async function lockAuthenticatedHookIn(db: DrizzleTx, id: string, presented: string) {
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
    .where(eq(monitoringHook.id, id))
    .for("update");
  if (!hook?.enabled || !matchesDigest(hook.digest, presented))
    throw new CommandError("not-found", "Webhook not found");
  return hook;
}

async function findExistingSignalFingerprints(
  database: MonitoringDatabase,
  hookId: string,
  signals: readonly MonitoringSignal[],
): Promise<Set<string>> {
  const fingerprints = [...new Set(signals.filter((s) => !s.ignored).map((s) => s.fingerprint))];
  if (fingerprints.length === 0) return new Set();
  const rows = await database.db
    .select({ fingerprint: monitoringIncident.fingerprint })
    .from(monitoringIncident)
    .where(
      and(
        eq(monitoringIncident.hookId, hookId),
        inArray(monitoringIncident.fingerprint, fingerprints),
      ),
    );
  return new Set(rows.map((row) => row.fingerprint));
}

async function findExistingProductionTraceIds(
  database: MonitoringDatabase,
  projectId: string,
  agentTraces: readonly OtelAgentTrace[],
): Promise<Set<string>> {
  const traceIds = [...new Set(agentTraces.map((t) => t.traceId))];
  if (traceIds.length === 0) return new Set();
  const rows = await database.db
    .select({ traceId: projectAgentRun.traceId })
    .from(projectAgentRun)
    .where(
      and(
        eq(projectAgentRun.projectId, projectId),
        eq(projectAgentRun.source, "production"),
        inArray(projectAgentRun.traceId, traceIds),
      ),
    );
  return new Set(rows.map((row) => row.traceId).filter((v): v is string => Boolean(v)));
}

async function prepareSignalContexts(
  signals: readonly MonitoringSignal[],
  skipFingerprints?: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const unique = new Map<string, MonitoringSignal>();
  for (const signal of signals) {
    if (signal.ignored || skipFingerprints?.has(signal.fingerprint)) continue;
    if (!unique.has(signal.fingerprint)) unique.set(signal.fingerprint, signal);
  }
  if (unique.size === 0) return new Map();
  const entries = await Promise.all(
    [...unique.values()].map(
      async (signal) =>
        [signal.fingerprint, await storeTextBlob("monitoring-context", signal.context)] as const,
    ),
  );
  return new Map(entries);
}

async function prepareTraceBlobs(
  agentTraces: readonly OtelAgentTrace[],
  skipTraceIds?: ReadonlySet<string>,
): Promise<Map<string, { outputText: string; steps: OtelAgentTrace["steps"] }>> {
  const unique = new Map<string, OtelAgentTrace>();
  for (const trace of agentTraces) {
    if (skipTraceIds?.has(trace.traceId)) continue;
    if (!unique.has(trace.traceId)) unique.set(trace.traceId, trace);
  }
  if (unique.size === 0) return new Map();
  const entries = await Promise.all(
    [...unique.values()].map(async (trace) => {
      const [outputText, steps] = await Promise.all([
        storeTextBlob("agent-run-output", trace.outputText),
        storeTraceSteps(trace.steps),
      ]);
      return [trace.traceId, { outputText, steps }] as const;
    }),
  );
  return new Map(entries);
}

async function ingestIncidentSignals(
  db: DrizzleTx,
  hook: {
    projectId: string;
    policyId: string;
    version: number;
    delegatedBy: string;
    instructions: string | null;
    captureOtelPayloads: boolean;
    sourceAssignments: (typeof monitoringHook.$inferSelect)["sourceAssignments"];
  },
  hookId: string,
  payloadDigest: string,
  signals: readonly MonitoringSignal[],
  storedContexts: ReadonlyMap<string, string>,
  throwOnQueueFull: boolean,
) {
  let accepted = 0;
  let duplicates = 0;
  let ignored = 0;
  let queuedCount: number | undefined;

  for (const signal of signals) {
    if (signal.ignored) {
      ignored++;
      continue;
    }
    const [duplicate] = await db
      .update(monitoringIncident)
      .set({
        occurrences: query<number>`${monitoringIncident.occurrences}+1`,
        lastSeenAt: query<Date>`now()`,
      })
      .where(
        and(
          eq(monitoringIncident.hookId, hookId),
          eq(monitoringIncident.fingerprint, signal.fingerprint),
        ),
      )
      .returning({ id: monitoringIncident.id });
    if (duplicate) {
      duplicates++;
      continue;
    }

    if (queuedCount === undefined) {
      const [queued] = await db
        .select({ count: count() })
        .from(monitoringIncident)
        .where(
          and(
            eq(monitoringIncident.hookId, hookId),
            inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
          ),
        );
      queuedCount = Number(queued?.count ?? 0);
    }
    if (queuedCount >= 50) {
      if (throwOnQueueFull) {
        throw new CommandError(
          "conflict",
          "This Input has 50 unsettled requests. Resolve them before sending more",
        );
      }
      continue;
    }

    const storedContext = storedContexts.get(signal.fingerprint) ?? signal.context;
    await db.insert(monitoringIncident).values({
      id: crypto.randomUUID(),
      hookId,
      projectId: hook.projectId,
      policyId: hook.policyId,
      hookVersion: hook.version,
      fingerprint: signal.fingerprint,
      title: signal.title,
      reference: signal.reference,
      meta: {
        policySnapshot: {
          delegatedBy: hook.delegatedBy,
          instructions: hook.instructions,
          captureOtelPayloads: hook.captureOtelPayloads,
          sourceIds: hook.sourceAssignments.map((source) => source.connectionId),
          sourceAssignments: hook.sourceAssignments,
        },
        payloadDigest,
        context: storedContext,
      },
    });
    queuedCount++;
    accepted++;
  }

  if (accepted > 0 || duplicates > 0) {
    await notifyInvalidation(db, [
      { projectId: hook.projectId, scope: "inbox" },
      { projectId: hook.projectId, scope: "system" },
      { projectId: hook.projectId, scope: "inputs" },
    ]);
  }
  return { accepted, duplicates, ignored };
}

async function storeTraceSteps(steps: OtelAgentTrace["steps"]): Promise<OtelAgentTrace["steps"]> {
  const stored: BlobRef | OtelAgentTrace["steps"] = await storeJsonBlob("agent-run-steps", steps);
  return stored as unknown as OtelAgentTrace["steps"];
}

async function ingestProductionTraces(
  db: DrizzleTx,
  projectId: string,
  agentTraces: readonly OtelAgentTrace[],
  storedTraces: ReadonlyMap<string, { outputText: string; steps: OtelAgentTrace["steps"] }>,
): Promise<number> {
  if (agentTraces.length === 0) return 0;

  const agents = await db
    .select({ id: projectAgent.id, slug: projectAgent.slug, name: projectAgent.name })
    .from(projectAgent)
    .where(eq(projectAgent.projectId, projectId));

  const existingTraceIds = new Set(
    (
      await db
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
        )
    )
      .map((row) => row.traceId)
      .filter((v): v is string => Boolean(v)),
  );

  const rowsToInsert: Array<typeof projectAgentRun.$inferInsert> = [];
  for (const trace of agentTraces) {
    if (existingTraceIds.has(trace.traceId)) continue;
    const targetSlug = slugifyAgentName(trace.entityName);
    const matchedAgent = agents.find(
      (a) => a.slug === targetSlug || a.name.toLowerCase() === trace.entityName.toLowerCase(),
    );
    const prepared = storedTraces.get(trace.traceId);
    const storedOutputText = prepared?.outputText ?? trace.outputText;
    const storedSteps = prepared?.steps ?? trace.steps;
    rowsToInsert.push({
      id: crypto.randomUUID(),
      projectId,
      agentId: matchedAgent?.id ?? null,
      threadId: null,
      source: "production",
      environment: trace.environment,
      promptVersion: trace.promptVersion,
      feedbackScore: trace.feedbackScore,
      traceId: trace.traceId,
      kind: trace.kind,
      entityName: matchedAgent?.name ?? trace.entityName,
      status: trace.status,
      inputText: trace.inputText,
      outputText: storedOutputText,
      errorMessage: trace.errorMessage,
      modelId: trace.modelId,
      durationMs: trace.durationMs,
      inputTokens: trace.inputTokens,
      outputTokens: trace.outputTokens,
      steps: storedSteps,
      createdBy: null,
    });
    existingTraceIds.add(trace.traceId);
  }

  const tracesAccepted = rowsToInsert.length;
  if (tracesAccepted > 0) {
    await db.insert(projectAgentRun).values(rowsToInsert);
  }

  // Bound retained production traces per project to the latest 500 entries.
  if (tracesAccepted > 0) {
    await db.execute(query`
      DELETE FROM kabiro.project_agent_run
      WHERE id IN (
        SELECT id FROM kabiro.project_agent_run
        WHERE project_id = ${projectId} AND source = 'production'
        ORDER BY created_at DESC
        OFFSET 500
      )
    `);
    await notifyInvalidation(db, [
      { projectId, scope: "agents" },
      { projectId, scope: "system" },
      { projectId, scope: "inputs" },
    ]);
  }
  return tracesAccepted;
}

async function upsertObservedOtelTopology(
  db: DrizzleTx,
  projectId: string,
  serviceTelemetry: OtelServiceTopologyDelta,
) {
  if (serviceTelemetry.services.length === 0 && serviceTelemetry.edges.length === 0) return;

  const [existingProject] = await db
    .select({ otelTopology: project.otelTopology })
    .from(project)
    .where(eq(project.id, projectId))
    .limit(1);
  const mergedTopo = mergeObservedOtelTopology(
    (existingProject?.otelTopology ?? undefined) as OtelServiceTopologyDelta | undefined,
    serviceTelemetry,
  );
  await db
    .update(project)
    .set({ otelTopology: mergedTopo, updatedAt: new Date() })
    .where(eq(project.id, projectId));
  await notifyInvalidation(db, { projectId, scope: "system" });
}

async function receiveMonitoringSignals(
  deps: MonitoringControllerDeps,
  id: string,
  presented: string,
  payloadDigest: string,
  signals: MonitoringSignal[],
  preauthenticated?: AuthenticatedHookPreview,
) {
  const authenticated =
    preauthenticated ?? (await findAuthenticatedHook(deps.database, id, presented));
  if (!authenticated) {
    throw new CommandError("not-found", "Webhook not found");
  }
  if (!deps.rateLimiter.consume(id)) {
    return {
      projectId: authenticated.projectId,
      limited: true,
      accepted: 0,
      duplicates: 0,
      ignored: 0,
    };
  }
  const existingFingerprints = await findExistingSignalFingerprints(deps.database, id, signals);
  const storedContexts = await prepareSignalContexts(signals, existingFingerprints);
  const result = await deps.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const hook = await lockAuthenticatedHookIn(db, id, presented);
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
  if (result.accepted) deps.wake(result.projectId);
  return result;
}

async function receiveOtelPayload(
  deps: MonitoringControllerDeps,
  id: string,
  presented: string,
  payloadDigest: string,
  rawPayload: unknown,
  preauthenticated?: AuthenticatedHookPreview,
) {
  const preview = preauthenticated ?? (await findAuthenticatedHook(deps.database, id, presented));
  if (!preview) {
    throw new CommandError("not-found", "Webhook not found");
  }
  if (!deps.rateLimiter.consume(id)) {
    return {
      projectId: preview.projectId,
      limited: true,
      incidentsAccepted: 0,
      tracesAccepted: 0,
    };
  }

  let capturePayloads = preview.captureOtelPayloads;
  for (let attempt = 0; attempt < 2; attempt++) {
    const parsed = parseOtlpTraces(rawPayload, { capturePayloads });
    const [existingFingerprints, existingTraceIds] = await Promise.all([
      findExistingSignalFingerprints(deps.database, id, parsed.signals),
      findExistingProductionTraceIds(deps.database, preview.projectId, parsed.agentTraces),
    ]);
    const [storedContexts, storedTraces] = await Promise.all([
      prepareSignalContexts(parsed.signals, existingFingerprints),
      prepareTraceBlobs(parsed.agentTraces, existingTraceIds),
    ]);
    const outcome = await deps.database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const hook = await lockAuthenticatedHookIn(db, id, presented);
      if (hook.captureOtelPayloads !== capturePayloads) {
        return { retryCapture: hook.captureOtelPayloads } as const;
      }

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
      await upsertObservedOtelTopology(db, hook.projectId, parsed.serviceTelemetry);

      return {
        projectId: hook.projectId,
        limited: false,
        incidentsAccepted: incidentCounts.accepted,
        tracesAccepted,
      };
    });
    if ("retryCapture" in outcome) {
      capturePayloads = outcome.retryCapture;
      continue;
    }
    if (outcome.incidentsAccepted > 0) deps.wake(outcome.projectId);
    return outcome;
  }
  throw new CommandError("conflict", "Webhook settings changed during ingestion. Retry.");
}

function hookKey(signingKey: string, id: string, commandId: string) {
  return createHmac("sha256", signingKey)
    .update(`kabiro-monitoring-key-v1:${id}:${commandId}`)
    .digest("base64url");
}

function hookWebhookUrl(origin: string, signingKey: string, id: string, commandId: string) {
  return `${origin}/hooks/inputs/${id}/${hookKey(signingKey, id, commandId)}`;
}

async function viewMonitoring(
  deps: MonitoringControllerDeps,
  projectId: string,
  userId: string,
): Promise<MonitoringView> {
  return deps.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const manager = await projectAuthorityIn(sql, userId, projectId);
    const hooks = await db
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
      .orderBy(asc(monitoringHook.name), asc(monitoringHook.id));

    const checked = hooks.map(({ sourceAssignments, ...hook }) => {
      const assignments = retainedInputAssignments({ sourceAssignments });
      const sourceIds = assignments.map((source) => source.connectionId);
      return {
        ...hook,
        lastReceivedAt: deps.rateLimiter.lastReceivedAt(hook.id),
        sourceIds,
        connectionIds: sourceIds,
      };
    });

    const incidents = await db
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
      .limit(50);

    const [traceStat] = await db
      .select({ count: query<number>`count(*)::int` })
      .from(projectAgentRun)
      .where(
        and(eq(projectAgentRun.projectId, projectId), eq(projectAgentRun.source, "production")),
      );

    return {
      canManage: manager,
      canDisable: manager,
      prodTraceCount: traceStat?.count ?? 0,
      hooks: checked,
      incidents,
    };
  });
}

async function saveMonitoringHook(
  deps: MonitoringControllerDeps,
  projectId: string,
  userId: string,
  value: z.input<typeof monitoringSave>,
) {
  await projectAuthorityIn(deps.database.client, userId, projectId, true, false);
  const input = monitoringSave.parse(value);
  for (let attempt = 0; attempt < 2; attempt++) {
    const preloadedTools = await preloadConnectionTools(
      deps.database,
      projectId,
      input.connectionIds,
    );
    try {
      return await deps.database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        await manageMonitoringIn(sql, userId, projectId);
        const [old] = await db
          .select({ projectId: monitoringHook.projectId, version: monitoringHook.version })
          .from(monitoringHook)
          .where(eq(monitoringHook.id, input.id))
          .for("update");
        if (old && old.projectId !== projectId)
          throw new CommandError("not-found", "Webhook not found");
        if ((old?.version ?? 0) !== input.expectedVersion)
          throw new CommandError("conflict", "Webhook changed. Reload before saving");
        const assignments = await inputAssignmentsIn(
          deps.database,
          sql,
          input.connectionIds,
          projectId,
          userId,
          preloadedTools,
        );
        const hookFields = {
          name: input.name,
          enabled: input.enabled,
          policyId: crypto.randomUUID(),
          delegatedBy: userId,
          instructions: input.instructions,
          captureOtelPayloads: input.captureOtelPayloads,
          sourceAssignments: assignments,
        };
        if (old) {
          await db
            .update(monitoringHook)
            .set({
              ...hookFields,
              version: query<number>`${monitoringHook.version}+1`,
            })
            .where(eq(monitoringHook.id, input.id));
          await notifyInvalidation(sql, [
            { projectId, scope: "inbox" },
            { projectId, scope: "agents" },
            { projectId, scope: "system" },
            { projectId, scope: "inputs" },
          ]);
          return { url: null };
        }
        const secret = hookKey(deps.signingKey, input.id, input.commandId);
        await db.insert(monitoringHook).values({
          ...hookFields,
          id: input.id,
          projectId,
          version: 1,
          secretDigest: monitoringDigest(secret),
        });
        await notifyInvalidation(sql, [
          { projectId, scope: "inbox" },
          { projectId, scope: "agents" },
          { projectId, scope: "system" },
          { projectId, scope: "inputs" },
        ]);
        return { url: hookWebhookUrl(deps.origin, deps.signingKey, input.id, input.commandId) };
      });
    } catch (cause) {
      if (cause instanceof StalePreloadedConnectionTools && attempt === 0) continue;
      throw cause;
    }
  }
  throw new StalePreloadedConnectionTools();
}

async function changeMonitoringHook(
  deps: MonitoringControllerDeps,
  projectId: string,
  id: string,
  userId: string,
  action: "disable" | "rotate",
  value: z.input<typeof monitoringChange>,
) {
  const input = monitoringChange.parse(value);
  return deps.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await projectAuthorityIn(sql, userId, projectId, true);
    const [old] = await db
      .select({ version: monitoringHook.version, digest: monitoringHook.secretDigest })
      .from(monitoringHook)
      .where(and(eq(monitoringHook.id, id), eq(monitoringHook.projectId, projectId)))
      .for("update");
    if (!old) throw new CommandError("not-found", "Webhook not found");
    if (old.version !== input.expectedVersion)
      throw new CommandError("conflict", "Webhook changed. Reload before changing it");
    const secret = hookKey(deps.signingKey, id, input.commandId);
    // Rotation also disables execution. A fresh explicit save/delegation is
    // required, rather than carrying queued work across a leaked key.
    await db
      .update(monitoringHook)
      .set({
        enabled: false,
        version: query<number>`${monitoringHook.version}+1`,
        secretDigest: action === "rotate" ? monitoringDigest(secret) : old.digest,
      })
      .where(eq(monitoringHook.id, id));
    await notifyInvalidation(sql, [
      { projectId, scope: "inbox" },
      { projectId, scope: "agents" },
      { projectId, scope: "system" },
      { projectId, scope: "inputs" },
    ]);
    return {
      url:
        action === "rotate"
          ? hookWebhookUrl(deps.origin, deps.signingKey, id, input.commandId)
          : null,
    };
  });
}

export function createMonitoringController(
  database: MonitoringDatabase,
  signingKey: string,
  origin: string,
  wake: (projectId: string) => void,
  options?: MonitoringControllerOptions,
) {
  const rateLimiter = options?.rateLimiter ?? createMonitoringRateLimiter();
  const deps: MonitoringControllerDeps = { database, signingKey, origin, wake, rateLimiter };
  const authorityIn = (sql: DatabaseTransaction, incidentId: string) =>
    monitoringAuthorityIn(database, sql, incidentId);

  return {
    authorityIn,
    authorize: (incidentId: string) => database.client.begin((sql) => authorityIn(sql, incidentId)),
    view: (projectId: string, userId: string) => viewMonitoring(deps, projectId, userId),
    save: (projectId: string, userId: string, value: z.input<typeof monitoringSave>) =>
      saveMonitoringHook(deps, projectId, userId, value),
    change: (
      projectId: string,
      id: string,
      userId: string,
      action: "disable" | "rotate",
      value: z.input<typeof monitoringChange>,
    ) => changeMonitoringHook(deps, projectId, id, userId, action, value),
    authenticate: (id: string, presented: string) => authenticateHook(database, id, presented),
    receive: (
      id: string,
      presented: string,
      payloadDigest: string,
      signals: MonitoringSignal[],
      preauthenticated?: AuthenticatedHookPreview,
    ) => receiveMonitoringSignals(deps, id, presented, payloadDigest, signals, preauthenticated),
    receiveOtel: (
      id: string,
      presented: string,
      payloadDigest: string,
      rawPayload: unknown,
      preauthenticated?: AuthenticatedHookPreview,
    ) => receiveOtelPayload(deps, id, presented, payloadDigest, rawPayload, preauthenticated),
    resetRateLimit: (hookId?: string) => rateLimiter.reset(hookId),
  };
}

const parseMonitoringInput = <T>(input: unknown, schema: z.ZodType<T>) =>
  parseBoundedCommand(input, schema, 16_000, "Input command");

export function createMonitoringService(
  controller: Pick<ReturnType<typeof createMonitoringController>, "view" | "save" | "change">,
  _access?: Pick<ReturnType<typeof createAccessController>, "requireProject">,
) {
  const change =
    (action: "disable" | "rotate") =>
    async (
      userID: string,
      projectID: string,
      id: string,
      input: z.input<typeof monitoringChange>,
    ) =>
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
