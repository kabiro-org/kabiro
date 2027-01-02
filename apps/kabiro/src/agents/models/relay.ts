import { and, eq, isNotNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { authUser, projectMembership, ticket, workspace, workspaceCodingSession } from "#db/schema";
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
import { reserveTokenUsageIn, TokenQuotaError } from "../../platform/usage/policy";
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
  onSettled: () => void,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const isSSE = contentType.toLowerCase().includes("text/event-stream");
  const decoder = new TextDecoder("utf-8");
  const [pendingState, settleState] = [
    { pending: "", rawJson: "", oversizedLine: false, oversizedJson: false },
    { settled: false },
  ];
  let acc: UsageCounters | null = null;
  const consume = (text: string) => {
    const next = extractRelayUsage(text, provider);
    if (next) acc = mergeUsageCounters(acc, next);
  };
  const onLine = (line: string, truncated = false) => {
    if ((truncated || line.startsWith("data:")) && line.includes("usage")) consume(line);
  };
  const settle = async (includePending = false) => {
    if (settleState.settled) return;
    settleState.settled = true;
    try {
      if (includePending) {
        const tail = decoder.decode();
        if (isSSE) onLine(pendingState.pending + tail, pendingState.oversizedLine);
        else
          consume(
            pendingState.oversizedJson
              ? (pendingState.rawJson + tail).slice(-ROLLING_TAIL)
              : pendingState.rawJson + tail,
          );
      }
      if (acc) {
        for (let attempt = 0; ; attempt++) {
          try {
            await onUsage(acc);
            break;
          } catch (cause) {
            if (attempt >= 2) {
              reportFailure("Relay usage accounting failed")(cause);
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
          }
        }
      }
    } catch (cause) {
      reportFailure("Relay usage settlement failed")(cause);
    } finally {
      signal?.removeEventListener("abort", abort);
      onSettled();
    }
  };
  const abort = () => {
    void settle(false);
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const reader = body.getReader();
  const ingest = (chunk: Uint8Array) => {
    try {
      const text = decoder.decode(chunk, { stream: true });
      if (isSSE) {
        pendingState.pending += text;
        const lines = pendingState.pending.split("\n");
        pendingState.pending = lines.pop() ?? "";
        if (lines.length) {
          onLine(lines[0] ?? "", pendingState.oversizedLine);
          pendingState.oversizedLine = false;
          for (let i = 1; i < lines.length; i++) onLine(lines[i] ?? "");
        }
        if (pendingState.pending.length > MAX_TAP_BUFFER) {
          pendingState.oversizedLine = true;
          pendingState.pending = pendingState.pending.slice(-ROLLING_TAIL);
        }
      } else {
        pendingState.rawJson += text;
        if (pendingState.rawJson.length > MAX_TAP_BUFFER * 2) {
          pendingState.oversizedJson = true;
          pendingState.rawJson = pendingState.rawJson.slice(-ROLLING_TAIL);
        }
      }
    } catch (cause) {
      reportFailure("Relay usage decoding failed")(cause);
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          await settle(true);
          controller.close();
          return;
        }
        if (value) {
          ingest(value);
          controller.enqueue(value);
        }
      } catch (error) {
        await settle(false);
        controller.error(error);
      }
    },
    async cancel(reason) {
      await settle(false);
      await reader.cancel(reason).catch((cause) => {
        if (cause instanceof Error && cause.name === "AbortError") return;
        reportFailure("Relay upstream cancellation failed")(cause);
      });
    },
  });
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
  ws: {
    id: string;
    kind: "personal" | "ticket";
    ticketId: string | null;
    projectId: string;
    ownerUserId: string | null;
  },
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
  const [principal] = await database.db
    .select({
      disabledAt: authUser.disabledAt,
      administratorSince: authUser.administratorSince,
      role: projectMembership.role,
    })
    .from(authUser)
    .leftJoin(
      projectMembership,
      and(eq(projectMembership.projectId, ws.projectId), eq(projectMembership.userId, authUser.id)),
    )
    .where(eq(authUser.id, active.userId));
  if (!principal || principal.disabledAt) return json({ error: "Account access is disabled" }, 403);
  const isAdmin = Boolean(principal.administratorSince);
  if (!isAdmin && !principal.role) return json({ error: "Project access is revoked" }, 403);
  if (
    ws.kind === "personal" &&
    (ws.ownerUserId !== active.userId || (!isAdmin && principal.role !== "developer"))
  )
    return json({ error: "Personal workspace access is revoked" }, 403);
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
  const fallbackProvider = readModelEnv().provider;
  const connectionID = target.modelConnection
    ? modelConnectionReference.parse(target.modelConnection).connectionID
    : null;
  const [allowedOutcome, parsed, resolvedOutcome] = await Promise.all([
    assertConnectionAllowedIn(database.db, projectID, connectionID).then(
      () => ({ ok: true as const }),
      (error) => {
        if (error instanceof CommandError && error.code === "forbidden")
          return { ok: false as const, response: json({ error: error.message }, 403) };
        throw error;
      },
    ),
    readModelRequest(request),
    (async () => {
      if (!connectionID) return { ...fallbackConnection, provider: fallbackProvider };
      const r = await models.resolveConnection(connectionID);
      return { ...r, provider: (r.provider || "openai") as ModelProvider };
    })().then(
      (value) => ({ ok: true as const, value }),
      (cause) => {
        reportFailure("Relay connection resolution failed")(cause);
        return { ok: false as const };
      },
    ),
  ]);
  if (!allowedOutcome.ok) return allowedOutcome;
  if (!parsed.ok) return { ok: false as const, response: parsed.response };
  if (!resolvedOutcome.ok)
    return { ok: false as const, response: json({ error: "Model provider is unavailable" }, 502) };
  const resolved = resolvedOutcome.value;
  if (!resolved.baseURL || !resolved.apiKey)
    return {
      ok: false as const,
      response: json({ error: "Kabiro model relay is not configured" }, 503),
    };
  const modelName =
    target.rewriteModelId ??
    googleModel ??
    (typeof parsed.payload.parsed["model"] === "string"
      ? parsed.payload.parsed["model"]
      : "unknown");
  try {
    const lease = await reserveTokenUsageIn(database.db, projectID, {
      runID: target.runID,
      provider: resolved.provider,
      model: modelName,
      estimatedInputTokens: Math.max(1, Math.ceil(parsed.payload.bytes.byteLength / 4)),
    });
    return { ok: true as const, payload: parsed.payload, resolved, lease, modelName };
  } catch (error) {
    if (error instanceof TokenQuotaError)
      return { ok: false as const, response: quotaErrorResponse(error) };
    throw error;
  }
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
  const { payload, resolved, lease, modelName } = prepared;
  let streaming = false;
  try {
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
    const headerDeadline = new AbortController();
    const headerTimeout = setTimeout(
      () =>
        headerDeadline.abort(new DOMException("Model provider headers timed out", "TimeoutError")),
      120_000,
    );
    headerTimeout.unref();
    const response = await fetch(
      `${resolved.baseURL.replace(/\/$/, "")}/${effectiveSuffix}${querySuffix}`,
      {
        method: "POST",
        headers: {
          ...providerAuthHeaders(resolved.provider, resolved.apiKey),
          "content-type": "application/json",
        },
        body,
        signal: AbortSignal.any([request.signal, headerDeadline.signal]),
        redirect: "error",
      },
    )
      .catch((cause) => {
        reportFailure("Relay upstream request failed")(cause);
        return null;
      })
      .finally(() => clearTimeout(headerTimeout));
    if (!response) return json({ error: "Model provider is unavailable" }, 502);
    if (!response.ok) {
      lease.release();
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
    const responseBody = response.body
      ? tapRelayUsage(
          response.body,
          contentType,
          resolved.provider,
          (counters) =>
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
                model: modelName,
                createdAt: requestStartedAt,
              },
              counters,
            ),
          lease.release,
          request.signal,
        )
      : response.body;
    const result = new Response(responseBody, {
      status: response.status,
      headers: { "content-type": contentType, "cache-control": "no-store" },
    });
    streaming = Boolean(response.body);
    return result;
  } catch (cause) {
    reportFailure("Relay execution failed")(cause);
    return json({ error: "Model provider is unavailable" }, 502);
  } finally {
    if (!streaming) lease.release();
  }
}

export function createModelRelay(
  database: ReturnType<typeof createDatabase>,
  secret: string,
  fallbackConnection: { baseURL: string | undefined; apiKey: string | undefined } = readModelEnv(),
  modelsOverride?: ReturnType<typeof createModelsController>,
  sessions?: Pick<ReturnType<typeof createOpenCodeSessions>, "root">,
  isWorkspaceActive?: (workspaceID: string) => boolean,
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
        ownerUserId: workspace.ownerUserId,
        actorUid: workspace.actorUid,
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
    if (!ws.actorUid || (isWorkspaceActive && !isWorkspaceActive(attemptID)))
      return json({ error: "Workspace Actor is not active" }, 403);

    const nativeSessionID = request.headers.get("x-opencode-session-id");
    if (!nativeSessionID)
      return json({ error: "Native OpenCode session identity is required" }, 403);
    const target = await resolveWorkspaceRelayTarget(
      database,
      {
        id: ws.id,
        kind: ws.kind,
        ticketId: ws.ticketId,
        projectId: ws.projectId,
        ownerUserId: ws.ownerUserId,
      },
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
