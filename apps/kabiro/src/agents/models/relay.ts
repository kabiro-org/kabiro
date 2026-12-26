import { and, desc, eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { workspace, workspaceCodingSession } from "#db/schema";
import {
  type ModelConnectionReference,
  type ModelProvider,
  modelConnectionReference,
} from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import type { UsageCounters } from "#domain/usage";
import { json, maximumHTTPRequestBytes, readBoundedRequestBody } from "../../platform/server/http";
import { extractRelayUsage, mergeUsageCounters, recordRelayUsage } from "../../platform/usage/api";
import { activeRuns, timingSafeEqualString } from "../active-runs";
import { createDefaultModelConnections, type createModelConnections } from "./connections";
import { readModelEnv } from "./controller";
import { isRecord } from "./inference-contracts";
import { providerAuthHeaders } from "./native";

const GOOGLE_RELAY_SUFFIX = /^models\/([A-Za-z0-9._-]+):(streamGenerateContent|generateContent)$/;

function safeProviderError(raw: string, status: number, label?: string): string {
  if (status === 429) return "Model provider rate limit reached";
  let detail = "";
  try {
    const p = JSON.parse(raw) as { error?: { message?: unknown } | string; message?: unknown };
    const cand =
      typeof p.error === "string"
        ? p.error
        : typeof p.error?.message === "string"
          ? p.error.message
          : typeof p.message === "string"
            ? p.message
            : "";
    detail = cand
      .replace(/(?:(?:sk|AIza)[A-Za-z0-9._-]{8,}|Bearer\s+[A-Za-z0-9._-]+)/g, "[redacted]")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 180);
  } catch {}
  const prefix = label ? ` (${label})` : "";
  return detail
    ? `Model provider rejected the request${prefix}: ${detail}`
    : `Model provider rejected the request${prefix}`;
}

async function readModelRequest(request: Request) {
  try {
    const res = await readBoundedRequestBody(request, {
      maxBytes: maximumHTTPRequestBytes,
      signal: request.signal,
    });
    if (!res.ok) {
      const tooLarge = res.reason === "too-large";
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
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(res.bytes),
    );
    if (!isRecord(parsed))
      return { ok: false as const, response: json({ error: "Invalid model request" }, 400) };
    return { ok: true as const, payload: { parsed, bytes: res.bytes } };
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

const MAX_TAP_BUFFER = 131_072;
const ROLLING_TAIL = 16_384;

function tapRelayUsage(
  body: ReadableStream<Uint8Array>,
  contentType: string,
  provider: ModelProvider,
  onUsage: (counters: UsageCounters) => Promise<void>,
): ReadableStream<Uint8Array> {
  const isSSE = contentType.toLowerCase().includes("text/event-stream");
  const decoder = new TextDecoder("utf-8");
  let [pending, rawJson, oversizedLine, oversizedJson] = ["", "", false, false];
  let acc: UsageCounters | null = null;
  const consume = (text: string) => {
    const next = extractRelayUsage(text, provider);
    if (next) acc = mergeUsageCounters(acc, next);
  };
  const onLine = (line: string, truncated = false) => {
    if (!truncated && !line.startsWith("data:")) return;
    if (!line.includes("usage")) return;
    consume(truncated ? line : line);
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        try {
          const text = decoder.decode(chunk, { stream: true });
          if (isSSE) {
            pending += text;
            const lines = pending.split("\n");
            pending = lines.pop() ?? "";
            if (lines.length) {
              onLine(lines[0] ?? "", oversizedLine);
              oversizedLine = false;
              for (let i = 1; i < lines.length; i++) onLine(lines[i] ?? "");
            }
            if (pending.length > MAX_TAP_BUFFER) {
              oversizedLine = true;
              pending = pending.slice(-ROLLING_TAIL);
            }
          } else {
            rawJson += text;
            if (rawJson.length > MAX_TAP_BUFFER * 2) {
              oversizedJson = true;
              rawJson = rawJson.slice(-ROLLING_TAIL);
            }
          }
        } catch {}
      },
      async flush() {
        try {
          const tail = decoder.decode();
          if (isSSE) onLine(pending + tail, oversizedLine);
          else consume(oversizedJson ? (rawJson + tail).slice(-ROLLING_TAIL) : rawJson + tail);
          if (acc) await onUsage(acc).catch(() => {});
        } catch {}
      },
    }),
  );
}

