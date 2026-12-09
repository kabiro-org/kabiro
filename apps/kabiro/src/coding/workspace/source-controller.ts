import type { DatabaseTransaction } from "#db/client";
import { nativeLifecycleWindowMS } from "#domain/runtime/timing";
import { createAgentTurnStore } from "../../agents/agent/api";
import {
  initialSourceRoleIn,
  retainedSourcePreparationIn,
  type SourceRoleFence,
} from "../../platform/access/api";
import { workspaceWriteAuthorityIn } from "../../platform/access/change-writer";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../runtime/api";
import { boundedSourceBody } from "./source-body";
import {
  acquireSourceForwardLock,
  assertNoDirtySharedDocument,
  ensureWorkspaceRecord,
  findWorkspaceIdByChange,
  hasLiveDispatchBinding,
  type NativeSourceRow,
  projectSourceWorkspaceView,
  readNativeSourceRow,
  readSourceWriter,
  type SourceDatabase,
  type SourceSQL,
  type SourceWorkspaceView,
} from "./source-store";

export type { SourceWorkspaceView };

// Native Substrate Actors are the sole owners of workspace files.
// Passive observation never wakes or starts compute; explicit file access
// wakes a paused Actor or starts an Actor on demand without starting AI inference.
export function createWorkspaceSourceController(
  database: SourceDatabase,
  hub: Pick<RuntimeHub, "sourceConnected" | "parentConnected" | "ready" | "request">,
  options?: {
    supportsInitialRole?(attemptID: string, sql: DatabaseTransaction): Promise<boolean>;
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
    await database.client.begin((sql) => authority(workspaceID, userID, sql));
    const current = await nativeRow(workspaceID);
    if (!current) throw new CommandError("not-found", "Native Workspace not found");
    const result = view(current);
    await database.client.begin((sql) => authority(workspaceID, userID, sql));
    return result;
  }

  async function fenceActor(
    workspaceID: string,
    attemptID: string,
    epoch: string,
    writable: boolean,
    requireLiveRole = false,
  ) {
    if (requireLiveRole && (!hub.ready(attemptID) || !hub.sourceConnected(attemptID)))
      throw new CommandError("unavailable", "Current Source role cannot be confirmed");
    if (!hub.sourceConnected(attemptID))
      throw new CommandError(
        "unavailable",
        "Source writing fence is unconfirmed. Existing buffers are preserved.",
      );
    const response = await hub.request(
      attemptID,
      "source",
      new Request("http://source.internal/", {
        method: "POST",
        body: JSON.stringify({ writerEpoch: Number(epoch), writable }),
        signal: AbortSignal.timeout(10_000),
      }),
      `/v1/workspaces/${workspaceID}/fence`,
    );
    if (!response.ok || (await response.json()).confirmed !== true)
      throw new CommandError(
        "unavailable",
        "Source writing fence is unconfirmed. Existing buffers are preserved.",
      );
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
    admittedRequest: Request;
    controller: AbortController;
  }) {
    const { sql, workspaceID, userID, current, resumedAttemptID, admittedRequest, controller } =
      input;
    const writer = await workspaceWriteAuthorityIn(sql, workspaceID, userID);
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
    const role = await readSourceWriter(workspaceID, sql);
    const writerEpoch = writer.writerEpoch ?? String(role.epoch);
    admittedRequest.headers.set("X-Kabiro-Writer-Epoch", writerEpoch);
    if (!role.writable || writerEpoch !== String(role.epoch))
      throw new CommandError("conflict", "Source writer changed; keep the editor buffer");
    const fence = await hub.request(
      current.attemptID,
      "source",
      new Request("http://source.internal/", {
        method: "POST",
        body: JSON.stringify({ writerEpoch: role.epoch, writable: true }),
        signal: admittedRequest.signal,
      }),
      `/v1/workspaces/${workspaceID}/fence`,
    );
    if (!fence.ok || (await fence.json()).confirmed !== true)
      throw new CommandError("unavailable", "Source writing fence is unconfirmed");
    controller.signal.throwIfAborted();
    if (closed) throw new CommandError("unavailable", "Kabiro Source is stopping");
  }

  async function fenceDispatchIn(
    sql: DatabaseTransaction,
    workspaceID: string,
    epoch: string,
    writable: boolean,
    current: NativeSourceRow | null,
    commission: Extract<SourceRoleFence, { mode: "dispatch" }>,
  ) {
    const bound = await hasLiveDispatchBinding(sql, workspaceID, epoch, commission);
    if (writable || !bound || current?.attemptID !== commission.attemptID || !current.ready)
      throw new CommandError("conflict", "Current Source dispatch identity changed");
    await fenceActor(workspaceID, commission.attemptID, epoch, false, true);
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
    async fenceChange(
      changeID: string,
      epoch: string,
      writable: boolean,
      commission?: SourceRoleFence,
    ) {
      if (commission?.mode === "retained-preparation") {
        const turns = createAgentTurnStore(database);
        const deadline = Date.now() + nativeLifecycleWindowMS;
        for (;;) {
          if (closed) throw new CommandError("unavailable", "Kabiro Source is stopping");
          const valid = await turns.validateExecution(
            commission.turnID,
            commission.ownerToken,
            async (sql) => {
              const retained = await retainedSourcePreparationIn(sql, commission.attemptID);
              if (
                writable ||
                retained?.changeID !== changeID ||
                retained.epoch !== epoch ||
                retained.turnID !== commission.turnID ||
                retained.ownerToken !== commission.ownerToken
              )
                throw new CommandError("conflict", "Retained Source preparation identity changed");
            },
          );
          if (!valid)
            throw new CommandError("conflict", "Build authority changed during Source preparation");
          if (
            hub.sourceConnected(commission.attemptID) &&
            hub.parentConnected(commission.attemptID)
          )
            return;
          if (Date.now() >= deadline)
            throw new CommandError("unavailable", "Retained Source transport is unconfirmed");
          // A cold Parent must finish initialization and admission without these locks.
          await Bun.sleep(100);
        }
      }
      const fence = async (sql: DatabaseTransaction) => {
        const workspaceID = await findWorkspaceIdByChange(sql, changeID);
        if (!workspaceID) {
          if (commission?.mode === "dispatch")
            throw new CommandError("unavailable", "Current Source Workspace is unavailable");
          return;
        }
        // Handoff can hold Change elsewhere. Do not wait behind a save that is
        // itself waiting for that Change row.
        const [lock] = await sql<{ acquired: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${`source:${workspaceID}`}, 0)) AS acquired`;
        if (!lock?.acquired)
          throw new CommandError(
            "unavailable",
            "Source owner is busy; writing fence is unconfirmed",
          );
        const current = await nativeRow(workspaceID, sql);
        if (commission?.mode === "dispatch") {
          await fenceDispatchIn(sql, workspaceID, epoch, writable, current, commission);
          return;
        }
        if (
          commission?.mode === "initial-bootstrap" &&
          !writable &&
          current?.attemptID &&
          !hub.parentConnected(current.attemptID) &&
          !hub.sourceConnected(current.attemptID) &&
          (await initialSourceRoleIn(sql, workspaceID, current.attemptID, epoch, commission)) &&
          (await options?.supportsInitialRole?.(current.attemptID, sql))
        )
          // There was no admitted human Source writer or dispatched input.
          // Authenticated cold startup initializes the read-only API role.
          // This is not a real fence ACK: dispatch must confirm it separately.
          return;
        if (current?.attemptID && current.runtimeState !== "stopped")
          await fenceActor(workspaceID, current.attemptID, epoch, writable);
      };
      if (commission) await fence(commission.sql);
      else await database.client.begin(fence);
    },
    async forward(
      workspaceID: string,
      userID: string,
      operation: string,
      request: Request,
      sharedSave = false,
      wakeCompute = true,
    ) {
      if (closed) throw new CommandError("unavailable", "Kabiro Source is stopping");
      if (operation === "events" ? request.method !== "GET" : request.method !== "POST")
        return new Response(null, { status: 405 });
      if (!/^(stat|list|read|write|mkdir|rename|delete|search|events)$/.test(operation))
        return new Response(null, { status: 404 });
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) controller.abort();
      let retained = false;
      try {
        // Slow body uploads must not hold membership or writer locks.
        const content =
          operation === "events" ? undefined : await boundedSourceBody(request, controller.signal);
        const admittedRequest = new Request(request.url, {
          method: operation === "events" ? "GET" : "POST",
          ...(content === undefined ? {} : { body: content }),
          signal: controller.signal,
        });
        const mutation = ["write", "mkdir", "rename", "delete"].includes(operation);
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
        const result = await database.client.begin(async (sql) => {
          await acquireSourceForwardLock(sql, workspaceID);
          const workspace = await authority(workspaceID, userID, sql);
          await assertNoDirtySharedDocument(sql, workspaceID, operation, content, sharedSave);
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
            throw new CommandError(
              "unavailable",
              "Actor Source is not ready; compute was not started",
            );
          if (mutation) {
            await admitSourceMutation({
              sql,
              workspaceID,
              userID,
              current,
              resumedAttemptID,
              admittedRequest,
              controller,
            });
          }
          streams.set(controller, { userID, workspaceID, projectID: workspace.projectID });
          return hub.request(
            current.attemptID,
            "source",
            admittedRequest,
            `/v1/workspaces/${workspaceID}/${operation}`,
          );
        });
        if (operation !== "events" || !result.ok || !result.body) return result;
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
      for (const [controller, stream] of streams)
        if (stream.userID === userID && stream.projectID === projectID) controller.abort();
    },
    revokeSharedMember(workspaceID: string, userID: string) {
      for (const [controller, stream] of streams)
        if (stream.userID === userID && stream.workspaceID === workspaceID) controller.abort();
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
    async recover() {
      // Connection readiness is observed on demand; restart never recreates Actor intent.
    },
    async close() {
      closed = true;
      for (const controller of pendingWakes) controller.abort();
      for (const controller of streams.keys()) controller.abort();
    },
  };
}
