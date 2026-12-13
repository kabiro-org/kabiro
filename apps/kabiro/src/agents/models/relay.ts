import { timingSafeEqual } from "node:crypto";
import { and, desc, eq, sql as expression, gt, inArray, isNotNull } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { agentTurn, change, runtimeAttempt, workspaceCodingSession } from "#db/schema";
import { type ModelConnectionReference, modelConnectionReference } from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import { json, maximumHTTPRequestBytes } from "../../platform/server/http";
import { activeBuildTurnPredicate, createAgentTurnAuthority } from "../turn-authority/api";
import { createModelConnections } from "./connections";
import { createOpenBaoModelSecrets } from "./secrets";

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
  ownerToken: string;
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
  const alt = new URL(request.url).searchParams.get("alt");
  return alt === "sse" ? "?alt=sse" : "";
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
    })
    .from(runtimeAttempt)
    .where(and(eq(runtimeAttempt.id, attemptID), eq(runtimeAttempt.state, "ready")));
  if (!runtime || (runtime.changeId === null && runtime.workspaceId === null)) return null;
  const token = runtimeModelToken(secret, attemptID, Number(runtime.generation));
  const equalSecret = (candidate: string | null, expected: string) => {
    if (candidate === null) return false;
    const left = Buffer.from(candidate);
    const right = Buffer.from(expected);
    return left.length === right.length && timingSafeEqual(left, right);
  };
  const authorized =
    equalSecret(request.headers.get("authorization"), `Bearer ${token}`) ||
    equalSecret(request.headers.get("x-api-key"), token);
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
    if (errText.includes("reasoning_effort") && errText.includes("'none'")) {
      if (
        errText.includes("does not support") ||
        errText.includes("Unsupported value") ||
        params.codingReasoning
      ) {
        params.parsedBodyForRetry["reasoning_effort"] = params.codingReasoning || "medium";
        delete params.parsedBodyForRetry["temperature"];
        delete params.parsedBodyForRetry["top_p"];
      } else {
        params.parsedBodyForRetry["reasoning_effort"] = "none";
      }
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
  const parsed = await parseRelayPayload(params.request, personalSession.codingReasoning);
  if (!parsed.ok) return parsed.response;
  const payload = parsed.payload;
  try {
    const resolved = await resolveRelayConnection(
      params.connections,
      params.fallbackConnection,
      personalSession.modelConnection as ModelConnectionReference | null,
    );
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
      ownerToken: expression<string>`${agentTurn.ownerToken}`,
      modelId: expression<string>`${agentTurn.authority}->>'modelId'`,
      modelConnection: expression<ModelConnectionReference | null>`${agentTurn.authority}->'modelConnection'`,
      codingReasoning: expression<string | null>`${agentTurn.authority}->>'codingReasoning'`,
      sessionID: expression<string>`${change.opencodeSessionId}`,
    })
    .from(change)
    .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, change.sessionRuntimeAttemptId))
    .innerJoin(agentTurn, eq(agentTurn.id, change.sessionActiveTurnId))
    .where(
      and(
        activeBuildTurnPredicate({
          attemptID,
          sessionStates: ["starting", "working"],
          turnStates: ["dispatching", "running"],
        }),
        gt(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
        expression`NULLIF(${agentTurn.meta}->'codingTerminalOutcome', 'null'::jsonb) IS NULL`,
      ),
    );
  return active;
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
  if (
    (provider === "anthropic" && suffix !== "messages") ||
    (provider !== "anthropic" && suffix === "messages") ||
    (provider === "google" && !googleModel) ||
    (provider !== "google" && Boolean(googleModel))
  )
    return json({ error: "Model transport does not match the admitted provider" }, 403);
  return null;
}

async function dispatchAdmittedBuildRequest(params: {
  turns: ReturnType<typeof createAgentTurnAuthority>;
  active: ActiveBuildTurn;
  attemptID: string;
  baseURL: string;
  apiKey: string;
  provider: string;
  request: Request;
  suffix: string;
  body: BodyInit;
}) {
  let upstream: Promise<Response | null> | undefined;
  const allowed = await params.turns.validateExecution(
    params.active.id,
    params.active.ownerToken,
    async (sql) => {
      const db = drizzleTransaction(sql);
      const [current] = await db
        .select({ id: change.id })
        .from(change)
        .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, change.sessionRuntimeAttemptId))
        .innerJoin(agentTurn, eq(agentTurn.id, change.sessionActiveTurnId))
        .where(
          and(
            activeBuildTurnPredicate({
              turnID: params.active.id,
              attemptID: params.attemptID,
              sessionStates: ["starting", "working"],
            }),
            expression`NULLIF(${agentTurn.meta}->'codingTerminalOutcome', 'null'::jsonb) IS NULL`,
          ),
        );
      if (!current) return;
      // Checkpoint and relay dispatch share the Turn lock. Advance the
      // observation epoch before dispatch so a stale native terminal read
      // cannot checkpoint over a request admitted during that observation.
      const started = performance.now();
      const [dispatch] = await db
        .update(agentTurn)
        .set({
          meta: expression`${agentTurn.meta} || jsonb_build_object('codingModelRequestEpoch', COALESCE((${agentTurn.meta}->>'codingModelRequestEpoch')::bigint, 0) + 1)`,
        })
        .where(
          and(
            eq(agentTurn.id, params.active.id),
            isNotNull(agentTurn.codingPromptId),
            expression`NULLIF(${agentTurn.meta}->'codingTerminalOutcome', 'null'::jsonb) IS NULL`,
            eq(agentTurn.ownerToken, params.active.ownerToken),
            inArray(agentTurn.state, ["dispatching", "running"]),
            gt(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
          ),
        )
        .returning({
          leaseRemainingMS: expression<number>`EXTRACT(EPOCH FROM (${agentTurn.ownerExpiresAt}-clock_timestamp()))::float8*1000`,
        });
      if (!dispatch || performance.now() - started >= dispatch.leaseRemainingMS) return;
      upstream = postUpstream({
        baseURL: params.baseURL,
        request: params.request,
        suffix: params.suffix,
        provider: params.provider,
        apiKey: params.apiKey,
        body: params.body,
      }).catch(() => null);
      // Release authority locks after dispatch, never wait on provider streaming under them.
    },
  );
  return { allowed, upstream };
}

