import { and, desc, eq, sql as expression, gt, inArray } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import {
  agentTurn,
  change,
  learningReview,
  runtimeAttempt,
  workspaceCodingSession,
} from "#db/schema";
import { type ModelConnectionReference, modelConnectionReference } from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import { json, maximumHTTPRequestBytes } from "../../platform/server/http";
import { DISPATCHED_TURN_STATES, timingSafeEqualString } from "../turn-authority/api";
import { createDefaultModelConnections, type createModelConnections } from "./connections";
import { isRecord } from "./inference-contracts";

type RelayDatabase = ReturnType<typeof createDatabase>;
type RelayConnections = ReturnType<typeof createModelConnections>;
type RelayFallbackConnection = { baseURL: string | undefined; apiKey: string | undefined };
type RelayResolvedConnection = {
  baseURL?: string | undefined;
  apiKey?: string | undefined;
  provider: string;
};
type UpstreamLogContext = { suffix: string; modelLabel: string | undefined };
type ActiveBuildTurn = {
  id: string;
  modelId: string;
  modelConnection: ModelConnectionReference | null;
  codingReasoning: string | null;
  sessionID: string;
};

const GOOGLE_RELAY_SUFFIX = /^models\/([A-Za-z0-9._-]+):(streamGenerateContent|generateContent)$/;

function googleRelayModel(suffix: string): string | null {
  return GOOGLE_RELAY_SUFFIX.exec(suffix)?.[1] ?? null;
}

function relayQuerySuffix(request: Request, suffix: string): string {
  if (!GOOGLE_RELAY_SUFFIX.test(suffix)) return "";
  return new URL(request.url).searchParams.get("alt") === "sse" ? "?alt=sse" : "";
}

function upstreamAuthHeaders(provider: string, apiKey: string): Record<string, string> {
  return {
    ...(provider === "anthropic"
      ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
      : provider === "google"
        ? { "x-goog-api-key": apiKey }
        : { authorization: `Bearer ${apiKey}` }),
    "content-type": "application/json",
  };
}

function extractSafeProviderError(raw: string, status: number, modelLabel?: string): string {
  if (status === 429) return "Model provider rate limit reached";
  let detail = "";
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string; message?: unknown };
    const candidate =
      typeof parsed.error === "string"
        ? parsed.error
        : typeof parsed.error?.message === "string"
          ? parsed.error.message
          : typeof parsed.message === "string"
            ? parsed.message
            : "";
    detail = candidate
      .replace(/(?:(?:sk|AIza)[A-Za-z0-9._-]{8,}|Bearer\s+[A-Za-z0-9._-]+)/g, "[redacted]")
      .trim();
  } catch {
    /* ignore non-JSON upstream error body */
  }
  const cleanDetail = detail.replace(/\s+/g, " ").slice(0, 180);
  const modelPrefix = modelLabel ? ` (${modelLabel})` : "";
  return cleanDetail
    ? `Model provider rejected the request${modelPrefix}: ${cleanDetail}`
    : `Model provider rejected the request${modelPrefix}`;
}

async function resolveRelayConnection(
  connections: RelayConnections,
  fallback: RelayFallbackConnection,
  reference: ModelConnectionReference | null,
): Promise<RelayResolvedConnection> {
  if (!reference) return { ...fallback, provider: "openai" };
  const parsed = modelConnectionReference.parse(reference);
  const resolved = await connections.resolve(parsed.connectionID, parsed.version);
  return { ...resolved, provider: resolved.provider || "openai" };
}

function postUpstream(params: {
  baseURL: string;
  request: Request;
  suffix: string;
  provider: string;
  apiKey: string;
  body: BodyInit;
}): Promise<Response> {
  return fetch(
    `${params.baseURL.replace(/\/$/, "")}/${params.suffix}${relayQuerySuffix(params.request, params.suffix)}`,
    {
      method: "POST",
      headers: upstreamAuthHeaders(params.provider, params.apiKey),
      body: params.body,
      signal: params.request.signal,
      redirect: "error",
    },
  );
}

