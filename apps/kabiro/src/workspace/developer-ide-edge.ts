import type { ServerWebSocket } from "bun";
import type { createDatabase } from "#db/client";
import { invalidateDeveloperIDEEndpoint } from "#runtime-kubernetes/developer-ide";
import { CommandError } from "../command-error";
import { json } from "../http";
import { kabiroRequestURL } from "../request-origin";
import { scopeRuntimeEmbedding, theiaConnectionToken } from "../runtime/api";
import type { createWorkspaceCollaboration } from "./collaboration";
import { createDeveloperIDEAccess, developerIDEPath } from "./developer-ide-access";
import type { createDeveloperIDEController } from "./developer-ide-controller";
import { developerIDEOrigin } from "./developer-ide-origin";
import { proxyEditorUpstream, reconnectingEditorDocument } from "./developer-ide-proxy";
import type { createDeveloperIDERuntime } from "./developer-ide-runtime";
import { boundedSourceBody } from "./source-body";
import type { createWorkspaceSourceController } from "./source-controller";

export interface DeveloperEditorSocketData {
  readonly kind: "developer-editor";
  readonly token: string;
  readonly userID: string;
  readonly epoch: number;
  readonly backendURL: string;
  readonly connectionToken?: string;
}
type EditorSocket = ServerWebSocket<DeveloperEditorSocketData>;
// Bun supports handshake headers. DOM's constructor type omits that server-only overload.
const BackendWebSocket = WebSocket as typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions): WebSocket;
};
interface Connection {
  readonly backend: WebSocket;
  readonly queue: Array<string | Uint8Array>;
  bytes: number;
  readonly deadline: ReturnType<typeof setTimeout>;
}
const editorRoute =
  /^\/editor\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\/([1-9][0-9]*)(\/.*)$/;
const collaborationRoute =
  /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/collaboration\/(sync|save|participants|read|resolve)$/;
const sourceContextRoute = /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/source\/context$/;
const sourceActionRoute =
  /^\/__kabiro\/workspaces\/([0-9a-f-]{36})\/source\/(stat|list|read|write|mkdir|rename|delete|search|events)$/;

function parseEditorRoute(request: Request, kabiroOrigin: string) {
  const url = kabiroRequestURL(request, kabiroOrigin);
  const matched = url.pathname.match(editorRoute);
  const userID = matched?.[1];
  const epoch = Number(matched?.[2]);
  const suffix = matched?.[3];
  if (!userID || !suffix || !Number.isSafeInteger(epoch)) return null;
  return { url, userID, epoch, suffix };
}

function trackStreamingResponse(
  response: Response,
  controller: AbortController,
  finish: () => void,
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
          target.error(new Error("Editor connection closed"));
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

async function handleCollaborationRequest(
  suffix: string,
  request: Request,
  collaboration: ReturnType<typeof createWorkspaceCollaboration> | undefined,
  userID: string,
  sessionID: string,
): Promise<Response | null> {
  const shared = suffix.match(collaborationRoute);
  if (!shared?.[1] || !shared[2]) return null;
  if (!collaboration) throw new CommandError("unavailable", "Shared editing is unavailable");
  const workspaceID = shared[1];
  const action = shared[2];
  if (action === "participants" && request.method === "GET")
    return json(await collaboration.participants(workspaceID, userID));
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const bytes = await boundedSourceBody(request, request.signal);
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new CommandError("invalid", "Invalid JSON request body");
  }
  if (action === "read") {
    return json(
      await collaboration.read(
        userID,
        workspaceID,
        String((input as { path?: string }).path ?? ""),
      ),
    );
  }
  if (action === "resolve") return json(await collaboration.resolve(userID, workspaceID, input));
  if (action === "save") return json(await collaboration.save(userID, workspaceID, input));
  return json(await collaboration.sync({ userID, sessionID, kind: "person" }, workspaceID, input));
}

