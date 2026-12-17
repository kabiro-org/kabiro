import { appRequestFailureResponse } from "../../coding/runtime/app-request-failure";
import { runtimeDocumentRequest } from "../../coding/runtime/demand";
import { previewBridgeResponse, scopeRuntimeEmbedding } from "../../coding/runtime/embedding";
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

const RUNTIME_ROUTE_RE =
  /^\/runtime\/([0-9a-f-]+)\/(?:(app)|preview\/(app(?:-[a-z][a-z0-9-]{0,26})?))(\/.*)?$/;

function appAccessRequired(request: Request, url: URL, kabiroOrigin: string) {
  if (
    runtimeDocumentRequest(request) &&
    request.headers.get("sec-fetch-dest") === "document" &&
    !url.searchParams.has("kabiro-grant")
  ) {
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
  const hubReady = (attemptID: string) =>
    typeof runtimeHub.ready === "function" &&
    runtimeHub.ready(attemptID) &&
    (typeof runtimeHub.use !== "function" || runtimeHub.use(attemptID));

  const ensureReady = async (request: Request, attemptID: string, accessToken: string) =>
    hubReady(attemptID) ||
    (runtimeDocumentRequest(request) &&
      (await demandRuntime(attemptID, await runtimeAccess.user(accessToken)))) ||
    (await runtimeReady(attemptID));

  async function proxyRequest(
    request: Request,
    url: URL,
    attemptID: string,
    appChannel: string,
    suffix: string | undefined,
    routeBase: string,
    accessToken: string,
    originScoped: boolean,
  ): Promise<Response> {
    if (request.method === "GET" && suffix === "/__kabiro/review-bridge.js")
      return previewBridgeResponse(kabiroOrigin, request);
    if (typeof runtimeAccess.has === "function" && !runtimeAccess.has(accessToken))
      throw new CommandError("forbidden", "Runtime access revoked");
    const response = await runtimeHub.request(
      attemptID,
      appChannel,
      request,
      `${suffix || "/"}${url.search}`,
      accessToken,
      originScoped,
    );
    if (response.headers.get("x-kabiro-runtime-unavailable") === "1")
      return previewAttachmentFailure(request, kabiroOrigin, response);
    return scopeRuntimeEmbedding(
      response,
      kabiroOrigin,
      `${routeBase}/__kabiro/review-bridge.js`,
      request,
    );
  }

  async function handleActivity(request: Request, attemptID: string, accessToken: string) {
    if (!sameRuntimeOrigin(request)) return json({ error: "Runtime origin is invalid" }, 403);
    const ready =
      hubReady(attemptID) ||
      (await demandRuntime(attemptID, await runtimeAccess.user(accessToken)));
    return ready
      ? new Response(null, { status: 204 })
      : json({ error: "Runtime is not ready" }, 409);
  }

  async function handleAppRequest(
    request: Request,
    url: URL,
    match: RegExpMatchArray,
  ): Promise<Response> {
    const [, attemptID, directChannel, previewChannel, suffix] = match;
    const appChannel = previewChannel ?? directChannel;
    if (!attemptID || !appChannel) return new Response("Not found", { status: 404 });
    const isPreview = Boolean(previewChannel);
    const routeBase = isPreview
      ? `/runtime/${attemptID}/preview/${appChannel}`
      : `/runtime/${attemptID}/app`;
    const originApp = runtimeAppOriginRoute(kabiroOrigin, url);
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
      return handleActivity(request, attemptID, accessToken);
    if (!(await ensureReady(request, attemptID, accessToken)))
      return json({ error: "Runtime is not ready" }, 409);
    if (isPreview && !runtimeHub.hasAppChannel(attemptID, appChannel))
      return json({ error: "Declared App is not available" }, 404);
    return proxyRequest(
      request,
      url,
      attemptID,
      appChannel,
      suffix,
      routeBase,
      accessToken,
      originScoped,
    );
  }

  return async (request: Request): Promise<Response> => {
    try {
      const url = kabiroRequestURL(request, kabiroOrigin);
      const match = url.pathname.match(RUNTIME_ROUTE_RE);
      return match
        ? await handleAppRequest(request, url, match)
        : new Response("Not found", { status: 404 });
    } catch (cause) {
      return previewAttachmentFailure(
        request,
        kabiroOrigin,
        protocolFailure(request, cause, appRequestFailureResponse),
      );
    }
  };
}
