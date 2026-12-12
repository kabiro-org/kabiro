import { timingSafeEqual } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, desc, eq, sql as expression, gt, inArray, isNotNull, not } from "drizzle-orm";
import parser, { type Token } from "stream-json/parser.js";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { agentTurn, change, runtimeAttempt, workspaceCodingSession } from "#db/schema";
import { type ModelConnectionReference, modelConnectionReference } from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import { json, maximumHTTPRequestBytes } from "../../platform/server/http";
import { createAgentTurnAuthority } from "../turn-authority/api";
import { createModelConnections } from "./connections";
import { createOpenBaoModelSecrets } from "./secrets";

type RelayDatabase = ReturnType<typeof createDatabase>;
type RelayConnections = ReturnType<typeof createModelConnections>;
type RelayFallbackConnection = { baseURL: string | undefined; apiKey: string | undefined };
type RelayResolvedConnection = {
  baseURL?: string | undefined;
  apiKey?: string | undefined;
  provider?: string | undefined;
};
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
  if (!reference) return fallback;
  const parsed = modelConnectionReference.parse(reference);
  return connections.resolve(parsed.connectionID, parsed.version);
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
  upstreamURL: string;
  headers: Record<string, string>;
  body: BodyInit;
  parsedBodyForRetry: Record<string, unknown> | undefined;
  signal: AbortSignal;
  suffix: string;
  modelLabel: string | undefined;
}) {
  let response = await fetch(params.upstreamURL, {
    method: "POST",
    headers: params.headers,
    body: params.body,
    signal: params.signal,
    redirect: "error",
  });
  if (!response.ok && response.status === 400 && params.parsedBodyForRetry) {
    const errText = await response.text().catch(() => "");
    if (errText.includes("reasoning_effort") && errText.includes("'none'")) {
      params.parsedBodyForRetry["reasoning_effort"] = "none";
      response = await fetch(params.upstreamURL, {
        method: "POST",
        headers: params.headers,
        body: JSON.stringify(params.parsedBodyForRetry),
        signal: params.signal,
        redirect: "error",
      });
    } else {
      console.error(
        `[kabiro] Personal model relay 400 (${params.suffix}, model=${params.modelLabel}): ${errText.slice(0, 300)}`,
      );
      return json({ error: extractSafeProviderError(errText, 400, params.modelLabel) }, 400);
    }
  }
  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    console.error(
      `[kabiro] Personal model relay ${response.status} (${params.suffix}, model=${params.modelLabel}): ${errText.slice(0, 300)}`,
    );
    return json(
      { error: extractSafeProviderError(errText, response.status, params.modelLabel) },
      response.status,
    );
  }
  return new Response(response.body, {
    status: response.status,
    headers: {
      "content-type": response.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
    },
  });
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
    const provider = "provider" in resolved && resolved.provider ? resolved.provider : "openai";
    if (!resolved.baseURL || !resolved.apiKey)
      return json({ error: "Kabiro model relay is not configured" }, 503);
    const googleModel = googleRelayModel(params.suffix);
    const effectiveSuffix =
      googleModel && personalSession.modelId && googleModel !== personalSession.modelId
        ? params.suffix.replace(`models/${googleModel}:`, `models/${personalSession.modelId}:`)
        : params.suffix;
    let upstreamBody: BodyInit = payload.body;
    let parsedBodyForRetry: Record<string, unknown> | undefined;
    if (
      !googleModel &&
      ((personalSession.modelId && payload.model !== personalSession.modelId) ||
        params.suffix === "chat/completions")
    ) {
      const parsedBody = JSON.parse(await payload.body.text()) as Record<string, unknown>;
      if (personalSession.modelId) parsedBody["model"] = personalSession.modelId;
      parsedBodyForRetry = parsedBody;
      upstreamBody = JSON.stringify(parsedBody);
    }
    return await fetchPersonalUpstream({
      upstreamURL: `${resolved.baseURL.replace(/\/$/, "")}/${effectiveSuffix}${relayQuerySuffix(params.request, effectiveSuffix)}`,
      headers: upstreamAuthHeaders(provider, resolved.apiKey),
      body: upstreamBody,
      parsedBodyForRetry,
      signal: params.request.signal,
      suffix: effectiveSuffix,
      modelLabel: personalSession.modelId ?? googleModel ?? payload.model,
    });
  } catch {
    return json({ error: "Model provider is unavailable" }, 502);
  } finally {
    await payload.dispose();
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
    .innerJoin(agentTurn, eq(agentTurn.id, change.sessionActiveTurnId))
    .where(
      and(
        eq(change.sessionRuntimeAttemptId, attemptID),
        isNotNull(agentTurn.codingPromptId),
        eq(agentTurn.codingRuntimeAttemptId, attemptID),
        eq(agentTurn.changeId, change.id),
        eq(change.runtimeAttemptId, attemptID),
        eq(change.opencodeSessionId, agentTurn.codingSessionId),
        not(change.sessionStopPending),
        inArray(change.sessionState, ["starting", "working"]),
        inArray(agentTurn.state, ["dispatching", "running"]),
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
  suffix: string;
  body: BodyInit;
  signal: AbortSignal;
}) {
  let upstream: Promise<Response> | undefined;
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
            eq(change.sessionActiveTurnId, params.active.id),
            eq(change.sessionRuntimeAttemptId, params.attemptID),
            eq(change.runtimeAttemptId, params.attemptID),
            eq(runtimeAttempt.state, "ready"),
            eq(agentTurn.changeId, change.id),
            isNotNull(agentTurn.codingPromptId),
            eq(agentTurn.codingRuntimeAttemptId, params.attemptID),
            eq(agentTurn.codingSessionId, change.opencodeSessionId),
            inArray(change.sessionState, ["starting", "working"]),
            not(change.sessionStopPending),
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
      upstream = fetch(`${params.baseURL.replace(/\/$/, "")}/${params.suffix}`, {
        method: "POST",
        headers: upstreamAuthHeaders(params.provider, params.apiKey),
        body: params.body,
        signal: params.signal,
        redirect: "error",
      }).catch(() => json({ error: "Model provider is unavailable" }, 502));
      // Release authority locks after dispatch, never wait on provider streaming under them.
    },
  );
  return { allowed, upstream };
}

