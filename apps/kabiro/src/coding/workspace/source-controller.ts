import { and, eq, sql as expression, inArray, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  authUser,
  change,
  developmentWorkspace,
  project,
  projectMembership,
  runtimeAttempt,
  ticket,
} from "#db/schema";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { projectCapabilities } from "#domain/project";
import type { WorkspaceSourceState } from "#domain/workspace";
import { workspaceAuthorityIn } from "../../platform/access/api";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  latestWorkspaceAttemptWhere,
  liveNativeActorWhere,
  type RuntimeHub,
  resolveRepositoryRevision,
} from "../runtime/api";
import { isRuntimeAsleepState, isRuntimePreparingState } from "../runtime/contracts";
import {
  boundedSourceBody,
  linkAbortSignal,
  rejectInvalidSourceForward,
  SOURCE_MUTATIONS,
  trackStreamingResponse,
} from "./source-cache";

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
              inArray(sourceChange.state, ["active", "failed"]),
              isNull(sourceChange.cancelRequestedAt),
              isNull(ticket.trashedAt),
            ),
          )
          .for("share", { of: sourceChange });
    if (!personal && !approved)
      throw new CommandError("unavailable", "Approved Ticket source is not ready");
    const projectID = personal ? selection.projectID : approved?.projectID;
    if (!projectID) throw new CommandError("not-found", "Project not found");
    await projectDevelopmentAuthorityIn(tx, userID, projectID);
    const [repository] = await db
      .select({ repositoryURL: project.repositoryUrl, branch: project.defaultBranch })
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
    await workspaceAuthorityIn(
      database.client as unknown as DatabaseTransaction,
      workspaceID,
      userID,
    );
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
      if ((await readIn(tx)).existing) return;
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
    if (workspaceEnsureInFlight.get(workspaceID) === inflight)
      workspaceEnsureInFlight.delete(workspaceID);
  });
  workspaceEnsureInFlight.set(workspaceID, inflight);
  await inflight;
  return workspaceID;
}

type NativeSourceRow = {
  workspaceID: string;
  projectName: string;
  kind: string;
  ticketTitle: string | null;
  attemptID: string | null;
  runtimeState: string | null;
  generation: string | null;
  ready: boolean;
  readable: boolean;
};

