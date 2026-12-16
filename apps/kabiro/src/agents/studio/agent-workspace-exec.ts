import { and, desc, eq, isNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { project, runtimeAttempt } from "#db/schema";
import type { AgentRuntimeAdapter } from "#domain/agents-contract";
import {
  type ProjectAgentChatMessage,
  type ProjectAgentRunStep,
  slugifyAgentName,
} from "#domain/project-agents";
import type { SystemContract } from "#domain/system-contract";
import type { RuntimeHub } from "../../coding/runtime/api";
import {
  type createWorkspaceCommands,
  findConnectedPersonalWorkspace,
} from "../../coding/workspace/api";
import { applyOpenAiJsonPayload, consumeOpenAiSse } from "./openai-adapter";

type WorkspaceAgentExecutionResult =
  | {
      executed: true;
      runtimeKind: "http" | "command";
      outputText: string;
      modelId: string;
      durationMs: number;
      inputTokens: number | null;
      outputTokens: number | null;
      steps: ProjectAgentRunStep[];
      sourcesCount?: number | undefined;
      blocked?: boolean | undefined;
    }
  | {
      executed: false;
      reason?:
        | "compile-error"
        | "not-found"
        | "adapter-error"
        | "workspace-unavailable"
        | undefined;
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
    modelId?: string | undefined;
    runtime?: AgentRuntimeAdapter | undefined;
    systemContract?: SystemContract | null | undefined;
    sessionId?: string | undefined;
    preferTarget?: "personal" | "staging" | undefined;
    message: string;
    history: readonly ProjectAgentChatMessage[];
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

const RUN_TIMEOUT_MS = 300_000;
const EVAL_CMD_TIMEOUT_MS = 300_000;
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
  const hasAuthScheme = /^(?:Bearer|Basic|Token|ApiKey)\s+\S/i.test(secret);
  return {
    [headerName]:
      headerName.toLowerCase() === "authorization" && !hasAuthScheme ? `Bearer ${secret}` : secret,
  };
}

function parseBoundedStructuredContent(
  raw: unknown,
): ProjectAgentRunStep["structuredContent"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  try {
    const s = JSON.stringify(raw);
    return s && s.length <= 32_768
      ? (JSON.parse(s) as ProjectAgentRunStep["structuredContent"])
      : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeOneStep(item: unknown): ProjectAgentRunStep | null {
  if (!item || typeof item !== "object") return null;
  const s = item as Record<string, unknown>;
  const str = (key: string, max: number) =>
    typeof s[key] === "string" ? (s[key] as string).slice(0, max) : undefined;
  const kindStr = String(s["kind"]);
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
  return findConnectedPersonalWorkspace(database, runtimeHub, userID, projectID);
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

type WorkspaceCommandOutcome = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  failureReason?: "aborted" | "read-error" | "timeout" | undefined;
};

const NON_STREAM_EVENT_FALLBACK_MS = 3_000;
const STREAM_BACKOFF_MS = [150, 300, 500] as const;

function createCommandWaiter(
  onCommandState: RuntimeHub["onCommandState"] | undefined,
  attemptID: string,
  commandID: string,
  signal: AbortSignal | undefined,
) {
  let signaledTerminal = false;
  let wakeWaiter: (() => void) | undefined;
  const wake = () => {
    const fn = wakeWaiter;
    wakeWaiter = undefined;
    fn?.();
  };
  const unsubscribe = onCommandState?.((evAttemptID, raw) => {
    if (evAttemptID !== attemptID || !raw.includes(commandID)) return;
    try {
      const ev = JSON.parse(raw) as { id?: unknown; state?: unknown };
      if (ev.id === commandID && typeof ev.state === "string" && TERMINAL_STATES.has(ev.state)) {
        signaledTerminal = true;
        wake();
      }
    } catch {
      /* ignore malformed event */
    }
  });
  signal?.addEventListener("abort", wake, { once: true });
  return {
    isTerminal: () => signaledTerminal,
    wait: (ms: number) =>
      ms <= 0 || signaledTerminal || signal?.aborted
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              if (wakeWaiter === done) wakeWaiter = undefined;
              resolve();
            };
            wakeWaiter = done;
            const timer = setTimeout(done, ms);
          }),
    dispose: () => {
      unsubscribe?.();
      signal?.removeEventListener("abort", wake);
    },
  };
}

type CommandOutputState = {
  stdout: string;
  stderr: string;
  lineBuf: string;
  stdoutOffset: number;
  stderrOffset: number;
};