async function handleSourceContextRequest(
  suffix: string,
  request: Request,
  sources: ReturnType<typeof createWorkspaceSourceController>,
  userID: string,
): Promise<Response | null> {
  const presentation = suffix.match(sourceContextRoute);
  if (!presentation?.[1]) return null;
  if (request.method !== "GET") return new Response(null, { status: 405 });
  const source = await sources.get(presentation[1], userID);
  return json({ workspaceID: source.workspaceID, label: source.label });
}

function forwardSocketMessage(connection: Connection, message: string | Uint8Array, bytes: number) {
  if (connection.backend.readyState === WebSocket.OPEN) {
    connection.backend.send(typeof message === "string" ? message : new Uint8Array(message));
    return;
  }
  if (connection.backend.readyState === WebSocket.CONNECTING) {
    connection.queue.push(typeof message === "string" ? message : message.slice());
    connection.bytes += bytes;
  }
}

function createAbortTracker(
  request: Request,
  requests: Map<AbortController, string>,
  token: string,
) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  request.signal.addEventListener("abort", onAbort, { once: true });
  if (request.signal.aborted) controller.abort();
  requests.set(controller, token);
  const finish = () => {
    requests.delete(controller);
    request.signal.removeEventListener("abort", onAbort);
  };
  return { controller, finish };
}

type ParsedEditorRoute = NonNullable<ReturnType<typeof parseEditorRoute>>;

function isInitialEditorDocument(request: Request, suffix: string) {
  return (
    request.method === "GET" &&
    suffix === "/" &&
    request.headers.get("accept")?.includes("text/html") === true
  );
}

function shouldRenderReconnectingDocument(
  initialDocument: boolean,
  aborted: boolean,
  cause: unknown,
) {
  return (
    initialDocument && !aborted && cause instanceof CommandError && cause.code === "unavailable"
  );
}

async function authorizeEditorRoute(
  request: Request,
  kabiroOrigin: string,
  access: ReturnType<typeof createDeveloperIDEAccess>,
): Promise<
  | { kind: "response"; response: Response }
  | {
      kind: "authorized";
      parsed: ParsedEditorRoute;
      authorized: NonNullable<Awaited<ReturnType<typeof access.authorize>>>;
    }
> {
  const parsed = parseEditorRoute(request, kabiroOrigin);
  if (!parsed)
    return { kind: "response", response: json({ error: "Editor path is invalid" }, 404) };
  const redeemed = await access.redeem(parsed.url, parsed.userID, parsed.epoch);
  if (redeemed) return { kind: "response", response: redeemed };
  const authorized = await access.authorize(request, parsed.userID, parsed.epoch);
  if (!authorized) {
    return { kind: "response", response: json({ error: "Editor access required" }, 401) };
  }
  const mutating = request.method !== "GET" && request.method !== "HEAD";
  if (mutating && request.headers.get("origin") !== parsed.url.origin) {
    return { kind: "response", response: json({ error: "Editor origin is invalid" }, 403) };
  }
  return { kind: "authorized", parsed, authorized };
}

async function handleImmediateEditorRoutes(
  parsed: ParsedEditorRoute,
  request: Request,
  kabiroOrigin: string,
  sessionID: string,
  collaboration: ReturnType<typeof createWorkspaceCollaboration> | undefined,
  sources: ReturnType<typeof createWorkspaceSourceController>,
): Promise<Response | null> {
  if (parsed.suffix === "/__kabiro/context" && request.method === "GET") {
    return json({ kabiroOrigin, userID: parsed.userID, epoch: parsed.epoch });
  }
  const collabResponse = await handleCollaborationRequest(
    parsed.suffix,
    request,
    collaboration,
    parsed.userID,
    sessionID,
  );
  if (collabResponse) return collabResponse;
  return handleSourceContextRequest(parsed.suffix, request, sources, parsed.userID);
}

