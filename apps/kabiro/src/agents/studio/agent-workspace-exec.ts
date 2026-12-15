import { and, desc, eq, isNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { developmentWorkspace, project, runtimeAttempt } from "#db/schema";
import type { AgentRuntimeAdapter } from "#domain/agents-contract";
import {
  type ProjectAgentChatMessage,
  type ProjectAgentRunStep,
  slugifyAgentName,
} from "#domain/project-agents";
import type { SystemContract } from "#domain/system-contract";
import type { RuntimeHub } from "../../coding/runtime/api";
import type { createWorkspaceCommands } from "../../coding/workspace/api";
import { workspaceAuthorityIn } from "../../platform/access/api";
import {
  WORKSPACE_MASTRA_HARNESS,
  WORKSPACE_RESULT_MARKER as RESULT_MARKER,
} from "./agent-workspace-harness";

export type WorkspaceAgentExecutionResult =
  | {
      executed: true;
      runtimeKind: "http" | "command" | "mastra";
      outputText: string;
      modelId: string;
      durationMs: number;
      inputTokens: number | null;
      outputTokens: number | null;
      steps: ProjectAgentRunStep[];
      sourcesCount?: number | undefined;
      blocked?: boolean | undefined;
      scorerResults?: Array<{ id: string; score: number; reason?: string | undefined }> | undefined;
    }
  | {
      executed: false;
      reason?: "compile-error" | "not-found" | "adapter-error" | undefined;
      error?: string | undefined;
    };

type WorkspaceEvalCaseOutcome = {
  evalKey: string;
  name?: string | undefined;
  passed: boolean;
  score: number;
  output: string;
  reason: string;
  durationMs: number;
  tools: string[];
};

export type WorkspaceAgentExecutor = {
  runTurn(input: {
    userID: string;
    projectID: string;
    agentSlug: string;
    mastraRoot?: string | undefined;
    runtime?: AgentRuntimeAdapter | undefined;
    systemContract?: SystemContract | null | undefined;
    sessionId?: string | undefined;
    message: string;
    history: readonly ProjectAgentChatMessage[];
    scorerIds?: readonly string[] | undefined;
    signal?: AbortSignal | undefined;
    onDelta?: ((text: string) => void) | undefined;
    onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
  }): Promise<WorkspaceAgentExecutionResult>;
  runEvalCommand(input: {
    userID: string;
    projectID: string;
    command: readonly string[];
  }): Promise<WorkspaceEvalCaseOutcome[]>;
};

const RUN_TIMEOUT_MS = 45_000;
const EVAL_CMD_TIMEOUT_MS = 180_000;
const MAX_CAPTURED_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_CAPTURED_STDERR_BYTES = 256 * 1024;
const TERMINAL_STATES = new Set(["exited", "failed", "cancelled", "interrupted"]);
const VALID_STEP_KINDS = new Set(["model", "tool", "sub-agent", "workflow-step"]);

export type DevelopmentRuntimeSecrets = {
  readonly configured: boolean;
  read(
    key: string,
  ): Promise<
    | { bundle: { variables: ReadonlyArray<{ name: string; value: string; runtime: boolean }> } }
    | undefined
  >;
};

/**
 * Reads a single runtime-enabled secret from the project's `development` environment only.
 * Never reads `main-preview` (staging) or non-runtime (`runtime: false`) secrets.
 */
export async function readDevelopmentRuntimeEnvValue(
  database: ReturnType<typeof createDatabase>,
  environmentSecrets: DevelopmentRuntimeSecrets | undefined,
  projectID: string,
  envName: string,
): Promise<string | undefined> {
  if (!environmentSecrets?.configured) return undefined;
  const [row] = await database.db
    .select({ environments: project.environments })
    .from(project)
    .where(eq(project.id, projectID))
    .limit(1);
  const devEntry = row?.environments?.development;
  if (!devEntry?.secretKey) return undefined;
  const stored = await environmentSecrets.read(devEntry.secretKey).catch(() => undefined);
  const found = stored?.bundle.variables.find((v) => v.name === envName && v.runtime === true);
  const trimmed = found?.value?.trim();
  return trimmed || undefined;
}

/** Builds optional HTTP/WebSocket auth header from a `development` runtime-enabled secret. */
export async function buildDevelopmentRuntimeAuthHeaders(
  database: ReturnType<typeof createDatabase>,
  environmentSecrets: DevelopmentRuntimeSecrets | undefined,
  projectID: string,
  authHeaderEnv: string | undefined,
  authHeaderName: string | undefined,
): Promise<Record<string, string>> {
  if (!authHeaderEnv) return {};
  const secret = await readDevelopmentRuntimeEnvValue(
    database,
    environmentSecrets,
    projectID,
    authHeaderEnv,
  );
  if (!secret) return {};
  const headerName = authHeaderName?.trim() || "authorization";
  return {
    [headerName]: headerName.toLowerCase() === "authorization" ? `Bearer ${secret}` : secret,
  };
}

function extractMarkedJson<T>(stdout: string, marker: string): T | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    const idx = line.indexOf(marker);
    if (idx < 0) continue;
    try {
      return JSON.parse(line.slice(idx + marker.length)) as T;
    } catch {
      return null;
    }
  }
  return null;
}

