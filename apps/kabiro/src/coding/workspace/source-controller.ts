import type { createDatabase } from "#db/client";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import type { WorkspaceSourceState } from "#domain/workspace";
import {
  type AuthorizedWorkspaceRow,
  resolveAuthorizedWorkspaceIn,
} from "../../platform/access/workspace";
import { compressResponse, readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { readWorkspaceCompute } from "../runtime/actor-lifecycle";
import {
  type createEnsureWorkspaceReady,
  ensureWorkspaceRecord,
  type RuntimeHub,
} from "../runtime/api";

const SOURCE_OPERATIONS = new Set(
  "stat list files read write mkdir rename delete search events".split(" "),
);
const SOURCE_MUTATIONS = new Set(["write", "mkdir", "rename", "delete"]);
const FORWARDED_SOURCE_HEADERS = [
  "x-kabiro-source-path",
  "x-kabiro-source-version",
  "if-none-match",
  "accept-encoding",
] as const;
const MAX_RAW_SOURCE_BYTES = 32 << 20;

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

interface SourceWorkspaceView {
  readonly workspaceID: string;
  readonly label: string;
  readonly state: WorkspaceSourceState;
  readonly failure: string | null;
  readonly ticketID?: string | undefined;
}

const companionSourcePath = (value: unknown) =>
  typeof value === "string" && (value === "@repos" || value.startsWith("@repos/"));
const readOnlySourceResponse = () =>
  Response.json({ error: "companion repository is read-only" }, { status: 403 });

function companionSourceMutation(request: Request, operation: string, body?: Uint8Array): boolean {
  if (!SOURCE_MUTATIONS.has(operation)) return false;
  try {
    if (operation === "write")
      return companionSourcePath(
        decodeURIComponent(request.headers.get("x-kabiro-source-path") ?? ""),
      );
    if (!body) return false;
    const input = JSON.parse(new TextDecoder().decode(body)) as {
      path?: unknown;
      destination?: unknown;
    };
    return (
      companionSourcePath(input.path) ||
      (operation === "rename" && companionSourcePath(input.destination))
    );
  } catch {
    return false;
  }
}

async function buildAdmittedSourceRequest(
  request: Request,
  operation: string,
  signal: AbortSignal,
): Promise<Request | Response> {
  const isEvents = operation === "events";
  const isRaw = operation === "read" || operation === "write";
  if (companionSourceMutation(request, operation)) return readOnlySourceResponse();
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (operation === "write") {
    const raw = await readBoundedRequestBody(request, {
      maxBytes: MAX_RAW_SOURCE_BYTES,
      timeoutMs: 30_000,
      signal,
    });
    if (!raw.ok) {
      if (raw.reason === "too-large")
        return Response.json({ error: "Source file exceeds the size limit" }, { status: 413 });
      if (raw.reason !== "missing")
        throw new DOMException("The operation timed out.", "TimeoutError");
      body = new Uint8Array();
    } else body = raw.bytes;
  } else if (!isEvents && !isRaw) {
    body = await boundedSourceBody(request, signal);
    if (companionSourceMutation(request, operation, body)) return readOnlySourceResponse();
  }
  const headers = new Headers();
  if (isRaw) {
    headers.set("x-kabiro-source-raw", "1");
    for (const h of FORWARDED_SOURCE_HEADERS) {
      const val = request.headers.get(h);
      if (val !== null) headers.set(h, val);
    }
  }
  return new Request(request.url, {
    method: isEvents ? "GET" : "POST",
    headers,
    ...(body === undefined ? {} : { body }),
    signal,
  });
}

export function createWorkspaceSourceController(
  database: ReturnType<typeof createDatabase>,
  hub: Pick<RuntimeHub, "sourceConnected" | "ready" | "request">,
  ensureWorkspaceReady?: ReturnType<typeof createEnsureWorkspaceReady>,
) {
  const shutdown = new AbortController();
  const eventStreams = new Map<AbortController, { userID: string; projectID: string }>();

  const assertOpen = (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (shutdown.signal.aborted) throw new CommandError("unavailable", "Kabiro Source is stopping");
  };

  async function toSourceView(current: AuthorizedWorkspaceRow): Promise<SourceWorkspaceView> {
    const ready = Boolean(
      current.attemptReadable && current.attemptID && hub.sourceConnected(current.attemptID),
    );
    const compute =
      ready || !current.attemptReadable
        ? null
        : await readWorkspaceCompute(database.db, current.workspaceID);
    const paused = !compute || compute.state === "paused" || compute.state === "stopped";
    return {
      workspaceID: current.workspaceID,
      ...(current.changeID ? { ticketID: current.changeID } : {}),
      label:
        current.kind === "personal"
          ? `Personal · ${current.projectName}`
          : `Ticket · ${current.ticketTitle ?? current.projectName}`,
      state: ready
        ? "ready"
        : paused
          ? "paused"
          : compute?.state === "failed"
            ? "failed"
            : "preparing",
      failure:
        ready || compute?.state === "starting" || paused
          ? null
          : "File access is not ready. The Workspace may still be starting or reconnecting. Keep your unsaved edits.",
    };
  }

  async function ensure(workspaceID: string, userID: string): Promise<SourceWorkspaceView> {
    assertOpen();
    return toSourceView(await resolveAuthorizedWorkspaceIn(database.db, { workspaceID, userID }));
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

  async function wakeOrReject(
    current: AuthorizedWorkspaceRow,
    workspaceID: string,
    userID: string,
    mutation: boolean,
    wakeCompute: boolean,
    signal: AbortSignal,
  ) {
    const compute = current.attemptReadable
      ? await readWorkspaceCompute(database.db, workspaceID, undefined, signal)
      : null;
    if (!wakeCompute)
      throw new CommandError(
        "unavailable",
        compute?.state === "paused"
          ? "Workspace compute is paused. Resume compute to synchronize shared editing. Your buffer is retained."
          : "Workspace compute is stopped. Start compute to access its files.",
      );
    if (!ensureWorkspaceReady)
      throw new CommandError(
        "unavailable",
        !current.attemptID || compute?.state === "paused" || compute?.state === "stopped"
          ? "Resume this Workspace to access its current files. Your editor buffer is retained."
          : mutation
            ? "Current files are still connecting. Your editor buffer and writing authority are retained."
            : "Actor Source is not ready; compute was not started",
      );
    const attemptID = await ensureWorkspaceReady(workspaceID, userID, {
      write: mutation,
      sourceOnly: true,
      signal,
      authorized: current,
    });
    assertOpen(signal);
    if (!hub.sourceConnected(attemptID))
      throw new CommandError(
        mutation ? "conflict" : "unavailable",
        "Source resume is unconfirmed or Workspace compute changed. Keep your editor buffer.",
      );
    return { projectID: current.projectID, attemptID };
  }

  async function resolveTarget(
    workspaceID: string,
    userID: string,
    operation: string,
    mutation: boolean,
    wakeCompute: boolean,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const current = await resolveAuthorizedWorkspaceIn(
      database.db,
      { workspaceID, userID },
      { write: mutation },
    );
    if (current.attemptID && current.attemptReadable && hub.sourceConnected(current.attemptID))
      return { projectID: current.projectID, attemptID: current.attemptID };
    if (operation !== "events")
      return wakeOrReject(current, workspaceID, userID, mutation, wakeCompute, signal);
    throw new CommandError(
      "unavailable",
      current.attemptID
        ? "Actor Source is not ready; compute was not started"
        : "Native Source is not initialized; compute was not started",
    );
  }

  return {
    ensure,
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
      const opCtrl = new AbortController();
      const signal = AbortSignal.any([request.signal, shutdown.signal, opCtrl.signal]);
      let retained = false;
      try {
        const admittedRequest = await buildAdmittedSourceRequest(request, operation, signal);
        if (admittedRequest instanceof Response) return admittedRequest;
        eventStreams.set(opCtrl, { userID, projectID: "" });
        const target = await resolveTarget(
          workspaceID,
          userID,
          operation,
          SOURCE_MUTATIONS.has(operation),
          wakeCompute,
          signal,
        );
        eventStreams.set(opCtrl, { userID, projectID: target.projectID });
        const result = await hub.request(
          target.attemptID,
          "source",
          admittedRequest,
          `/v1/workspaces/${workspaceID}/${operation}`,
        );
        if (operation !== "events" || !result.ok || !result.body)
          return operation === "read" ? result : compressResponse(request, result);
        retained = true;
        const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
        void result.body
          .pipeTo(writable, { signal: opCtrl.signal })
          .catch(() => {})
          .finally(() => {
            eventStreams.delete(opCtrl);
          });
        return new Response(readable, {
          status: result.status,
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      } finally {
        if (!retained) eventStreams.delete(opCtrl);
      }
    },
    async revokeMember(projectID: string, userID: string) {
      for (const [c, s] of eventStreams)
        if (s.userID === userID && s.projectID === projectID) c.abort();
    },
    async reconcileUserAccess(userID: string) {
      for (const [c, s] of eventStreams) if (s.userID === userID) c.abort();
    },
    async close() {
      shutdown.abort();
      for (const c of eventStreams.keys()) c.abort();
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
