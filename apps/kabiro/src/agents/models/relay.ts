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
import { json, maximumHTTPRequestBytes, readBoundedRequestBody } from "../../platform/server/http";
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

const GOOGLE_RELAY_SUFFIX = /^models\/([A-Za-z0-9._-]+):(streamGenerateContent|generateContent)$/;
const googleRelayModel = (suffix: string) => GOOGLE_RELAY_SUFFIX.exec(suffix)?.[1] ?? null;
const controlString = (value: unknown) =>
  typeof value === "string" && value.length <= 256 ? value : undefined;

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

function formatUpstreamError(status: number, errText: string, context?: UpstreamLogContext) {
  if (context)
    console.error(
      `[kabiro] Personal model relay ${status} (${context.suffix}, model=${context.modelLabel}): ${errText.slice(0, 300)}`,
    );
  return json({ error: extractSafeProviderError(errText, status, context?.modelLabel) }, status);
}

async function forwardUpstreamResponse(response: Response, context?: UpstreamLogContext) {
  if (!response.ok)
    return formatUpstreamError(response.status, await response.text().catch(() => ""), context);
  return new Response(response.body, {
    status: response.status,
    headers: {
      "content-type": response.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
    },
  });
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

async function readModelRequest(request: Request, expectedReasoning: string | null) {
  try {
    const result = await readBoundedRequestBody(request, {
      maxBytes: maximumHTTPRequestBytes,
      signal: request.signal,
    });
    if (!result.ok) {
      const tooLarge = result.reason === "too-large";
      return {
        ok: false as const,
        response: json(
          {
            error: tooLarge
              ? "Model request exceeds HTTP ingress capacity"
              : "Model request is required",
          },
          tooLarge ? 413 : 400,
        ),
      };
    }
    const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.bytes);
    const parsed: unknown = JSON.parse(body);
    const record = isRecord(parsed) ? parsed : undefined;
    const reasoning = record && isRecord(record["reasoning"]) ? record["reasoning"] : undefined;
    return {
      ok: true as const,
      payload: {
        model: record ? controlString(record["model"]) : undefined,
        reasoningValid: controlString(reasoning?.["effort"]) === expectedReasoning,
        parsed: record,
        body,
      },
    };
  } catch {
    return {
      ok: false as const,
      response: json(
        { error: request.signal.aborted ? "Model request was cancelled" : "Invalid model request" },
        400,
      ),
    };
  }
}

async function sendWithRetryOn400(
  send: (body: BodyInit) => Promise<Response>,
  upstreamBody: BodyInit,
  retryBody: Record<string, unknown> | undefined,
  codingReasoning: string | null,
  context: UpstreamLogContext,
) {
  let response = await send(upstreamBody);
  for (let retry = 0; retry < 2 && !response.ok && response.status === 400 && retryBody; retry++) {
    const errText = await response.text().catch(() => "");
    if (
      context.suffix === "chat/completions" &&
      errText.includes("reasoning_effort") &&
      errText.includes("'none'")
    ) {
      retryBody["reasoning_effort"] = codingReasoning || "medium";
      delete retryBody["temperature"];
      delete retryBody["top_p"];
      response = await send(JSON.stringify(retryBody));
    } else if (
      errText.includes("temperature") &&
      (errText.includes("Unsupported") || errText.includes("not supported"))
    ) {
      delete retryBody["temperature"];
      delete retryBody["top_p"];
      response = await send(JSON.stringify(retryBody));
    } else {
      return formatUpstreamError(400, errText, context);
    }
  }
  return forwardUpstreamResponse(response, context);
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
  return timingSafeEqualString(request.headers.get("authorization"), `Bearer ${token}`) ||
    timingSafeEqualString(request.headers.get("x-api-key"), token)
    ? runtime
    : null;
}