function parseBoundedStructuredContent(
  raw: unknown,
): ProjectAgentRunStep["structuredContent"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  try {
    const serialized = JSON.stringify(raw);
    if (serialized && serialized.length <= 32_768) {
      return JSON.parse(serialized) as ProjectAgentRunStep["structuredContent"];
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

function sanitizeOneStep(item: unknown): ProjectAgentRunStep | null {
  if (!item || typeof item !== "object") return null;
  const s = item as Record<string, unknown>;
  const str = (key: string, max: number) =>
    typeof s[key] === "string" ? (s[key] as string).slice(0, max) : undefined;
  const kindStr = String(s["kind"]);
  const rawUri = str("uiResourceUri", 512);
  const uiUri = rawUri?.startsWith("ui://") ? rawUri : undefined;
  const uiHtml = str("uiHtml", 64_000);
  const inputPreview = str("inputPreview", 1_000);
  const outputPreview = str("outputPreview", 2_000);
  const error = str("error", 1_000);
  const structuredContent = parseBoundedStructuredContent(s["structuredContent"]);
  return {
    id: str("id", 128) || crypto.randomUUID(),
    kind: VALID_STEP_KINDS.has(kindStr) ? (kindStr as ProjectAgentRunStep["kind"]) : "tool",
    name: String(s["name"] ?? "tool").slice(0, 160),
    status: s["status"] === "error" ? "error" : "ok",
    durationMs: Math.max(0, Math.min(3_600_000, Number(s["durationMs"]) || 0)),
    ...(inputPreview !== undefined ? { inputPreview } : {}),
    ...(outputPreview !== undefined ? { outputPreview } : {}),
    ...(structuredContent ? { structuredContent } : {}),
    ...(uiUri ? { uiResourceUri: uiUri } : {}),
    ...(uiHtml !== undefined ? { uiHtml } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

function sanitizeWorkspaceSteps(rawSteps: unknown): ProjectAgentRunStep[] {
  if (!Array.isArray(rawSteps)) return [];
  return rawSteps
    .slice(0, 24)
    .map(sanitizeOneStep)
    .filter((s): s is ProjectAgentRunStep => s !== null);
}

export function parseWorkspaceAgentStdout(
  stdout: string,
  stderr = "",
  runtimeKind: "command" | "mastra" = "mastra",
): WorkspaceAgentExecutionResult {
  const parsed = extractMarkedJson<{
    found?: boolean;
    ok?: boolean;
    reason?: string;
    error?: string;
    outputText?: string;
    text?: string;
    modelId?: string;
    durationMs?: number;
    inputTokens?: number | null;
    outputTokens?: number | null;
    sourcesCount?: number;
    blocked?: boolean;
    steps?: ProjectAgentRunStep[];
    scorerResults?: Array<{ id: string; score: number; reason?: string }>;
  }>(stdout, RESULT_MARKER);
  if (!parsed) {
    const errText = stderr.trim();
    return errText
      ? { executed: false, reason: "compile-error", error: errText.slice(0, 1500) }
      : { executed: false };
  }
  const outputText =
    typeof parsed.outputText === "string"
      ? parsed.outputText
      : typeof parsed.text === "string"
        ? parsed.text
        : undefined;
  if ((parsed.found === false && !outputText) || parsed.ok === false || outputText === undefined) {
    const errText = typeof parsed.error === "string" ? parsed.error.trim() : "";
    if (parsed.reason === "compile-error" || (errText && parsed.reason !== "not-found")) {
      return {
        executed: false,
        reason: "compile-error",
        error: (errText || "Failed to load or run workspace agent.").slice(0, 1500),
      };
    }
    return { executed: false };
  }
  return {
    executed: true,
    runtimeKind,
    outputText,
    modelId: parsed.modelId || `workspace-${runtimeKind}`,
    durationMs: Math.max(1, Number(parsed.durationMs) || 1),
    inputTokens: typeof parsed.inputTokens === "number" ? parsed.inputTokens : null,
    outputTokens: typeof parsed.outputTokens === "number" ? parsed.outputTokens : null,
    steps: sanitizeWorkspaceSteps(parsed.steps),
    ...(typeof parsed.sourcesCount === "number" ? { sourcesCount: parsed.sourcesCount } : {}),
    ...(typeof parsed.blocked === "boolean" ? { blocked: parsed.blocked } : {}),
    ...(Array.isArray(parsed.scorerResults) && parsed.scorerResults.length > 0
      ? { scorerResults: parsed.scorerResults }
      : {}),
  };
}

export function resolveSystemAppChannel(
  appId: string,
  systemContract: SystemContract | null | undefined,
): string {
  if (systemContract && systemContract.primaryApp === appId) return "app";
  return `app-${appId}`;
}

export async function findAwakeWorkspace(
  database: ReturnType<typeof createDatabase>,
  runtimeHub: Pick<RuntimeHub, "connected"> | undefined,
  projectID: string,
  userID: string,
): Promise<{ workspaceID: string; attemptID: string } | null> {
  if (!runtimeHub) return null;
  const [ws] = await database.db
    .select({
      workspaceId: developmentWorkspace.id,
      attemptId: runtimeAttempt.id,
    })
    .from(developmentWorkspace)
    .innerJoin(
      runtimeAttempt,
      and(
        eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
        eq(runtimeAttempt.state, "ready"),
        isNull(runtimeAttempt.deletedAt),
      ),
    )
    .where(
      and(
        eq(developmentWorkspace.projectId, projectID),
        eq(developmentWorkspace.kind, "personal"),
        eq(developmentWorkspace.ownerUserId, userID),
      ),
    )
    .orderBy(desc(runtimeAttempt.generation))
    .limit(1);
  if (!ws || !runtimeHub.connected(ws.attemptId)) return null;
  const authorized = await database.client
    .begin((sql) => workspaceAuthorityIn(sql, ws.workspaceId, userID))
    .then(() => true)
    .catch(() => false);
  return authorized ? { workspaceID: ws.workspaceId, attemptID: ws.attemptId } : null;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function compactEnvHistory(history: readonly ProjectAgentChatMessage[], limit = 12) {
  const out: ProjectAgentChatMessage[] = [];
  let budget = 40_000;
  for (const msg of history.slice(-limit).reverse()) {
    const content = msg.content.slice(0, 4_000);
    if (content.length > budget) break;
    budget -= content.length;
    out.push({ role: msg.role, content });
  }
  return out.reverse();
}

function flushLines(buf: string, onLine?: (line: string) => void): string {
  if (!onLine) return "";
  let rest = buf;
  for (let nl = rest.indexOf("\n"); nl !== -1; nl = rest.indexOf("\n")) {
    onLine(rest.slice(0, nl).trim());
    rest = rest.slice(nl + 1);
  }
  return rest;
}

function appendBoundedTail(current: string, chunk: string, maxChars: number): string {
  const combined = current + chunk;
  return combined.length > maxChars ? combined.slice(combined.length - maxChars) : combined;
}

async function readCommandOutputPage(
  workspaceCommands: ReturnType<typeof createWorkspaceCommands>,
  userID: string,
  commandID: string,
  stdoutOffset: number,
  stderrOffset: number,
) {
  try {
    const page = await workspaceCommands.read(userID, {
      commandID,
      stdout: stdoutOffset,
      stderr: stderrOffset,
    });
    return { page, error: null as string | null };
  } catch (cause) {
    return {
      page: null,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

async function pollRawWorkspaceCommand(
  workspaceCommands: ReturnType<typeof createWorkspaceCommands>,
  userID: string,
  commandID: string,
  timeoutMs: number,
  onStdoutLine?: ((line: string) => void) | undefined,
  signal?: AbortSignal | undefined,
): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
  failureReason?: "aborted" | "read-error" | "timeout" | undefined;
}> {
  const deadline = Date.now() + timeoutMs;
  let stdout = "";
  let stderr = "";
  let lineBuf = "";
  let stdoutOffset = 0;
  let stderrOffset = 0;
  const fail = async (failureReason: "aborted" | "read-error" | "timeout", suffix: string) => {
    await workspaceCommands.cancel(userID, commandID, "shell").catch(() => undefined);
    return {
      stdout,
      stderr: appendBoundedTail(stderr, suffix, MAX_CAPTURED_STDERR_BYTES),
      exitCode: null,
      failureReason,
    };
  };

  while (Date.now() < deadline) {
    if (signal?.aborted) return fail("aborted", "\nCommand aborted.");
    const { page, error } = await readCommandOutputPage(
      workspaceCommands,
      userID,
      commandID,
      stdoutOffset,
      stderrOffset,
    );
    if (!page) {
      return fail(
        "read-error",
        error
          ? `\nFailed to read workspace command output: ${error}`
          : "\nFailed to read workspace command output.",
      );
    }
    if (page.stdout) {
      stdout = appendBoundedTail(stdout, page.stdout, MAX_CAPTURED_STDOUT_BYTES);
      lineBuf = flushLines(lineBuf + page.stdout, onStdoutLine).slice(-64_000);
    }
    if (page.stderr) stderr = appendBoundedTail(stderr, page.stderr, MAX_CAPTURED_STDERR_BYTES);
    if ("stdoutNext" in page && typeof page.stdoutNext === "number") stdoutOffset = page.stdoutNext;
    if ("stderrNext" in page && typeof page.stderrNext === "number") stderrOffset = page.stderrNext;
    if (TERMINAL_STATES.has(page.state)) {
      if (onStdoutLine && lineBuf.trim()) onStdoutLine(lineBuf.trim());
      return { stdout, stderr, exitCode: page.exitCode ?? null };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return fail("timeout", "\nCommand timed out.");
}

function findJsonPayload(stdout: string): unknown {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const candidate = lines.slice(i).join("\n");
    if (!candidate.startsWith("{") && !candidate.startsWith("[")) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      /* keep scanning upward */
    }
  }
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function extractEvalOutcomeList(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (!parsed || typeof parsed !== "object") return [];
  const rec = parsed as { outcomes?: unknown; results?: unknown };
  if (Array.isArray(rec.outcomes)) return rec.outcomes;
  return Array.isArray(rec.results) ? rec.results : [];
}

function mapRawEvalOutcome(item: unknown, index: number): WorkspaceEvalCaseOutcome | null {
  if (!item || typeof item !== "object") return null;
  const r = item as Record<string, unknown>;
  const name = typeof r["name"] === "string" ? r["name"].trim() : "";
  const evalKey =
    (typeof r["id"] === "string" && r["id"].trim()) ||
    (typeof r["evalKey"] === "string" && r["evalKey"].trim()) ||
    (name ? slugifyAgentName(name) : `eval-${index + 1}`);
  const passed =
    typeof r["passed"] === "boolean"
      ? r["passed"]
      : String(r["status"] ?? "").toUpperCase() === "PASS";
  const failures = Array.isArray(r["failures"])
    ? r["failures"].filter((f): f is string => typeof f === "string")
    : [];
  const reason =
    typeof r["reason"] === "string" && r["reason"]
      ? r["reason"]
      : failures.length > 0
        ? failures.join("; ")
        : passed
          ? "Passed repository eval suite"
          : "Failed repository eval suite";
  return {
    evalKey,
    ...(name ? { name } : {}),
    passed,
    score: typeof r["score"] === "number" ? r["score"] : passed ? 1 : 0,
    output: String(r["output"] ?? r["text"] ?? r["answerPreview"] ?? "").slice(0, 8_000),
    reason: reason.slice(0, 500),
    durationMs: Math.max(1, Number(r["totalMs"] ?? r["durationMs"]) || 1),
    tools: Array.isArray(r["tools"])
      ? r["tools"].filter((t): t is string => typeof t === "string")
      : [],
  };
}

function parseEvalCommandJson(stdout: string): WorkspaceEvalCaseOutcome[] {
  return extractEvalOutcomeList(findJsonPayload(stdout))
    .map(mapRawEvalOutcome)
    .filter((x): x is WorkspaceEvalCaseOutcome => x !== null);
}

type AdapterAccumulator = {
  steps: ProjectAgentRunStep[];
  outputText: string;
  modelId: string;
  inputTokens: number | null;
  outputTokens: number | null;
  sourcesCount?: number | undefined;
  blocked?: boolean | undefined;
  error?: string | undefined;
};

function applyAdapterUsageAndMeta(acc: AdapterAccumulator, ev: Record<string, unknown>) {
  if (typeof ev["text"] === "string" && ev["text"].trim()) acc.outputText = ev["text"].trim();
  if (typeof ev["modelId"] === "string") acc.modelId = ev["modelId"];
  const usage = ev["usage"] as { inputTokens?: unknown; outputTokens?: unknown } | undefined;
  if (typeof usage?.inputTokens === "number") acc.inputTokens = usage.inputTokens;
  if (typeof usage?.outputTokens === "number") acc.outputTokens = usage.outputTokens;
  if (Array.isArray(ev["sources"])) acc.sourcesCount = ev["sources"].length;
  if (typeof ev["blocked"] === "boolean") acc.blocked = ev["blocked"];
}

function applyStreamEvent(
  acc: AdapterAccumulator,
  ev: Record<string, unknown>,
  callbacks: {
    onDelta?: ((text: string) => void) | undefined;
    onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
  },
) {
  if (ev["type"] === "delta" && typeof ev["text"] === "string") {
    acc.outputText += ev["text"];
    callbacks.onDelta?.(ev["text"]);
  } else if (ev["type"] === "step") {
    const st = sanitizeOneStep(ev["step"]);
    if (st) {
      acc.steps.push(st);
      callbacks.onStep?.(st);
    }
  } else if (ev["type"] === "done") {
    applyAdapterUsageAndMeta(acc, ev);
  } else if (ev["type"] === "error" && typeof ev["message"] === "string") {
    acc.error = ev["message"];
  }
}

const VALID_ADAPTER_EVENT_TYPES = new Set(["delta", "step", "done", "error"]);

function processSseFrame(
  frame: string,
  acc: AdapterAccumulator,
  callbacks: {
    onDelta?: ((text: string) => void) | undefined;
    onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
  },
) {
  const rawData = frame
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .join("\n");
  if (!rawData) return;
  try {
    applyStreamEvent(acc, JSON.parse(rawData) as Record<string, unknown>, callbacks);
  } catch {
    /* ignore malformed SSE frame */
  }
}

async function consumeAdapterSse(
  body: ReadableStream<Uint8Array>,
  acc: AdapterAccumulator,
  callbacks: {
    onDelta?: ((text: string) => void) | undefined;
    onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
  },
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      for (let idx = buf.indexOf("\n\n"); idx !== -1; idx = buf.indexOf("\n\n")) {
        processSseFrame(buf.slice(0, idx), acc, callbacks);
        buf = buf.slice(idx + 2);
        if (acc.error) return;
      }
    }
    buf += decoder.decode().replace(/\r\n/g, "\n");
    if (buf.trim() && !acc.error) processSseFrame(buf, acc, callbacks);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function toAdapterExecutionResult(
  acc: AdapterAccumulator,
  runtimeKind: "http" | "command",
  startedAt: number,
): WorkspaceAgentExecutionResult {
  if (acc.error) return { executed: false, reason: "adapter-error", error: acc.error };
  return {
    executed: true,
    runtimeKind,
    outputText: acc.outputText.trim(),
    modelId: acc.modelId,
    durationMs: Math.max(1, Date.now() - startedAt),
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    steps: acc.steps,
    ...(acc.sourcesCount !== undefined ? { sourcesCount: acc.sourcesCount } : {}),
    ...(acc.blocked !== undefined ? { blocked: acc.blocked } : {}),
  };
}

export function createWorkspaceAgentExecutor(dependencies: {
  database: ReturnType<typeof createDatabase>;
  workspaceCommands: ReturnType<typeof createWorkspaceCommands>;
  runtimeHub: Pick<RuntimeHub, "connected" | "requestBrowserApp" | "hasAppChannel">;
  environmentSecrets?: DevelopmentRuntimeSecrets | undefined;
}): WorkspaceAgentExecutor {
  const { database, workspaceCommands, runtimeHub, environmentSecrets } = dependencies;

  async function buildHttpHeaders(
    projectID: string,
    runtime: Extract<AgentRuntimeAdapter, { kind: "http" }>,
  ): Promise<Record<string, string>> {
    const authHeaders = await buildDevelopmentRuntimeAuthHeaders(
      database,
      environmentSecrets,
      projectID,
      runtime.authHeaderEnv,
      runtime.authHeaderName,
    );
    return {
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
      ...authHeaders,
    };
  }

  async function parseHttpAdapterResponse(
    response: Response,
    app: string,
    startedAt: number,
    callbacks: {
      onDelta?: ((text: string) => void) | undefined;
      onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
    },
  ): Promise<WorkspaceAgentExecutionResult> {
    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      return {
        executed: false,
        reason: "adapter-error",
        error: `HTTP agent adapter returned ${response.status}: ${errBody.slice(0, 400)}`,
      };
    }
    const acc: AdapterAccumulator = {
      steps: [],
      outputText: "",
      modelId: `http:${app}`,
      inputTokens: null,
      outputTokens: null,
    };
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream") && response.body) {
      await consumeAdapterSse(response.body, acc, callbacks);
      return toAdapterExecutionResult(acc, "http", startedAt);
    }
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!payload || typeof payload["text"] !== "string") {
      return {
        executed: false,
        reason: "adapter-error",
        error: "HTTP agent adapter returned invalid JSON (expected { text }).",
      };
    }
    applyAdapterUsageAndMeta(acc, payload);
    if (acc.outputText) callbacks.onDelta?.(acc.outputText);
    for (const s of sanitizeWorkspaceSteps(payload["steps"])) {
      acc.steps.push(s);
      callbacks.onStep?.(s);
    }
    return toAdapterExecutionResult(acc, "http", startedAt);
  }

  async function runHttpAdapter(
    attemptID: string,
    projectID: string,
    runtime: Extract<AgentRuntimeAdapter, { kind: "http" }>,
    input: {
      agentSlug: string;
      sessionId?: string | undefined;
      message: string;
      history: readonly ProjectAgentChatMessage[];
      systemContract?: SystemContract | null | undefined;
      signal?: AbortSignal | undefined;
      onDelta?: ((text: string) => void) | undefined;
      onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
    },
  ): Promise<WorkspaceAgentExecutionResult> {
    const channel = resolveSystemAppChannel(runtime.app, input.systemContract);
    if (!runtimeHub.hasAppChannel(attemptID, channel)) return { executed: false };
    const headers = await buildHttpHeaders(projectID, runtime);
    const startedAt = Date.now();
    const signal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(RUN_TIMEOUT_MS)])
      : AbortSignal.timeout(RUN_TIMEOUT_MS);
    const req = new Request(`http://kabiro.internal${runtime.chatPath}`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        agentId: input.agentSlug,
        sessionId: input.sessionId ?? crypto.randomUUID(),
        message: input.message,
        history: input.history.slice(-20),
      }),
      signal,
    });
    try {
      const response = await runtimeHub.requestBrowserApp(
        attemptID,
        channel,
        req,
        runtime.chatPath,
      );
      return parseHttpAdapterResponse(response, runtime.app, startedAt, input);
    } catch (cause) {
      return {
        executed: false,
        reason: "adapter-error",
        error: cause instanceof Error ? cause.message : "HTTP runtime adapter unreachable.",
      };
    }
  }

  async function runCommandAdapter(
    workspaceID: string,
    userID: string,
    command: readonly string[],
    input: {
      agentSlug: string;
      sessionId?: string | undefined;
      message: string;
      history: readonly ProjectAgentChatMessage[];
      signal?: AbortSignal | undefined;
      onDelta?: ((text: string) => void) | undefined;
      onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
    },
  ): Promise<WorkspaceAgentExecutionResult> {
    const startedAt = Date.now();
    const requestPayload = JSON.stringify({
      agentId: input.agentSlug,
      sessionId: input.sessionId ?? crypto.randomUUID(),
      message: input.message.slice(0, 16_000),
      history: compactEnvHistory(input.history, 12),
    });
    const commandID = crypto.randomUUID();
    const cmdLine = `printf '%s' "$KABIRO_AGENT_REQUEST" | ${command.map(shellQuote).join(" ")}`;
    try {
      await workspaceCommands.start(userID, {
        requestID: commandID,
        workspaceID,
        command: cmdLine,
        env: { KABIRO_AGENT_REQUEST: requestPayload },
      });
    } catch {
      return { executed: false };
    }

    const acc: AdapterAccumulator = {
      steps: [],
      outputText: "",
      modelId: "workspace-command",
      inputTokens: null,
      outputTokens: null,
    };
    let sawEvent = false;
    const { stdout, stderr } = await pollRawWorkspaceCommand(
      workspaceCommands,
      userID,
      commandID,
      RUN_TIMEOUT_MS,
      (line) => {
        if (!line.startsWith("{")) return;
        try {
          const ev = JSON.parse(line) as Record<string, unknown>;
          if (typeof ev["type"] === "string" && VALID_ADAPTER_EVENT_TYPES.has(ev["type"])) {
            sawEvent = true;
            applyStreamEvent(acc, ev, input);
          }
        } catch {
          /* non-JSON log line */
        }
      },
      input.signal,
    );
    if (sawEvent) return toAdapterExecutionResult(acc, "command", startedAt);
    const trimmedOut = stdout.trim();
    if (trimmedOut.startsWith("{")) {
      try {
        const single = JSON.parse(trimmedOut) as Record<string, unknown>;
        if (typeof single["text"] === "string") {
          applyAdapterUsageAndMeta(acc, single);
          if (acc.outputText) input.onDelta?.(acc.outputText);
          for (const st of sanitizeWorkspaceSteps(single["steps"])) {
            acc.steps.push(st);
            input.onStep?.(st);
          }
          return toAdapterExecutionResult(acc, "command", startedAt);
        }
      } catch {
        /* fall through to marker parser */
      }
    }
    return parseWorkspaceAgentStdout(stdout, stderr, "command");
  }

  return {
    async runTurn(input) {
      const ws = await findAwakeWorkspace(database, runtimeHub, input.projectID, input.userID);
      if (!ws) return { executed: false };

      if (input.runtime?.kind === "http") {
        return runHttpAdapter(ws.attemptID, input.projectID, input.runtime, input);
      }

      if (input.runtime?.kind === "command") {
        return runCommandAdapter(ws.workspaceID, input.userID, input.runtime.command, input);
      }

      if (!input.mastraRoot) return { executed: false };
      const commandID = crypto.randomUUID();
      try {
        await workspaceCommands.start(input.userID, {
          requestID: commandID,
          workspaceID: ws.workspaceID,
          command: 'bun -e "$KABIRO_AGENT_HARNESS"',
          env: {
            KABIRO_AGENT_HARNESS: WORKSPACE_MASTRA_HARNESS,
            KABIRO_AGENT_MASTRA_ROOT: input.mastraRoot,
            KABIRO_AGENT_SLUG: input.agentSlug,
            KABIRO_AGENT_MESSAGE: input.message.slice(0, 16_000),
            KABIRO_AGENT_HISTORY: JSON.stringify(compactEnvHistory(input.history, 12)),
            KABIRO_AGENT_SCORERS: JSON.stringify(input.scorerIds ?? []),
          },
        });
      } catch {
        return { executed: false };
      }
      const { stdout, stderr } = await pollRawWorkspaceCommand(
        workspaceCommands,
        input.userID,
        commandID,
        RUN_TIMEOUT_MS,
        undefined,
        input.signal,
      );
      const res = parseWorkspaceAgentStdout(stdout, stderr, "mastra");
      if (res.executed) {
        for (const step of res.steps) input.onStep?.(step);
        if (res.outputText) input.onDelta?.(res.outputText);
      }
      return res;
    },

    async runEvalCommand(input) {
      const ws = await findAwakeWorkspace(database, runtimeHub, input.projectID, input.userID);
      if (!ws) throw new Error("Start your Workspace first to run repository eval suites.");
      const commandID = crypto.randomUUID();
      await workspaceCommands.start(input.userID, {
        requestID: commandID,
        workspaceID: ws.workspaceID,
        command: input.command.map(shellQuote).join(" "),
        env: {},
      });
      const { stdout, stderr, exitCode, failureReason } = await pollRawWorkspaceCommand(
        workspaceCommands,
        input.userID,
        commandID,
        EVAL_CMD_TIMEOUT_MS,
      );
      if (failureReason) {
        throw new Error(
          `Repository eval command did not complete (${failureReason}). ${stderr.trim().slice(0, 400)}`.trim(),
        );
      }
      if (exitCode !== 0) {
        throw new Error(
          `Repository eval command exited with code ${exitCode ?? "unknown"}. ${stderr.trim().slice(0, 400)}`.trim(),
        );
      }
      const parsed = parseEvalCommandJson(stdout);
      if (parsed.length === 0) {
        throw new Error(
          `Repository eval command produced no parseable JSON outcomes. ${stderr.trim().slice(0, 400)}`.trim(),
        );
      }
      return parsed;
    },
  };
}