async function readAuthorizedNativeSourceRow(
  workspaceID: string,
  userID: string,
  mutation: boolean,
  sql: SourceSQL,
): Promise<{ projectID: string; current: NativeSourceRow }> {
  const activeCodingTurnExpr = mutation
    ? expression<boolean>`(${developmentWorkspace.changeId} IS NOT NULL AND (
        EXISTS(SELECT 1 FROM kabiro.agent_turn t WHERE t.change_id = ${developmentWorkspace.changeId} AND t.state IN ('pending','dispatching','running'))
        OR EXISTS(SELECT 1 FROM kabiro.change c WHERE c.id = ${developmentWorkspace.changeId} AND c.session_stop_pending = true)
      ))`
    : expression<boolean>`false`;
  const [row] = await drizzleTransaction(sql)
    .select({
      workspaceID: developmentWorkspace.id,
      projectID: developmentWorkspace.projectId,
      projectName: project.name,
      kind: developmentWorkspace.kind,
      ownerID: developmentWorkspace.ownerUserId,
      ticketTitle: ticket.title,
      attemptID: runtimeAttempt.id,
      runtimeState: runtimeAttempt.state,
      generation: expression<string | null>`${runtimeAttempt.generation}::text`,
      ready: expression<boolean>`(${runtimeAttempt.state}='ready' AND ${liveNativeActorWhere(runtimeAttempt)})`,
      readable: expression<boolean>`(${runtimeAttempt.state} IN ('starting','ready') AND ${liveNativeActorWhere(runtimeAttempt)})`,
      accountUserID: accountAccess.userId,
      disabledAt: accountAccess.disabledAt,
      directoryDisabledAt: accountAccess.directoryDisabledAt,
      administratorSince: accountAccess.administratorSince,
      role: projectMembership.role,
      manageProject: projectMembership.manageProject,
      hasActiveCodingTurn: activeCodingTurnExpr,
    })
    .from(developmentWorkspace)
    .innerJoin(project, eq(project.id, developmentWorkspace.projectId))
    .leftJoin(authUser, eq(authUser.id, userID))
    .leftJoin(accountAccess, eq(accountAccess.userId, authUser.id))
    .leftJoin(
      projectMembership,
      and(eq(projectMembership.projectId, project.id), eq(projectMembership.userId, authUser.id)),
    )
    .leftJoin(ticket, eq(ticket.id, developmentWorkspace.ticketId))
    .leftJoin(
      runtimeAttempt,
      and(
        eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
        latestWorkspaceAttemptWhere(runtimeAttempt, developmentWorkspace.id),
      ),
    )
    .where(eq(developmentWorkspace.id, workspaceID));
  if (!row) throw new CommandError("not-found", "Workspace not found");
  if (!row.accountUserID || row.disabledAt || row.directoryDisabledAt)
    throw new CommandError("forbidden", "Account access is disabled");
  const systemManager = Boolean(row.administratorSince);
  if (!row.role && !systemManager) throw new CommandError("not-found", "Project not found");
  if (
    !projectCapabilities(
      systemManager ? "system-manager" : (row.role ?? undefined),
      row.manageProject ?? undefined,
    ).develop
  )
    throw new CommandError("forbidden", "Developer access required");
  if (row.kind === "personal" && row.ownerID !== userID)
    throw new CommandError("not-found", "Workspace not found");
  if (mutation && row.hasActiveCodingTurn)
    throw new CommandError(
      "conflict",
      "Coding agent is working on this Ticket. Stop Coding before editing.",
    );
  return {
    projectID: row.projectID,
    current: {
      workspaceID: row.workspaceID,
      projectName: row.projectName,
      kind: row.kind,
      ticketTitle: row.ticketTitle,
      attemptID: row.attemptID,
      runtimeState: row.runtimeState,
      generation: row.generation,
      ready: row.ready,
      readable: row.readable,
    },
  };
}