export function createDeveloperIDEEdge(
  database: ReturnType<typeof createDatabase>,
  editors: ReturnType<typeof createDeveloperIDEController>,
  sources: ReturnType<typeof createWorkspaceSourceController>,
  kabiroOrigin: string,
  runtime: ReturnType<typeof createDeveloperIDERuntime>,
  collaboration?: ReturnType<typeof createWorkspaceCollaboration>,
) {
  const sockets = new Map<EditorSocket, Connection>();
  const requests = new Map<AbortController, string>();
  const access = createDeveloperIDEAccess(database, editors, kabiroOrigin, (token) => {
    runtime.revokeEditor(token);
    for (const [socket] of sockets)
      if (socket.data.token === token) socket.close(1008, "Editor access revoked");
    for (const [controller, owner] of requests) if (owner === token) controller.abort();
  });

  async function dispatchTrackedRoute(input: {
    request: Request;
    url: URL;
    userID: string;
    epoch: number;
    suffix: string;
    authorized: NonNullable<Awaited<ReturnType<typeof access.authorize>>>;
    signal: AbortSignal;
    initialDocument: boolean;
  }) {
    const execution = await runtime.route(
      input.suffix,
      new Request(input.request, { signal: input.signal }),
      input.authorized,
    );
    if (execution) return { kind: "track" as const, response: execution };
    const source = input.suffix.match(sourceActionRoute);
    if (source?.[1] && source[2]) {
      const response = await sources.forward(
        source[1],
        input.userID,
        source[2],
        new Request(input.request, { signal: input.signal }),
      );
      return { kind: "track" as const, response };
    }
    if (input.suffix.startsWith("/__kabiro/")) {
      return {
        kind: "track" as const,
        response: json({ error: "Editor operation is unavailable" }, 404),
      };
    }
    return proxyEditorUpstream({
      request: input.request,
      url: input.url,
      editors,
      kabiroOrigin,
      userID: input.userID,
      epoch: input.epoch,
      suffix: input.suffix,
      signal: input.signal,
      initialDocument: input.initialDocument,
    });
  }

  return {
    matches(path: string) {
      return editorRoute.test(path);
    },
    async issue(
      userID: string,
      sessionID: string,
      embedded: boolean,
      workspaceID?: string,
      theme?: "light" | "dark",
    ) {
      const current = await editors.get(userID);
      if (workspaceID) await sources.get(workspaceID, userID);
      const token = await access.issue({
        userID,
        sessionID,
        epoch: current.epoch,
        expires: Date.now() + 8 * 60 * 60 * 1000,
        embedded,
      });
      const url = new URL(
        developerIDEPath(userID, current.epoch),
        developerIDEOrigin(kabiroOrigin, userID, current.epoch),
      );
      url.searchParams.set("kabiro-grant", token);
      if (workspaceID) {
        url.searchParams.set("workspace", workspaceID);
      }
      if (theme) {
        url.searchParams.set("theme", theme);
      }
      return url.href;
    },
    async socketData(request: Request): Promise<DeveloperEditorSocketData | Response> {
      const parsed = parseEditorRoute(request, kabiroOrigin);
      if (!parsed || request.headers.get("origin") !== parsed.url.origin)
        return json({ error: "Editor origin is invalid" }, 403);
      const { url, userID, epoch, suffix } = parsed;
      const authorized = await access.authorize(request, userID, epoch);
      if (!authorized) return json({ error: "Editor access required" }, 401);
      // Pinned Theia multiplexes its RPC channels over native Socket.IO.
      if (suffix !== "/socket.io/") return json({ error: "Editor socket is unavailable" }, 404);
      const origin = await editors.connection(userID, epoch);
      const target = new URL(`${suffix}${url.search}`, origin);
      target.protocol = "ws:";
      const connectionToken = theiaConnectionToken(request.headers);
      return {
        kind: "developer-editor",
        token: authorized.token,
        userID,
        epoch,
        backendURL: target.href,
        ...(connectionToken ? { connectionToken } : {}),
      };
    },
    async executionSocketData(request: Request) {
      const url = kabiroRequestURL(request, kabiroOrigin);
      const match = url.pathname.match(editorRoute);
      if (!match?.[1] || !match[3] || request.headers.get("origin") !== url.origin)
        return json({ error: "Editor origin is invalid" }, 403);
      const authorized = await access.authorize(request, match[1], Number(match[2]));
      if (!authorized) return json({ error: "Editor access required" }, 401);
      return (
        (await runtime.socketData(match[3], authorized)) ??
        json({ error: "Interactive path is invalid" }, 404)
      );
    },
    async route(request: Request) {
      const gate = await authorizeEditorRoute(request, kabiroOrigin, access);
      if (gate.kind === "response") return gate.response;
      const { parsed, authorized } = gate;
      const immediate = await handleImmediateEditorRoutes(
        parsed,
        request,
        kabiroOrigin,
        authorized.grant.sessionID,
        collaboration,
        sources,
      );
      if (immediate) return immediate;

      const { controller, finish } = createAbortTracker(request, requests, authorized.token);
      const initialDocument = isInitialEditorDocument(request, parsed.suffix);
      try {
        const result = await dispatchTrackedRoute({
          request,
          url: parsed.url,
          userID: parsed.userID,
          epoch: parsed.epoch,
          suffix: parsed.suffix,
          authorized,
          signal: controller.signal,
          initialDocument,
        });
        if (result.kind === "direct") {
          finish();
          return result.response;
        }
        return trackStreamingResponse(
          scopeRuntimeEmbedding(result.response, kabiroOrigin),
          controller,
          finish,
        );
      } catch (cause) {
        const aborted = controller.signal.aborted;
        finish();
        controller.abort();
        if (shouldRenderReconnectingDocument(initialDocument, aborted, cause)) {
          return scopeRuntimeEmbedding(reconnectingEditorDocument(), kabiroOrigin);
        }
        throw cause;
      }
    },
    open(socket: EditorSocket) {
      if (!access.has(socket.data.token)) {
        socket.close(1008, "Editor access revoked");
        return;
      }
      const backend = new BackendWebSocket(socket.data.backendURL, {
        headers: socket.data.connectionToken
          ? { cookie: `theia-connection-token=${socket.data.connectionToken}` }
          : {},
      });
      backend.binaryType = "arraybuffer";
      const connection: Connection = {
        backend,
        queue: [],
        bytes: 0,
        deadline: setTimeout(() => socket.close(1011, "Editor connection timed out"), 10_000),
      };
      sockets.set(socket, connection);
      backend.addEventListener("open", () => {
        clearTimeout(connection.deadline);
        for (const item of connection.queue)
          backend.send(typeof item === "string" ? item : new Uint8Array(item));
        connection.queue.length = 0;
        connection.bytes = 0;
      });
      backend.addEventListener("message", (event) => {
        if (socket.getBufferedAmount() > 12 << 20) {
          socket.close(1009, "Editor output limit exceeded");
          return;
        }
        if (typeof event.data === "string") socket.send(event.data);
        else socket.send(new Uint8Array(event.data as ArrayBuffer));
      });
      backend.addEventListener("close", () => {
        if (sockets.has(socket)) socket.close(1011, "Editor backend disconnected");
      });
      backend.addEventListener("error", () => {
        invalidateDeveloperIDEEndpoint(socket.data.userID, socket.data.epoch);
        if (sockets.has(socket)) socket.close(1011, "Editor backend unavailable");
      });
    },
    message(socket: EditorSocket, message: string | Uint8Array) {
      const connection = sockets.get(socket);
      if (!connection) return;
      if (!access.has(socket.data.token)) {
        socket.close(1008, "Editor access revoked");
        return;
      }
      const bytes = typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;
      const exceedsLimit =
        connection.backend.bufferedAmount + connection.bytes + bytes > 12 << 20 ||
        connection.queue.length >= 64;
      if (exceedsLimit) {
        socket.close(1009, "Editor input limit exceeded");
        return;
      }
      forwardSocketMessage(connection, message, bytes);
    },
    close(socket: EditorSocket) {
      const connection = sockets.get(socket);
      if (!connection) return;
      sockets.delete(socket);
      clearTimeout(connection.deadline);
      connection.backend.close();
    },
    revokeUser: access.revokeUser,
    async sweep(userID?: string) {
      await access.sweep(userID);
      runtime.sweep();
    },
  };
}
