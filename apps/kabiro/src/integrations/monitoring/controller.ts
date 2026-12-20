import { createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, count, desc, eq, inArray, sql as query } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { monitoringHook, monitoringIncident, project } from "#db/schema";
import {
  defaultInputInstructions,
  type MonitoringView,
  monitoringChange,
  monitoringSave,
} from "#domain/monitoring";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import {
  ACTIVE_INCIDENT_STATES,
  inputAssignmentsIn,
  manageMonitoringIn,
  monitoringAuthorityIn,
  retainedInputAssignments,
} from "./authority";
import { mergeObservedOtelTopology, type OtelServiceTopologyDelta, parseOtlpTraces } from "./otel";
import { type MonitoringSignal, monitoringDigest } from "./payload";
import { createMonitoringRateLimiter, type MonitoringRateLimiter } from "./rate-limit";

export type MonitoringControllerOptions = { rateLimiter?: MonitoringRateLimiter };
export type AuthenticatedHookPreview = {
  readonly projectId: string;
  readonly version: number;
  readonly delegatedBy: string;
  readonly instructions: string | null;
  readonly sourceAssignments: typeof monitoringHook.$inferSelect.sourceAssignments;
};

const ZERO_DIGEST = "0".repeat(64);
const matchesDigest = (expectedHex: string, presented: string) =>
  timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(monitoringDigest(presented), "hex"));
const scopes = (projectId: string, list: readonly ("inbox" | "system" | "inputs")[]) =>
  list.map((scope) => ({ projectId, scope }));

async function admitFreshSignals(
  db: DbExecutor,
  hookId: string,
  fresh: readonly { signal: MonitoringSignal; occurrences: number }[],
  throwOnQueueFull: boolean,
) {
  if (!fresh.length) return { admitted: [], extraDuplicates: 0 };
  const [q] = await db
    .select({ count: count() })
    .from(monitoringIncident)
    .where(
      and(
        eq(monitoringIncident.hookId, hookId),
        inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
      ),
    );
  let queued = Number(q?.count ?? 0);
  let extraDuplicates = 0;
  const admitted: { signal: MonitoringSignal; occurrences: number }[] = [];
  for (const c of fresh) {
    if (queued >= 50) {
      if (throwOnQueueFull)
        throw new CommandError(
          "conflict",
          "This Input has 50 unsettled requests. Resolve them before sending more",
        );
      break;
    }
    admitted.push(c);
    extraDuplicates += c.occurrences - 1;
    queued++;
  }
  return { admitted, extraDuplicates };
}

async function ingestIncidentSignals(
  db: DbExecutor,
  hook: AuthenticatedHookPreview,
  hookId: string,
  signals: readonly MonitoringSignal[],
  throwOnQueueFull: boolean,
) {
  const active = signals.filter((s) => !s.ignored);
  const ignored = signals.length - active.length;
  if (!active.length) return { accepted: 0, duplicates: 0, ignored };

  const grouped = new Map<string, { signal: MonitoringSignal; occurrences: number }>();
  for (const s of active) {
    const cur = grouped.get(s.fingerprint);
    if (cur) cur.occurrences++;
    else grouped.set(s.fingerprint, { signal: s, occurrences: 1 });
  }
  const existingSet = new Set(
    (
      await db
        .select({ fingerprint: monitoringIncident.fingerprint })
        .from(monitoringIncident)
        .where(
          and(
            eq(monitoringIncident.hookId, hookId),
            inArray(monitoringIncident.fingerprint, [...grouped.keys()]),
          ),
        )
    ).map((r) => r.fingerprint),
  );
  let duplicates = 0;
  const toUpsert: Array<{ signal: MonitoringSignal; occurrences: number }> = [];
  const fresh: Array<{ signal: MonitoringSignal; occurrences: number }> = [];
  for (const [fp, entry] of grouped) {
    if (existingSet.has(fp)) {
      duplicates += entry.occurrences;
      toUpsert.push(entry);
    } else fresh.push(entry);
  }
  const { admitted, extraDuplicates } = await admitFreshSignals(
    db,
    hookId,
    fresh,
    throwOnQueueFull,
  );
  toUpsert.push(...admitted);
  duplicates += extraDuplicates;

  let accepted = 0;
  if (toUpsert.length) {
    const rows = await db
      .insert(monitoringIncident)
      .values(
        toUpsert.map(({ signal, occurrences }) => ({
          id: crypto.randomUUID(),
          hookId,
          projectId: hook.projectId,
          fingerprint: signal.fingerprint,
          title: signal.title,
          reference: signal.reference,
          occurrences,
          context: signal.context,
        })),
      )
      .onConflictDoUpdate({
        target: [monitoringIncident.hookId, monitoringIncident.fingerprint],
        set: {
          occurrences: query<number>`${monitoringIncident.occurrences} + excluded.occurrences`,
          lastSeenAt: query<Date>`now()`,
        },
      })
      .returning({
        fingerprint: monitoringIncident.fingerprint,
        inserted: query<boolean>`(xmax = 0)`,
      });
    for (const row of rows) {
      if (row.inserted) accepted++;
      else if (!existingSet.has(row.fingerprint)) duplicates++;
    }
  }
  if (accepted > 0 || duplicates > 0)
    await notifyInvalidation(db, scopes(hook.projectId, ["inbox", "system", "inputs"]));
  return { accepted, duplicates, ignored };
}