async function relayBuildTurn(params: {
  database: RelayDatabase;
  turns: ReturnType<typeof createAgentTurnAuthority>;
  connections: RelayConnections;
  fallbackConnection: RelayFallbackConnection;
  drainUsage: ((turnID: string, attemptID: string, sessionID: string) => Promise<void>) | undefined;
  request: Request;
  attemptID: string;
  suffix: string;
}): Promise<Response> {
  const active = await loadActiveBuildTurn(params.database, params.attemptID);
  if (!active) return json({ error: "No active Build authority for model inference" }, 403);
  const parsed = await parseRelayPayload(params.request, active.codingReasoning);
  if (!parsed.ok) return parsed.response;
  const payload = parsed.payload;
  const resolved = await resolveRelayConnection(
    params.connections,
    params.fallbackConnection,
    active.modelConnection,
  );
  const rejection = validateBuildTransport(active, payload, resolved.provider, params.suffix);
  if (rejection) return rejection;
  if (!resolved.baseURL || !resolved.apiKey)
    return json({ error: "Kabiro model relay is not configured" }, 503);
  await params.drainUsage?.(active.id, params.attemptID, active.sessionID);
  const { allowed, upstream } = await dispatchAdmittedBuildRequest({
    turns: params.turns,
    active,
    attemptID: params.attemptID,
    baseURL: resolved.baseURL,
    apiKey: resolved.apiKey,
    provider: resolved.provider,
    request: params.request,
    suffix: params.suffix,
    body: payload.body,
  });
  if (!allowed || !upstream)
    return json({ error: "Build authority changed before inference" }, 403);
  const response = await upstream;
  if (!response) return json({ error: "Model provider is unavailable" }, 502);
  return forwardUpstreamResponse(response);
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
  const turns = createAgentTurnAuthority(database);
  const connections =
    connectionsOverride ??
    createModelConnections(
      database,
      createOpenBaoModelSecrets(),
      secret,
      process.env["KABIRO_MODEL_ALLOWED_ORIGINS"]
        ?.split(",")
        .map((origin) => origin.trim())
        .filter(Boolean) ?? [],
    );
  return async (request: Request, attemptID: string, suffix: string) => {
    if (
      request.method !== "POST" ||
      (!["chat/completions", "responses", "messages"].includes(suffix) &&
        !GOOGLE_RELAY_SUFFIX.test(suffix))
    )
      return new Response("Not found", { status: 404 });
    const runtime = await authorizeRelayRuntime(database, secret, request, attemptID);
    if (!runtime) return new Response("Unauthorized", { status: 401 });

    // Personal Workspace Coding Agent path (no Ticket/Change required).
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
      turns,
      connections,
      fallbackConnection: connection,
      drainUsage,
      request,
      attemptID,
      suffix,
    });
  };
}

export class ModelRequestError extends Error {
  constructor(
    readonly status: 400 | 413 | 503,
    message: string,
  ) {
    super(message);
    this.name = "ModelRequestError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const controlString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length <= 256 ? value : undefined;

function inspectModelRequest(parsed: unknown, expectedReasoning: string | null) {
  if (!isRecord(parsed)) return { model: undefined, reasoningValid: false };
  const model = controlString(parsed["model"]);
  const reasoning = isRecord(parsed["reasoning"]) ? parsed["reasoning"] : undefined;
  const effort = controlString(reasoning?.["effort"]);
  let changedReasoning = false;
  if (Array.isArray(parsed["input"])) {
    for (const item of parsed["input"]) {
      if (!isRecord(item) || controlString(item["type"]) !== "configuration_update") continue;
      const itemReasoning = isRecord(item["reasoning"]) ? item["reasoning"] : undefined;
      if (!itemReasoning || controlString(itemReasoning["effort"]) !== expectedReasoning) {
        changedReasoning = true;
        break;
      }
    }
  }
  return {
    model,
    reasoningValid: effort === expectedReasoning && !changedReasoning,
  };
}

function needsControlKeyCanonicalization(text: string): boolean {
  if (text.includes("\\u") || text.includes("\\U")) return true;
  const counts = new Map<string, number>();
  for (const match of text.matchAll(/"(model|reasoning|effort|input)"\s*:/g)) {
    const key = match[1];
    if (!key) continue;
    const next = (counts.get(key) ?? 0) + 1;
    if (next > 1) return true;
    counts.set(key, next);
  }
  return text.includes("configuration_update");
}

export async function readModelRequest(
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
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        Buffer.concat(chunks, bytes),
      );
    } catch {
      throw new ModelRequestError(400, "Invalid model request");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ModelRequestError(400, "Invalid model request");
    }
    return {
      ...inspectModelRequest(parsed, expectedReasoning),
      bytes,
      parsed: isRecord(parsed) ? parsed : undefined,
      body: needsControlKeyCanonicalization(text) ? JSON.stringify(parsed) : text,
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
