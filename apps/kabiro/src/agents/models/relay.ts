import { and, eq, isNotNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { ticket, workspace, workspaceCodingSession } from "#db/schema";
import { codingAdmissionInput } from "#domain/agent-execution";
import {
  type ModelConnectionReference,
  type ModelProvider,
  type PlanningReasoning,
  modelConnectionReference,
} from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import type { UsageCounters } from "#domain/usage";
import { json, maximumHTTPRequestBytes, readBoundedRequestBody } from "../../platform/server/http";
import { reportFailure } from "../../platform/server/failure-log";
import { extractRelayUsage, mergeUsageCounters, recordRelayUsage } from "../../platform/usage/api";
import { admitTokenUsageIn, TokenQuotaError } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { timingSafeEqualString } from "../active-runs";
import type { createOpenCodeSessions } from "../agent/opencode-adapter";
import { assertConnectionAllowedIn, createModelsController, readModelEnv } from "./controller";
import { providerAuthHeaders } from "./native";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const GOOGLE_RELAY_SUFFIX = /^models\/([A-Za-z0-9._-]+):(streamGenerateContent|generateContent)$/;
const MAX_TAP_BUFFER = 131_072;
const ROLLING_TAIL = 16_384;

type RelayTarget = {
  modelConnection: ModelConnectionReference | null;
  rewriteModelId?: string | null | undefined;
  rewriteReasoning?: PlanningReasoning | null | undefined;
  modelLabel?: string | undefined;
  usageOperationId?: string | undefined;
  runID?: string | undefined;
  ticketID?: string | null | undefined;
  userID?: string | undefined;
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
          if (acc) await onUsage(acc).catch(reportFailure("Relay usage accounting failed"));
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
    reasoning?: PlanningReasoning | null | undefined;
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
    } else if (opts.suffix.endsWith("chat/completions")) {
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
  const bindings =
    ws.kind === "personal"
      ? await database.db
          .select({
            id: workspaceCodingSession.id,
            sessionID: workspaceCodingSession.opencodeSessionId,
            admission: workspaceCodingSession.admission,
          })
          .from(workspaceCodingSession)
          .where(
            and(
              eq(workspaceCodingSession.workspaceId, ws.id),
              isNotNull(workspaceCodingSession.admission),
            ),
          )
      : await database.db
          .select({
            id: ticket.id,
            admission: ticket.codingAdmission,
            sessionID: ticket.opencodeSessionId,
          })
          .from(ticket)
          .where(eq(ticket.id, ws.ticketId as string));
  const admitted = bindings.flatMap((binding) => {
    const admission = codingAdmissionInput.safeParse(binding.admission).data;
    return admission && binding.sessionID
      ? [{ ...binding, sessionID: binding.sessionID, admission }]
      : [];
  });
  const roots = admitted.map((binding) => binding.sessionID);
  const root = sessions
    ? await sessions.root(attemptID, nativeSessionID, roots)
    : roots.includes(nativeSessionID)
      ? nativeSessionID
      : null;
  const binding = admitted.find((binding) => binding.sessionID === root);
  const active = binding?.admission;
  if (!active) return json({ error: "No active Build authority for model inference" }, 403);
  const child = nativeSessionID !== root && Boolean(active.subagentModelId);
  const modelId = child ? active.subagentModelId : active.modelId;
  return {
    modelConnection:
      (child
        ? (active.subagentModelConnection ?? active.modelConnection)
        : active.modelConnection) ?? null,
    rewriteModelId: modelId,
    rewriteReasoning: child ? active.subagentReasoning : active.codingReasoning,
    userID: active.userId,
    modelLabel: modelId,
    runID: active.id,
    ticketID: ws.ticketId,
    usageOperationId:
      ws.kind === "personal"
        ? `personal:${binding.id}:msg_kabiro_${active.id.replaceAll("-", "")}`
        : `turn:${active.id}`,
  };
}

const quotaErrorResponse = (error: TokenQuotaError) =>
  json(
    {
      type: "error",
      error: { type: "rate_limit_error", code: error.quotaCode, message: error.message },
    },
    429,
  );

async function admitAndResolveRelay(
  database: ReturnType<typeof createDatabase>,
  models: ReturnType<typeof createModelsController>,
  fallbackConnection: { baseURL: string | undefined; apiKey: string | undefined },
  request: Request,
  target: RelayTarget,
  projectID: string,
  googleModel: string | null,
) {
  const fallbackProvider = (process.env["KABIRO_MODEL_PROVIDER"]?.trim() ||
    "openai") as ModelProvider;
  const connectionID = target.modelConnection
    ? modelConnectionReference.parse(target.modelConnection).connectionID
    : null;
  const modelName = target.rewriteModelId ?? googleModel ?? undefined;
  const [parsed, allowOutcome, quotaOutcome] = await Promise.all([
    readModelRequest(request),
    assertConnectionAllowedIn(database.db, projectID, connectionID).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
    admitTokenUsageIn(database.db, projectID, {
      runID: target.runID,
      provider: fallbackProvider,
      model: modelName,
    }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  ]);
  if (!allowOutcome.ok) {
    if (allowOutcome.error instanceof CommandError && allowOutcome.error.code === "forbidden")
      return { ok: false as const, response: json({ error: allowOutcome.error.message }, 403) };
    throw allowOutcome.error;
  }
  if (!quotaOutcome.ok) {
    if (!(quotaOutcome.error instanceof TokenQuotaError)) throw quotaOutcome.error;
    if (quotaOutcome.error.quotaCode !== "unpriced_usd_cap" || !connectionID)
      return { ok: false as const, response: quotaErrorResponse(quotaOutcome.error) };
  }
  if (!parsed.ok) return { ok: false as const, response: parsed.response };
  const resolvedOutcome = await (async () => {
    if (!connectionID) return { ...fallbackConnection, provider: fallbackProvider };
    const r = await models.resolveConnection(connectionID);
    return { ...r, provider: (r.provider || "openai") as ModelProvider };
  })().then(
    (value) => ({ ok: true as const, value }),
    () => ({ ok: false as const }),
  );
  if (!resolvedOutcome.ok)
    return { ok: false as const, response: json({ error: "Model provider is unavailable" }, 502) };
  const resolved = resolvedOutcome.value;
  if (!resolved.baseURL || !resolved.apiKey)
    return {
      ok: false as const,
      response: json({ error: "Kabiro model relay is not configured" }, 503),
    };
  if (!quotaOutcome.ok && connectionID) {
    try {
      await admitTokenUsageIn(database.db, projectID, {
        runID: target.runID,
        provider: resolved.provider,
        model: modelName,
      });
    } catch (error) {
      if (!(error instanceof TokenQuotaError)) throw error;
      return { ok: false as const, response: quotaErrorResponse(error) };
    }
  }
  return { ok: true as const, payload: parsed.payload, resolved };
}

async function executeRelay(
  database: ReturnType<typeof createDatabase>,
  models: ReturnType<typeof createModelsController>,
  fallbackConnection: { baseURL: string | undefined; apiKey: string | undefined },
  request: Request,
  suffix: string,
  target: RelayTarget,
  projectID: string,
): Promise<Response> {
  const requestStartedAt = new Date();
  const googleModel = GOOGLE_RELAY_SUFFIX.exec(suffix)?.[1] ?? null;
  const prepared = await admitAndResolveRelay(
    database,
    models,
    fallbackConnection,
    request,
    target,
    projectID,
    googleModel,
  );
  if (!prepared.ok) return prepared.response;
  const { payload, resolved } = prepared;
  if (!resolved.baseURL || !resolved.apiKey)
    return json({ error: "Kabiro model relay is not configured" }, 503);

  const effectiveSuffix =
    googleModel && target.rewriteModelId && googleModel !== target.rewriteModelId
      ? suffix.replace(`models/${googleModel}:`, `models/${target.rewriteModelId}:`)
      : suffix;
  const body = applyRelayPayloadOverrides(payload.parsed, payload.bytes, {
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
            recordRelayUsage(
              database,
              {
                id: `relay:${crypto.randomUUID()}`,
                projectID,
                ticketID: target.ticketID ?? null,
                runID: target.runID ?? null,
                userID: target.userID ?? null,
                purpose: "coding",
                provider: resolved.provider,
                model: target.rewriteModelId ?? googleModel ?? "unknown",
                createdAt: requestStartedAt,
              },
              counters,
            ),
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
      .select({
        id: workspace.id,
        kind: workspace.kind,
        ticketId: workspace.ticketId,
        projectId: workspace.projectId,
      })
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
    if (target instanceof Response) return target;
    return executeRelay(
      database,
      models,
      fallbackConnection,
      request,
      suffix,
      target,
      ws.projectId,
    );
  };
}
