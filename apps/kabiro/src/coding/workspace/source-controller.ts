import type { createDatabase } from "#db/client";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import type { WorkspaceSourceState } from "#domain/workspace";
import {
  type AuthorizedWorkspaceRow,
  resolveAuthorizedWorkspaceIn,
  workspaceAuthorityIn,
} from "../../platform/access/workspace";
import { readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { ensureWorkspaceRecord, type RuntimeHub } from "../runtime/api";
import { isRuntimeAsleepState, isRuntimeStartingState } from "../runtime/contracts";

const SOURCE_OPERATIONS = new Set(
  "stat list files read write mkdir rename delete search events".split(" "),
);
const SOURCE_MUTATIONS = new Set(["write", "mkdir", "rename", "delete"]);

export async function boundedSourceBody(
  request: Request,
  signal: AbortSignal = request.signal,
): Promise<Uint8Array<ArrayBuffer>> {
  const result = await readBoundedRequestBody(request, {
    maxBytes: 4 << 20,
    timeoutMs: 10_000,
    signal,
  });
  if (result.ok) return result.bytes;
  if (result.reason === "missing") return new Uint8Array();
  if (result.reason === "too-large") throw new Error("Source request exceeds 4 MiB");
  throw new DOMException("The operation timed out.", "TimeoutError");
}

export function linkAbortSignal(source: AbortSignal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  source.addEventListener("abort", onAbort, { once: true });
  if (source.aborted) controller.abort();
  return { controller, unlink: () => source.removeEventListener("abort", onAbort) };
}

export function trackStreamingResponse(
  response: Response,
  controller: AbortController,
  finish: () => void,
  options?: { errorMessage?: string },
) {
  if (!response.body) {
    finish();
    return response;
  }
  const reader = response.body.getReader();
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(target) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            target.close();
            finish();
          } else target.enqueue(chunk.value);
        } catch {
          if (options?.errorMessage) target.error(new Error(options.errorMessage));
          else target.close();
          finish();
        }
      },
      async cancel() {
        controller.abort();
        await reader.cancel().catch(() => {});
        finish();
      },
    }),
    { status: response.status, statusText: response.statusText, headers: response.headers },
  );
}

interface SourceWorkspaceView {
  readonly workspaceID: string;
  readonly label: string;
  readonly state: WorkspaceSourceState;
  readonly failure: string | null;
}

const FORWARDED_SOURCE_HEADERS = [
  "x-kabiro-source-raw",
  "x-kabiro-source-path",
  "x-kabiro-source-version",
  "if-none-match",
] as const;

const MAX_RAW_SOURCE_BYTES = 32 << 20;

async function buildAdmittedSourceRequest(
  request: Request,
  operation: string,
  signal: AbortSignal,
): Promise<Request | Response> {
  const isEvents = operation === "events";
  const isRaw =
    (operation === "read" || operation === "write") &&
    request.headers.get("x-kabiro-source-raw") === "1";
  if (isRaw && operation === "write") {
    const cl = Number(request.headers.get("content-length"));
    if (Number.isFinite(cl) && cl > MAX_RAW_SOURCE_BYTES)
      return Response.json({ error: "Source file exceeds the size limit" }, { status: 413 });
  }
  const content = isEvents || isRaw ? undefined : await boundedSourceBody(request, signal);
  const headers = new Headers();
  if (isRaw) {
    for (const h of FORWARDED_SOURCE_HEADERS) {
      const val = request.headers.get(h);
      if (val !== null) headers.set(h, val);
    }
  }
  const body = isRaw && operation === "write" && request.body ? request.body : content;
  return new Request(request.url, {
    method: isEvents ? "GET" : "POST",
    headers,
    ...(body === undefined ? {} : { body }),
    signal,
  });
}