export function createMonitoringController(
  database: ReturnType<typeof createDatabase>,
  signingKey: string,
  origin: string,
  wake: (projectId: string) => void,
  options?: MonitoringControllerOptions,
) {
  const hookLocks = createKeyedQueue();
  const rateLimiter = options?.rateLimiter ?? createMonitoringRateLimiter();
  const authorityIn = (db: DbExecutor, incidentId: string) =>
    monitoringAuthorityIn(database, db, incidentId);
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
        version: monitoringHook.version,
        digest: monitoringHook.secretDigest,
        enabled: monitoringHook.enabled,
        delegatedBy: monitoringHook.delegatedBy,
        instructions: monitoringHook.instructions,
        sourceAssignments: monitoringHook.sourceAssignments,
      })
      .from(monitoringHook)
      .where(eq(monitoringHook.id, id));
    if (!matchesDigest(hook?.digest ?? ZERO_DIGEST, presented) || !hook?.enabled) return null;
    const { digest: _d, enabled: _e, ...preview } = hook;
    return preview;
  }

  async function requireAuth(id: string, presented: string, pre?: AuthenticatedHookPreview) {
    const auth = pre ?? (await authenticate(id, presented));
    if (!auth) throw new CommandError("not-found", "Webhook not found");
    return auth;
  }

  const writeHook = async (
    db: DbExecutor,
    projectId: string,
    input: z.output<typeof monitoringSave>,
    existing: boolean,
    fields: {
      name: string;
      enabled: boolean;
      delegatedBy: string;
      instructions: string | null;
      sourceAssignments: Awaited<ReturnType<typeof inputAssignmentsIn>>;
    },
  ) => {
    if (existing) {
      const [updated] = await db
        .update(monitoringHook)
        .set({ ...fields, version: query<number>`${monitoringHook.version}+1` })
        .where(
          and(
            eq(monitoringHook.id, input.id),
            eq(monitoringHook.projectId, projectId),
            eq(monitoringHook.version, input.expectedVersion),
          ),
        )
        .returning({ id: monitoringHook.id });
      if (!updated) throw new CommandError("conflict", "Webhook changed. Reload before saving");
      return;
    }
    try {
      await db.insert(monitoringHook).values({
        ...fields,
        id: input.id,
        projectId,
        version: 1,
        secretDigest: monitoringDigest(hookKey(input.id, input.commandId)),
      });
    } catch (cause) {
      if (isUniqueViolation(cause))
        throw new CommandError("conflict", "Webhook changed. Reload before saving");
      throw cause;
    }
  };

  return {
    authorityIn,
    authorize: (incidentId: string) => authorityIn(database.db, incidentId),
    authenticate,
    resetRateLimit: (hookId?: string) => rateLimiter.reset(hookId),

    async view(projectId: string, userId: string): Promise<MonitoringView> {
      const canManage = await projectAuthorityIn(database.db, userId, projectId);
      const [hooks, incidents] = await Promise.all([
        database.db
          .select({
            id: monitoringHook.id,
            name: monitoringHook.name,
            version: monitoringHook.version,
            enabled: monitoringHook.enabled,
            delegatedBy: monitoringHook.delegatedBy,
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
      ]);
      return {
        canManage,
        hooks: hooks.map(({ sourceAssignments, ...hook }) => ({
          ...hook,
          lastReceivedAt: rateLimiter.lastReceivedAt(hook.id),
          connectionIds: retainedInputAssignments({ sourceAssignments }).map((s) => s.connectionId),
        })),
        incidents,
      };
    },

    async save(projectId: string, userId: string, value: z.input<typeof monitoringSave>) {
      const input = monitoringSave.parse(value);
      return database.db.transaction(async (db) => {
        await manageMonitoringIn(db, userId, projectId);
        const [old] = await db
          .select({ projectId: monitoringHook.projectId, version: monitoringHook.version })
          .from(monitoringHook)
          .where(eq(monitoringHook.id, input.id));
        if (old && old.projectId !== projectId)
          throw new CommandError("not-found", "Webhook not found");
        if ((old?.version ?? 0) !== input.expectedVersion)
          throw new CommandError("conflict", "Webhook changed. Reload before saving");
        await writeHook(db, projectId, input, Boolean(old), {
          name: input.name,
          enabled: input.enabled,
          delegatedBy: userId,
          instructions: input.instructions,
          sourceAssignments: await inputAssignmentsIn(
            database,
            db,
            input.connectionIds,
            projectId,
            userId,
          ),
        });
        await notifyInvalidation(db, scopes(projectId, ["inbox", "system", "inputs"]));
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
      return database.db.transaction(async (db) => {
        await projectAuthorityIn(db, userId, projectId, true);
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
          const [exists] = await db
            .select({ id: monitoringHook.id })
            .from(monitoringHook)
            .where(and(eq(monitoringHook.id, id), eq(monitoringHook.projectId, projectId)));
          if (!exists) throw new CommandError("not-found", "Webhook not found");
          throw new CommandError("conflict", "Webhook changed. Reload before changing it");
        }
        await notifyInvalidation(db, scopes(projectId, ["inbox", "system", "inputs"]));
        return { url: action === "rotate" ? hookUrl(id, input.commandId) : null };
      });
    },

    async receive(
      id: string,
      presented: string,
      signals: MonitoringSignal[],
      pre?: AuthenticatedHookPreview,
    ) {
      const auth = await requireAuth(id, presented, pre);
      if (!rateLimiter.consume(id))
        return { projectId: auth.projectId, limited: true, accepted: 0, duplicates: 0, ignored: 0 };
      const res = await hookLocks.run(id, () =>
        database.db.transaction(async (db) => ({
          projectId: auth.projectId,
          limited: false,
          ...(await ingestIncidentSignals(db, auth, id, signals, true)),
        })),
      );
      if (res.accepted) wake(res.projectId);
      return res;
    },

    async receiveOtel(
      id: string,
      presented: string,
      rawPayload: unknown,
      pre?: AuthenticatedHookPreview,
    ) {
      const preview = await requireAuth(id, presented, pre);
      if (!rateLimiter.consume(id))
        return {
          projectId: preview.projectId,
          limited: true,
          incidentsAccepted: 0,
          servicesObserved: 0,
        };
      const parsed = parseOtlpTraces(rawPayload);
      const outcome = await hookLocks.run(preview.projectId, () =>
        database.db.transaction(async (db) => {
          const counts = await ingestIncidentSignals(db, preview, id, parsed.signals, false);
          if (parsed.serviceTelemetry.services.length || parsed.serviceTelemetry.edges.length) {
            const [existing] = await db
              .select({ otelTopology: project.otelTopology })
              .from(project)
              .where(eq(project.id, preview.projectId))
              .limit(1);
            const merged = mergeObservedOtelTopology(
              (existing?.otelTopology ?? undefined) as OtelServiceTopologyDelta | undefined,
              parsed.serviceTelemetry,
            );
            if (!Bun.deepEquals(merged, existing?.otelTopology ?? null)) {
              await db
                .update(project)
                .set({ otelTopology: merged, updatedAt: new Date() })
                .where(eq(project.id, preview.projectId));
              await notifyInvalidation(db, scopes(preview.projectId, ["system", "inputs"]));
            }
          }
          return {
            projectId: preview.projectId,
            limited: false,
            incidentsAccepted: counts.accepted,
            servicesObserved: parsed.serviceTelemetry.services.length,
          };
        }),
      );
      if (outcome.incidentsAccepted > 0) wake(outcome.projectId);
      return outcome;
    },
  };
}
