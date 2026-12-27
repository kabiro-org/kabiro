import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, count, desc, eq, inArray, sql as query } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { getLibraryItemIn } from "#db/library-item";
import { monitoringHook, monitoringIncident, project } from "#db/schema";
import { defaultInputInstructions, type MonitoringView, monitoringSave } from "#domain/monitoring";
import { resolveScopedChoice } from "#domain/schema-primitives";
import type { MCPAssignment } from "#domain/skills-and-mcp";
import { projectAccessIn, projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import {
  createMCPLibrary,
  filterAllowedTools,
  parseCurrentMCPDefinition,
  toMCPConnection,
} from "../mcp/library-service";
import { mergeObservedOtelTopology, type OtelServiceTopologyDelta, parseOtlpTraces } from "./otel";
import { type MonitoringSignal, monitoringDigest } from "./payload";
import { createMonitoringRateLimiter, type MonitoringRateLimiter } from "./rate-limit";

type Database = ReturnType<typeof createDatabase>;
export type MonitoringControllerOptions = { rateLimiter?: MonitoringRateLimiter };
export type AuthenticatedHookPreview = {
  readonly projectId: string;
  readonly delegatedBy: string;
  readonly instructions: string | null;
  readonly sourceAssignments: typeof monitoringHook.$inferSelect.sourceAssignments;
};

export const ACTIVE_INCIDENT_STATES = ["queued", "diagnosing"] as const;
const ZERO_DIGEST = "0".repeat(64);
const matchesDigest = (expectedHex: string, presented: string) =>
  timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(monitoringDigest(presented), "hex"));
export const monitoringScopes = (
  projectId: string,
  scopes: readonly ("inbox" | "system" | "inputs")[] = ["inbox", "system", "inputs"],
) => scopes.map((scope) => ({ projectId, scope }));

async function resolveSharedAssignments(
  database: Database,
  db: DbExecutor,
  connectionIds: readonly string[],
  projectId: string,
  userId: string,
  skipUnavailable = false,
): Promise<MCPAssignment[]> {
  if (!connectionIds.length) return [];
  const lib = createMCPLibrary(database);
  const out: MCPAssignment[] = [];
  for (const connectionId of connectionIds) {
    try {
      const row = await getLibraryItemIn(db, "mcp", connectionId);
      if (!row || row.scope === "personal")
        throw new CommandError(
          "conflict",
          "Inputs use Project or Kabiro connections, never personal credentials",
        );
      const [conn, def] = [toMCPConnection(row), parseCurrentMCPDefinition(row)];
      if (!def) throw new CommandError("not-found", "MCP definition not found");
      await lib.usableIn(db, conn, projectId, userId, row);
      if (!def.content.roles.includes("planning") || !def.content.roles.includes("build"))
        throw new CommandError("conflict", "Enable this source for both planning and Build work");
      const tools = filterAllowedTools(conn.tools, conn.allowedTools);
      if (!tools.length)
        throw new CommandError("conflict", "Enable at least one source tool first");
      out.push({ connectionId, name: def.content.name, tools });
    } catch (cause) {
      if (!skipUnavailable || !(cause instanceof CommandError)) throw cause;
    }
  }
  return out;
}

export async function monitoringAuthorityIn(
  database: Database,
  db: DbExecutor,
  incidentId: string,
) {
  const [row] = await db
    .select({
      id: monitoringIncident.id,
      projectId: monitoringIncident.projectId,
      hookId: monitoringHook.id,
      hookProjectId: monitoringHook.projectId,
      hookEnabled: monitoringHook.enabled,
      userId: monitoringHook.delegatedBy,
      sourceAssignments: monitoringHook.sourceAssignments,
      instructions: query<string>`coalesce(${monitoringHook.instructions},${defaultInputInstructions})`,
    })
    .from(monitoringIncident)
    .innerJoin(monitoringHook, eq(monitoringHook.id, monitoringIncident.hookId))
    .where(
      and(
        eq(monitoringIncident.id, incidentId),
        inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
      ),
    );
  if (!row) throw new CommandError("not-found", "Monitoring incident not found");
  if (!row.hookId || row.hookProjectId !== row.projectId || !row.hookEnabled || !row.userId)
    throw new CommandError("conflict", "Monitoring delegation changed or was disabled");
  const access = await projectAccessIn(db, row.userId, row.projectId);
  if (!access.manage) throw new CommandError("forbidden", "Project Manager access required");
  const assignments = await resolveSharedAssignments(
    database,
    db,
    (row.sourceAssignments ?? []).map((s) => s.connectionId),
    row.projectId,
    row.userId,
  );
  return {
    id: row.id,
    projectId: row.projectId,
    userId: row.userId,
    codeAccess: access.develop,
    sourceIds: assignments.map((s) => s.connectionId),
    instructions: row.instructions,
    assignments,
  };
}