function applyCommandOutputPage(
  state: CommandOutputState,
  page: Awaited<ReturnType<ReturnType<typeof createWorkspaceCommands>["read"]>>,
  onStdoutLine: ((line: string) => void) | undefined,
): boolean {
  const gotStdout = Boolean(page.stdout);
  if (page.stdout) {
    state.stdout = appendBoundedTail(state.stdout, page.stdout, MAX_CAPTURED_STDOUT_BYTES);
    state.lineBuf = flushLines(state.lineBuf + page.stdout, onStdoutLine).slice(-64_000);
  }
  if (page.stderr)
    state.stderr = appendBoundedTail(state.stderr, page.stderr, MAX_CAPTURED_STDERR_BYTES);
  if ("stdoutNext" in page && typeof page.stdoutNext === "number")
    state.stdoutOffset = page.stdoutNext;
  if ("stderrNext" in page && typeof page.stderrNext === "number")
    state.stderrOffset = page.stderrNext;
  return gotStdout;
}

async function waitForWorkspaceCommand(input: {
  workspaceCommands: ReturnType<typeof createWorkspaceCommands>;
  onCommandState?: RuntimeHub["onCommandState"] | undefined;
  attemptID: string;
  userID: string;
  commandID: string;
  timeoutMs: number;
  start: () => Promise<void>;
  onStdoutLine?: ((line: string) => void) | undefined;
  signal?: AbortSignal | undefined;
}): Promise<WorkspaceCommandOutcome> {
  const { workspaceCommands, attemptID, userID, commandID, timeoutMs, onStdoutLine, signal } =
    input;
  const waiter = createCommandWaiter(input.onCommandState, attemptID, commandID, signal);
  const state: CommandOutputState = {
    stdout: "",
    stderr: "",
    lineBuf: "",
    stdoutOffset: 0,
    stderrOffset: 0,
  };
  const fail = async (
    failureReason: "aborted" | "read-error" | "timeout",
    suffix: string,
  ): Promise<WorkspaceCommandOutcome> => {
    await workspaceCommands.cancel(userID, commandID, "shell").catch(() => undefined);
    return {
      stdout: state.stdout,
      stderr: appendBoundedTail(state.stderr, suffix, MAX_CAPTURED_STDERR_BYTES),
      exitCode: null,
      failureReason,
    };
  };

  try {
    await input.start();
    const deadline = Date.now() + timeoutMs;
    const eventDriven = Boolean(input.onCommandState) && !onStdoutLine;
    let idlePolls = 0;

    while (Date.now() < deadline) {
      if (eventDriven && !waiter.isTerminal()) {
        await waiter.wait(Math.min(NON_STREAM_EVENT_FALLBACK_MS, deadline - Date.now()));
      }
      if (signal?.aborted) return fail("aborted", "\nCommand aborted.");
      const page = await workspaceCommands
        .read(userID, { commandID, stdout: state.stdoutOffset, stderr: state.stderrOffset })
        .catch((cause) => ({ error: cause instanceof Error ? cause.message : String(cause) }));
      if ("error" in page) {
        return fail(
          "read-error",
          `\nFailed to read workspace command output${page.error ? `: ${page.error}` : "."}`,
        );
      }
      idlePolls = applyCommandOutputPage(state, page, onStdoutLine) ? 0 : idlePolls + 1;
      if (TERMINAL_STATES.has(page.state)) {
        if (onStdoutLine && state.lineBuf.trim()) onStdoutLine(state.lineBuf.trim());
        return { stdout: state.stdout, stderr: state.stderr, exitCode: page.exitCode ?? null };
      }
      if (!eventDriven) {
        const delayMs = STREAM_BACKOFF_MS[Math.min(idlePolls, STREAM_BACKOFF_MS.length - 1)] ?? 500;
        await waiter.wait(Math.min(delayMs, deadline - Date.now()));
      }
    }
    return fail("timeout", "\nCommand timed out.");
  } finally {
    waiter.dispose();
  }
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

type StreamCallbacks = {
  onDelta?: ((text: string) => void) | undefined;
  onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
};

const createAccumulator = (modelId: string): AdapterAccumulator => ({
  steps: [],
  outputText: "",
  modelId,
  inputTokens: null,
  outputTokens: null,
});

function applyAdapterUsageAndMeta(acc: AdapterAccumulator, ev: Record<string, unknown>) {
  if (typeof ev["text"] === "string" && ev["text"].trim()) acc.outputText = ev["text"].trim();
  if (typeof ev["modelId"] === "string") acc.modelId = ev["modelId"];
  const usage = ev["usage"] as { inputTokens?: unknown; outputTokens?: unknown } | undefined;
  if (typeof usage?.inputTokens === "number") acc.inputTokens = usage.inputTokens;
  if (typeof usage?.outputTokens === "number") acc.outputTokens = usage.outputTokens;
  if (Array.isArray(ev["sources"])) acc.sourcesCount = ev["sources"].length;
  if (typeof ev["blocked"] === "boolean") acc.blocked = ev["blocked"];
}

function applySingleJsonPayload(
  acc: AdapterAccumulator,
  payload: Record<string, unknown>,
  callbacks: StreamCallbacks,
) {
  applyAdapterUsageAndMeta(acc, payload);
  if (acc.outputText) callbacks.onDelta?.(acc.outputText);
  for (const s of sanitizeWorkspaceSteps(payload["steps"])) {
    acc.steps.push(s);
    callbacks.onStep?.(s);
  }
}

const MAX_ADAPTER_OUTPUT_CHARS = 512 * 1024;
const MAX_ADAPTER_SSE_BUFFER_CHARS = 256 * 1024;
const MAX_ADAPTER_STEPS = 24;

function applyStreamEvent(
  acc: AdapterAccumulator,
  ev: Record<string, unknown>,
  callbacks: StreamCallbacks,
) {
  if (ev["type"] === "delta" && typeof ev["text"] === "string") {
    const remaining = MAX_ADAPTER_OUTPUT_CHARS - acc.outputText.length;
    if (remaining > 0) {
      const slice = ev["text"].length > remaining ? ev["text"].slice(0, remaining) : ev["text"];
      acc.outputText += slice;
      callbacks.onDelta?.(slice);
    }
  } else if (ev["type"] === "step") {
    if (acc.steps.length < MAX_ADAPTER_STEPS) {
      const st = sanitizeOneStep(ev["step"]);
      if (st) {
        acc.steps.push(st);
        callbacks.onStep?.(st);
      }
    }
  } else if (ev["type"] === "done") {
    applyAdapterUsageAndMeta(acc, ev);
  } else if (ev["type"] === "error" && typeof ev["message"] === "string") {
    acc.error = ev["message"];
  }
}

const VALID_ADAPTER_EVENT_TYPES = new Set(["delta", "step", "done", "error"]);

async function consumeAdapterSse(
  body: ReadableStream<Uint8Array>,
  acc: AdapterAccumulator,
  callbacks: StreamCallbacks,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const emitFrame = (frame: string) => {
    const data = frame
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .join("\n");
    if (!data) return;
    try {
      applyStreamEvent(acc, JSON.parse(data) as Record<string, unknown>, callbacks);
    } catch {
      /* ignore malformed SSE frame */
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      for (let idx = buf.indexOf("\n\n"); idx !== -1; idx = buf.indexOf("\n\n")) {
        emitFrame(buf.slice(0, idx));
        buf = buf.slice(idx + 2);
        if (acc.error) return;
      }
      if (buf.length > MAX_ADAPTER_SSE_BUFFER_CHARS) {
        acc.error = "Agent SSE event exceeded maximum line buffer size";
        return;
      }
    }
    buf += decoder.decode().replace(/\r\n/g, "\n");
    if (buf.trim() && !acc.error) emitFrame(buf);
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
  runtimeHub: Pick<RuntimeHub, "connected" | "requestBrowserApp" | "hasAppChannel"> &
    Partial<Pick<RuntimeHub, "onCommandState">>;
  environmentSecrets?: DevelopmentRuntimeSecrets | undefined;
}): WorkspaceAgentExecutor {
  const { database, workspaceCommands, runtimeHub, environmentSecrets } = dependencies;
  const onCommandState = runtimeHub.onCommandState
    ? runtimeHub.onCommandState.bind(runtimeHub)
    : undefined;

  async function runShellInWorkspace(input: {
    ws: { workspaceID: string; attemptID: string };
    userID: string;
    command: string;
    env: Record<string, string>;
    timeoutMs: number;
    onStdoutLine?: ((line: string) => void) | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<WorkspaceCommandOutcome> {
    const commandID = crypto.randomUUID();
    return waitForWorkspaceCommand({
      workspaceCommands,
      onCommandState,
      attemptID: input.ws.attemptID,
      userID: input.userID,
      commandID,
      timeoutMs: input.timeoutMs,
      onStdoutLine: input.onStdoutLine,
      signal: input.signal,
      start: async () => {
        await workspaceCommands.start(input.userID, {
          requestID: commandID,
          workspaceID: input.ws.workspaceID,
          command: input.command,
          env: input.env,
        });
      },
    });
  }

  async function findAwakeStaging(projectID: string): Promise<{ attemptID: string } | null> {
    const [row] = await database.db
      .select({ id: runtimeAttempt.id })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.projectId, projectID),
          eq(runtimeAttempt.isolatedKind, "staging"),
          eq(runtimeAttempt.state, "ready"),
          isNull(runtimeAttempt.deletedAt),
        ),
      )
      .orderBy(desc(runtimeAttempt.updatedAt))
      .limit(1);
    return row && runtimeHub.connected(row.id) ? { attemptID: row.id } : null;
  }

  async function parseHttpAdapterResponse(
    response: Response,
    app: string,
    protocol: "kabiro" | "openai",
    startedAt: number,
    callbacks: StreamCallbacks,
  ): Promise<WorkspaceAgentExecutionResult> {
    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      return {
        executed: false,
        reason: "adapter-error",
        error: `HTTP agent adapter returned ${response.status}: ${errBody.slice(0, 400)}`,
      };
    }
    const acc = createAccumulator(`http:${app}`);
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream") && response.body) {
      if (protocol === "openai") await consumeOpenAiSse(response.body, acc, callbacks);
      else await consumeAdapterSse(response.body, acc, callbacks);
      return toAdapterExecutionResult(acc, "http", startedAt);
    }
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (protocol === "openai") {
      if (!applyOpenAiJsonPayload(payload, acc, callbacks)) {
        return {
          executed: false,
          reason: "adapter-error",
          error:
            "OpenAI-compatible HTTP agent returned invalid JSON (expected choices[0].message.content).",
        };
      }
      return toAdapterExecutionResult(acc, "http", startedAt);
    }
    if (!payload || typeof payload["text"] !== "string") {
      return {
        executed: false,
        reason: "adapter-error",
        error: "HTTP agent adapter returned invalid JSON (expected { text }).",
      };
    }
    applySingleJsonPayload(acc, payload, callbacks);
    return toAdapterExecutionResult(acc, "http", startedAt);
  }

  async function runHttpAdapter(
    attemptID: string,
    projectID: string,
    runtime: Extract<AgentRuntimeAdapter, { kind: "http" }>,
    targetKind: "personal" | "staging",
    input: {
      agentSlug: string;
      modelId?: string | undefined;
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
    if (!runtimeHub.hasAppChannel(attemptID, channel))
      return {
        executed: false,
        reason: "workspace-unavailable",
        error: `App "${runtime.app}" is not running in the active runtime. Start it in the Workspace or Preview first.`,
      };
    // Development runtime auth headers apply strictly to Personal Workspaces —
    // never leak development secrets across the boundary into Staging (main)
    // and never read staging secrets inside Agents Studio.
    const authHeaders =
      targetKind === "personal"
        ? await buildDevelopmentRuntimeAuthHeaders(
            database,
            environmentSecrets,
            projectID,
            runtime.authHeaderEnv,
            runtime.authHeaderName,
          )
        : {};
    const protocol = runtime.protocol ?? "kabiro";
    const startedAt = Date.now();
    const signal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(RUN_TIMEOUT_MS)])
      : AbortSignal.timeout(RUN_TIMEOUT_MS);
    const requestBody =
      protocol === "openai"
        ? {
            model: input.modelId ?? input.agentSlug,
            stream: true,
            messages: [
              ...input.history.slice(-20).map((m) => ({ role: m.role, content: m.content })),
              { role: "user", content: input.message },
            ],
          }
        : {
            agentId: input.agentSlug,
            sessionId: input.sessionId ?? crypto.randomUUID(),
            message: input.message,
            history: input.history.slice(-20),
          };
    const req = new Request(`http://kabiro.internal${runtime.chatPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream, application/json",
        ...authHeaders,
      },
      body: JSON.stringify(requestBody),
      signal,
    });
    try {
      const response = await runtimeHub.requestBrowserApp(
        attemptID,
        channel,
        req,
        runtime.chatPath,
      );
      return parseHttpAdapterResponse(response, runtime.app, protocol, startedAt, input);
    } catch (cause) {
      return {
        executed: false,
        reason: "adapter-error",
        error: cause instanceof Error ? cause.message : "HTTP runtime adapter unreachable.",
      };
    }
  }

  async function runCommandAdapter(
    ws: { workspaceID: string; attemptID: string },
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
    const acc = createAccumulator("workspace-command");
    let sawEvent = false;
    let outcome: WorkspaceCommandOutcome;
    try {
      outcome = await runShellInWorkspace({
        ws,
        userID,
        command: `printf '%s' "$KABIRO_AGENT_REQUEST" | ${command.map(shellQuote).join(" ")}`,
        env: { KABIRO_AGENT_REQUEST: requestPayload },
        timeoutMs: RUN_TIMEOUT_MS,
        signal: input.signal,
        onStdoutLine: (line) => {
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
      });
    } catch {
      return { executed: false };
    }
    if (sawEvent) return toAdapterExecutionResult(acc, "command", startedAt);
    const trimmedOut = outcome.stdout.trim();
    if (trimmedOut.startsWith("{")) {
      try {
        const single = JSON.parse(trimmedOut) as Record<string, unknown>;
        if (typeof single["text"] === "string") {
          applySingleJsonPayload(acc, single, input);
          return toAdapterExecutionResult(acc, "command", startedAt);
        }
      } catch {
        /* invalid JSON */
      }
    }
    const errText = outcome.stderr.trim();
    return errText
      ? { executed: false, reason: "adapter-error", error: errText.slice(0, 1500) }
      : { executed: false };
  }

  return {
    async runTurn(input) {
      if (!input.runtime) return { executed: false };

      if (input.runtime.kind === "http") {
        // Route strictly when preferTarget is explicit ("staging" or "personal") so
        // comparePrompt never silently compares Staging against Staging.
        let target: { attemptID: string } | null = null;
        let targetKind: "personal" | "staging" = "personal";
        if (input.preferTarget === "staging") {
          target = await findAwakeStaging(input.projectID);
          targetKind = "staging";
        } else if (input.preferTarget === "personal") {
          target = await findAwakeWorkspace(database, runtimeHub, input.projectID, input.userID);
          targetKind = "personal";
        } else {
          const personal = await findAwakeWorkspace(
            database,
            runtimeHub,
            input.projectID,
            input.userID,
          );
          if (personal) {
            target = personal;
            targetKind = "personal";
          } else {
            target = await findAwakeStaging(input.projectID);
            targetKind = "staging";
          }
        }
        if (!target) {
          const message =
            input.preferTarget === "staging"
              ? "Main Preview (Staging) is not running. Start Preview to test the published agent."
              : input.preferTarget === "personal"
                ? "Your Personal Workspace is not running. Start your Workspace to test draft changes."
                : "No running Workspace or Main Preview is available. Start your Workspace or Preview to run this agent.";
          return { executed: false, reason: "workspace-unavailable", error: message };
        }
        return runHttpAdapter(target.attemptID, input.projectID, input.runtime, targetKind, input);
      }

      if (input.runtime.kind === "command") {
        const ws = await findAwakeWorkspace(database, runtimeHub, input.projectID, input.userID);
        if (!ws) {
          return {
            executed: false,
            reason: "workspace-unavailable",
            error: "Start your Personal Workspace to run this command-based agent.",
          };
        }
        return runCommandAdapter(ws, input.userID, input.runtime.command, input);
      }

      return { executed: false };
    },

    async runEvalCommand(input) {
      const ws = await findAwakeWorkspace(database, runtimeHub, input.projectID, input.userID);
      if (!ws) throw new Error("Start your Workspace first to run repository eval suites.");
      const { stdout, stderr, exitCode, failureReason } = await runShellInWorkspace({
        ws,
        userID: input.userID,
        command: input.command.map(shellQuote).join(" "),
        env: {},
        timeoutMs: EVAL_CMD_TIMEOUT_MS,
      });
      const failDetail = stderr.trim().slice(0, 400);
      if (failureReason)
        throw new Error(
          `Repository eval command did not complete (${failureReason}). ${failDetail}`.trim(),
        );
      if (exitCode !== 0)
        throw new Error(
          `Repository eval command exited with code ${exitCode ?? "unknown"}. ${failDetail}`.trim(),
        );
      const parsed = parseEvalCommandJson(stdout);
      if (parsed.length === 0)
        throw new Error(
          `Repository eval command produced no parseable JSON outcomes. ${failDetail}`.trim(),
        );
      return parsed;
    },
  };
}