// Native Substrate Actors are the sole owners of workspace files.
export function createWorkspaceSourceController(
  database: SourceDatabase,
  hub: Pick<RuntimeHub, "sourceConnected" | "parentConnected" | "ready" | "request"> &
    Partial<Pick<RuntimeHub, "waitForUpdate">>,
  options?: {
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
  let closed = false;

  const assertOpen = (controller?: AbortController) => {
    controller?.signal.throwIfAborted();
    if (closed) throw new CommandError("unavailable", "Kabiro Source is stopping");
  };

  async function ensure(workspaceID: string, userID: string): Promise<SourceWorkspaceView> {
    assertOpen();
    const { current } = await readAuthorizedNativeSourceRow(
      workspaceID,
      userID,
      false,
      database.client,
    );
    const ready = Boolean(
      current.readable && current.attemptID && hub.sourceConnected(current.attemptID),
    );
    const preparing = isRuntimePreparingState(current.runtimeState);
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

  function assertTargetReady(
    current: NativeSourceRow | null,
    resumedAttemptID: string | undefined,
    mutation: boolean,
  ): string {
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
    const connected = current.readable && hub.sourceConnected(current.attemptID);
    if (!mutation) {
      if (!connected)
        throw new CommandError("unavailable", "Actor Source is not ready; compute was not started");
      return current.attemptID;
    }
    if (isRuntimeAsleepState(current.runtimeState))
      throw new CommandError(
        "unavailable",
        "Compute is not resumed. Keep your editor buffer and retry after it settles.",
      );
    if (resumedAttemptID && (!current.readable || !hub.sourceConnected(resumedAttemptID)))
      throw new CommandError(
        "conflict",
        "Source resume is unconfirmed or Workspace compute changed. Keep your editor buffer.",
      );
    if (!connected)
      throw new CommandError(
        "unavailable",
        "Current files are still connecting. Your editor buffer and writing authority are retained.",
      );
    return current.attemptID;
  }

  function classifyWakeKind(current: NativeSourceRow): "paused" | "stopped" | "starting" | "ready" {
    if (current.runtimeState === "paused") return "paused";
    if (!current.attemptID || current.runtimeState === "stopped") return "stopped";
    if (
      current.runtimeState === "starting" &&
      (!current.readable || !hub.sourceConnected(current.attemptID))
    )
      return "starting";
    return "ready";
  }

  async function resolveForwardTarget(input: {
    workspaceID: string;
    userID: string;
    operation: string;
    mutation: boolean;
    wakeCompute: boolean;
    controller: AbortController;
  }) {
    const { workspaceID, userID, operation, mutation, wakeCompute, controller } = input;
    controller.signal.throwIfAborted();
    let resolved = await readAuthorizedNativeSourceRow(
      workspaceID,
      userID,
      mutation,
      database.client,
    );
    const wakeKind = classifyWakeKind(resolved.current);
    let resumedAttemptID: string | undefined;
    if (
      operation !== "events" &&
      wakeKind !== "ready" &&
      !(wakeKind === "starting" && (!wakeCompute || !options?.wakeForAccess))
    ) {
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
      assertOpen(controller);
      pendingWakes.add(controller);
      try {
        const woken = await options.wakeForAccess(workspaceID, userID, controller.signal, mutation);
        resumedAttemptID = woken ?? resolved.current.attemptID ?? undefined;
      } finally {
        pendingWakes.delete(controller);
      }
      assertOpen(controller);
      resolved = await readAuthorizedNativeSourceRow(
        workspaceID,
        userID,
        mutation,
        database.client,
      );
    }
    const attemptID = assertTargetReady(resolved.current, resumedAttemptID, mutation);
    assertOpen(controller);
    return { projectID: resolved.projectID, attemptID };
  }

  return {
    ensure,
    get: ensure,
    ensurePersonal: async (projectID: string, userID: string) =>
      ensure(await ensureWorkspaceRecord(database, userID, { projectID }), userID),
    ensureChange: async (changeID: string, userID: string) =>
      ensure(await ensureWorkspaceRecord(database, userID, { changeID }), userID),
    async forward(
      workspaceID: string,
      userID: string,
      operation: string,
      request: Request,
      wakeCompute = true,
    ) {
      assertOpen();
      const rejected = rejectInvalidSourceForward(operation, request);
      if (rejected) return rejected;
      const { controller, unlink } = linkAbortSignal(request.signal);
      const cleanup = () => {
        streams.delete(controller);
        unlink();
      };
      let retained = false;
      try {
        const isEvents = operation === "events";
        const content = isEvents ? undefined : await boundedSourceBody(request, controller.signal);
        const admittedRequest = new Request(request.url, {
          method: isEvents ? "GET" : "POST",
          ...(content === undefined ? {} : { body: content }),
          signal: controller.signal,
        });
        const target = await resolveForwardTarget({
          workspaceID,
          userID,
          operation,
          mutation: SOURCE_MUTATIONS.has(operation),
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
        return trackStreamingResponse(
          new Response(result.body, {
            status: result.status,
            headers: {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          }),
          controller,
          cleanup,
        );
      } finally {
        if (!retained) cleanup();
      }
    },
    async revokeMember(projectID: string, userID: string) {
      for (const [controller, stream] of streams)
        if (stream.userID === userID && stream.projectID === projectID) controller.abort();
    },
    invalidateAttempt: (_attemptID: string) => {},
    invalidateAll: () => {},
    revokeUser(userID: string) {
      for (const [controller, stream] of streams) if (stream.userID === userID) controller.abort();
    },
    async reconcileUserAccess(userID: string) {
      const allowed = new Map<string, boolean>();
      for (const [controller, stream] of streams) {
        if (stream.userID !== userID) continue;
        if (!allowed.has(stream.workspaceID)) {
          try {
            await workspaceAuthorityIn(
              database.client as unknown as DatabaseTransaction,
              stream.workspaceID,
              userID,
            );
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
      for (const c of pendingWakes) c.abort();
      for (const c of streams.keys()) c.abort();
    },
  };
}
