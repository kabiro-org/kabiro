import { and, eq, sql as expression, inArray, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { change, developmentWorkspace, project, runtimeAttempt, ticket } from "#db/schema";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import type { WorkspaceSourceState } from "#domain/workspace";
import { workspaceAuthorityIn, workspaceWriteAuthorityIn } from "../../platform/access/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  latestWorkspaceAttemptWhere,
  liveNativeActorWhere,
  type RuntimeHub,
  resolveRepositoryRevision,
} from "../runtime/api";
import {
  boundedSourceBody,
  createSourceAccessCache,
  rejectInvalidSourceForward,
  SOURCE_MUTATIONS,
} from "./source-cache";

export { boundedSourceBody };

type SourceDatabase = ReturnType<typeof createDatabase>;
type SourceSQL = SourceDatabase["client"] | DatabaseTransaction;

export interface SourceWorkspaceView {
  readonly workspaceID: string;
  readonly label: string;
  readonly state: WorkspaceSourceState;
  readonly serviceID: string;
  readonly epoch: number;
  readonly failure: string | null;
}

const workspaceEnsureInFlight = new Map<string, Promise<void>>();

async function ensureWorkspaceRecord(
  database: SourceDatabase,
  userID: string,
  selection: { projectID: string } | { changeID: string },
): Promise<string> {
  const personal = "projectID" in selection;
  const workspaceID = personal
    ? personalWorkspaceIdentity(selection.projectID, userID).workspaceID
    : ticketWorkspaceIdentity(selection.changeID).workspaceID;

  const existing = await database.client.begin(async (tx) => {
    const [workspace] = await drizzleTransaction(tx)
      .select({ id: developmentWorkspace.id })
      .from(developmentWorkspace)
      .where(eq(developmentWorkspace.id, workspaceID));
    if (!workspace) return false;
    await workspaceAuthorityIn(tx, workspaceID, userID);
    return true;
  });
  if (existing) return workspaceID;

  const readIn = async (tx: DatabaseTransaction) => {
    const db = drizzleTransaction(tx);
    const [workspace] = await db
      .select({ id: developmentWorkspace.id })
      .from(developmentWorkspace)
      .where(eq(developmentWorkspace.id, workspaceID));
    if (workspace) {
      await workspaceAuthorityIn(tx, workspaceID, userID);
      return { existing: true as const };
    }
    const sourceChange = alias(change, "source_change");
    const [approved] = personal
      ? []
      : await db
          .select({
            projectID: sourceChange.projectId,
            ticketID: sourceChange.ticketId,
            revision: expression<string>`coalesce(${sourceChange.headSha}, ${sourceChange.baseSha})`,
            branch: sourceChange.branchName,
          })
          .from(sourceChange)
          .innerJoin(ticket, eq(ticket.id, sourceChange.ticketId))
          .where(
            and(
              eq(sourceChange.id, selection.changeID),
              inArray(sourceChange.state, ["starting", "active", "failed"]),
              isNull(sourceChange.cancelRequestedAt),
              isNull(ticket.trashedAt),
              expression`${sourceChange.meta}->'branchCreate'->>'state' = 'succeeded'`,
              eq(
                expression<string | null>`${sourceChange.meta}->'branchCreate'->>'observedHeadSha'`,
                sourceChange.baseSha,
              ),
            ),
          )
          .for("share", { of: sourceChange });
    if (!personal && !approved)
      throw new CommandError("unavailable", "Approved Ticket source is not ready");
    const projectID = personal ? selection.projectID : approved?.projectID;
    if (!projectID) throw new CommandError("not-found", "Project not found");
    await projectDevelopmentAuthorityIn(tx, userID, projectID);
    const [repository] = await db
      .select({
        repositoryURL: project.repositoryUrl,
        branch: project.defaultBranch,
      })
      .from(project)
      .where(eq(project.id, projectID))
      .for("share");
    if (!repository) throw new CommandError("not-found", "Project not found");
    return { existing: false as const, projectID, repository, approved };
  };

  const current = await database.client.begin(readIn);
  if (current.existing) return workspaceID;

  const existingInFlight = workspaceEnsureInFlight.get(workspaceID);
  if (existingInFlight) {
    await existingInFlight;
    await database.client.begin((tx) => workspaceAuthorityIn(tx, workspaceID, userID));
    return workspaceID;
  }

  const inflight = (async () => {
    const revision =
      current.approved?.revision ??
      (await resolveRepositoryRevision(
        current.repository.repositoryURL,
        current.repository.branch,
      ));
    const branch = current.approved?.branch ?? current.repository.branch;
    await database.client.begin(async (tx) => {
      const rechecked = await readIn(tx);
      if (rechecked.existing) return;
      await drizzleTransaction(tx)
        .insert(developmentWorkspace)
        .values({
          id: workspaceID,
          projectId: current.projectID,
          kind: personal ? "personal" : "ticket",
          ownerUserId: personal ? userID : null,
          ticketId: current.approved?.ticketID ?? null,
          changeId: personal ? null : selection.changeID,
          sourceBranch: branch,
          sourceRevision: revision,
          createdBy: userID,
        })
        .onConflictDoNothing();
      await workspaceAuthorityIn(tx, workspaceID, userID);
    });
  })().finally(() => {
    if (workspaceEnsureInFlight.get(workspaceID) === inflight) {
      workspaceEnsureInFlight.delete(workspaceID);
    }
  });
  workspaceEnsureInFlight.set(workspaceID, inflight);
  await inflight;
  return workspaceID;
}