function applyRelayPayloadOverrides(
  parsed: Record<string, unknown>,
  rawBytes: Uint8Array<ArrayBuffer>,
  opts: {
    googleModel: string | null;
    rewriteId?: string | null | undefined;
    suffix: string;
    reasoning?: "low" | "medium" | "high" | null | undefined;
  },
): Uint8Array<ArrayBuffer> {
  let mutated = false;
  const next: Record<string, unknown> = { ...parsed };
  if (!opts.googleModel && opts.rewriteId && next["model"] !== opts.rewriteId) {
    next["model"] = opts.rewriteId;
    mutated = true;
  }
  if (opts.reasoning) {
    if (opts.suffix.endsWith("responses")) {
      const prev =
        next["reasoning"] && typeof next["reasoning"] === "object"
          ? (next["reasoning"] as Record<string, unknown>)
          : {};
      next["reasoning"] = { ...prev, effort: opts.reasoning };
      mutated = true;
    } else if (opts.suffix.endsWith("chat/completions") && "reasoning_effort" in next) {
      next["reasoning_effort"] = opts.reasoning;
      mutated = true;
    } else if (
      opts.suffix.endsWith("messages") &&
      next["thinking"] &&
      typeof next["thinking"] === "object"
    ) {
      const budget = opts.reasoning === "low" ? 4096 : opts.reasoning === "high" ? 24576 : 10240;
      next["thinking"] = {
        ...(next["thinking"] as Record<string, unknown>),
        budget_tokens: budget,
      };
      mutated = true;
    }
  }
  return mutated ? new TextEncoder().encode(JSON.stringify(next)) : rawBytes;
}

