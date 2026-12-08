import { createHmac } from "node:crypto";
import { and, asc, desc, eq, sql as query } from "drizzle-orm";
import type { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { auditEvent, monitoringHook, monitoringIncident, projectAgentRun } from "#db/schema";
import {
  defaultAutofixInstructions,
  monitoringChange,
  monitoringSave,
  monitoringView,
} from "#domain/conversation/monitoring";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  hasProjectDevelopmentAuthorityIn,
  inputAssignmentsIn,
  manageMonitoringIn,
  monitoringAuthorityIn,
  retainedInputAssignments,
  validateInputAssignmentsIn,
} from "./authority";
import {
  authenticateDeployOtelHook,
  authenticateHook,
  type MonitoringControllerDeps,
  type MonitoringDatabase,
  receiveMonitoringSignals,
  receiveOtelPayload,
} from "./controller-ingest";
import { type MonitoringSignal, monitoringDigest } from "./payload";

function hookKey(signingKey: string, id: string, commandId: string) {
  return createHmac("sha256", signingKey)
    .update(`kabiro-monitoring-key-v1:${id}:${commandId}`)
    .digest("base64url");
}

function hookWebhookUrl(origin: string, signingKey: string, id: string, commandId: string) {
  return `${origin}/hooks/inputs/${id}/${hookKey(signingKey, id, commandId)}`;
}

async function replayCommandIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId: string,
  hookId: string,
  commandId: string,
  action: string,
  input: unknown,
) {
  const db = drizzleTransaction(sql);
  await db.execute(
    query`SELECT pg_advisory_xact_lock(hashtextextended(${`monitoring-command:${commandId}`}, 0))`,
  );
  const [old] = await db
    .select({
      userId: auditEvent.actorId,
      projectId: auditEvent.scopeId,
      payload: auditEvent.payload,
    })
    .from(auditEvent)
    .where(eq(auditEvent.dedupeKey, `monitoring.command:${commandId}`));
  if (
    old &&
    (old.userId !== userId ||
      old.projectId !== projectId ||
      old.payload["hookId"] !== hookId ||
      old.payload["action"] !== action ||
      old.payload["inputDigest"] !== monitoringDigest(input))
  )
    throw new CommandError("conflict", "Webhook command identity was reused with different input");
  return Boolean(old);
}

async function recordCommandIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId: string,
  hookId: string,
  commandId: string,
  action: "save" | "rotate" | "disable",
  input: unknown,
) {
  await drizzleTransaction(sql)
    .insert(auditEvent)
    .values({
      id: commandId,
      kind: "monitoring.command",
      scopeType: "project",
      scopeId: projectId,
      dedupeKey: `monitoring.command:${commandId}`,
      actorId: userId,
      payload: {
        hookId,
        action,
        inputDigest: monitoringDigest(input),
      },
    });
}

async function isDelegationCurrent(
  database: MonitoringDatabase,
  sql: DatabaseTransaction,
  projectId: string,
  hook: {
    enabled: boolean;
    delegatedBy: string;
    delegation: string;
  },
  assignments: ReturnType<typeof retainedInputAssignments>,
): Promise<boolean> {
  if (!hook.enabled) return false;
  try {
    await manageMonitoringIn(
      sql,
      hook.delegatedBy,
      projectId,
      hook.delegation === "prepare-ticket" ? "prepare-ticket" : "application-fix-and-delivery",
    );
    await validateInputAssignmentsIn(database, sql, assignments, projectId, hook.delegatedBy);
    return true;
  } catch (cause) {
    if (!(cause instanceof CommandError)) throw cause;
    return false;
  }
}

async function viewMonitoring(deps: MonitoringControllerDeps, projectId: string, userId: string) {
  return deps.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const manager = await projectAuthorityIn(sql, userId, projectId);
    const developer = await hasProjectDevelopmentAuthorityIn(sql, userId, projectId);
    const hooks = await db
      .select({
        id: monitoringHook.id,
        name: monitoringHook.name,
        version: monitoringHook.version,
        enabled: monitoringHook.enabled,
        receivedCount: monitoringHook.receivedCount,
        receivedWindow: query<string>`${monitoringHook.receivedWindow}::text`,
        captureOtelPayloads: monitoringHook.captureOtelPayloads,
        delegatedBy: monitoringHook.delegatedBy,
        policyId: monitoringHook.policyId,
        sourceAssignments: monitoringHook.sourceAssignments,
        connectionIds: monitoringHook.sourceIds,
        instructions: query<string>`coalesce(${monitoringHook.instructions},${defaultAutofixInstructions})`,
        delegation: monitoringHook.delegation,
      })
      .from(monitoringHook)
      .where(eq(monitoringHook.projectId, projectId))
      .orderBy(asc(monitoringHook.name), asc(monitoringHook.id));

    const checked = [];
    for (const hook of hooks) {
      const assignments = retainedInputAssignments({
        sourceAssignments: hook.sourceAssignments,
      });
      const delegationCurrent = await isDelegationCurrent(
        deps.database,
        sql,
        projectId,
        hook,
        assignments,
      );
      checked.push({
        ...hook,
        lastReceivedAt: hook.receivedCount > 0 ? hook.receivedWindow : null,
        sourceIds: assignments.map((source) => source.connectionId),
        connectionIds: hook.connectionIds,
        delegationCurrent,
      });
    }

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

    return monitoringView.parse({
      canManage: manager,
      canDelegate: manager && developer,
      canDisable: manager,
      prodTraceCount: traceStat?.count ?? 0,
      hooks: checked,
      incidents,
    });
  });
}

