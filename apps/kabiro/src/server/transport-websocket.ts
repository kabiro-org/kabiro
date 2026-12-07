import type { Server, ServerWebSocket } from "bun";
import { hashConnectorToken } from "#domain/runtime/identity";
import { CommandError } from "../command-error";
import { json, sameKabiroOrigin } from "../http";
import { installationInMaintenance } from "../installation/maintenance";
import type { DesktopVncSocketData } from "../runtime/api";
import type { createRuntimeWriterBoundary } from "../runtime/browser-writer";
import { appRuntimeSocketContext, RuntimeHub, type RuntimeSocketData } from "../runtime/hub";
import type { runtimeAppOriginRoute } from "../runtime-origins";
import {
  normalizeVoiceLanguage,
  normalizeVoicePrompt,
  type VoiceStreamSocketData,
} from "../voice/stream";
import type { DeveloperEditorSocketData } from "../workspace/developer-ide-edge";
import type { KabiroApplication } from "./application";
import type { KabiroProtocolServices } from "./protocols";

export type KabiroSocketData =
  | RuntimeSocketData
  | DeveloperEditorSocketData
  | VoiceStreamSocketData
  | DesktopVncSocketData;

export type KabiroTransportServices = KabiroProtocolServices &
  Pick<
    KabiroApplication,
    "kabiroHost" | "runtimeController" | "startFetch" | "staticAssets" | "serverFunctionEndpoint"
  > & {
    kabiroPort?: KabiroApplication["kabiroPort"];
    helmRelease?: KabiroApplication["helmRelease"];
    voiceStreamHandler?: KabiroApplication["voiceStreamHandler"];
    desktopVncHandler?: KabiroApplication["desktopVncHandler"];
    workspaceSSHGateway?: KabiroApplication["workspaceSSHGateway"];
  };

export type WebSocketUpgradeResult = { handled: false } | { handled: true; response?: Response };

type WebSocketUpgradeRequest = {
  request: Request;
  connectionRequest: Request;
  url: URL;
  server: Server<KabiroSocketData>;
  originApp: ReturnType<typeof runtimeAppOriginRoute>;
};

const LIVE_VNC_PATTERN = /^\/api\/changes\/([0-9a-f-]+)\/review\/live-vnc$/;
const PREVIEW_VNC_PATTERN = /^\/runtime\/([0-9a-f-]+)\/desktop\/vnc$/;
const APP_SOCKET_PATTERN =
  /^\/runtime\/([0-9a-f-]+)\/(?:(app)|preview\/(app(?:-[a-z][a-z0-9-]{0,26})?))(\/.*)?$/;
const SESSION_UUID_PATTERN = /^[0-9a-f-]{36}$/i;

function negotiateBinaryVncProtocol(request: Request): string | undefined {
  return request.headers
    .get("sec-websocket-protocol")
    ?.split(",")
    .map((value) => value.trim())
    .find((value) => value === "binary");
}

function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("upgrade")?.toLowerCase() === "websocket";
}

function createWebSocketAuthorizer(
  application: KabiroTransportServices,
  hasHelmRelease: () => boolean,
) {
  const { database, kabiroOrigin, requireSession } = application;
  return async function authorizeAuthenticatedWebSocket(options: {
    request: Request;
    originError: string;
    authFailureMessage: string;
    checkMaintenance?: boolean;
    authorize: (userID: string) => Promise<void>;
  }): Promise<{ userID: string } | Response> {
    if (!sameKabiroOrigin(options.request, kabiroOrigin)) {
      return json({ error: options.originError }, 403);
    }
    if (
      options.checkMaintenance &&
      hasHelmRelease() &&
      (await installationInMaintenance(database))
    ) {
      return json(
        {
          error:
            "Kabiro is being updated. Your saved work is retained. Try again after maintenance.",
        },
        503,
        { "retry-after": "30" },
      );
    }
    const session = await requireSession(options.request);
    if (!session) return json({ error: "Authentication required" }, 401);
    try {
      await options.authorize(session.user.id);
    } catch (cause) {
      if (cause instanceof CommandError) return json({ error: cause.message }, cause.status);
      return json({ error: options.authFailureMessage }, 503);
    }
    return { userID: session.user.id };
  };
}