function formatUpstreamError(
  status: number,
  errText: string,
  context?: UpstreamLogContext,
): Response {
  if (context) {
    console.error(
      `[kabiro] Personal model relay ${status} (${context.suffix}, model=${context.modelLabel}): ${errText.slice(0, 300)}`,
    );
  }
  return json({ error: extractSafeProviderError(errText, status, context?.modelLabel) }, status);
}

async function forwardUpstreamResponse(
  response: Response,
  context?: UpstreamLogContext,
): Promise<Response> {
  if (!response.ok) {
    return formatUpstreamError(response.status, await response.text().catch(() => ""), context);
  }
  return new Response(response.body, {
    status: response.status,
    headers: {
      "content-type": response.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
    },
  });
}

async function parseRelayPayload(request: Request, codingReasoning: string | null) {
  try {
    return { ok: true as const, payload: await readModelRequest(request, codingReasoning) };
  } catch (cause) {
    if (cause instanceof ModelRequestError)
      return { ok: false as const, response: json({ error: cause.message }, cause.status) };
    return { ok: false as const, response: json({ error: "Model request is unavailable" }, 503) };
  }
}

async function authorizeRelayRuntime(
  database: RelayDatabase,
  secret: string,
  request: Request,
  attemptID: string,
) {
  const [runtime] = await database.db
    .select({
      generation: runtimeAttempt.generation,
      changeId: runtimeAttempt.changeId,
      workspaceId: runtimeAttempt.workspaceId,
      isolatedKind: runtimeAttempt.isolatedKind,
      isolatedOwnerId: runtimeAttempt.isolatedOwnerId,
    })
    .from(runtimeAttempt)
    .where(and(eq(runtimeAttempt.id, attemptID), eq(runtimeAttempt.state, "ready")));
  if (
    !runtime ||
    (runtime.changeId === null &&
      runtime.workspaceId === null &&
      runtime.isolatedKind !== "learning")
  )
    return null;
  const token = runtimeModelToken(secret, attemptID, Number(runtime.generation));
  const authorized =
    timingSafeEqualString(request.headers.get("authorization"), `Bearer ${token}`) ||
    timingSafeEqualString(request.headers.get("x-api-key"), token);
  return authorized ? runtime : null;
}

async function fetchPersonalUpstream(params: {
  baseURL: string;
  request: Request;
  provider: string;
  apiKey: string;
  body: BodyInit;
  parsedBodyForRetry: Record<string, unknown> | undefined;
  codingReasoning: string | null | undefined;
  suffix: string;
  modelLabel: string | undefined;
}) {
  const context: UpstreamLogContext = { suffix: params.suffix, modelLabel: params.modelLabel };
  const send = (body: BodyInit) =>
    postUpstream({
      baseURL: params.baseURL,
      request: params.request,
      suffix: params.suffix,
      provider: params.provider,
      apiKey: params.apiKey,
      body,
    });
  let response = await send(params.body);
  for (
    let retry = 0;
    retry < 2 && !response.ok && response.status === 400 && params.parsedBodyForRetry;
    retry++
  ) {
    const errText = await response.text().catch(() => "");
    if (
      params.suffix === "chat/completions" &&
      errText.includes("reasoning_effort") &&
      errText.includes("'none'")
    ) {
      params.parsedBodyForRetry["reasoning_effort"] = params.codingReasoning || "medium";
      delete params.parsedBodyForRetry["temperature"];
      delete params.parsedBodyForRetry["top_p"];
      response = await send(JSON.stringify(params.parsedBodyForRetry));
    } else if (
      errText.includes("temperature") &&
      (errText.includes("Unsupported") || errText.includes("not supported"))
    ) {
      delete params.parsedBodyForRetry["temperature"];
      delete params.parsedBodyForRetry["top_p"];
      response = await send(JSON.stringify(params.parsedBodyForRetry));
    } else {
      return formatUpstreamError(400, errText, context);
    }
  }
  return forwardUpstreamResponse(response, context);
}

