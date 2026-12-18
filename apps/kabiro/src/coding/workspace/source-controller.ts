import { and, eq, sql as expression, inArray, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase, DbExecutor } from "#db/client";
import { change, developmentWorkspace, project, ticket } from "#db/schema";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import type { WorkspaceSourceState } from "#domain/workspace";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import {
  type AuthorizedWorkspaceRow,
  resolveAuthorizedWorkspaceIn,
  workspaceAuthorityIn,
} from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { type RuntimeHub, resolveRepositoryRevision } from "../runtime/api";
import { isRuntimeAsleepState, isRuntimeStartingState } from "../runtime/contracts";
import {
  boundedSourceBody,
  linkAbortSignal,
  rejectInvalidSourceForward,
  SOURCE_MUTATIONS,
  trackStreamingResponse,
} from "./source-cache";

type SourceDatabase = ReturnType<typeof createDatabase>;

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
  workspaceID: string,
): Promise<void> {
  const personal = "projectID" in selection;

  const readIn = async (tx: DbExecutor) => {
    const [workspace] = await tx
      .select({ id: developmentWorkspace.id })
      .from(developmentWorkspace)
      .where(eq(developmentWorkspace.id, workspaceID));
    if (workspace) return { existing: true as const };
    const sourceChange = alias(change, "source_change");
    const [approved] = personal
      ? []
      : await tx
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
          );
    if (!personal && !approved)
      throw new CommandError("unavailable", "Approved Ticket source is not ready");
    const projectID = personal ? selection.projectID : approved?.projectID;
    if (!projectID) throw new CommandError("not-found", "Project not found");
    await projectDevelopmentAuthorityIn(tx, userID, projectID);
    const [repository] = await tx
      .select({ repositoryURL: project.repositoryUrl, branch: project.defaultBranch })
      .from(project)
      .where(eq(project.id, projectID));
    if (!repository) throw new CommandError("not-found", "Project not found");
    return { existing: false as const, projectID, repository, approved };
  };

  const current = await database.db.transaction(readIn);
  if (current.existing) return;

  const existingInFlight = workspaceEnsureInFlight.get(workspaceID);
  if (existingInFlight) {
    await existingInFlight;
    return;
  }

  const inflight = (async () => {
    const revision =
      current.approved?.revision ??
      (await resolveRepositoryRevision(
        current.repository.repositoryURL,
        current.repository.branch,
      ));
    const branch = current.approved?.branch ?? current.repository.branch;
    await database.db.transaction(async (tx) => {
      if ((await readIn(tx)).existing) return;
      await tx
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
    });
  })().finally(() => {
    if (workspaceEnsureInFlight.get(workspaceID) === inflight)
      workspaceEnsureInFlight.delete(workspaceID);
  });
  workspaceEnsureInFlight.set(workspaceID, inflight);
  await inflight;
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

  function toSourceView(current: AuthorizedWorkspaceRow): SourceWorkspaceView {
    const ready = Boolean(
      current.attemptReadable && current.attemptID && hub.sourceConnected(current.attemptID),
    );
    const preparing = isRuntimeStartingState(current.attemptState);
    const paused =
      !current.attemptID || current.attemptState === "paused" || current.attemptState === "stopped";
    return {
      workspaceID: current.workspaceID,
      label:
        current.kind === "personal"
          ? `Personal · ${current.projectName}`
          : `Ticket · ${current.ticketTitle ?? current.projectName}`,
      state: ready ? "ready" : paused ? "paused" : "preparing",
      serviceID: `source-${current.workspaceID.replaceAll("-", "")}`,
      epoch: Number(current.attemptGeneration ?? 1),
      failure:
        ready || preparing || paused
          ? null
          : "The current Source owner is frozen or unavailable. Compute was not started; keep your editor buffer.",
    };
  }

  async function ensure(workspaceID: string, userID: string): Promise<SourceWorkspaceView> {
    assertOpen();
    return toSourceView(
      await resolveAuthorizedWorkspaceIn(
        database.db,
        { workspaceID, userID },
        { attempt: "latest" },
      ),
    );
  }

  async function ensureSelection(
    userID: string,
    selection: { projectID: string } | { changeID: string },
  ): Promise<SourceWorkspaceView> {
    assertOpen();
    const workspaceID =
      "projectID" in selection
        ? personalWorkspaceIdentity(selection.projectID, userID).workspaceID
        : ticketWorkspaceIdentity(selection.changeID).workspaceID;
    try {
      return toSourceView(
        await resolveAuthorizedWorkspaceIn(
          database.db,
          { workspaceID, userID },
          { attempt: "latest" },
        ),
      );
    } catch (cause) {
      if (
        !(cause instanceof CommandError) ||
        cause.code !== "not-found" ||
        cause.message !== "Workspace not found"
      )
        throw cause;
    }
    await ensureWorkspaceRecord(database, userID, selection, workspaceID);
    return ensure(workspaceID, userID);
  }

  function assertTargetReady(
    current: AuthorizedWorkspaceRow,
    resumedAttemptID: string | undefined,
    mutation: boolean,
  ): string {
    if (!current.attemptID)
      throw new CommandError(
        "unavailable",
        "Native Source is not initialized; compute was not started",
      );
    if (resumedAttemptID && current.attemptID !== resumedAttemptID)
      throw new CommandError(
        "conflict",
        "Workspace compute changed during file access. Your editor buffer was retained.",
      );
    const connected = current.attemptReadable && hub.sourceConnected(current.attemptID);
    if (!mutation) {
      if (!connected)
        throw new CommandError("unavailable", "Actor Source is not ready; compute was not started");
      return current.attemptID;
    }
    if (isRuntimeAsleepState(current.attemptState))
      throw new CommandError(
        "unavailable",
        "Compute is not resumed. Keep your editor buffer and retry after it settles.",
      );
    if (resumedAttemptID && (!current.attemptReadable || !hub.sourceConnected(resumedAttemptID)))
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

  function classifyWakeKind(
    current: AuthorizedWorkspaceRow,
  ): "paused" | "stopped" | "starting" | "ready" {
    if (current.attemptState === "paused") return "paused";
    if (!current.attemptID || current.attemptState === "stopped") return "stopped";
    if (
      current.attemptState === "starting" &&
      (!current.attemptReadable || !hub.sourceConnected(current.attemptID))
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
    let current = await resolveAuthorizedWorkspaceIn(
      database.db,
      { workspaceID, userID },
      { write: mutation, attempt: "latest" },
    );
    const wakeKind = classifyWakeKind(current);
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
        resumedAttemptID = woken ?? current.attemptID ?? undefined;
      } finally {
        pendingWakes.delete(controller);
      }
      assertOpen(controller);
      current = await resolveAuthorizedWorkspaceIn(
        database.db,
        { workspaceID, userID },
        { write: mutation, attempt: "latest" },
      );
    }
    const attemptID = assertTargetReady(current, resumedAttemptID, mutation);
    assertOpen(controller);
    return { projectID: current.projectID, attemptID };
  }

  return {
    ensure,
    get: ensure,
    ensurePersonal: (projectID: string, userID: string) => ensureSelection(userID, { projectID }),
    ensureChange: (changeID: string, userID: string) => ensureSelection(userID, { changeID }),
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
    revokeUser(userID: string) {
      for (const [controller, stream] of streams) if (stream.userID === userID) controller.abort();
    },
    async reconcileUserAccess(userID: string) {
      const allowed = new Map<string, boolean>();
      for (const [controller, stream] of streams) {
        if (stream.userID !== userID) continue;
        if (!allowed.has(stream.workspaceID)) {
          try {
            await workspaceAuthorityIn(database.db, stream.workspaceID, userID);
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

export function createWorkspaceSourceProtocol(
  sources: Pick<ReturnType<typeof createWorkspaceSourceController>, "forward">,
) {
  return async (request: Request, userID: string): Promise<Response | undefined> => {
    const path = new URL(request.url).pathname;
    const workspace = path.match(
      /^\/api\/workspaces\/([0-9a-f-]{36})\/source\/(stat|list|files|read|write|mkdir|rename|delete|search|events)$/,
    );
    if (!workspace?.[1]) return undefined;
    const workspaceID = workspace[1];
    const operation = workspace[2];
    if (!operation) return undefined;
    return sources.forward(workspaceID, userID, operation, request);
  };
}