export function createWebSocketUpgradeDispatcher(
  application: KabiroTransportServices,
  hasHelmRelease: () => boolean,
) {
  const {
    accessController,
    desktopVncHandler,
    developerIDEEdge,
    runtimeAccess,
    runtimeController,
    runtimeHub,
    runtimeReady,
    voiceStreamHandler,
    workspaceSSHGateway,
  } = application;
  const authorizeAuthenticatedWebSocket = createWebSocketAuthorizer(application, hasHelmRelease);

  function upgradeSSHGatewayStream({
    request,
    connectionRequest,
    server,
  }: WebSocketUpgradeRequest): WebSocketUpgradeResult {
    if (!workspaceSSHGateway) {
      return {
        handled: true,
        response: json({ error: "Workspace SSH gateway is unavailable" }, 404),
      };
    }
    const authorized = workspaceSSHGateway.authorizeStream(request);
    if (authorized instanceof Response) return { handled: true, response: authorized };
    if (!server.upgrade(connectionRequest, { data: authorized })) {
      if (authorized.kind === "browser" && authorized.accessToken) {
        runtimeAccess.revoke(authorized.accessToken);
      }
      return { handled: true, response: json({ error: "Workspace SSH upgrade failed" }, 500) };
    }
    return { handled: true };
  }

  async function upgradeVoiceStream({
    request,
    connectionRequest,
    url,
    server,
  }: WebSocketUpgradeRequest): Promise<WebSocketUpgradeResult> {
    const auth = await authorizeAuthenticatedWebSocket({
      request,
      originError: "Kabiro command origin is invalid",
      authFailureMessage: "Voice stream authorization failed",
      checkMaintenance: true,
      authorize: (userID) => accessController.authorizeAPI(request, userID),
    });
    if (auth instanceof Response) return { handled: true, response: auth };
    if (!voiceStreamHandler?.enabled) {
      return {
        handled: true,
        response: json(
          {
            code: "voice.not_configured",
            error:
              "Cluster voice transcription is not enabled on this installation. Configure voice in Helm or use browser dictation.",
          },
          503,
        ),
      };
    }
    const language = normalizeVoiceLanguage(url.searchParams.get("language"));
    const prompt = normalizeVoicePrompt(url.searchParams.get("prompt"));
    const upgraded = server.upgrade(connectionRequest, {
      data: {
        kind: "voice-stream",
        userID: auth.userID,
        ...(language ? { language } : {}),
        ...(prompt ? { prompt } : {}),
      },
    });
    if (!upgraded) {
      return { handled: true, response: json({ error: "Voice stream upgrade failed" }, 500) };
    }
    return { handled: true };
  }

  async function upgradeLiveVnc(
    context: WebSocketUpgradeRequest,
    changeId: string | undefined,
  ): Promise<WebSocketUpgradeResult> {
    const { request, connectionRequest, url, server } = context;
    const auth = await authorizeAuthenticatedWebSocket({
      request,
      originError: "Cross-origin WebSocket rejected",
      authFailureMessage: "Live QA desktop authorization failed",
      authorize: (userID) => accessController.authorizeAPI(request, userID),
    });
    if (auth instanceof Response) return { handled: true, response: auth };
    const sessionId = url.searchParams.get("sessionId") ?? undefined;
    if (
      !changeId ||
      !desktopVncHandler ||
      !sessionId ||
      !SESSION_UUID_PATTERN.test(sessionId) ||
      !desktopVncHandler.hasLiveSessionForChange(sessionId, changeId)
    ) {
      return {
        handled: true,
        response: json({ error: "Live QA desktop stream is unavailable" }, 404),
      };
    }
    const vncProto = negotiateBinaryVncProtocol(request);
    const upgraded = server.upgrade(connectionRequest, {
      ...(vncProto ? { headers: { "sec-websocket-protocol": vncProto } } : {}),
      data: {
        kind: "desktop-vnc",
        mode: "qa-live",
        readOnly: true,
        userID: auth.userID,
        sessionId,
      },
    });
    if (!upgraded) {
      return { handled: true, response: json({ error: "Live QA desktop upgrade failed" }, 500) };
    }
    return { handled: true };
  }

  async function upgradePreviewVnc(
    context: WebSocketUpgradeRequest,
    attemptID: string | undefined,
  ): Promise<WebSocketUpgradeResult> {
    const { request, connectionRequest, server } = context;
    if (!attemptID || !desktopVncHandler) {
      return {
        handled: true,
        response: json({ error: "Remote desktop preview is unavailable" }, 404),
      };
    }
    const auth = await authorizeAuthenticatedWebSocket({
      request,
      originError: "Cross-origin WebSocket rejected",
      authFailureMessage: "Remote desktop authorization failed",
      authorize: (userID) => accessController.requireRuntime(userID, attemptID, "app"),
    });
    if (auth instanceof Response) return { handled: true, response: auth };
    if (!(await runtimeReady(attemptID))) {
      return { handled: true, response: json({ error: "Runtime is not ready" }, 409) };
    }
    const vncProto = negotiateBinaryVncProtocol(request);
    const upgraded = server.upgrade(connectionRequest, {
      ...(vncProto ? { headers: { "sec-websocket-protocol": vncProto } } : {}),
      data: {
        kind: "desktop-vnc",
        mode: "preview",
        readOnly: false,
        userID: auth.userID,
        attemptID,
      },
    });
    if (!upgraded) {
      return {
        handled: true,
        response: json({ error: "Remote desktop preview upgrade failed" }, 500),
      };
    }
    return { handled: true };
  }

  async function upgradeDeveloperIDE({
    request,
    connectionRequest,
    url,
    server,
  }: WebSocketUpgradeRequest): Promise<WebSocketUpgradeResult> {
    try {
      const data = url.pathname.includes("/__kabiro/")
        ? await developerIDEEdge.executionSocketData(request)
        : await developerIDEEdge.socketData(request);
      if (data instanceof Response) return { handled: true, response: data };
      if (!server.upgrade(connectionRequest, { data })) {
        return { handled: true, response: json({ error: "Editor connection failed" }, 500) };
      }
      return { handled: true };
    } catch (cause) {
      if (cause instanceof CommandError) {
        return { handled: true, response: json({ error: cause.message }, cause.status) };
      }
      return { handled: true, response: json({ error: "Editor connection unavailable" }, 503) };
    }
  }

  async function upgradeRuntimeConnector({
    request,
    connectionRequest,
    server,
  }: WebSocketUpgradeRequest): Promise<WebSocketUpgradeResult> {
    const data = runtimeHub.authorize(request, hashConnectorToken);
    if (!data || !(await runtimeController.authorizeConnector(request))) {
      return { handled: true, response: new Response("Unauthorized", { status: 401 }) };
    }
    const upgraded = server.upgrade(connectionRequest, {
      data,
      headers: { "sec-websocket-protocol": RuntimeHub.protocol() },
    });
    if (!upgraded) {
      return { handled: true, response: new Response("Upgrade failed", { status: 500 }) };
    }
    return { handled: true };
  }

  async function upgradeRuntimeApp(
    context: WebSocketUpgradeRequest,
    match: RegExpMatchArray,
  ): Promise<WebSocketUpgradeResult> {
    const { request, connectionRequest, url, server, originApp } = context;
    const [, attemptID, directChannel, previewChannel, suffix] = match;
    const appChannel = previewChannel ?? directChannel;
    const accessToken =
      attemptID && appChannel
        ? await runtimeAccess.authorize(request, attemptID, "app", appChannel)
        : undefined;
    if (!attemptID || !appChannel || !accessToken) {
      return { handled: true, response: new Response("Runtime access required", { status: 401 }) };
    }
    if (!(await runtimeReady(attemptID))) {
      return { handled: true, response: new Response("Runtime is not ready", { status: 409 }) };
    }
    if (previewChannel && !runtimeHub.hasAppChannel(attemptID, appChannel)) {
      return {
        handled: true,
        response: new Response("Declared App is not available", { status: 404 }),
      };
    }
    const path = `${suffix || "/"}${url.search}`;
    const socketContext = appRuntimeSocketContext(
      request,
      path,
      originApp?.attemptID === attemptID && originApp.channel === appChannel,
    );
    const upgraded = server.upgrade(connectionRequest, {
      ...(socketContext.protocol
        ? { headers: { "sec-websocket-protocol": socketContext.protocol } }
        : {}),
      data: {
        kind: "browser",
        attemptID,
        channel: appChannel,
        path,
        ...socketContext,
        accessToken,
      },
    });
    if (!upgraded) {
      return { handled: true, response: new Response("Upgrade failed", { status: 500 }) };
    }
    return { handled: true };
  }

  return async function tryHandleWebSocketUpgrade(
    context: WebSocketUpgradeRequest,
  ): Promise<WebSocketUpgradeResult> {
    const { request, url } = context;
    const upgrading = isWebSocketUpgrade(request);

    if (upgrading) {
      if (url.pathname === "/internal/ssh-gateway/stream") {
        return upgradeSSHGatewayStream(context);
      }
      if (url.pathname === "/api/voice/stream") {
        return upgradeVoiceStream(context);
      }
      const liveVncMatch = url.pathname.match(LIVE_VNC_PATTERN);
      if (liveVncMatch) return upgradeLiveVnc(context, liveVncMatch[1]);

      const previewVncMatch = url.pathname.match(PREVIEW_VNC_PATTERN);
      if (previewVncMatch) return upgradePreviewVnc(context, previewVncMatch[1]);

      if (developerIDEEdge.matches(url.pathname)) {
        return upgradeDeveloperIDE(context);
      }
    }

    if (url.pathname === "/internal/runtime-connect") {
      return upgradeRuntimeConnector(context);
    }

    if (upgrading) {
      const appSocket = url.pathname.match(APP_SOCKET_PATTERN);
      if (appSocket) return upgradeRuntimeApp(context, appSocket);
    }

    return { handled: false };
  };
}