async function saveMonitoringHook(
  deps: MonitoringControllerDeps,
  projectId: string,
  userId: string,
  value: z.input<typeof monitoringSave>,
) {
  const input = monitoringSave.parse(value);
  return deps.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await manageMonitoringIn(sql, userId, projectId, input.delegation);
    const replay = await replayCommandIn(
      sql,
      userId,
      projectId,
      input.id,
      input.commandId,
      "save",
      input,
    );
    const [old] = await db
      .select({
        projectId: monitoringHook.projectId,
        version: monitoringHook.version,
        digest: monitoringHook.secretDigest,
      })
      .from(monitoringHook)
      .where(eq(monitoringHook.id, input.id))
      .for("update");
    if (old && old.projectId !== projectId)
      throw new CommandError("not-found", "Webhook not found");
    const secret = hookKey(deps.signingKey, input.id, input.commandId);
    if (replay)
      return {
        url:
          old?.digest === monitoringDigest(secret)
            ? hookWebhookUrl(deps.origin, deps.signingKey, input.id, input.commandId)
            : null,
      };
    if ((old?.version ?? 0) !== input.expectedVersion)
      throw new CommandError("conflict", "Webhook changed. Reload before saving");
    const assignments = await inputAssignmentsIn(
      deps.database,
      sql,
      input.connectionIds,
      projectId,
      userId,
    );
    if (input.delegation === "application-fix-and-delivery" && !assignments.length)
      throw new CommandError("conflict", "Automatic fixes require a connected read-only source");
    const policyId = crypto.randomUUID();
    if (old)
      await db
        .update(monitoringHook)
        .set({
          name: input.name,
          enabled: input.enabled,
          policyId,
          delegatedBy: userId,
          delegation: input.delegation,
          instructions: input.instructions,
          captureOtelPayloads: input.captureOtelPayloads,
          sourceIds: input.connectionIds,
          sourceAssignments: assignments,
          version: query<number>`${monitoringHook.version}+1`,
        })
        .where(eq(monitoringHook.id, input.id));
    else
      await db.insert(monitoringHook).values({
        id: input.id,
        projectId,
        name: input.name,
        enabled: input.enabled,
        version: 1,
        secretDigest: monitoringDigest(secret),
        policyId,
        delegatedBy: userId,
        delegation: input.delegation,
        instructions: input.instructions,
        captureOtelPayloads: input.captureOtelPayloads,
        sourceIds: input.connectionIds,
        sourceAssignments: assignments,
      });
    await recordCommandIn(sql, userId, projectId, input.id, input.commandId, "save", input);
    return {
      url: old ? null : hookWebhookUrl(deps.origin, deps.signingKey, input.id, input.commandId),
    };
  });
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
    const replay = await replayCommandIn(
      sql,
      userId,
      projectId,
      id,
      input.commandId,
      action,
      input,
    );
    const [old] = await db
      .select({ version: monitoringHook.version, digest: monitoringHook.secretDigest })
      .from(monitoringHook)
      .where(and(eq(monitoringHook.id, id), eq(monitoringHook.projectId, projectId)))
      .for("update");
    if (!old) throw new CommandError("not-found", "Webhook not found");
    const secret = hookKey(deps.signingKey, id, input.commandId);
    if (replay)
      return {
        url:
          action === "rotate" && old.digest === monitoringDigest(secret)
            ? hookWebhookUrl(deps.origin, deps.signingKey, id, input.commandId)
            : null,
      };
    if (old.version !== input.expectedVersion)
      throw new CommandError("conflict", "Webhook changed. Reload before changing it");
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
    await recordCommandIn(sql, userId, projectId, id, input.commandId, action, input);
    return {
      url:
        action === "rotate"
          ? hookWebhookUrl(deps.origin, deps.signingKey, id, input.commandId)
          : null,
    };
  });
}

async function ensureDefaultOtelHook(
  deps: MonitoringControllerDeps,
  projectId: string,
  userId: string,
): Promise<{ id: string; version: number } | null> {
  return deps.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [existing] = await db
      .select({ id: monitoringHook.id, version: monitoringHook.version })
      .from(monitoringHook)
      .where(and(eq(monitoringHook.projectId, projectId), eq(monitoringHook.enabled, true)))
      .limit(1);
    if (existing) return existing;

    const hookId = crypto.randomUUID();
    const commandId = crypto.randomUUID();
    const policyId = crypto.randomUUID();
    await db.insert(monitoringHook).values({
      id: hookId,
      projectId,
      name: "System Studio OTLP",
      enabled: true,
      version: 1,
      secretDigest: monitoringDigest(hookKey(deps.signingKey, hookId, commandId)),
      policyId,
      delegatedBy: userId,
      delegation: "prepare-ticket",
      instructions: defaultAutofixInstructions,
      captureOtelPayloads: false,
      sourceIds: [],
      sourceAssignments: [],
    });
    return { id: hookId, version: 1 };
  });
}

export function createMonitoringController(
  database: MonitoringDatabase,
  signingKey: string,
  origin: string,
  wake: (projectId: string) => void,
) {
  const deps: MonitoringControllerDeps = { database, signingKey, origin, wake };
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
    ensureDefaultOtelHook: (projectId: string, userId: string) =>
      ensureDefaultOtelHook(deps, projectId, userId),
    authenticate: (id: string, presented: string) => authenticateHook(database, id, presented),
    authenticateDeployOtel: (id: string, presented: string) =>
      authenticateDeployOtelHook(database, signingKey, id, presented),
    receive: (id: string, presented: string, payloadDigest: string, signals: MonitoringSignal[]) =>
      receiveMonitoringSignals(deps, id, presented, payloadDigest, signals),
    receiveOtel: (
      id: string,
      presented: string,
      payloadDigest: string,
      rawPayload: unknown,
      authKind: "secret" | "deploy-bearer" = "secret",
    ) => receiveOtelPayload(deps, id, presented, payloadDigest, rawPayload, authKind),
  };
}
