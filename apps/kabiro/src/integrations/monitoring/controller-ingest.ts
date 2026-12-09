import { timingSafeEqual } from "node:crypto";
import { and, count, eq, inArray, lt, or, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  monitoringHook,
  monitoringIncident,
  project,
  projectAgent,
  projectAgentRun,
} from "#db/schema";
import { slugifyAgentName } from "#domain/project-agents";
import { type BlobRef, storeJsonBlob, storeTextBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { ACTIVE_INCIDENT_STATES } from "./authority";
import {
  deriveDeployOtelToken,
  mergeObservedOtelTopology,
  type OtelAgentTrace,
  type OtelServiceTopologyDelta,
  parseOtlpTraces,
} from "./otel";
import { type MonitoringSignal, monitoringDigest } from "./payload";

export type MonitoringDatabase = ReturnType<typeof createDatabase>;

export type MonitoringControllerDeps = {
  database: MonitoringDatabase;
  signingKey: string;
  origin: string;
  wake: (projectId: string) => void;
};

type DrizzleTx = ReturnType<typeof drizzleTransaction>;

const ZERO_DIGEST = "0".repeat(64);

function matchesDigest(expectedHex: string, presented: string): boolean {
  return timingSafeEqual(
    Buffer.from(expectedHex, "hex"),
    Buffer.from(monitoringDigest(presented), "hex"),
  );
}

function expectedDeployOtelDigest(
  signingKey: string,
  hook: { projectId: string; version: number },
  hookId: string,
): string {
  return monitoringDigest(
    deriveDeployOtelToken({
      signingKey,
      projectId: hook.projectId,
      hookId,
      hookVersion: hook.version,
    }),
  );
}

export async function authenticateHook(
  database: MonitoringDatabase,
  id: string,
  presented: string,
) {
  const [hook] = await database.db
    .select({ digest: monitoringHook.secretDigest, enabled: monitoringHook.enabled })
    .from(monitoringHook)
    .where(eq(monitoringHook.id, id));
  return Boolean(matchesDigest(hook?.digest ?? ZERO_DIGEST, presented) && hook?.enabled);
}

export async function authenticateDeployOtelHook(
  database: MonitoringDatabase,
  signingKey: string,
  id: string,
  presented: string,
) {
  const [hook] = await database.db
    .select({
      projectId: monitoringHook.projectId,
      version: monitoringHook.version,
      enabled: monitoringHook.enabled,
    })
    .from(monitoringHook)
    .where(eq(monitoringHook.id, id));
  if (!hook?.enabled) return false;
  return matchesDigest(expectedDeployOtelDigest(signingKey, hook, id), presented);
}

async function lockAuthenticatedHookIn(
  db: DrizzleTx,
  signingKey: string,
  id: string,
  presented: string,
  authKind: "secret" | "deploy-bearer",
) {
  const [hook] = await db
    .select({
      projectId: monitoringHook.projectId,
      policyId: monitoringHook.policyId,
      version: monitoringHook.version,
      digest: monitoringHook.secretDigest,
      enabled: monitoringHook.enabled,
      delegatedBy: monitoringHook.delegatedBy,
      delegation: monitoringHook.delegation,
      instructions: monitoringHook.instructions,
      captureOtelPayloads: monitoringHook.captureOtelPayloads,
      sourceIds: monitoringHook.sourceIds,
      sourceAssignments: monitoringHook.sourceAssignments,
    })
    .from(monitoringHook)
    .where(eq(monitoringHook.id, id))
    .for("update");
  const expectedDigest =
    hook && authKind === "deploy-bearer"
      ? expectedDeployOtelDigest(signingKey, hook, id)
      : (hook?.digest ?? ZERO_DIGEST);
  if (!hook?.enabled || !matchesDigest(expectedDigest, presented))
    throw new CommandError("not-found", "Webhook not found");
  return hook;
}

async function consumeRateLimitToken(db: DrizzleTx, id: string): Promise<boolean> {
  const expired = lt(monitoringHook.receivedWindow, query`now()-interval '1 minute'`);
  const [rate] = await db
    .update(monitoringHook)
    .set({
      receivedCount: query<number>`CASE WHEN ${expired} THEN 1 ELSE ${monitoringHook.receivedCount}+1 END`,
      receivedWindow: query<Date>`CASE WHEN ${expired} THEN now() ELSE ${monitoringHook.receivedWindow} END`,
    })
    .where(and(eq(monitoringHook.id, id), or(expired, lt(monitoringHook.receivedCount, 120))))
    .returning({ id: monitoringHook.id });
  return Boolean(rate);
}

async function prepareSignalContexts(
  signals: readonly MonitoringSignal[],
): Promise<Map<string, string>> {
  const entries = await Promise.all(
    signals
      .filter((signal) => !signal.ignored)
      .map(
        async (signal) =>
          [signal.fingerprint, await storeTextBlob("monitoring-context", signal.context)] as const,
      ),
  );
  return new Map(entries);
}

async function prepareTraceBlobs(
  agentTraces: readonly OtelAgentTrace[],
): Promise<Map<string, { outputText: string; steps: OtelAgentTrace["steps"] }>> {
  const entries = await Promise.all(
    agentTraces.map(async (trace) => {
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
    delegation: "prepare-ticket" | "application-fix-and-delivery";
    instructions: string | null;
    captureOtelPayloads: boolean;
    sourceIds: string[];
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

    const [queued] = await db
      .select({ count: count() })
      .from(monitoringIncident)
      .where(
        and(
          eq(monitoringIncident.hookId, hookId),
          inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
        ),
      );
    if (Number(queued?.count) >= 50) {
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
          delegation: hook.delegation,
          instructions: hook.instructions,
          captureOtelPayloads: hook.captureOtelPayloads,
          sourceIds: hook.sourceIds,
          sourceAssignments: hook.sourceAssignments,
        },
        payloadDigest,
        context: storedContext,
      },
    });
    accepted++;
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

  let tracesAccepted = 0;
  for (const trace of agentTraces) {
    if (existingTraceIds.has(trace.traceId)) continue;
    const targetSlug = slugifyAgentName(trace.entityName);
    const matchedAgent = agents.find(
      (a) => a.slug === targetSlug || a.name.toLowerCase() === trace.entityName.toLowerCase(),
    );
    const prepared = storedTraces.get(trace.traceId);
    const storedOutputText = prepared?.outputText ?? trace.outputText;
    const storedSteps = prepared?.steps ?? trace.steps;
    await db.insert(projectAgentRun).values({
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
    tracesAccepted++;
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
}

export async function receiveMonitoringSignals(
  deps: MonitoringControllerDeps,
  id: string,
  presented: string,
  payloadDigest: string,
  signals: MonitoringSignal[],
) {
  if (!(await authenticateHook(deps.database, id, presented))) {
    throw new CommandError("not-found", "Webhook not found");
  }
  const storedContexts = await prepareSignalContexts(signals);
  const result = await deps.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const hook = await lockAuthenticatedHookIn(db, deps.signingKey, id, presented, "secret");
    if (!(await consumeRateLimitToken(db, id))) {
      return {
        projectId: hook.projectId,
        limited: true,
        accepted: 0,
        duplicates: 0,
        ignored: 0,
      };
    }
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

export async function receiveOtelPayload(
  deps: MonitoringControllerDeps,
  id: string,
  presented: string,
  payloadDigest: string,
  rawPayload: unknown,
  authKind: "secret" | "deploy-bearer" = "secret",
) {
  const [preview] = await deps.database.db
    .select({
      projectId: monitoringHook.projectId,
      version: monitoringHook.version,
      digest: monitoringHook.secretDigest,
      enabled: monitoringHook.enabled,
      captureOtelPayloads: monitoringHook.captureOtelPayloads,
    })
    .from(monitoringHook)
    .where(eq(monitoringHook.id, id));
  const previewDigest =
    preview && authKind === "deploy-bearer"
      ? expectedDeployOtelDigest(deps.signingKey, preview, id)
      : (preview?.digest ?? ZERO_DIGEST);
  if (!preview?.enabled || !matchesDigest(previewDigest, presented)) {
    throw new CommandError("not-found", "Webhook not found");
  }

  let capturePayloads = preview.captureOtelPayloads;
  for (let attempt = 0; attempt < 2; attempt++) {
    const parsed = parseOtlpTraces(rawPayload, { capturePayloads });
    const [storedContexts, storedTraces] = await Promise.all([
      prepareSignalContexts(parsed.signals),
      prepareTraceBlobs(parsed.agentTraces),
    ]);
    const outcome = await deps.database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const hook = await lockAuthenticatedHookIn(db, deps.signingKey, id, presented, authKind);
      if (hook.captureOtelPayloads !== capturePayloads) {
        return { retryCapture: hook.captureOtelPayloads } as const;
      }
      if (!(await consumeRateLimitToken(db, id))) {
        return {
          projectId: hook.projectId,
          limited: true,
          incidentsAccepted: 0,
          tracesAccepted: 0,
        };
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