async function forwardUpstreamBuildResponse(upstream: Promise<Response>): Promise<Response> {
  try {
    const response = await upstream;
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      return json({ error: extractSafeProviderError(errText, response.status) }, response.status);
    }
    return new Response(response.body, {
      status: response.status,
      headers: { "content-type": response.headers.get("content-type") ?? "application/json" },
    });
  } catch {
    return json({ error: "Model provider is unavailable" }, 502);
  }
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
  try {
    const resolved = await resolveRelayConnection(
      params.connections,
      params.fallbackConnection,
      active.modelConnection,
    );
    const provider = "provider" in resolved && resolved.provider ? resolved.provider : "openai";
    const rejection = validateBuildTransport(active, payload, provider, params.suffix);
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
      provider,
      suffix: `${params.suffix}${relayQuerySuffix(params.request, params.suffix)}`,
      body: payload.body,
      signal: params.request.signal,
    });
    if (!allowed || !upstream)
      return json({ error: "Build authority changed before inference" }, 403);
    return await forwardUpstreamBuildResponse(upstream);
  } finally {
    await payload.dispose();
  }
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

type Scope = "root" | "reasoning" | "input" | "item" | "item-reasoning" | "other";
type Update = { type?: string; effort?: string; reasoning: boolean };
type Frame = {
  scope: Scope;
  key: string;
  seen: Set<string>;
  update?: Update;
};

function nextContainerFrame(parent: Frame | undefined, isObject: boolean): Frame {
  let scope: Scope = "other";
  let update = parent?.update;
  if (!parent) {
    scope = isObject ? "root" : "other";
  } else if (parent.scope === "root" && parent.key === "reasoning" && isObject) {
    scope = "reasoning";
  } else if (parent.scope === "root" && parent.key === "input" && !isObject) {
    scope = "input";
  } else if (parent.scope === "input" && isObject) {
    scope = "item";
    update = { reasoning: false };
  } else if (parent.scope === "item" && parent.key === "reasoning" && isObject) {
    scope = "item-reasoning";
    if (update) update.reasoning = true;
  }
  return { scope, key: "", seen: new Set(), ...(update ? { update } : {}) };
}