async function prepareRelayRequest(params: {
  request: Request;
  connections: RelayConnections;
  fallbackConnection: RelayFallbackConnection;
  modelConnection: ModelConnectionReference | null;
  codingReasoning: string | null;
}) {
  const [parsed, resolvedOutcome] = await Promise.all([
    parseRelayPayload(params.request, params.codingReasoning),
    resolveRelayConnection(
      params.connections,
      params.fallbackConnection,
      params.modelConnection,
    ).then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const }),
    ),
  ]);
  if (!parsed.ok) return { ok: false as const, response: parsed.response };
  if (!resolvedOutcome.ok)
    return { ok: false as const, response: json({ error: "Model provider is unavailable" }, 502) };
  return { ok: true as const, payload: parsed.payload, resolved: resolvedOutcome.value };
}

async function relayPersonalWorkspace(params: {
  database: RelayDatabase;
  connections: RelayConnections;
  fallbackConnection: RelayFallbackConnection;
  request: Request;
  attemptID: string;
  workspaceId: string;
  suffix: string;
}) {
  const [personalSession] = await params.database.db
    .select({
      workspaceId: workspaceCodingSession.workspaceId,
      modelId: workspaceCodingSession.modelId,
      modelConnection: workspaceCodingSession.modelConnection,
      codingReasoning: workspaceCodingSession.codingReasoning,
    })
    .from(workspaceCodingSession)
    .where(
      and(
        eq(workspaceCodingSession.workspaceId, params.workspaceId),
        eq(workspaceCodingSession.runtimeAttemptId, params.attemptID),
        eq(workspaceCodingSession.state, "working"),
      ),
    )
    .orderBy(desc(workspaceCodingSession.updatedAt))
    .limit(1);
  if (!personalSession) return json({ error: "No active Personal Workspace coding turn" }, 403);
  const prepared = await prepareRelayRequest({
    request: params.request,
    connections: params.connections,
    fallbackConnection: params.fallbackConnection,
    modelConnection: personalSession.modelConnection as ModelConnectionReference | null,
    codingReasoning: personalSession.codingReasoning,
  });
  if (!prepared.ok) return prepared.response;
  const { payload, resolved } = prepared;
  try {
    if (!resolved.baseURL || !resolved.apiKey)
      return json({ error: "Kabiro model relay is not configured" }, 503);
    const googleModel = googleRelayModel(params.suffix);
    const effectiveSuffix =
      googleModel && personalSession.modelId && googleModel !== personalSession.modelId
        ? params.suffix.replace(`models/${googleModel}:`, `models/${personalSession.modelId}:`)
        : params.suffix;
    const modelChanged = Boolean(
      !googleModel &&
        payload.parsed &&
        personalSession.modelId &&
        payload.model !== personalSession.modelId,
    );
    const parsedBodyForRetry =
      !googleModel && payload.parsed
        ? modelChanged
          ? { ...payload.parsed, model: personalSession.modelId }
          : { ...payload.parsed }
        : undefined;
    const upstreamBody: BodyInit =
      modelChanged && parsedBodyForRetry ? JSON.stringify(parsedBodyForRetry) : payload.body;
    return await fetchPersonalUpstream({
      baseURL: resolved.baseURL,
      request: params.request,
      provider: resolved.provider,
      apiKey: resolved.apiKey,
      body: upstreamBody,
      parsedBodyForRetry,
      codingReasoning: personalSession.codingReasoning,
      suffix: effectiveSuffix,
      modelLabel: personalSession.modelId ?? googleModel ?? payload.model,
    });
  } catch {
    return json({ error: "Model provider is unavailable" }, 502);
  }
}