async function readNativeSourceRow(workspaceID: string, sql: SourceSQL) {
  const db = drizzleTransaction(sql);
  const [current] = await db
    .select({
      workspaceID: developmentWorkspace.id,
      projectName: project.name,
      kind: developmentWorkspace.kind,
      ticketTitle: ticket.title,
      attemptID: runtimeAttempt.id,
      runtimeState: runtimeAttempt.state,
      generation: expression<string | null>`${runtimeAttempt.generation}::text`,
      ready: expression<boolean>`(${runtimeAttempt.state}='ready'
        AND ${runtimeAttempt.stopIntendedAt} IS NULL AND ${liveNativeActorWhere(runtimeAttempt)})`,
      readable: expression<boolean>`(${runtimeAttempt.state} IN ('starting','ready')
        AND ${runtimeAttempt.stopIntendedAt} IS NULL AND ${liveNativeActorWhere(runtimeAttempt)})`,
    })
    .from(developmentWorkspace)
    .innerJoin(project, eq(project.id, developmentWorkspace.projectId))
    .leftJoin(ticket, eq(ticket.id, developmentWorkspace.ticketId))
    .leftJoin(
      runtimeAttempt,
      and(
        eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
        latestWorkspaceAttemptWhere(runtimeAttempt, developmentWorkspace.id),
      ),
    )
    .where(eq(developmentWorkspace.id, workspaceID));
  return current ?? null;
}

type NativeSourceRow = NonNullable<Awaited<ReturnType<typeof readNativeSourceRow>>>;

function projectSourceWorkspaceView(
  current: NativeSourceRow,
  sourceConnected: boolean,
): SourceWorkspaceView {
  const ready = Boolean(current.readable && current.attemptID && sourceConnected);
  // The native Parent serves Source independently of Project preparation and App health.
  const preparing =
    current.runtimeState === "create-intended" ||
    current.runtimeState === "starting" ||
    current.runtimeState === "resuming";
  const paused =
    !current.attemptID || current.runtimeState === "paused" || current.runtimeState === "stopped";
  return {
    workspaceID: current.workspaceID,
    label:
      current.kind === "personal"
        ? `Personal · ${current.projectName}`
        : `Ticket · ${current.ticketTitle ?? current.projectName}`,
    state: ready ? "ready" : paused ? "paused" : "preparing",
    serviceID: `source-${current.workspaceID.replaceAll("-", "")}`,
    epoch: Number(current.generation ?? 1),
    failure:
      ready || preparing || paused
        ? null
        : "The current Source owner is frozen or unavailable. Compute was not started; keep your editor buffer.",
  };
}