export function createWorkspaceSourceController(
  database: ReturnType<typeof createDatabase>,
  hub: Pick<RuntimeHub, "sourceConnected" | "parentConnected" | "ready" | "request"> &
    Partial<Pick<RuntimeHub, "waitForUpdate">>,
  options?: {
    wakeForAccess?(
      workspaceID: string,
      userID: string,
      signal?: AbortSignal,
      write?: boolean,
      authorized?: AuthorizedWorkspaceRow,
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
      failure:
        ready || preparing || paused
          ? null
          : "File access is not ready. The Workspace may still be starting or reconnecting. Keep your unsaved edits.",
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
      return await ensure(workspaceID, userID);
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
    const attemptID = resumedAttemptID ?? current.attemptID;
    if (!attemptID)
      throw new CommandError(
        "unavailable",
        "Native Source is not initialized; compute was not started",
      );
    const connected =
      (resumedAttemptID !== undefined || current.attemptReadable) && hub.sourceConnected(attemptID);
    if (!mutation) {
      if (!connected)
        throw new CommandError("unavailable", "Actor Source is not ready; compute was not started");
      return attemptID;
    }
    if (resumedAttemptID === undefined && isRuntimeAsleepState(current.attemptState))
      throw new CommandError(
        "unavailable",
        "Compute is not resumed. Keep your editor buffer and retry after it settles.",
      );
    if (resumedAttemptID && !connected)
      throw new CommandError(
        "conflict",
        "Source resume is unconfirmed or Workspace compute changed. Keep your editor buffer.",
      );
    if (!connected)
      throw new CommandError(
        "unavailable",
        "Current files are still connecting. Your editor buffer and writing authority are retained.",
      );
    return attemptID;
  }

  const classifyWakeKind = (current: AuthorizedWorkspaceRow) =>
    current.attemptState === "paused"
      ? "paused"
      : !current.attemptID || current.attemptState === "stopped"
        ? "stopped"
        : current.attemptState === "starting" &&
            (!current.attemptReadable || !hub.sourceConnected(current.attemptID))
          ? "starting"
          : "ready";

  async function resolveForwardTarget(
    workspaceID: string,
    userID: string,
    operation: string,
    mutation: boolean,
    wakeCompute: boolean,
    controller: AbortController,
  ) {
    controller.signal.throwIfAborted();
    const current = await resolveAuthorizedWorkspaceIn(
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
        const woken = await options.wakeForAccess(
          workspaceID,
          userID,
          controller.signal,
          mutation,
          current,
        );
        resumedAttemptID = woken ?? current.attemptID ?? undefined;
      } finally {
        pendingWakes.delete(controller);
      }
      assertOpen(controller);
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
      if (!SOURCE_OPERATIONS.has(operation)) return new Response(null, { status: 404 });
      if (request.method !== (operation === "events" ? "GET" : "POST"))
        return new Response(null, { status: 405 });
      const { controller, unlink } = linkAbortSignal(request.signal);
      const cleanup = () => {
        streams.delete(controller);
        unlink();
      };
      let retained = false;
      try {
        const isEvents = operation === "events";
        const admittedRequest = await buildAdmittedSourceRequest(
          request,
          operation,
          controller.signal,
        );
        if (admittedRequest instanceof Response) return admittedRequest;
        const target = await resolveForwardTarget(
          workspaceID,
          userID,
          operation,
          SOURCE_MUTATIONS.has(operation),
          wakeCompute,
          controller,
        );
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
      for (const [c, s] of streams) if (s.userID === userID && s.projectID === projectID) c.abort();
    },
    revokeUser(userID: string) {
      for (const [c, s] of streams) if (s.userID === userID) c.abort();
    },
    async reconcileUserAccess(userID: string) {
      const allowed = new Map<string, boolean>();
      for (const [controller, stream] of streams) {
        if (stream.userID !== userID) continue;
        if (!allowed.has(stream.workspaceID)) {
          allowed.set(
            stream.workspaceID,
            await workspaceAuthorityIn(database.db, stream.workspaceID, userID).then(
              () => true,
              (cause: unknown) => {
                if (
                  !(cause instanceof CommandError) ||
                  !["forbidden", "not-found"].includes(cause.code)
                )
                  throw cause;
                return false;
              },
            ),
          );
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
    const m = new URL(request.url).pathname.match(
      /^\/api\/workspaces\/([0-9a-f-]{36})\/source\/(stat|list|files|read|write|mkdir|rename|delete|search|events)$/,
    );
    return m?.[1] && m[2] ? sources.forward(m[1], userID, m[2], request) : undefined;
  };
}