async function loadActiveBuildTurn(
  database: RelayDatabase,
  attemptID: string,
): Promise<ActiveBuildTurn | undefined> {
  const [active] = await database.db
    .select({
      id: agentTurn.id,
      modelId: expression<string>`${agentTurn.authority}->>'modelId'`,
      modelConnection: expression<ModelConnectionReference | null>`${agentTurn.authority}->'modelConnection'`,
      codingReasoning: expression<string | null>`${agentTurn.authority}->>'codingReasoning'`,
      sessionID: expression<string>`${change.opencodeSessionId}`,
    })
    .from(change)
    .innerJoin(agentTurn, eq(agentTurn.id, change.sessionActiveTurnId))
    .where(
      and(
        eq(change.sessionRuntimeAttemptId, attemptID),
        inArray(change.sessionState, ["starting", "working"]),
        inArray(agentTurn.state, DISPATCHED_TURN_STATES),
        gt(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
      ),
    );
  return active;
}

function validateProviderTransport(provider: string, suffix: string): Response | null {
  const googleModel = googleRelayModel(suffix);
  if (
    (provider === "anthropic" && suffix !== "messages") ||
    (provider !== "anthropic" && suffix === "messages") ||
    (provider === "google" && !googleModel) ||
    (provider !== "google" && Boolean(googleModel))
  )
    return json({ error: "Model transport does not match the admitted provider" }, 403);
  return null;
}

function validateBuildTransport(
  active: ActiveBuildTurn,
  payload: Awaited<ReturnType<typeof readModelRequest>>,
  provider: string,
  suffix: string,
): Response | null {
  const googleModel = googleRelayModel(suffix);
  const requestedModel = googleModel ?? payload.model;
  if (requestedModel !== active.modelId)
    return json({ error: "Model does not match the admitted Build" }, 403);
  if (provider === "openai" && active.codingReasoning) {
    if (suffix !== "responses" || !payload.reasoningValid)
      return json({ error: "Coding reasoning does not match the admitted Build" }, 403);
  }
  return validateProviderTransport(provider, suffix);
}

async function relayBuildTurn(params: {
  database: RelayDatabase;
  connections: RelayConnections;
  fallbackConnection: RelayFallbackConnection;
  drainUsage: ((turnID: string, attemptID: string, sessionID: string) => Promise<void>) | undefined;
  request: Request;
  attemptID: string;
  suffix: string;
}): Promise<Response> {
  const active = await loadActiveBuildTurn(params.database, params.attemptID);
  if (!active) return json({ error: "No active Build authority for model inference" }, 403);
  const prepared = await prepareRelayRequest({
    request: params.request,
    connections: params.connections,
    fallbackConnection: params.fallbackConnection,
    modelConnection: active.modelConnection,
    codingReasoning: active.codingReasoning,
  });
  if (!prepared.ok) return prepared.response;
  const { payload, resolved } = prepared;
  const rejection = validateBuildTransport(active, payload, resolved.provider, params.suffix);
  if (rejection) return rejection;
  if (!resolved.baseURL || !resolved.apiKey)
    return json({ error: "Kabiro model relay is not configured" }, 503);
  const [response] = await Promise.all([
    postUpstream({
      baseURL: resolved.baseURL,
      request: params.request,
      suffix: params.suffix,
      provider: resolved.provider,
      apiKey: resolved.apiKey,
      body: payload.body,
    }).catch(() => null),
    params.drainUsage?.(active.id, params.attemptID, active.sessionID),
  ]);
  if (!response) return json({ error: "Model provider is unavailable" }, 502);
  return forwardUpstreamResponse(response);
}

async function relayLearningReview(params: {
  database: RelayDatabase;
  connections: RelayConnections;
  fallbackConnection: RelayFallbackConnection;
  request: Request;
  reviewID: string;
  suffix: string;
}): Promise<Response> {
  const [review] = await params.database.db
    .select({
      modelId: learningReview.modelId,
      modelConnection: learningReview.modelConnection,
    })
    .from(learningReview)
    .where(
      and(
        eq(learningReview.id, params.reviewID),
        eq(learningReview.state, "running"),
        gt(learningReview.ownerExpiresAt, expression`clock_timestamp()`),
      ),
    );
  if (!review) return json({ error: "No active Learning authority for model inference" }, 403);
  const prepared = await prepareRelayRequest({
    request: params.request,
    connections: params.connections,
    fallbackConnection: params.fallbackConnection,
    modelConnection: review.modelConnection as ModelConnectionReference | null,
    codingReasoning: null,
  });
  if (!prepared.ok) return prepared.response;
  const { payload, resolved } = prepared;
  if (!resolved.baseURL || !resolved.apiKey)
    return json({ error: "Kabiro model relay is not configured" }, 503);
  const googleModel = googleRelayModel(params.suffix);
  const requestedModel = googleModel ?? payload.model;
  if (requestedModel !== review.modelId)
    return json({ error: "Model does not match the admitted Learning review" }, 403);
  const transportRejection = validateProviderTransport(resolved.provider, params.suffix);
  if (transportRejection) return transportRejection;
  const parsedBodyForRetry = !googleModel && payload.parsed ? { ...payload.parsed } : undefined;
  return fetchPersonalUpstream({
    baseURL: resolved.baseURL,
    request: params.request,
    provider: resolved.provider,
    apiKey: resolved.apiKey,
    body: payload.body,
    parsedBodyForRetry,
    codingReasoning: null,
    suffix: params.suffix,
    modelLabel: review.modelId,
  });
}

export function createModelRelay(
  database: ReturnType<typeof createDatabase>,
  secret: string,
  connection = {
    baseURL: process.env["KABIRO_MODEL_BASE_URL"],
    apiKey: process.env["KABIRO_MODEL_API_KEY"],
  },
  drainUsage?: (turnID: string, attemptID: string, sessionID: string) => Promise<void>,
  connectionsOverride?: ReturnType<typeof createModelConnections>,
) {
  const connections =
    connectionsOverride ?? createDefaultModelConnections(database, { signingKey: secret });
  return async (request: Request, attemptID: string, suffix: string) => {
    if (request.headers.has("origin"))
      return json({ error: "Browser-origin model relay requests are not permitted" }, 403);
    if (
      request.method !== "POST" ||
      (!["chat/completions", "responses", "messages"].includes(suffix) &&
        !GOOGLE_RELAY_SUFFIX.test(suffix))
    )
      return new Response("Not found", { status: 404 });
    const runtime = await authorizeRelayRuntime(database, secret, request, attemptID);
    if (!runtime) return new Response("Unauthorized", { status: 401 });

    if (runtime.isolatedKind === "learning" && runtime.isolatedOwnerId !== null) {
      return relayLearningReview({
        database,
        connections,
        fallbackConnection: connection,
        request,
        reviewID: runtime.isolatedOwnerId,
        suffix,
      });
    }

    if (runtime.changeId === null && runtime.workspaceId !== null) {
      return relayPersonalWorkspace({
        database,
        connections,
        fallbackConnection: connection,
        request,
        attemptID,
        workspaceId: runtime.workspaceId,
        suffix,
      });
    }

    return relayBuildTurn({
      database,
      connections,
      fallbackConnection: connection,
      drainUsage,
      request,
      attemptID,
      suffix,
    });
  };
}

class ModelRequestError extends Error {
  constructor(
    readonly status: 400 | 413 | 503,
    message: string,
  ) {
    super(message);
    this.name = "ModelRequestError";
  }
}

const controlString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length <= 256 ? value : undefined;

function inspectModelRequest(parsed: unknown, expectedReasoning: string | null) {
  if (!isRecord(parsed)) return { model: undefined, reasoningValid: false };
  const model = controlString(parsed["model"]);
  const reasoning = isRecord(parsed["reasoning"]) ? parsed["reasoning"] : undefined;
  const effort = controlString(reasoning?.["effort"]);
  return { model, reasoningValid: effort === expectedReasoning };
}

async function readModelRequest(
  request: Request,
  expectedReasoning: string | null,
  options: { maximumBytes?: number } = {},
) {
  const maximum = options.maximumBytes ?? maximumHTTPRequestBytes;
  const tooLarge = () => new ModelRequestError(413, "Model request exceeds HTTP ingress capacity");
  if (Number(request.headers.get("content-length")) > maximum) throw tooLarge();
  const reader = request.body?.getReader();
  if (!reader) throw new ModelRequestError(400, "Model request is required");
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  request.signal.addEventListener("abort", abort, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      request.signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maximum) throw tooLarge();
      chunks.push(chunk.value);
    }
    request.signal.throwIfAborted();
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Buffer.concat(chunks, bytes),
    );
    const parsed: unknown = JSON.parse(text);
    return {
      ...inspectModelRequest(parsed, expectedReasoning),
      bytes,
      parsed: isRecord(parsed) ? parsed : undefined,
      body: text,
    };
  } catch (cause) {
    await reader.cancel().catch(() => {});
    if (cause instanceof ModelRequestError) throw cause;
    if (request.signal.aborted) throw new ModelRequestError(400, "Model request was cancelled");
    throw new ModelRequestError(400, "Invalid model request");
  } finally {
    request.signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}
