import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { and, desc, eq, sql as expression, inArray } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { agentTurn, change, runtimeAttempt, workspaceCodingSession } from "#db/schema";
import {
  type ModelConnectionReference,
  type ModelProvider,
  modelConnectionReference,
} from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import { json, maximumHTTPRequestBytes, readBoundedRequestBody } from "../../platform/server/http";
import { DISPATCHED_TURN_STATES, timingSafeEqualString } from "../turn-authority/api";
import { createDefaultModelConnections, type createModelConnections } from "./connections";
import { readModelEnv } from "./controller";
import { isRecord } from "./inference-contracts";
import { providerAuthHeaders } from "./native";

const GOOGLE_RELAY_SUFFIX = /^models\/([A-Za-z0-9._-]+):(streamGenerateContent|generateContent)$/;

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
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 180);
  } catch {}
  const prefix = modelLabel ? ` (${modelLabel})` : "";
  return detail
    ? `Model provider rejected the request${prefix}: ${detail}`
    : `Model provider rejected the request${prefix}`;
}

async function readModelRequest(request: Request) {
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
    if (!isRecord(parsed))
      return { ok: false as const, response: json({ error: "Invalid model request" }, 400) };
    return {
      ok: true as const,
      payload: { parsed, bytes: result.bytes },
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

const gzipAsync = promisify(gzip);
const GZIP_REQUEST_HOSTS = new Set(["generativelanguage.googleapis.com"]);

function supportsGzipRequest(baseURL: string): boolean {
  try {
    return GZIP_REQUEST_HOSTS.has(new URL(baseURL).hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function executeRelay(params: {
  request: Request;
  connections: ReturnType<typeof createModelConnections>;
  fallbackConnection: { baseURL: string | undefined; apiKey: string | undefined };
  modelConnection: ModelConnectionReference | null;
  suffix: string;
  rewriteModelId?: string | null | undefined;
  modelLabel?: string | undefined;
  drainUsage?: () => Promise<void> | undefined;
}): Promise<Response> {
  const googleModel = GOOGLE_RELAY_SUFFIX.exec(params.suffix)?.[1] ?? null;
  const [parsed, resolvedOutcome] = await Promise.all([
    readModelRequest(params.request),
    (async () => {
      if (!params.modelConnection)
        return { ...params.fallbackConnection, provider: "openai" as ModelProvider };
      const ref = modelConnectionReference.parse(params.modelConnection);
      const resolved = await params.connections.resolve(ref.connectionID, ref.version);
      return { ...resolved, provider: (resolved.provider || "openai") as ModelProvider };
    })().then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const }),
    ),
  ]);
  if (!parsed.ok) return parsed.response;
  if (!resolvedOutcome.ok) return json({ error: "Model provider is unavailable" }, 502);
  const { payload } = parsed;
  const resolved = resolvedOutcome.value;
  if (!resolved.baseURL || !resolved.apiKey)
    return json({ error: "Kabiro model relay is not configured" }, 503);

  const rewriteId = params.rewriteModelId;
  const effectiveSuffix =
    googleModel && rewriteId && googleModel !== rewriteId
      ? params.suffix.replace(`models/${googleModel}:`, `models/${rewriteId}:`)
      : params.suffix;
  const rawBytes =
    !googleModel && payload.parsed && rewriteId && payload.parsed["model"] !== rewriteId
      ? new TextEncoder().encode(JSON.stringify({ ...payload.parsed, model: rewriteId }))
      : payload.bytes;
  const gzipUpstream = rawBytes.byteLength >= 16_384 && supportsGzipRequest(resolved.baseURL);
  const upstreamBody: BodyInit = gzipUpstream
    ? new Uint8Array(await gzipAsync(rawBytes, { level: 6 }))
    : rawBytes;
  const querySuffix =
    GOOGLE_RELAY_SUFFIX.test(effectiveSuffix) &&
    new URL(params.request.url).searchParams.get("alt") === "sse"
      ? "?alt=sse"
      : "";
  try {
    const [response] = await Promise.all([
      fetch(`${resolved.baseURL.replace(/\/$/, "")}/${effectiveSuffix}${querySuffix}`, {
        method: "POST",
        headers: {
          ...providerAuthHeaders(resolved.provider, resolved.apiKey),
          "content-type": "application/json",
          ...(gzipUpstream ? { "content-encoding": "gzip" } : {}),
        },
        body: upstreamBody,
        signal: params.request.signal,
        redirect: "error",
      }).catch(() => null),
      Promise.resolve(params.drainUsage?.()).catch(() => undefined),
    ]);
    if (!response) return json({ error: "Model provider is unavailable" }, 502);
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      if (params.modelLabel)
        console.error(
          `[kabiro] Model relay ${response.status} (${effectiveSuffix}, model=${params.modelLabel}): ${errText.slice(0, 300)}`,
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
  } catch {
    return json({ error: "Model provider is unavailable" }, 502);
  }
}

export function createModelRelay(
  database: ReturnType<typeof createDatabase>,
  secret: string,
  connection: { baseURL: string | undefined; apiKey: string | undefined } = readModelEnv(),
  drainUsage?: (turnID: string, attemptID: string, sessionID: string) => Promise<void>,
  connectionsOverride?: ReturnType<typeof createModelConnections>,
) {
  const connections = connectionsOverride ?? createDefaultModelConnections(database);
  return async (request: Request, attemptID: string, suffix: string) => {
    if (request.headers.has("origin"))
      return json({ error: "Browser-origin model relay requests are not permitted" }, 403);
    if (
      request.method !== "POST" ||
      (!["chat/completions", "responses", "messages"].includes(suffix) &&
        !GOOGLE_RELAY_SUFFIX.test(suffix))
    )
      return new Response("Not found", { status: 404 });

    const [runtime] = await database.db
      .select({
        generation: runtimeAttempt.generation,
        changeId: runtimeAttempt.changeId,
        workspaceId: runtimeAttempt.workspaceId,
      })
      .from(runtimeAttempt)
      .where(and(eq(runtimeAttempt.id, attemptID), eq(runtimeAttempt.state, "ready")));
    const token = runtime ? runtimeModelToken(secret, attemptID, Number(runtime.generation)) : "";
    if (
      !runtime ||
      (runtime.changeId === null && runtime.workspaceId === null) ||
      (!timingSafeEqualString(request.headers.get("authorization"), `Bearer ${token}`) &&
        !timingSafeEqualString(request.headers.get("x-api-key"), token))
    )
      return new Response("Unauthorized", { status: 401 });

    const shared = { request, connections, fallbackConnection: connection, suffix };
    if (runtime.changeId === null && runtime.workspaceId !== null) {
      const [personalSession] = await database.db
        .select({
          modelId: workspaceCodingSession.modelId,
          modelConnection: workspaceCodingSession.modelConnection,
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
        rewriteModelId: personalSession.modelId,
        modelLabel: personalSession.modelId ?? undefined,
      });
    }

    const [active] = await database.db
      .select({
        id: agentTurn.id,
        modelConnection: expression<ModelConnectionReference | null>`${agentTurn.authority}->'modelConnection'`,
        sessionID: expression<string>`${change.opencodeSessionId}`,
      })
      .from(change)
      .innerJoin(agentTurn, eq(agentTurn.id, change.sessionActiveTurnId))
      .where(
        and(
          eq(change.sessionRuntimeAttemptId, attemptID),
          inArray(change.sessionState, ["starting", "working"]),
          inArray(agentTurn.state, DISPATCHED_TURN_STATES),
        ),
      );
    if (!active) return json({ error: "No active Build authority for model inference" }, 403);
    return executeRelay({
      ...shared,
      modelConnection: active.modelConnection,
      drainUsage: () => drainUsage?.(active.id, attemptID, active.sessionID),
    });
  };
}
