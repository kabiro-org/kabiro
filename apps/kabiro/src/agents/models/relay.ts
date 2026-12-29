import { and, eq, isNotNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { ticket, workspace, workspaceCodingSession } from "#db/schema";
import {
  type ModelConnectionReference,
  type ModelProvider,
  modelConnectionReference,
} from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import type { UsageCounters } from "#domain/usage";
import { json, maximumHTTPRequestBytes, readBoundedRequestBody } from "../../platform/server/http";
import { extractRelayUsage, mergeUsageCounters, recordRelayUsage } from "../../platform/usage/api";
import { timingSafeEqualString } from "../active-runs";
import type { createOpenCodeSessions } from "../agent/opencode-adapter";
import { createModelsController, readModelEnv } from "./controller";
import { providerAuthHeaders } from "./native";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const GOOGLE_RELAY_SUFFIX = /^models\/([A-Za-z0-9._-]+):(streamGenerateContent|generateContent)$/;
const MAX_TAP_BUFFER = 131_072;
const ROLLING_TAIL = 16_384;

type RelayTarget = {
  modelConnection: ModelConnectionReference | null;
  rewriteModelId?: string | null | undefined;
  rewriteReasoning?: "low" | "medium" | "high" | null | undefined;
  modelLabel?: string | undefined;
  usageOperationId?: string | undefined;
};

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
    if ((truncated || line.startsWith("data:")) && line.includes("usage")) consume(line);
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
      const prev = isRecord(next["reasoning"]) ? next["reasoning"] : {};
      next["reasoning"] = { ...prev, effort: opts.reasoning };
      mutated = true;
    } else if (opts.suffix.endsWith("chat/completions") && "reasoning_effort" in next) {
      next["reasoning_effort"] = opts.reasoning;
      mutated = true;
    } else if (opts.suffix.endsWith("messages") && isRecord(next["thinking"])) {
      const budget = opts.reasoning === "low" ? 4096 : opts.reasoning === "high" ? 24576 : 10240;
      next["thinking"] = { ...next["thinking"], budget_tokens: budget };
      mutated = true;
    }
  }
  return mutated ? new TextEncoder().encode(JSON.stringify(next)) : rawBytes;
}

async function resolveWorkspaceRelayTarget(
  database: ReturnType<typeof createDatabase>,
  ws: { id: string; kind: "personal" | "ticket"; ticketId: string | null },
  attemptID: string,
  nativeSessionID: string,
  sessions?: Pick<ReturnType<typeof createOpenCodeSessions>, "root">,
): Promise<RelayTarget | Response> {
  const rootOf = (roots: string[]) =>
    sessions
      ? sessions.root(attemptID, nativeSessionID, roots)
      : Promise.resolve(roots.includes(nativeSessionID) ? nativeSessionID : null);
  if (ws.kind === "personal") {
    const admitted = await database.db
      .select({
        id: workspaceCodingSession.id,
        sessionID: workspaceCodingSession.opencodeSessionId,
        activePromptId: workspaceCodingSession.activePromptId,
        modelId: workspaceCodingSession.modelId,
        codingReasoning: workspaceCodingSession.codingReasoning,
        modelConnection: workspaceCodingSession.modelConnection,
      })
      .from(workspaceCodingSession)
      .where(
        and(
          eq(workspaceCodingSession.workspaceId, ws.id),
          isNotNull(workspaceCodingSession.activePromptId),
        ),
      );
    const root = await rootOf(admitted.map((s) => s.sessionID));
    const personal = admitted.find((s) => s.sessionID === root);
    if (!personal) return json({ error: "No active Personal Workspace coding turn" }, 403);
    const r = personal.codingReasoning;
    return {
      modelConnection: personal.modelConnection as ModelConnectionReference | null,
      rewriteModelId: personal.modelId,
      rewriteReasoning: r === "low" || r === "medium" || r === "high" ? r : undefined,
      modelLabel: personal.modelId ?? undefined,
      usageOperationId: personal.activePromptId
        ? `personal:${personal.id}:${personal.activePromptId}`
        : undefined,
    };
  }
  const [binding] = await database.db
    .select({
      admission: ticket.codingAdmission,
      state: ticket.deliveryState,
      sessionID: ticket.opencodeSessionId,
    })
    .from(ticket)
    .where(eq(ticket.id, ws.ticketId as string));
  const grant =
    binding && ["building", "reviewing"].includes(binding.state ?? "") ? binding.admission : null;
  const root = grant && binding?.sessionID ? await rootOf([binding.sessionID]) : null;
  const active = binding?.sessionID === root ? grant : null;
  if (!active) return json({ error: "No active Build authority for model inference" }, 403);
  return {
    modelConnection: active.modelConnection ?? null,
    usageOperationId: `turn:${active.id}`,
  };
}