// Inspect only execution-control fields. Screenshots, tool results and message
// strings pass through unchanged, without constructing their object tree.
function envelope(expectedReasoning: string | null) {
  const stack: Frame[] = [];
  let rootObject = false;
  let key = false;
  let text = "";
  let capture = false;
  let model: string | undefined;
  let effort: string | undefined;
  let changedReasoning = false;
  const invalid = () => {
    throw new ModelRequestError(400, "Invalid model request");
  };
  const controlled = (frame: Frame) =>
    frame.scope === "root"
      ? ["model", "reasoning", "input"].includes(frame.key)
      : frame.scope === "item"
        ? ["type", "reasoning"].includes(frame.key)
        : ["reasoning", "item-reasoning"].includes(frame.scope) && frame.key === "effort";

  function handleStartContainer(parent: Frame | undefined, isObject: boolean) {
    if (stack.length >= 256) invalid();
    if (!parent) rootObject = isObject;
    stack.push(nextContainerFrame(parent, isObject));
  }

  function handleEndContainer() {
    const frame = stack.pop();
    if (frame?.scope === "item" && frame.update?.type === "configuration_update")
      changedReasoning ||= !frame.update.reasoning || frame.update.effort !== expectedReasoning;
  }

  function handleEndKey(parent: Frame | undefined) {
    if (!parent) return invalid();
    parent.key = text;
    if (controlled(parent)) {
      if (parent.seen.has(text)) invalid();
      parent.seen.add(text);
    }
    key = false;
  }

  function handleStringChunk(value: string) {
    if (key) {
      if (text.length + value.length > 65_536) invalid();
      text += value;
      return;
    }
    if (!capture) return;
    // Admitted model IDs and reasoning/type names are small. Discard
    // oversized control values, never a message or image.
    if (text.length + value.length > 256) {
      text = "";
      capture = false;
    } else {
      text += value;
    }
  }

  function handleEndString(parent: Frame | undefined) {
    if (capture && parent) {
      if (parent.scope === "root" && parent.key === "model") model = text;
      if (parent.scope === "reasoning" && parent.key === "effort") effort = text;
      if (parent.scope === "item" && parent.key === "type" && parent.update)
        parent.update.type = text;
      if (parent.scope === "item-reasoning" && parent.key === "effort" && parent.update)
        parent.update.effort = text;
    }
    capture = false;
  }

  return {
    token(token: Token) {
      const parent = stack.at(-1);
      switch (token.name) {
        case "startObject":
        case "startArray":
          handleStartContainer(parent, token.name === "startObject");
          break;
        case "endObject":
        case "endArray":
          handleEndContainer();
          break;
        case "startKey":
          key = true;
          text = "";
          break;
        case "endKey":
          handleEndKey(parent);
          break;
        case "startString":
          text = "";
          capture = !!parent && controlled(parent);
          break;
        case "stringChunk":
          handleStringChunk(token.value);
          break;
        case "endString":
          handleEndString(parent);
          break;
      }
    },
    result: () => ({
      model: rootObject ? model : undefined,
      reasoningValid: effort === expectedReasoning && !changedReasoning,
    }),
  };
}

export async function readModelRequest(
  request: Request,
  expectedReasoning: string | null,
  options: { maximumBytes?: number; temporaryRoot?: string } = {},
) {
  const maximum = options.maximumBytes ?? maximumHTTPRequestBytes;
  const tooLarge = () => new ModelRequestError(413, "Model request exceeds HTTP ingress capacity");
  if (Number(request.headers.get("content-length")) > maximum) throw tooLarge();
  const reader = request.body?.getReader();
  if (!reader) throw new ModelRequestError(400, "Model request is required");
  let directory: string;
  try {
    directory = await mkdtemp(join(options.temporaryRoot ?? tmpdir(), "kabiro-model-"));
  } catch {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    throw new ModelRequestError(503, "Model request storage is unavailable");
  }
  const path = join(directory, "request.json");
  const value = envelope(expectedReasoning);
  const tokenizer = parser.asStream({ packValues: false, streamValues: true, ignoreBOM: true });
  let parseFailure: unknown;
  tokenizer.on("data", (token: Token) => {
    try {
      value.token(token);
    } catch (cause) {
      parseFailure = cause;
      tokenizer.destroy(cause instanceof Error ? cause : undefined);
    }
  });
  tokenizer.on("error", (cause) => {
    parseFailure = cause;
  });
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  request.signal.addEventListener("abort", abort, { once: true });
  let bytes = 0;
  try {
    const file = await open(path, "wx", 0o600);
    try {
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const decode = (bytes?: Uint8Array) => {
        try {
          return decoder.decode(bytes, { stream: bytes !== undefined });
        } catch {
          throw new ModelRequestError(400, "Invalid model request");
        }
      };
      const parse = async (text: string) => {
        try {
          if (parseFailure) throw parseFailure;
          await new Promise<void>((resolve, reject) => {
            tokenizer.write(text, (cause) => (cause ? reject(cause) : resolve()));
          });
          if (parseFailure) throw parseFailure;
        } catch {
          throw new ModelRequestError(400, "Invalid model request");
        }
      };
      for (;;) {
        request.signal.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > maximum) throw tooLarge();
        await file.writeFile(chunk.value);
        for (let offset = 0; offset < chunk.value.byteLength; offset += 65_536)
          await parse(decode(chunk.value.subarray(offset, offset + 65_536)));
      }
      request.signal.throwIfAborted();
      await parse(decode());
      await new Promise<void>((resolve, reject) => {
        tokenizer.end((cause?: Error | null) => (cause ? reject(cause) : resolve()));
      }).catch(() => {
        throw new ModelRequestError(400, "Invalid model request");
      });
      if (parseFailure) throw new ModelRequestError(400, "Invalid model request");
    } finally {
      await file.close();
    }
    return {
      ...value.result(),
      bytes,
      body: Bun.file(path),
      dispose: () => rm(directory, { recursive: true, force: true }),
    };
  } catch (cause) {
    await reader.cancel().catch(() => {});
    await rm(directory, { recursive: true, force: true });
    if (cause instanceof ModelRequestError) throw cause;
    if (request.signal.aborted) throw new ModelRequestError(400, "Model request was cancelled");
    throw new ModelRequestError(503, "Model request storage is unavailable");
  } finally {
    tokenizer.destroy();
    request.signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}
