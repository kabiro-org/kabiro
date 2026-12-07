import { timingSafeEqual } from "node:crypto";
import { and, count, eq, inArray, lt, or, sql as query } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import {
  monitoringHook,
  monitoringIncident,
  project,
  projectAgent,
  projectAgentRun,
} from "#db/schema";
import { slugifyAgentName } from "#domain/project/agents";
import { CommandError } from "../command-error";
import type { MonitoringControllerDeps, MonitoringDatabase } from "./controller-hooks";
import {
  deriveDeployOtelToken,
  mergeObservedOtelTopology,
  type OtelAgentTrace,
  type OtelServiceTopologyDelta,
  parseOtlpTraces,
} from "./otel";
import { type MonitoringSignal, monitoringDigest } from "./payload";

type DrizzleTx = ReturnType<typeof drizzleTransaction>;

export async function authenticateHook(
  database: MonitoringDatabase,
  id: string,
  presented: string,
) {
  const [hook] = await database.db
    .select({ digest: monitoringHook.secretDigest, enabled: monitoringHook.enabled })
    .from(monitoringHook)
    .where(eq(monitoringHook.id, id));
  const expected = Buffer.from(hook?.digest ?? "0".repeat(64), "hex");
  const candidate = Buffer.from(monitoringDigest(presented), "hex");
  return Boolean(timingSafeEqual(expected, candidate) && hook?.enabled);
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
  const expected = Buffer.from(
    monitoringDigest(
      deriveDeployOtelToken({
        signingKey,
        projectId: hook.projectId,
        hookId: id,
        hookVersion: hook.version,
      }),
    ),
    "hex",
  );
  const candidate = Buffer.from(monitoringDigest(presented), "hex");
  return timingSafeEqual(expected, candidate);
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
          inArray(monitoringIncident.state, ["queued", "diagnosing", "implementing"]),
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

    await db.insert(monitoringIncident).values({
      id: crypto.randomUUID(),
      hookId,
      projectId: hook.projectId,
      policyId: hook.policyId,
      policySnapshot: {
        delegatedBy: hook.delegatedBy,
        delegation: hook.delegation,
        instructions: hook.instructions,
        captureOtelPayloads: hook.captureOtelPayloads,
        sourceIds: hook.sourceIds,
        sourceAssignments: hook.sourceAssignments,
      },
      hookVersion: hook.version,
      fingerprint: signal.fingerprint,
      payloadDigest,
      title: signal.title,
      reference: signal.reference,
      context: signal.context,
    });
    accepted++;
  }

  return { accepted, duplicates, ignored };
}

async function ingestProductionTraces(
  db: DrizzleTx,
  projectId: string,
  agentTraces: readonly OtelAgentTrace[],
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
      outputText: trace.outputText,
      errorMessage: trace.errorMessage,
      modelId: trace.modelId,
      durationMs: trace.durationMs,
      inputTokens: trace.inputTokens,
      outputTokens: trace.outputTokens,
      steps: trace.steps,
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
  const result = await deps.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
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
    if (
      !hook?.enabled ||
      !timingSafeEqual(
        Buffer.from(hook.digest, "hex"),
        Buffer.from(monitoringDigest(presented), "hex"),
      )
    )
      throw new CommandError("not-found", "Webhook not found");

    const allowed = await consumeRateLimitToken(db, id);
    if (!allowed)
      return {
        projectId: hook.projectId,
        limited: true,
        accepted: 0,
        duplicates: 0,
        ignored: 0,
      };

    const counts = await ingestIncidentSignals(db, hook, id, payloadDigest, signals, true);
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
  const result = await deps.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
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
        ? monitoringDigest(
            deriveDeployOtelToken({
              signingKey: deps.signingKey,
              projectId: hook.projectId,
              hookId: id,
              hookVersion: hook.version,
            }),
          )
        : (hook?.digest ?? "0".repeat(64));
    if (
      !hook?.enabled ||
      !timingSafeEqual(
        Buffer.from(expectedDigest, "hex"),
        Buffer.from(monitoringDigest(presented), "hex"),
      )
    )
      throw new CommandError("not-found", "Webhook not found");

    const allowed = await consumeRateLimitToken(db, id);
    if (!allowed) {
      return {
        projectId: hook.projectId,
        limited: true,
        incidentsAccepted: 0,
        tracesAccepted: 0,
      };
    }

    const parsed = parseOtlpTraces(rawPayload, {
      capturePayloads: hook.captureOtelPayloads,
    });
    const incidentCounts = await ingestIncidentSignals(
      db,
      hook,
      id,
      payloadDigest,
      parsed.signals,
      false,
    );
    const tracesAccepted = await ingestProductionTraces(db, hook.projectId, parsed.agentTraces);
    await upsertObservedOtelTopology(db, hook.projectId, parsed.serviceTelemetry);

    return {
      projectId: hook.projectId,
      limited: false,
      incidentsAccepted: incidentCounts.accepted,
      tracesAccepted,
    };
  });
  if (result.incidentsAccepted > 0) deps.wake(result.projectId);
  return result;
}
