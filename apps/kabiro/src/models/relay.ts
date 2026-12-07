import { timingSafeEqual } from "node:crypto";
import { and, desc, eq, sql as expression, gt, inArray, isNull, not } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change,
  changeAgentSession,
  changeAgentTurnIntent,
  operation,
  runtimeAttempt,
  workspaceCodingSession,
} from "#db/schema";
import {
  type ModelConnectionReference,
  modelConnectionReference,
} from "#domain/conversation/model-connection";
import { runtimeModelToken } from "#domain/runtime/identity";
import { createAgentTurnAuthority } from "../turn-authority/api";
import { json } from "../http";
import { codingAllowanceDenial, codingBudgetIn } from "../usage/api";
import { createModelConnections } from "./connections";
import { ModelRequestError, readModelRequest } from "./request";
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
  projectID: string;
  ownerToken: string;
  modelId: string;
  modelConnection: ModelConnectionReference | null;
  codingReasoning: string | null;
  sessionID: string;
};

function upstreamAuthHeaders(provider: string, apiKey: string): Record<string, string> {
  return {
    ...(provider === "anthropic"
      ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
      : { authorization: `Bearer ${apiKey}` }),
    "content-type": "application/json",
  };
}

function providerErrorMessage(status: number): string {
  return status === 429
    ? "Model provider rate limit reached"
    : "Model provider rejected the request";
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
      return json({ error: "Model provider rejected the request" }, 400);
    }
  }
  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    console.error(
      `[kabiro] Personal model relay ${response.status} (${params.suffix}, model=${params.modelLabel}): ${errText.slice(0, 300)}`,
    );
    return json({ error: providerErrorMessage(response.status) }, response.status);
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
    let upstreamBody: BodyInit = payload.body;
    let parsedBodyForRetry: Record<string, unknown> | undefined;
    if (
      (personalSession.modelId && payload.model !== personalSession.modelId) ||
      params.suffix === "chat/completions"
    ) {
      const parsedBody = JSON.parse(await payload.body.text()) as Record<string, unknown>;
      if (personalSession.modelId) parsedBody["model"] = personalSession.modelId;
      parsedBodyForRetry = parsedBody;
      upstreamBody = JSON.stringify(parsedBody);
    }
    return await fetchPersonalUpstream({
      upstreamURL: `${resolved.baseURL.replace(/\/$/, "")}/${params.suffix}`,
      headers: upstreamAuthHeaders(provider, resolved.apiKey),
      body: upstreamBody,
      parsedBodyForRetry,
      signal: params.request.signal,
      suffix: params.suffix,
      modelLabel: personalSession.modelId ?? payload.model,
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
      projectID: agentTurn.projectId,
      ownerToken: expression<string>`${agentTurn.ownerToken}`,
      modelId: expression<string>`${agentTurn.authority}->>'modelId'`,
      modelConnection: expression<ModelConnectionReference | null>`${agentTurn.authority}->'modelConnection'`,
      codingReasoning: expression<string | null>`${agentTurn.authority}->>'codingReasoning'`,
      sessionID: expression<string>`${changeAgentSession.opencodeSessionId}`,
    })
    .from(changeAgentSession)
    .innerJoin(agentTurn, eq(agentTurn.id, changeAgentSession.activeTurnId))
    .innerJoin(changeAgentTurnIntent, eq(changeAgentTurnIntent.turnId, agentTurn.id))
    .innerJoin(change, eq(change.id, changeAgentSession.changeId))
    .where(
      and(
        eq(changeAgentSession.runtimeAttemptId, attemptID),
        eq(changeAgentTurnIntent.runtimeAttemptId, attemptID),
        eq(agentTurn.changeId, changeAgentSession.changeId),
        eq(changeAgentTurnIntent.changeId, change.id),
        eq(change.runtimeAttemptId, attemptID),
        eq(changeAgentSession.opencodeSessionId, changeAgentTurnIntent.sessionId),
        not(changeAgentSession.stopPending),
        inArray(changeAgentSession.state, ["starting", "working"]),
        inArray(agentTurn.state, ["dispatching", "running"]),
        gt(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
        isNull(changeAgentTurnIntent.terminalOutcome),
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
  if (payload.model !== active.modelId)
    return json({ error: "Model does not match the admitted Build" }, 403);
  if (provider === "openai" && active.codingReasoning) {
    if (suffix !== "responses" || !payload.reasoningValid)
      return json({ error: "Coding reasoning does not match the admitted Build" }, 403);
  }
  if (
    (provider === "anthropic" && suffix !== "messages") ||
    (provider !== "anthropic" && suffix === "messages")
  )
    return json({ error: "Model transport does not match the admitted provider" }, 403);
  return null;
}

async function recordCodingPauseIn(
  db: ReturnType<typeof drizzleTransaction>,
  turnID: string,
  reason: string | null | undefined,
) {
  if (
    reason !== "accounting-incomplete" &&
    reason !== "coding-budget-used" &&
    reason !== "finish-reserve-used"
  )
    throw new Error("Coding allowance denial has no valid pause reason");
  const pausePayload = { turnId: turnID, reason, resumedByTurnId: null };
  await db
    .insert(operation)
    .values({
      id: crypto.randomUUID(),
      kind: "usage.coding_pause",
      scopeType: "agent_turn",
      scopeId: turnID,
      idempotencyKey: `usage.coding_pause:${turnID}`,
      activeKey: null,
      state: "paused",
      payload: pausePayload,
    })
    .onConflictDoUpdate({
      target: operation.idempotencyKey,
      set: {
        state: "paused",
        payload: pausePayload,
        createdAt: expression`now()`,
        updatedAt: expression`now()`,
        completedAt: null,
      },
    });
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
  let paused = false;
  const allowed = await params.turns.validateExecution(
    params.active.id,
    params.active.ownerToken,
    async (sql) => {
      const db = drizzleTransaction(sql);
      const [current] = await db
        .select({ id: changeAgentSession.changeId })
        .from(changeAgentSession)
        .innerJoin(change, eq(change.id, changeAgentSession.changeId))
        .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, changeAgentSession.runtimeAttemptId))
        .innerJoin(
          changeAgentTurnIntent,
          eq(changeAgentTurnIntent.turnId, changeAgentSession.activeTurnId),
        )
        .where(
          and(
            eq(changeAgentSession.activeTurnId, params.active.id),
            eq(changeAgentSession.runtimeAttemptId, params.attemptID),
            eq(change.runtimeAttemptId, params.attemptID),
            eq(runtimeAttempt.state, "ready"),
            eq(changeAgentTurnIntent.changeId, change.id),
            eq(changeAgentTurnIntent.runtimeAttemptId, params.attemptID),
            eq(changeAgentTurnIntent.sessionId, changeAgentSession.opencodeSessionId),
            inArray(changeAgentSession.state, ["starting", "working"]),
            not(changeAgentSession.stopPending),
            isNull(changeAgentTurnIntent.terminalOutcome),
          ),
        );
      if (!current) return;
      const budget = await codingBudgetIn(sql, params.active.projectID, true);
      const hold = await db
        .select({ id: operation.id })
        .from(operation)
        .where(
          and(
            eq(operation.kind, "usage.coding_pause"),
            eq(operation.scopeType, "agent_turn"),
            eq(operation.scopeId, params.active.id),
            eq(operation.state, "paused"),
            expression`(${operation.payload}->>'resumedByTurnId') IS NULL`,
          ),
        );
      if (!budget.allowed || hold.length) {
        paused = true;
        if (!hold.length) await recordCodingPauseIn(db, params.active.id, budget.reason);
        return;
      }
      // Checkpoint and relay dispatch share the Turn lock. Advance the
      // observation epoch before dispatch so a stale native terminal read
      // cannot checkpoint over a request admitted during that observation.
      const started = performance.now();
      const [dispatch] = await db
        .update(changeAgentTurnIntent)
        .set({ modelRequestEpoch: expression`${changeAgentTurnIntent.modelRequestEpoch}+1` })
        .from(agentTurn)
        .where(
          and(
            eq(changeAgentTurnIntent.turnId, params.active.id),
            isNull(changeAgentTurnIntent.terminalOutcome),
            eq(agentTurn.id, changeAgentTurnIntent.turnId),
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
  return { allowed, paused, upstream };
}

async function forwardUpstreamBuildResponse(upstream: Promise<Response>): Promise<Response> {
  try {
    const response = await upstream;
    if (!response.ok) {
      await response.body?.cancel();
      return json({ error: providerErrorMessage(response.status) }, response.status);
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
    const { allowed, paused, upstream } = await dispatchAdmittedBuildRequest({
      turns: params.turns,
      active,
      attemptID: params.attemptID,
      baseURL: resolved.baseURL,
      apiKey: resolved.apiKey,
      provider,
      suffix: params.suffix,
      body: payload.body,
      signal: params.request.signal,
    });
    if (paused) return json({ error: codingAllowanceDenial }, 403);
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
      !["chat/completions", "responses", "messages"].includes(suffix)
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