async function executeRelay(
  database: ReturnType<typeof createDatabase>,
  models: ReturnType<typeof createModelsController>,
  fallbackConnection: { baseURL: string | undefined; apiKey: string | undefined },
  request: Request,
  suffix: string,
  target: RelayTarget,
): Promise<Response> {
  const googleModel = GOOGLE_RELAY_SUFFIX.exec(suffix)?.[1] ?? null;
  const fallbackProvider = (process.env["KABIRO_MODEL_PROVIDER"]?.trim() ||
    "openai") as ModelProvider;
  const [parsed, resolvedOutcome] = await Promise.all([
    readModelRequest(request),
    (async () => {
      if (!target.modelConnection) return { ...fallbackConnection, provider: fallbackProvider };
      const r = await models.resolveConnection(
        modelConnectionReference.parse(target.modelConnection).connectionID,
      );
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

  const effectiveSuffix =
    googleModel && target.rewriteModelId && googleModel !== target.rewriteModelId
      ? suffix.replace(`models/${googleModel}:`, `models/${target.rewriteModelId}:`)
      : suffix;
  const body = applyRelayPayloadOverrides(parsed.payload.parsed, parsed.payload.bytes, {
    googleModel,
    rewriteId: target.rewriteModelId,
    suffix: effectiveSuffix,
    reasoning: target.rewriteReasoning,
  });
  const querySuffix =
    GOOGLE_RELAY_SUFFIX.test(effectiveSuffix) &&
    new URL(request.url).searchParams.get("alt") === "sse"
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
        signal: request.signal,
        redirect: "error",
      },
    ).catch(() => null);
    if (!response) return json({ error: "Model provider is unavailable" }, 502);
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      if (target.modelLabel)
        console.error(
          `[kabiro] Model relay ${response.status} (${effectiveSuffix}, model=${target.modelLabel}): ${errText.slice(0, 300)}`,
        );
      return json(
        { error: safeProviderError(errText, response.status, target.modelLabel) },
        response.status,
      );
    }
    const contentType = response.headers.get("content-type") ?? "application/json";
    const responseBody =
      response.body && target.usageOperationId
        ? tapRelayUsage(response.body, contentType, resolved.provider, (counters) =>
            recordRelayUsage(database, target.usageOperationId as string, counters),
          )
        : response.body;
    return new Response(responseBody, {
      status: response.status,
      headers: { "content-type": contentType, "cache-control": "no-store" },
    });
  } catch {
    return json({ error: "Model provider is unavailable" }, 502);
  }
}

export function createModelRelay(
  database: ReturnType<typeof createDatabase>,
  secret: string,
  fallbackConnection: { baseURL: string | undefined; apiKey: string | undefined } = readModelEnv(),
  modelsOverride?: ReturnType<typeof createModelsController>,
  sessions?: Pick<ReturnType<typeof createOpenCodeSessions>, "root">,
) {
  const models = modelsOverride ?? createModelsController(database);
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
      .select({ id: workspace.id, kind: workspace.kind, ticketId: workspace.ticketId })
      .from(workspace)
      .where(eq(workspace.id, attemptID));
    const token = ws ? runtimeModelToken(secret, attemptID, 1) : "";
    if (
      !ws ||
      (ws.kind !== "personal" && ws.kind !== "ticket") ||
      (!timingSafeEqualString(request.headers.get("authorization"), `Bearer ${token}`) &&
        !timingSafeEqualString(request.headers.get("x-api-key"), token))
    )
      return new Response("Unauthorized", { status: 401 });

    const nativeSessionID = request.headers.get("x-opencode-session-id");
    if (!nativeSessionID)
      return json({ error: "Native OpenCode session identity is required" }, 403);
    const target = await resolveWorkspaceRelayTarget(
      database,
      { id: ws.id, kind: ws.kind, ticketId: ws.ticketId },
      attemptID,
      nativeSessionID,
      sessions,
    );
    return target instanceof Response
      ? target
      : executeRelay(database, models, fallbackConnection, request, suffix, target);
  };
}