// Native Substrate Actors are the sole owners of workspace files.
// Passive observation never wakes or starts compute; explicit file access
// wakes a paused Actor or starts an Actor on demand without starting AI inference.
export function createWorkspaceSourceController(
  database: SourceDatabase,
  hub: Pick<RuntimeHub, "sourceConnected" | "parentConnected" | "ready" | "request"> &
    Partial<Pick<RuntimeHub, "waitForUpdate">>,
  options?: {
    // Await authenticated wake/start and this Actor's Source transport, not App health.
    wakeForAccess?(
      workspaceID: string,
      userID: string,
      signal?: AbortSignal,
      write?: boolean,
    ): Promise<string | undefined>;
  },
) {
  const streams = new Map<
    AbortController,
    { userID: string; projectID: string; workspaceID: string }
  >();
  const pendingWakes = new Set<AbortController>();
  const cache = createSourceAccessCache();
  let closed = false;

  const nativeRow = (workspaceID: string, sql: SourceSQL = database.client) =>
    readNativeSourceRow(workspaceID, sql);

  const view = (current: NativeSourceRow): SourceWorkspaceView =>
    projectSourceWorkspaceView(
      current,
      Boolean(current.attemptID && hub.sourceConnected(current.attemptID)),
    );

  const authority = (workspaceID: string, userID: string, sql: DatabaseTransaction) =>
    workspaceAuthorityIn(sql, workspaceID, userID);

  async function ensure(workspaceID: string, userID: string) {
    if (closed) throw new CommandError("unavailable", "Kabiro Source is stopping");
    const current = await database.client.begin(async (sql) => {
      await authority(workspaceID, userID, sql);
      return nativeRow(workspaceID, sql);
    });
    if (!current) throw new CommandError("not-found", "Native Workspace not found");
    return view(current);
  }

  function classifySourceWakeState(
    before: NativeSourceRow | null,
    mutation: boolean,
  ): "ready" | "paused" | "stopped" | "starting" {
    const state = before?.runtimeState;
    if (state === "pausing" || (mutation && state === "resuming"))
      throw new CommandError(
        "unavailable",
        "Compute is changing state. Keep your editor buffer and retry after it settles.",
      );
    if (state === "paused" || state === "resuming") return "paused";
    if (!before?.attemptID || state === "stopped") return "stopped";
    if (
      state === "create-intended" ||
      (state === "starting" && (!before.readable || !hub.sourceConnected(before.attemptID)))
    )
      return "starting";
    return "ready";
  }

  async function wakePausedSourceIfNeeded(input: {
    workspaceID: string;
    userID: string;
    mutation: boolean;
    wakeCompute: boolean;
    controller: AbortController;
  }): Promise<string | undefined> {
    const { workspaceID, userID, mutation, wakeCompute, controller } = input;
    controller.signal.throwIfAborted();
    const before = await database.client.begin(async (sql) => {
      if (mutation) await workspaceWriteAuthorityIn(sql, workspaceID, userID);
      else await authority(workspaceID, userID, sql);
      return nativeRow(workspaceID, sql);
    });
    const wakeKind = classifySourceWakeState(before, mutation);
    if (
      wakeKind === "ready" ||
      (wakeKind === "starting" && (!wakeCompute || !options?.wakeForAccess))
    ) {
      controller.signal.throwIfAborted();
      if (closed) throw new CommandError("unavailable", "Kabiro Source is stopping");
      return undefined;
    }
    if (!wakeCompute)
      throw new CommandError(
        "unavailable",
        wakeKind === "paused"
          ? "Workspace compute is paused. Resume compute to synchronize shared editing. Your buffer is retained."
          : "Workspace compute is stopped. Start compute to access its files.",
      );
    if (!options?.wakeForAccess)
      throw new CommandError(
        "unavailable",
        "Resume this Workspace to access its current files. Your editor buffer is retained.",
      );
    // Hold neither Source nor membership/writer locks while the Actor wakes/starts.
    controller.signal.throwIfAborted();
    if (closed) throw new CommandError("unavailable", "Kabiro Source is stopping");
    pendingWakes.add(controller);
    let wokenAttemptID: string | undefined;
    try {
      const resolved = await options.wakeForAccess(
        workspaceID,
        userID,
        controller.signal,
        mutation,
      );
      wokenAttemptID = resolved ?? before?.attemptID ?? undefined;
    } finally {
      pendingWakes.delete(controller);
    }
    controller.signal.throwIfAborted();
    if (closed) throw new CommandError("unavailable", "Kabiro Source is stopping");
    return wokenAttemptID;
  }

  async function admitSourceMutation(input: {
    sql: DatabaseTransaction;
    workspaceID: string;
    userID: string;
    current: NativeSourceRow;
    resumedAttemptID: string | undefined;
    controller: AbortController;
  }) {
    const { sql, workspaceID, userID, current, resumedAttemptID, controller } = input;
    await workspaceWriteAuthorityIn(sql, workspaceID, userID);
    if (
      current.runtimeState === "paused" ||
      current.runtimeState === "pausing" ||
      current.runtimeState === "resuming"
    )
      throw new CommandError(
        "unavailable",
        "Compute is not resumed. Keep your editor buffer and retry after it settles.",
      );
    if (
      resumedAttemptID &&
      (current.attemptID !== resumedAttemptID ||
        !current.readable ||
        !hub.sourceConnected(resumedAttemptID))
    )
      throw new CommandError(
        "conflict",
        "Source resume is unconfirmed or Workspace compute changed. Keep your editor buffer.",
      );
    if (!current.readable || !current.attemptID || !hub.sourceConnected(current.attemptID))
      throw new CommandError(
        "unavailable",
        "Current files are still connecting. Your editor buffer and writing authority are retained.",
      );
    controller.signal.throwIfAborted();
    if (closed) throw new CommandError("unavailable", "Kabiro Source is stopping");
  }

  function createSourceEventStreamResponse(
    status: number,
    sourceBody: ReadableStream<Uint8Array>,
    controller: AbortController,
    request: Request,
    onAbort: () => void,
  ) {
    const reader = sourceBody.getReader();
    function finish() {
      streams.delete(controller);
      request.signal.removeEventListener("abort", onAbort);
    }
    const body = new ReadableStream<Uint8Array>({
      async pull(target) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            target.close();
            finish();
            return;
          }
          target.enqueue(chunk.value);
        } catch {
          target.close();
          finish();
        }
      },
      async cancel() {
        controller.abort();
        await reader.cancel().catch(() => {});
        finish();
      },
    });
    return new Response(body, {
      status,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  async function resolveForwardTarget(input: {
    workspaceID: string;
    userID: string;
    operation: string;
    mutation: boolean;
    wakeCompute: boolean;
    controller: AbortController;
  }): Promise<{ projectID: string; attemptID: string }> {
    const { workspaceID, userID, operation, mutation, wakeCompute, controller } = input;
    const cacheableRead = !mutation && operation !== "events";
    if (cacheableRead) {
      const cached = cache.getRead(userID, workspaceID);
      if (cached && hub.sourceConnected(cached.attemptID) && hub.ready(cached.attemptID)) {
        return { projectID: cached.projectID, attemptID: cached.attemptID };
      }
    }
    const observedEpoch = cache.epoch();
    const resumedAttemptID =
      operation === "events"
        ? undefined
        : await wakePausedSourceIfNeeded({
            workspaceID,
            userID,
            mutation,
            wakeCompute,
            controller,
          });
    // Resolve auth and target Actor in a short DB transaction, then close
    // the transaction BEFORE forwarding network I/O to the gVisor Actor.
    const target = await database.client.begin(async (sql) => {
      const workspace = await authority(workspaceID, userID, sql);
      const current = await nativeRow(workspaceID, sql);
      if (!current?.attemptID)
        throw new CommandError(
          "unavailable",
          "Native Source is not initialized; compute was not started",
        );
      if (resumedAttemptID && current.attemptID !== resumedAttemptID)
        throw new CommandError(
          "conflict",
          "Workspace compute changed during file access. Your editor buffer was retained.",
        );
      if (!current.readable || !hub.sourceConnected(current.attemptID))
        throw new CommandError("unavailable", "Actor Source is not ready; compute was not started");
      if (mutation) {
        await admitSourceMutation({
          sql,
          workspaceID,
          userID,
          current,
          resumedAttemptID,
          controller,
        });
      }
      return {
        projectID: workspace.projectID,
        attemptID: current.attemptID,
      };
    });
    if (cacheableRead && hub.ready(target.attemptID)) {
      cache.setRead(userID, workspaceID, target, observedEpoch);
    }
    return target;
  }

  return {
    ensure,
    get: ensure,
    async ensurePersonal(projectID: string, userID: string) {
      const workspaceID = await ensureWorkspaceRecord(database, userID, { projectID });
      return ensure(workspaceID, userID);
    },
    async ensureChange(changeID: string, userID: string) {
      const workspaceID = await ensureWorkspaceRecord(database, userID, { changeID });
      return ensure(workspaceID, userID);
    },
    async forward(
      workspaceID: string,
      userID: string,
      operation: string,
      request: Request,
      wakeCompute = true,
    ) {
      if (closed) throw new CommandError("unavailable", "Kabiro Source is stopping");
      const rejected = rejectInvalidSourceForward(operation, request);
      if (rejected) return rejected;
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) controller.abort();
      let retained = false;
      try {
        const isEvents = operation === "events";
        const content = isEvents ? undefined : await boundedSourceBody(request, controller.signal);
        const admittedRequest = new Request(request.url, {
          method: isEvents ? "GET" : "POST",
          ...(content === undefined ? {} : { body: content }),
          signal: controller.signal,
        });
        const mutation = SOURCE_MUTATIONS.has(operation);
        const target = await resolveForwardTarget({
          workspaceID,
          userID,
          operation,
          mutation,
          wakeCompute,
          controller,
        });
        streams.set(controller, { userID, workspaceID, projectID: target.projectID });
        const result = await hub.request(
          target.attemptID,
          "source",
          admittedRequest,
          `/v1/workspaces/${workspaceID}/${operation}`,
        );
        if (!isEvents || !result.ok || !result.body) return result;
        retained = true;
        return createSourceEventStreamResponse(
          result.status,
          result.body,
          controller,
          request,
          onAbort,
        );
      } finally {
        if (!retained) {
          streams.delete(controller);
          request.signal.removeEventListener("abort", onAbort);
        }
      }
    },
    async revokeMember(projectID: string, userID: string) {
      cache.invalidateUser(userID);
      for (const [controller, stream] of streams)
        if (stream.userID === userID && stream.projectID === projectID) controller.abort();
    },
    invalidateAttempt: (attemptID: string) => cache.invalidateAttempt(attemptID),
    invalidateAll: () => cache.invalidateAll(),
    revokeUser(userID: string) {
      cache.invalidateUser(userID);
      for (const [controller, stream] of streams) if (stream.userID === userID) controller.abort();
    },
    async reconcileUserAccess(userID: string) {
      cache.invalidateUser(userID);
      const allowed = new Map<string, boolean>();
      for (const [controller, stream] of streams) {
        if (stream.userID !== userID) continue;
        if (!allowed.has(stream.workspaceID)) {
          try {
            await database.client.begin((sql) => authority(stream.workspaceID, userID, sql));
            allowed.set(stream.workspaceID, true);
          } catch (cause) {
            if (
              !(cause instanceof CommandError) ||
              !["forbidden", "not-found"].includes(cause.code)
            )
              throw cause;
            allowed.set(stream.workspaceID, false);
          }
        }
        if (!allowed.get(stream.workspaceID)) controller.abort();
      }
    },
    async close() {
      closed = true;
      for (const controller of pendingWakes) controller.abort();
      for (const controller of streams.keys()) controller.abort();
    },
  };
}