export function createWebSocketHandlers(options: {
  application: KabiroTransportServices;
  runtimeWriter: ReturnType<typeof createRuntimeWriterBoundary>;
  onOpen: () => void;
  onClose: () => void;
}) {
  const { application, runtimeWriter, onOpen, onClose } = options;
  const { desktopVncHandler, developerIDEEdge, runtimeAccess, voiceStreamHandler } = application;

  return {
    maxPayloadLength: 12 << 20,
    open(socket: ServerWebSocket<KabiroSocketData>) {
      onOpen();
      if (socket.data.kind === "voice-stream") {
        voiceStreamHandler?.open(socket as ServerWebSocket<VoiceStreamSocketData>);
        return;
      }
      if (socket.data.kind === "desktop-vnc") {
        desktopVncHandler?.open(socket as ServerWebSocket<DesktopVncSocketData>);
        return;
      }
      if (socket.data.kind === "developer-editor") {
        developerIDEEdge.open(socket as ServerWebSocket<DeveloperEditorSocketData>);
        return;
      }
      if (
        socket.data.kind === "browser" &&
        socket.data.accessToken &&
        !runtimeAccess.has(socket.data.accessToken)
      ) {
        socket.close(1008, "Runtime access revoked");
        return;
      }
      runtimeWriter.open(socket as ServerWebSocket<RuntimeSocketData>);
    },
    message(socket: ServerWebSocket<KabiroSocketData>, message: string | Buffer<ArrayBuffer>) {
      if (socket.data.kind === "voice-stream") {
        voiceStreamHandler?.message(socket as ServerWebSocket<VoiceStreamSocketData>, message);
        return;
      }
      if (socket.data.kind === "desktop-vnc") {
        desktopVncHandler?.message(socket as ServerWebSocket<DesktopVncSocketData>, message);
        return;
      }
      if (socket.data.kind === "developer-editor") {
        developerIDEEdge.message(socket as ServerWebSocket<DeveloperEditorSocketData>, message);
        return;
      }
      runtimeWriter.message(socket as ServerWebSocket<RuntimeSocketData>, message);
    },
    close(socket: ServerWebSocket<KabiroSocketData>) {
      onClose();
      if (socket.data.kind === "voice-stream") {
        voiceStreamHandler?.close(socket as ServerWebSocket<VoiceStreamSocketData>);
        return;
      }
      if (socket.data.kind === "desktop-vnc") {
        desktopVncHandler?.close(socket as ServerWebSocket<DesktopVncSocketData>);
        return;
      }
      if (socket.data.kind === "developer-editor") {
        developerIDEEdge.close(socket as ServerWebSocket<DeveloperEditorSocketData>);
        return;
      }
      runtimeWriter.close(socket as ServerWebSocket<RuntimeSocketData>);
      if (
        socket.data.kind === "browser" &&
        socket.data.channel === "ssh" &&
        socket.data.accessToken
      ) {
        runtimeAccess.revoke(socket.data.accessToken);
      }
    },
  };
}