function selectUpsertBatch(
  grouped: Map<string, { signal: MonitoringSignal; occurrences: number }>,
  existing: Set<string>,
  queuedStart: number,
  throwOnQueueFull: boolean,
) {
  let [queued, duplicates] = [queuedStart, 0];
  const toUpsert: Array<{ signal: MonitoringSignal; occurrences: number }> = [];
  for (const [fp, entry] of grouped) {
    if (existing.has(fp)) {
      duplicates += entry.occurrences;
      toUpsert.push(entry);
    } else if (queued < 50) {
      queued++;
      duplicates += entry.occurrences - 1;
      toUpsert.push(entry);
    } else if (throwOnQueueFull) {
      throw new CommandError(
        "conflict",
        "This Input has 50 unsettled requests. Resolve them before sending more",
      );
    }
  }
  return { toUpsert, duplicates };
}

async function ingestSignals(
  db: DbExecutor,
  projectId: string,
  hookId: string,
  signals: readonly MonitoringSignal[],
  throwOnQueueFull: boolean,
) {
  const active = signals.filter((s) => !s.ignored);
  const ignored = signals.length - active.length;
  if (!active.length) return { accepted: 0, duplicates: 0, ignored };
  const grouped = new Map<string, { signal: MonitoringSignal; occurrences: number }>();
  for (const signal of active) {
    const cur = grouped.get(signal.fingerprint);
    if (cur) cur.occurrences += 1;
    else grouped.set(signal.fingerprint, { signal, occurrences: 1 });
  }
  const [existingRows, [q]] = await Promise.all([
    db
      .select({ fingerprint: monitoringIncident.fingerprint })
      .from(monitoringIncident)
      .where(
        and(
          eq(monitoringIncident.hookId, hookId),
          inArray(monitoringIncident.fingerprint, [...grouped.keys()]),
        ),
      ),
    db
      .select({ count: count() })
      .from(monitoringIncident)
      .where(
        and(
          eq(monitoringIncident.hookId, hookId),
          inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
        ),
      ),
  ]);
  const existing = new Set(existingRows.map((r) => r.fingerprint));
  const batch = selectUpsertBatch(grouped, existing, Number(q?.count ?? 0), throwOnQueueFull);
  let [accepted, duplicates] = [0, batch.duplicates];
  if (batch.toUpsert.length) {
    const rows = await db
      .insert(monitoringIncident)
      .values(
        batch.toUpsert.map(({ signal, occurrences }) => ({
          id: crypto.randomUUID(),
          hookId,
          projectId,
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
      else if (!existing.has(row.fingerprint)) duplicates++;
    }
  }
  if (accepted > 0 || duplicates > 0) await notifyInvalidation(db, monitoringScopes(projectId));
  return { accepted, duplicates, ignored };
}

export function createMonitoringController(
  database: Database,
  origin: string,
  wake: (projectId: string) => void,
  options?: MonitoringControllerOptions,
) {
  const hookLocks = createKeyedQueue();
  const rateLimiter = options?.rateLimiter ?? createMonitoringRateLimiter();
  const newHookKey = () => randomBytes(32).toString("base64url");
  const hookUrl = (id: string, key: string) => `${origin}/hooks/inputs/${id}/${key}`;

  async function authenticate(
    id: string,
    presented: string,
  ): Promise<AuthenticatedHookPreview | null> {
    const [hook] = await database.db
      .select({
        projectId: monitoringHook.projectId,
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

  const requireHookAuth = async (id: string, presented: string, pre?: AuthenticatedHookPreview) => {
    const auth = pre ?? (await authenticate(id, presented));
    if (!auth) throw new CommandError("not-found", "Webhook not found");
    return auth;
  };

  return {
    authorize: (incidentId: string) => monitoringAuthorityIn(database, database.db, incidentId),
    authenticate,
    resetRateLimit: (hookId?: string) => rateLimiter.reset(hookId),

    async view(projectId: string, userId: string): Promise<MonitoringView> {
      const canManage = await projectAuthorityIn(database.db, userId, projectId);
      const [hooks, incidents] = await Promise.all([
        database.db
          .select({
            id: monitoringHook.id,
            name: monitoringHook.name,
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
          connectionIds: (sourceAssignments ?? []).map((s) => s.connectionId),
        })),
        incidents,
      };
    },

    async save(projectId: string, userId: string, value: z.input<typeof monitoringSave>) {
      const input = monitoringSave.parse(value);
      return database.db.transaction(async (db) => {
        await projectAuthorityIn(db, userId, projectId, true);
        const [old] = await db
          .select({ projectId: monitoringHook.projectId })
          .from(monitoringHook)
          .where(eq(monitoringHook.id, input.id));
        if (old && old.projectId !== projectId)
          throw new CommandError("not-found", "Webhook not found");
        const ids = input.connectionIds.length
          ? input.connectionIds
          : await createMCPLibrary(database)
              .viewIn(db, userId, projectId)
              .then((v) =>
                v.entries.flatMap((e) => {
                  if (e.scope === "personal") return [];
                  const c = resolveScopedChoice(v.choices, e.id, "planning", false);
                  return c && c.state !== "disable" ? [e.id] : [];
                }),
              );
        const fields = {
          name: input.name,
          enabled: input.enabled,
          delegatedBy: userId,
          instructions: input.instructions,
          sourceAssignments: await resolveSharedAssignments(
            database,
            db,
            ids,
            projectId,
            userId,
            !input.connectionIds.length,
          ),
        };
        let createdKey: string | null = null;
        if (old) {
          await db
            .update(monitoringHook)
            .set(fields)
            .where(and(eq(monitoringHook.id, input.id), eq(monitoringHook.projectId, projectId)));
        } else {
          createdKey = newHookKey();
          await db.insert(monitoringHook).values({
            ...fields,
            id: input.id,
            projectId,
            secretDigest: monitoringDigest(createdKey),
          });
        }
        await notifyInvalidation(db, monitoringScopes(projectId));
        return { url: createdKey ? hookUrl(input.id, createdKey) : null };
      });
    },

    change(projectId: string, id: string, userId: string, action: "disable" | "rotate") {
      return database.db.transaction(async (db) => {
        await projectAuthorityIn(db, userId, projectId, true);
        const rotatedKey = action === "rotate" ? newHookKey() : null;
        const [updated] = await db
          .update(monitoringHook)
          .set({
            enabled: false,
            ...(rotatedKey && { secretDigest: monitoringDigest(rotatedKey) }),
          })
          .where(and(eq(monitoringHook.id, id), eq(monitoringHook.projectId, projectId)))
          .returning({ id: monitoringHook.id });
        if (!updated) throw new CommandError("not-found", "Webhook not found");
        await notifyInvalidation(db, monitoringScopes(projectId));
        return { url: rotatedKey ? hookUrl(id, rotatedKey) : null };
      });
    },

    async receive(
      id: string,
      presented: string,
      signals: MonitoringSignal[],
      pre?: AuthenticatedHookPreview,
    ) {
      const auth = await requireHookAuth(id, presented, pre);
      if (!rateLimiter.consume(id))
        return { projectId: auth.projectId, limited: true, accepted: 0, duplicates: 0, ignored: 0 };
      const result = await hookLocks.run(id, () =>
        database.db.transaction(async (db) => ({
          projectId: auth.projectId,
          limited: false,
          ...(await ingestSignals(db, auth.projectId, id, signals, true)),
        })),
      );
      if (result.accepted) wake(result.projectId);
      return result;
    },

    async receiveOtel(
      id: string,
      presented: string,
      rawPayload: unknown,
      pre?: AuthenticatedHookPreview,
    ) {
      const preview = await requireHookAuth(id, presented, pre);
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
          const counts = await ingestSignals(db, preview.projectId, id, parsed.signals, false);
          if (parsed.serviceTelemetry.services.length || parsed.serviceTelemetry.edges.length) {
            const [existing] = await db
              .select({ otelTopology: project.otelTopology })
              .from(project)
              .where(eq(project.id, preview.projectId))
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
              .where(eq(project.id, preview.projectId));
            await notifyInvalidation(db, monitoringScopes(preview.projectId, ["system", "inputs"]));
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
