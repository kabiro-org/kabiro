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

type WorkspaceAgentExecutionResult =
  | {
      executed: true;
      runtimeKind: "http";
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

export type DevelopmentRuntimeSecrets = {
  readonly configured: boolean;
  read(
    key: string,
  ): Promise<
    | { bundle: { variables: ReadonlyArray<{ name: string; value: string; runtime: boolean }> } }
    | undefined
  >;
};

const RUN_TIMEOUT_MS = 300_000;
const MAX_CAPTURED_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_CAPTURED_STDERR_BYTES = 256 * 1024;
const MAX_OUTPUT_CHARS = 512 * 1024;
const MAX_SSE_BUFFER_CHARS = 256 * 1024;
const NON_STREAM_EVENT_FALLBACK_MS = 3_000;
const STREAM_BACKOFF_MS = [150, 300, 500] as const;
const TERMINAL_STATES = new Set(["exited", "failed", "cancelled", "interrupted"]);

const shellQuote = (arg: string) => `'${arg.replace(/'/g, `'\\''`)}'`;
const appendBoundedTail = (current: string, chunk: string, maxChars: number) => {
  const combined = current + chunk;
  return combined.length > maxChars ? combined.slice(combined.length - maxChars) : combined;
};

/** Reads a single runtime-enabled secret from the project's `development` environment only. */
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
  const secretKey = row?.environments?.development?.secretKey;
  if (!secretKey) return undefined;
  const stored = await environmentSecrets.read(secretKey).catch(() => undefined);
  return (
    stored?.bundle.variables.find((v) => v.name === envName && v.runtime === true)?.value?.trim() ||
    undefined
  );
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

export const resolveSystemAppChannel = (
  appId: string,
  systemContract: SystemContract | null | undefined,
) => (systemContract?.primaryApp === appId ? "app" : `app-${appId}`);

export const findAwakeWorkspace = (
  database: ReturnType<typeof createDatabase>,
  runtimeHub: Pick<RuntimeHub, "connected"> | undefined,
  projectID: string,
  userID: string,
) =>
  runtimeHub
    ? findConnectedPersonalWorkspace(database, runtimeHub, userID, projectID)
    : Promise.resolve(null);

type WorkspaceCommandOutcome = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  failureReason?: "aborted" | "read-error" | "timeout" | undefined;
};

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
  if (page.stdout) {
    state.stdout = appendBoundedTail(state.stdout, page.stdout, MAX_CAPTURED_STDOUT_BYTES);
    if (onStdoutLine) {
      let rest = state.lineBuf + page.stdout;
      for (let nl = rest.indexOf("\n"); nl !== -1; nl = rest.indexOf("\n")) {
        onStdoutLine(rest.slice(0, nl).trim());
        rest = rest.slice(nl + 1);
      }
      state.lineBuf = rest.slice(-64_000);
    }
  }
  if (page.stderr)
    state.stderr = appendBoundedTail(state.stderr, page.stderr, MAX_CAPTURED_STDERR_BYTES);
  if ("stdoutNext" in page && typeof page.stdoutNext === "number")
    state.stdoutOffset = page.stdoutNext;
  if ("stderrNext" in page && typeof page.stderrNext === "number")
    state.stderrOffset = page.stderrNext;
  return Boolean(page.stdout);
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
    await workspaceCommands.cancel(userID, commandID).catch(() => undefined);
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
      if (eventDriven && !waiter.isTerminal())
        await waiter.wait(Math.min(NON_STREAM_EVENT_FALLBACK_MS, deadline - Date.now()));
      if (signal?.aborted) return fail("aborted", "\nCommand aborted.");
      const page = await workspaceCommands
        .read(userID, { commandID, stdout: state.stdoutOffset, stderr: state.stderrOffset })
        .catch((cause) => ({ error: cause instanceof Error ? cause.message : String(cause) }));
      if ("error" in page)
        return fail(
          "read-error",
          `\nFailed to read workspace command output${page.error ? `: ${page.error}` : "."}`,
        );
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
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let parsed: unknown = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const candidate = lines.slice(i).join("\n");
    if (!candidate.startsWith("{") && !candidate.startsWith("[")) continue;
    try {
      parsed = JSON.parse(candidate);
      break;
    } catch {
      /* keep scanning upward */
    }
  }
  if (parsed === null) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      return [];
    }
  }
  const rec =
    parsed && typeof parsed === "object"
      ? (parsed as { outcomes?: unknown; results?: unknown })
      : null;
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(rec?.outcomes)
      ? rec.outcomes
      : Array.isArray(rec?.results)
        ? rec.results
        : [];
  return rawList.map(mapRawEvalOutcome).filter((x): x is WorkspaceEvalCaseOutcome => x !== null);
}

type AdapterAccumulator = {
  outputText: string;
  modelId: string;
  inputTokens: number | null;
  outputTokens: number | null;
  error?: string | undefined;
};

type StreamCallbacks = { onDelta?: ((text: string) => void) | undefined };

function appendBoundedOutput(
  acc: { outputText: string },
  text: string,
  callbacks: StreamCallbacks,
) {
  const remaining = MAX_OUTPUT_CHARS - acc.outputText.length;
  if (remaining <= 0 || text.length === 0) return;
  const slice = text.length > remaining ? text.slice(0, remaining) : text;
  acc.outputText += slice;
  callbacks.onDelta?.(slice);
}

async function consumeOpenAiSse(
  body: ReadableStream<Uint8Array>,
  acc: AdapterAccumulator,
  callbacks: StreamCallbacks,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const applyLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let chunk: {
      model?: unknown;
      error?: { message?: unknown };
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
      choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown } }>;
    };
    try {
      chunk = JSON.parse(data) as typeof chunk;
    } catch {
      return;
    }
    if (typeof chunk.error?.message === "string" && chunk.error.message.trim())
      throw new Error(chunk.error.message.trim());
    if (typeof chunk.model === "string" && chunk.model.trim()) acc.modelId = chunk.model.trim();
    const delta = chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content;
    if (typeof delta === "string" && delta.length > 0) appendBoundedOutput(acc, delta, callbacks);
    if (typeof chunk.usage?.prompt_tokens === "number") acc.inputTokens = chunk.usage.prompt_tokens;
    if (typeof chunk.usage?.completion_tokens === "number")
      acc.outputTokens = chunk.usage.completion_tokens;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (let idx = buf.indexOf("\n"); idx !== -1; idx = buf.indexOf("\n")) {
        applyLine(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
      if (buf.length > MAX_SSE_BUFFER_CHARS)
        throw new Error("OpenAI-compatible SSE line exceeded maximum buffer size");
    }
    buf += decoder.decode();
    if (buf.trim()) applyLine(buf);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function applyOpenAiJsonPayload(
  payload: Record<string, unknown> | null,
  acc: AdapterAccumulator,
  callbacks: StreamCallbacks,
): boolean {
  const choices = Array.isArray(payload?.["choices"])
    ? (payload["choices"] as Array<{ message?: { content?: unknown } }>)
    : [];
  const content = choices[0]?.message?.content;
  if (typeof content !== "string") return false;
  if (typeof payload?.["model"] === "string" && payload["model"].trim())
    acc.modelId = payload["model"].trim();
  acc.outputText = "";
  appendBoundedOutput(acc, content, callbacks);
  const usage = payload?.["usage"] as
    | { prompt_tokens?: unknown; completion_tokens?: unknown }
    | undefined;
  if (typeof usage?.prompt_tokens === "number") acc.inputTokens = usage.prompt_tokens;
  if (typeof usage?.completion_tokens === "number") acc.outputTokens = usage.completion_tokens;
  return true;
}

const toAdapterExecutionResult = (
  acc: AdapterAccumulator,
  startedAt: number,
): WorkspaceAgentExecutionResult =>
  acc.error
    ? { executed: false, reason: "adapter-error", error: acc.error }
    : {
        executed: true,
        runtimeKind: "http",
        outputText: acc.outputText.trim(),
        modelId: acc.modelId,
        durationMs: Math.max(1, Date.now() - startedAt),
        inputTokens: acc.inputTokens,
        outputTokens: acc.outputTokens,
        steps: [],
      };

export function createWorkspaceAgentExecutor(dependencies: {
  database: ReturnType<typeof createDatabase>;
  workspaceCommands: ReturnType<typeof createWorkspaceCommands>;
  runtimeHub: Pick<RuntimeHub, "connected" | "requestBrowserApp" | "hasAppChannel"> &
    Partial<Pick<RuntimeHub, "onCommandState">>;
  environmentSecrets?: DevelopmentRuntimeSecrets | undefined;
}): WorkspaceAgentExecutor {
  const { database, workspaceCommands, runtimeHub, environmentSecrets } = dependencies;
  const onCommandState = runtimeHub.onCommandState?.bind(runtimeHub);

  const runShellInWorkspace = (input: {
    ws: { workspaceID: string; attemptID: string };
    userID: string;
    command: string;
    env: Record<string, string>;
    timeoutMs: number;
    signal?: AbortSignal | undefined;
  }) => {
    const commandID = crypto.randomUUID();
    return waitForWorkspaceCommand({
      workspaceCommands,
      onCommandState,
      attemptID: input.ws.attemptID,
      userID: input.userID,
      commandID,
      timeoutMs: input.timeoutMs,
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
  };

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
    const acc: AdapterAccumulator = {
      outputText: "",
      modelId: `http:${app}`,
      inputTokens: null,
      outputTokens: null,
    };
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream") && response.body) {
      await consumeOpenAiSse(response.body, acc, callbacks);
      return toAdapterExecutionResult(acc, startedAt);
    }
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!applyOpenAiJsonPayload(payload, acc, callbacks))
      return {
        executed: false,
        reason: "adapter-error",
        error:
          "OpenAI-compatible HTTP agent returned invalid JSON (expected choices[0].message.content).",
      };
    return toAdapterExecutionResult(acc, startedAt);
  }

  async function runHttpAdapter(
    attemptID: string,
    projectID: string,
    runtime: AgentRuntimeAdapter,
    targetKind: "personal" | "staging",
    input: Parameters<WorkspaceAgentExecutor["runTurn"]>[0],
  ): Promise<WorkspaceAgentExecutionResult> {
    const channel = resolveSystemAppChannel(runtime.app, input.systemContract);
    if (!runtimeHub.hasAppChannel(attemptID, channel))
      return {
        executed: false,
        reason: "workspace-unavailable",
        error: `App "${runtime.app}" is not running in the active runtime. Start it in the Workspace or Preview first.`,
      };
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
    const startedAt = Date.now();
    const signal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(RUN_TIMEOUT_MS)])
      : AbortSignal.timeout(RUN_TIMEOUT_MS);
    try {
      const response = await runtimeHub.requestBrowserApp(
        attemptID,
        channel,
        new Request(`http://kabiro.internal${runtime.chatPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream, application/json",
            ...authHeaders,
          },
          body: JSON.stringify({
            model: input.modelId ?? input.agentSlug,
            stream: true,
            messages: [
              ...input.history.slice(-20).map((m) => ({ role: m.role, content: m.content })),
              { role: "user", content: input.message },
            ],
          }),
          signal,
        }),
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

  async function resolveHttpTarget(
    projectID: string,
    userID: string,
    preferTarget: "personal" | "staging" | undefined,
  ): Promise<{ attemptID: string; targetKind: "personal" | "staging" } | { error: string }> {
    const personal =
      preferTarget !== "staging"
        ? await findAwakeWorkspace(database, runtimeHub, projectID, userID)
        : null;
    if (personal) return { attemptID: personal.attemptID, targetKind: "personal" };
    const staging = preferTarget !== "personal" ? await findAwakeStaging(projectID) : null;
    if (staging) return { attemptID: staging.attemptID, targetKind: "staging" };
    return {
      error:
        preferTarget === "staging"
          ? "Main Preview (Staging) is not running. Start Preview to test the published agent."
          : preferTarget === "personal"
            ? "Your Personal Workspace is not running. Start your Workspace to test draft changes."
            : "No running Workspace or Main Preview is available. Start your Workspace or Preview to run this agent.",
    };
  }

  return {
    async runTurn(input) {
      if (!input.runtime) return { executed: false };
      const resolved = await resolveHttpTarget(input.projectID, input.userID, input.preferTarget);
      if ("error" in resolved)
        return { executed: false, reason: "workspace-unavailable", error: resolved.error };
      return runHttpAdapter(
        resolved.attemptID,
        input.projectID,
        input.runtime,
        resolved.targetKind,
        input,
      );
    },

    async runEvalCommand(input) {
      const ws = await findAwakeWorkspace(database, runtimeHub, input.projectID, input.userID);
      if (!ws) throw new Error("Start your Workspace first to run repository eval suites.");
      const { stdout, stderr, exitCode, failureReason } = await runShellInWorkspace({
        ws,
        userID: input.userID,
        command: input.command.map(shellQuote).join(" "),
        env: {},
        timeoutMs: RUN_TIMEOUT_MS,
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
