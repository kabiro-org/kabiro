import { appRequestFailureResponse } from "../../coding/runtime/app-request-failure";
import { runtimeDocumentRequest } from "../../coding/runtime/demand";
import {
  previewBridgeResponse,
  previewRendererResponse,
  scopeRuntimeEmbedding,
} from "../../coding/runtime/embedding";
import { previewAttachmentFailure } from "../../coding/runtime/preview-attachment-failure";
import { CommandError } from "../../shared/command-error";
import { runtimeAppOriginRoute } from "../../shared/runtime-origins";
import type { KabiroApplication } from "./application";
import { json, kabiroRequestURL, protocolFailure } from "./http";

type RuntimeServices = Pick<
  KabiroApplication,
  | "demandRuntime"
  | "kabiroOrigin"
  | "runtimeAccess"
  | "runtimeHub"
  | "runtimeReady"
  | "sameRuntimeOrigin"
>;

function appAccessRequired(request: Request, url: URL, kabiroOrigin: string) {
  if (
    runtimeDocumentRequest(request) &&
    request.headers.get("sec-fetch-dest") === "document" &&
    !url.searchParams.has("kabiro-grant")
  ) {
    // App origins deliberately do not share cookies. A human opening a link
    // must return through the existing session and Project-authorized issuer,
    // not inherit another App's grant or turn an API/iframe request into login.
    const access = new URL("/api/runtime-access", kabiroOrigin);
    access.searchParams.set("path", `${url.pathname}${url.search}`);
    return new Response(null, {
      status: 302,
      headers: {
        location: access.href,
        "cache-control": "private, no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }
  return json({ error: "Runtime access required" }, 401);
}

export function createRuntimeProtocol(services: RuntimeServices) {
  const {
    demandRuntime,
    kabiroOrigin,
    runtimeAccess,
    runtimeHub,
    runtimeReady,
    sameRuntimeOrigin,
  } = services;

  function hubReadyInMemory(attemptID: string) {
    return (
      typeof runtimeHub.ready === "function" &&
      runtimeHub.ready(attemptID) &&
      (typeof runtimeHub.use !== "function" || runtimeHub.use(attemptID))
    );
  }

  async function handleActivityPing(
    request: Request,
    attemptID: string,
    accessToken: string,
  ): Promise<Response> {
    if (!sameRuntimeOrigin(request)) return json({ error: "Runtime origin is invalid" }, 403);
    if (hubReadyInMemory(attemptID)) return new Response(null, { status: 204 });
    return (await demandRuntime(attemptID, await runtimeAccess.user(accessToken)))
      ? new Response(null, { status: 204 })
      : json({ error: "Runtime is not ready" }, 409);
  }

  async function ensureRuntimeReady(
    request: Request,
    attemptID: string,
    accessToken: string,
  ): Promise<boolean> {
    let ready = hubReadyInMemory(attemptID);
    if (!ready && runtimeDocumentRequest(request))
      ready = await demandRuntime(attemptID, await runtimeAccess.user(accessToken));
    return ready || (await runtimeReady(attemptID));
  }

  function reviewAssetResponse(request: Request, suffix: string | undefined): Response | undefined {
    if (request.method !== "GET") return undefined;
    if (suffix === "/__kabiro/review-bridge.js") return previewBridgeResponse(kabiroOrigin);
    if (suffix === "/__kabiro/review-renderer.js") return previewRendererResponse();
    return undefined;
  }

  async function proxyRuntimeAppRequest(params: {
    request: Request;
    url: URL;
    attemptID: string;
    appChannel: string;
    suffix: string | undefined;
    routeBase: string;
    accessToken: string;
    originScoped: boolean;
  }): Promise<Response> {
    const { request, url, attemptID, appChannel, suffix, routeBase, accessToken, originScoped } =
      params;
    const asset = reviewAssetResponse(request, suffix);
    if (asset) return asset;
    const response = await runtimeHub.request(
      attemptID,
      appChannel,
      request,
      `${suffix || "/"}${url.search}`,
      async (send) => {
        if (!runtimeAccess.has(accessToken))
          throw new CommandError("forbidden", "Runtime access revoked");
        send();
      },
      accessToken,
      originScoped,
    );
    if (response.headers.get("x-kabiro-runtime-unavailable") === "1")
      return previewAttachmentFailure(request, kabiroOrigin, response);
    return scopeRuntimeEmbedding(response, kabiroOrigin, `${routeBase}/__kabiro/review-bridge.js`);
  }

  async function handleAppRequest(
    request: Request,
    url: URL,
    appRequest: RegExpMatchArray,
  ): Promise<Response> {
    const originApp = runtimeAppOriginRoute(kabiroOrigin, url);
    const [, attemptID, directChannel, previewChannel, suffix] = appRequest;
    const appChannel = previewChannel ?? directChannel;
    if (!attemptID || !appChannel) return new Response("Not found", { status: 404 });
    const isPreview = Boolean(previewChannel);
    const routeBase = isPreview
      ? `/runtime/${attemptID}/preview/${appChannel}`
      : `/runtime/${attemptID}/app`;
    const originScoped = originApp?.attemptID === attemptID && originApp.channel === appChannel;
    const redeemed = await runtimeAccess.redeem(
      url,
      attemptID,
      "app",
      originScoped ? "/" : `${routeBase}/`,
      appChannel,
    );
    if (redeemed) return redeemed;
    const accessToken = await runtimeAccess.authorize(request, attemptID, "app", appChannel);
    if (!accessToken) return appAccessRequired(request, url, kabiroOrigin);
    if (suffix === "/__kabiro/activity" && request.method === "POST")
      return handleActivityPing(request, attemptID, accessToken);
    if (!(await ensureRuntimeReady(request, attemptID, accessToken)))
      return json({ error: "Runtime is not ready" }, 409);
    if (isPreview && !runtimeHub.hasAppChannel(attemptID, appChannel))
      return json({ error: "Declared App is not available" }, 404);
    return proxyRuntimeAppRequest({
      request,
      url,
      attemptID,
      appChannel,
      suffix,
      routeBase,
      accessToken,
      originScoped,
    });
  }

  return async (request: Request): Promise<Response> => {
    try {
      const url = kabiroRequestURL(request, kabiroOrigin);
      const appRequest = url.pathname.match(
        /^\/runtime\/([0-9a-f-]+)\/(?:(app)|preview\/(app(?:-[a-z][a-z0-9-]{0,26})?))(\/.*)?$/,
      );
      if (appRequest) return await handleAppRequest(request, url, appRequest);
      return new Response("Not found", { status: 404 });
    } catch (cause) {
      return previewAttachmentFailure(
        request,
        kabiroOrigin,
        protocolFailure(request, cause, appRequestFailureResponse),
      );
    }
  };
}