async function executeRelay(params: {
  request: Request;
  connections: ReturnType<typeof createModelConnections>;
  fallbackConnection: { baseURL: string | undefined; apiKey: string | undefined };
  modelConnection: ModelConnectionReference | null;
  suffix: string;
  rewriteModelId?: string | null | undefined;
  rewriteReasoning?: "low" | "medium" | "high" | null | undefined;
  modelLabel?: string | undefined;
  onUsage?: ((counters: UsageCounters) => Promise<void>) | undefined;
}): Promise<Response> {
  const googleModel = GOOGLE_RELAY_SUFFIX.exec(params.suffix)?.[1] ?? null;
  const fallbackProvider = (process.env["KABIRO_MODEL_PROVIDER"]?.trim() ||
    "openai") as ModelProvider;
  const [parsed, resolvedOutcome] = await Promise.all([
    readModelRequest(params.request),
    (async () => {
      if (!params.modelConnection)
        return { ...params.fallbackConnection, provider: fallbackProvider };
      const ref = modelConnectionReference.parse(params.modelConnection);
      const r = await params.connections.resolve(ref.connectionID);
      return { ...r, provider: (r.provider || "openai") as ModelProvider };
    })().then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const }),
    ),
  ]);
  if (!parsed.ok) return parsed.response;
  if (!resolvedOutcome.ok) return json({ error: "Model provider is unavailable" }, 502);
  const resolved = resolvedOutcome.value;
  if (!resolved.baseURL || !resolved.apiKey)
    return json({ error: "Kabiro model relay is not configured" }, 503);

  const rewriteId = params.rewriteModelId;
  const effectiveSuffix =
    googleModel && rewriteId && googleModel !== rewriteId
      ? params.suffix.replace(`models/${googleModel}:`, `models/${rewriteId}:`)
      : params.suffix;
  const body = applyRelayPayloadOverrides(parsed.payload.parsed, parsed.payload.bytes, {
    googleModel,
    rewriteId,
    suffix: effectiveSuffix,
    reasoning: params.rewriteReasoning,
  });
  const querySuffix =
    GOOGLE_RELAY_SUFFIX.test(effectiveSuffix) &&
    new URL(params.request.url).searchParams.get("alt") === "sse"
      ? "?alt=sse"
      : "";
  try {
    const response = await fetch(
      `${resolved.baseURL.replace(/\/$/, "")}/${effectiveSuffix}${querySuffix}`,
      {
        method: "POST",
        headers: {
          ...providerAuthHeaders(resolved.provider, resolved.apiKey),
          "content-type": "application/json",
        },
        body,
        signal: params.request.signal,
        redirect: "error",
      },
    ).catch(() => null);
    if (!response) return json({ error: "Model provider is unavailable" }, 502);
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      if (params.modelLabel)
        console.error(
          `[kabiro] Model relay ${response.status} (${effectiveSuffix}, model=${params.modelLabel}): ${errText.slice(0, 300)}`,
        );
      return json(
        { error: safeProviderError(errText, response.status, params.modelLabel) },
        response.status,
      );
    }
    const contentType = response.headers.get("content-type") ?? "application/json";
    const responseBody =
      response.body && params.onUsage
        ? tapRelayUsage(response.body, contentType, resolved.provider, params.onUsage)
        : response.body;
    return new Response(responseBody, {
      status: response.status,
      headers: {
        "content-type": contentType,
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
  connectionsOverride?: ReturnType<typeof createModelConnections>,
) {
  const connections = connectionsOverride ?? createDefaultModelConnections(database);
  const usageHandler = (operationID: string) => (counters: UsageCounters) =>
    recordRelayUsage(database, operationID, counters);
  const relayPersonal = async (
    workspaceID: string,
    shared: {
      request: Request;
      connections: ReturnType<typeof createModelConnections>;
      fallbackConnection: { baseURL: string | undefined; apiKey: string | undefined };
      suffix: string;
    },
  ) => {
    const [personal] = await database.db
      .select({
        id: workspaceCodingSession.id,
        activePromptId: workspaceCodingSession.activePromptId,
        modelId: workspaceCodingSession.modelId,
        codingReasoning: workspaceCodingSession.codingReasoning,
        modelConnection: workspaceCodingSession.modelConnection,
      })
      .from(workspaceCodingSession)
      .where(
        and(
          eq(workspaceCodingSession.workspaceId, workspaceID),
          eq(workspaceCodingSession.state, "working"),
        ),
      )
      .orderBy(desc(workspaceCodingSession.updatedAt))
      .limit(1);
    if (!personal) return json({ error: "No active Personal Workspace coding turn" }, 403);
    const reasoning =
      personal.codingReasoning === "low" ||
      personal.codingReasoning === "medium" ||
      personal.codingReasoning === "high"
        ? personal.codingReasoning
        : undefined;
    return executeRelay({
      ...shared,
      modelConnection: personal.modelConnection as ModelConnectionReference | null,
      rewriteModelId: personal.modelId,
      rewriteReasoning: reasoning,
      modelLabel: personal.modelId ?? undefined,
      ...(personal.activePromptId
        ? { onUsage: usageHandler(`personal:${personal.id}:${personal.activePromptId}`) }
        : {}),
    });
  };
  return async (request: Request, attemptID: string, suffix: string) => {
    if (request.headers.has("origin"))
      return json({ error: "Browser-origin model relay requests are not permitted" }, 403);
    if (
      request.method !== "POST" ||
      (!["chat/completions", "responses", "messages"].includes(suffix) &&
        !GOOGLE_RELAY_SUFFIX.test(suffix))
    )
      return new Response("Not found", { status: 404 });

    const [ws] = await database.db
      .select({
        id: workspace.id,
        kind: workspace.kind,
        ticketId: workspace.ticketId,
      })
      .from(workspace)
      .where(and(eq(workspace.id, attemptID), eq(workspace.state, "ready")));
    const token = ws ? runtimeModelToken(secret, attemptID, 1) : "";
    if (
      !ws ||
      (ws.kind !== "personal" && ws.kind !== "ticket") ||
      (!timingSafeEqualString(request.headers.get("authorization"), `Bearer ${token}`) &&
        !timingSafeEqualString(request.headers.get("x-api-key"), token))
    )
      return new Response("Unauthorized", { status: 401 });

    const shared = { request, connections, fallbackConnection: connection, suffix };
    if (ws.kind === "personal") return relayPersonal(ws.id, shared);

    const active =
      activeRuns
        .all()
        .find(
          (r) =>
            r.kind !== "plan" &&
            (r.attemptId === attemptID || (ws.ticketId !== null && r.ticketId === ws.ticketId)),
        ) ?? null;
    if (!active) return json({ error: "No active Build authority for model inference" }, 403);
    return executeRelay({
      ...shared,
      modelConnection: active.modelConnection ?? null,
      onUsage: usageHandler(`turn:${active.id}`),
    });
  };
}