async function executeRelay(params: {
  request: Request;
  connections: RelayConnections;
  fallbackConnection: RelayFallbackConnection;
  modelConnection: ModelConnectionReference | null;
  codingReasoning: string | null;
  suffix: string;
  validate?: (
    payload: { model: string | undefined; reasoningValid: boolean },
    resolved: RelayResolvedConnection,
  ) => Response | null;
  rewriteModelId?: string | null | undefined;
  retryOn400?: boolean;
  modelLabel?: string | undefined;
  drainUsage?: () => Promise<void> | undefined;
}): Promise<Response> {
  const resolveConnection = async (): Promise<RelayResolvedConnection> => {
    if (!params.modelConnection) return { ...params.fallbackConnection, provider: "openai" };
    const parsed = modelConnectionReference.parse(params.modelConnection);
    const resolved = await params.connections.resolve(parsed.connectionID, parsed.version);
    return { ...resolved, provider: resolved.provider || "openai" };
  };
  const [parsed, resolvedOutcome] = await Promise.all([
    readModelRequest(params.request, params.codingReasoning),
    resolveConnection().then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const }),
    ),
  ]);
  if (!parsed.ok) return parsed.response;
  if (!resolvedOutcome.ok) return json({ error: "Model provider is unavailable" }, 502);
  const { payload } = parsed;
  const resolved = resolvedOutcome.value;
  const rejection = params.validate?.(payload, resolved);
  if (rejection) return rejection;
  if (!resolved.baseURL || !resolved.apiKey)
    return json({ error: "Kabiro model relay is not configured" }, 503);

  const googleModel = googleRelayModel(params.suffix);
  const rewriteId = params.rewriteModelId;
  const effectiveSuffix =
    googleModel && rewriteId && googleModel !== rewriteId
      ? params.suffix.replace(`models/${googleModel}:`, `models/${rewriteId}:`)
      : params.suffix;
  const rewrittenBody =
    !googleModel && payload.parsed && rewriteId && payload.model !== rewriteId
      ? { ...payload.parsed, model: rewriteId }
      : undefined;
  const upstreamBody: BodyInit = rewrittenBody ? JSON.stringify(rewrittenBody) : payload.body;
  const querySuffix =
    GOOGLE_RELAY_SUFFIX.test(effectiveSuffix) &&
    new URL(params.request.url).searchParams.get("alt") === "sse"
      ? "?alt=sse"
      : "";
  const url = `${resolved.baseURL.replace(/\/$/, "")}/${effectiveSuffix}${querySuffix}`;
  const headers: Record<string, string> = {
    ...(resolved.provider === "anthropic"
      ? { "x-api-key": resolved.apiKey, "anthropic-version": "2023-06-01" }
      : resolved.provider === "google"
        ? { "x-goog-api-key": resolved.apiKey }
        : { authorization: `Bearer ${resolved.apiKey}` }),
    "content-type": "application/json",
  };
  const send = (body: BodyInit) =>
    fetch(url, { method: "POST", headers, body, signal: params.request.signal, redirect: "error" });

  try {
    if (params.retryOn400) {
      const retryBody: Record<string, unknown> | undefined =
        !googleModel && payload.parsed ? (rewrittenBody ?? { ...payload.parsed }) : undefined;
      return await sendWithRetryOn400(send, upstreamBody, retryBody, params.codingReasoning, {
        suffix: effectiveSuffix,
        modelLabel: params.modelLabel ?? googleModel ?? payload.model,
      });
    }
    const [response] = await Promise.all([
      send(upstreamBody).catch(() => null),
      params.drainUsage?.(),
    ]);
    if (!response) return json({ error: "Model provider is unavailable" }, 502);
    return await forwardUpstreamResponse(response);
  } catch {
    return json({ error: "Model provider is unavailable" }, 502);
  }
}

export function createModelRelay(
  database: RelayDatabase,
  secret: string,
  connection = {
    baseURL: process.env["KABIRO_MODEL_BASE_URL"],
    apiKey: process.env["KABIRO_MODEL_API_KEY"],
  },
  drainUsage?: (turnID: string, attemptID: string, sessionID: string) => Promise<void>,
  connectionsOverride?: RelayConnections,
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

    const shared = { request, connections, fallbackConnection: connection, suffix };

    if (runtime.isolatedKind === "learning" && runtime.isolatedOwnerId !== null) {
      const [review] = await database.db
        .select({
          modelId: learningReview.modelId,
          modelConnection: learningReview.modelConnection,
        })
        .from(learningReview)
        .where(
          and(
            eq(learningReview.id, runtime.isolatedOwnerId),
            eq(learningReview.state, "running"),
            gt(learningReview.ownerExpiresAt, expression`clock_timestamp()`),
          ),
        );
      if (!review) return json({ error: "No active Learning authority for model inference" }, 403);
      return executeRelay({
        ...shared,
        modelConnection: review.modelConnection as ModelConnectionReference | null,
        codingReasoning: null,
        retryOn400: true,
        modelLabel: review.modelId,
        validate: (payload, resolved) =>
          (googleRelayModel(suffix) ?? payload.model) !== review.modelId
            ? json({ error: "Model does not match the admitted Learning review" }, 403)
            : validateProviderTransport(resolved.provider, suffix),
      });
    }

    if (runtime.changeId === null && runtime.workspaceId !== null) {
      const [personalSession] = await database.db
        .select({
          modelId: workspaceCodingSession.modelId,
          modelConnection: workspaceCodingSession.modelConnection,
          codingReasoning: workspaceCodingSession.codingReasoning,
        })
        .from(workspaceCodingSession)
        .where(
          and(
            eq(workspaceCodingSession.workspaceId, runtime.workspaceId),
            eq(workspaceCodingSession.runtimeAttemptId, attemptID),
            eq(workspaceCodingSession.state, "working"),
          ),
        )
        .orderBy(desc(workspaceCodingSession.updatedAt))
        .limit(1);
      if (!personalSession) return json({ error: "No active Personal Workspace coding turn" }, 403);
      return executeRelay({
        ...shared,
        modelConnection: personalSession.modelConnection as ModelConnectionReference | null,
        codingReasoning: personalSession.codingReasoning,
        rewriteModelId: personalSession.modelId,
        retryOn400: true,
        modelLabel: personalSession.modelId ?? undefined,
      });
    }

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
    if (!active) return json({ error: "No active Build authority for model inference" }, 403);
    return executeRelay({
      ...shared,
      modelConnection: active.modelConnection,
      codingReasoning: active.codingReasoning,
      validate: (payload, resolved) => {
        if ((googleRelayModel(suffix) ?? payload.model) !== active.modelId)
          return json({ error: "Model does not match the admitted Build" }, 403);
        if (
          resolved.provider === "openai" &&
          active.codingReasoning &&
          (suffix !== "responses" || !payload.reasoningValid)
        )
          return json({ error: "Coding reasoning does not match the admitted Build" }, 403);
        return validateProviderTransport(resolved.provider, suffix);
      },
      drainUsage: () => drainUsage?.(active.id, attemptID, active.sessionID),
    });
  };
}
