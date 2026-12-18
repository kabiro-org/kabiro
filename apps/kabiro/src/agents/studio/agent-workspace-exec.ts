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
      outputText: string;
      modelId: string;
      durationMs: number;
      inputTokens: number | null;
      outputTokens: number | null;
      steps: ProjectAgentRunStep[];
    }
  | {
      executed: false;
      reason?: "adapter-error" | "workspace-unavailable" | undefined;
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
    preferTarget?: "personal" | "staging" | undefined;
    message: string;
    history: readonly ProjectAgentChatMessage[];
    signal?: AbortSignal | undefined;
    onDelta?: ((text: string) => void) | undefined;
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
const MAX_STDOUT_CHARS = 2 * 1024 * 1024;
const MAX_STDERR_CHARS = 256 * 1024;
const MAX_OUTPUT_CHARS = 512 * 1024;
const MAX_SSE_BUFFER_CHARS = 256 * 1024;
const TERMINAL_STATES = new Set(["exited", "failed", "cancelled", "interrupted"]);

const shellQuote = (arg: string) => `'${arg.replace(/'/g, `'\\''`)}'`;
const tail = (cur: string, chunk: string, max: number) => {
  const next = cur + chunk;
  return next.length > max ? next.slice(next.length - max) : next;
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
  const hasScheme = /^(?:Bearer|Basic|Token|ApiKey)\s+\S/i.test(secret);
  return {
    [headerName]:
      headerName.toLowerCase() === "authorization" && !hasScheme ? `Bearer ${secret}` : secret,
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

async function runWorkspaceCommand(input: {
  workspaceCommands: ReturnType<typeof createWorkspaceCommands>;
  onCommandState?: RuntimeHub["onCommandState"] | undefined;
  ws: { workspaceID: string; attemptID: string };
  userID: string;
  command: string;
  timeoutMs: number;
}): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
  failureReason?: "read-error" | "timeout";
}> {
  const { workspaceCommands, ws, userID, timeoutMs } = input;
  const commandID = crypto.randomUUID();
  let terminal = false;
  let wakeFn: (() => void) | undefined;
  const wake = () => {
    const fn = wakeFn;
    wakeFn = undefined;
    fn?.();
  };
  const unsubscribe = input.onCommandState?.((evAttemptID, raw) => {
    if (evAttemptID !== ws.attemptID || !raw.includes(commandID)) return;
    try {
      const ev = JSON.parse(raw) as { id?: unknown; state?: unknown };
      if (ev.id === commandID && typeof ev.state === "string" && TERMINAL_STATES.has(ev.state)) {
        terminal = true;
        wake();
      }
    } catch {
      /* ignore malformed event */
    }
  });
  const wait = (ms: number) =>
    ms <= 0 || terminal
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            if (wakeFn === done) wakeFn = undefined;
            resolve();
          };
          wakeFn = done;
          const timer = setTimeout(done, ms);
        });

  let [stdout, stderr, stdoutOffset, stderrOffset] = ["", "", 0, 0];
  const fail = async (failureReason: "read-error" | "timeout", suffix: string) => {
    await workspaceCommands.cancel(userID, commandID).catch(() => undefined);
    return {
      stdout,
      stderr: tail(stderr, suffix, MAX_STDERR_CHARS),
      exitCode: null,
      failureReason,
    };
  };

  try {
    await workspaceCommands.start(userID, {
      requestID: commandID,
      workspaceID: ws.workspaceID,
      command: input.command,
      env: {},
    });
    const deadline = Date.now() + timeoutMs;
    const eventDriven = Boolean(input.onCommandState);
    while (Date.now() < deadline) {
      if (eventDriven && !terminal) await wait(Math.min(3_000, deadline - Date.now()));
      const page = await workspaceCommands
        .read(userID, { commandID, stdout: stdoutOffset, stderr: stderrOffset })
        .catch((cause) => ({ error: cause instanceof Error ? cause.message : String(cause) }));
      if ("error" in page)
        return fail(
          "read-error",
          `\nFailed to read workspace command output${page.error ? `: ${page.error}` : "."}`,
        );
      if (page.stdout) stdout = tail(stdout, page.stdout, MAX_STDOUT_CHARS);
      if (page.stderr) stderr = tail(stderr, page.stderr, MAX_STDERR_CHARS);
      if ("stdoutNext" in page && typeof page.stdoutNext === "number")
        stdoutOffset = page.stdoutNext;
      if ("stderrNext" in page && typeof page.stderrNext === "number")
        stderrOffset = page.stderrNext;
      if (TERMINAL_STATES.has(page.state))
        return { stdout, stderr, exitCode: page.exitCode ?? null };
      if (!eventDriven) await wait(Math.min(250, deadline - Date.now()));
    }
    return fail("timeout", "\nCommand timed out.");
  } finally {
    unsubscribe?.();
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

type OpenAiResponseState = {
  outputText: string;
  modelId: string;
  inputTokens: number | null;
  outputTokens: number | null;
};

function applyOpenAiPayload(
  chunk: Record<string, unknown> | null,
  acc: OpenAiResponseState,
  onDelta: ((text: string) => void) | undefined,
  streaming: boolean,
): boolean {
  const errMsg = (chunk?.["error"] as { message?: unknown } | undefined)?.message;
  if (typeof errMsg === "string" && errMsg.trim()) throw new Error(errMsg.trim());
  if (typeof chunk?.["model"] === "string" && chunk["model"].trim())
    acc.modelId = chunk["model"].trim();
  const usage = chunk?.["usage"] as
    | { prompt_tokens?: unknown; completion_tokens?: unknown }
    | undefined;
  if (typeof usage?.prompt_tokens === "number") acc.inputTokens = usage.prompt_tokens;
  if (typeof usage?.completion_tokens === "number") acc.outputTokens = usage.completion_tokens;
  const first = Array.isArray(chunk?.["choices"])
    ? (chunk["choices"][0] as
        | { delta?: { content?: unknown }; message?: { content?: unknown } }
        | undefined)
    : undefined;
  const text = streaming
    ? (first?.delta?.content ?? first?.message?.content)
    : first?.message?.content;
  if (typeof text !== "string") return false;
  if (!streaming) acc.outputText = "";
  const remaining = MAX_OUTPUT_CHARS - acc.outputText.length;
  if (remaining > 0 && text.length > 0) {
    const slice = text.length > remaining ? text.slice(0, remaining) : text;
    acc.outputText += slice;
    onDelta?.(slice);
  }
  return true;
}

async function parseHttpAdapterResponse(
  response: Response,
  app: string,
  startedAt: number,
  onDelta: ((text: string) => void) | undefined,
): Promise<WorkspaceAgentExecutionResult> {
  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    return {
      executed: false,
      reason: "adapter-error",
      error: `HTTP agent adapter returned ${response.status}: ${errBody.slice(0, 400)}`,
    };
  }
  const acc: OpenAiResponseState = {
    outputText: "",
    modelId: `http:${app}`,
    inputTokens: null,
    outputTokens: null,
  };
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/event-stream") && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const applyLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") return;
      try {
        applyOpenAiPayload(JSON.parse(data) as Record<string, unknown>, acc, onDelta, true);
      } catch (cause) {
        if (!(cause instanceof SyntaxError)) throw cause;
      }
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
  } else {
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!applyOpenAiPayload(payload, acc, onDelta, false))
      return {
        executed: false,
        reason: "adapter-error",
        error:
          "OpenAI-compatible HTTP agent returned invalid JSON (expected choices[0].message.content).",
      };
  }
  return {
    executed: true,
    outputText: acc.outputText.trim(),
    modelId: acc.modelId,
    durationMs: Math.max(1, Date.now() - startedAt),
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    steps: [],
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
  const onCommandState = runtimeHub.onCommandState?.bind(runtimeHub);

  async function resolveHttpTarget(
    projectID: string,
    userID: string,
    preferTarget: "personal" | "staging" | undefined,
  ): Promise<{ attemptID: string; targetKind: "personal" | "staging" } | { error: string }> {
    if (preferTarget !== "staging") {
      const personal = await findAwakeWorkspace(database, runtimeHub, projectID, userID);
      if (personal) return { attemptID: personal.attemptID, targetKind: "personal" };
    }
    if (preferTarget !== "personal") {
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
      if (row && runtimeHub.connected(row.id)) return { attemptID: row.id, targetKind: "staging" };
    }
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
      const channel = resolveSystemAppChannel(input.runtime.app, input.systemContract);
      if (!runtimeHub.hasAppChannel(resolved.attemptID, channel))
        return {
          executed: false,
          reason: "workspace-unavailable",
          error: `App "${input.runtime.app}" is not running in the active runtime. Start it in the Workspace or Preview first.`,
        };
      const authHeaders =
        resolved.targetKind === "personal"
          ? await buildDevelopmentRuntimeAuthHeaders(
              database,
              environmentSecrets,
              input.projectID,
              input.runtime.authHeaderEnv,
              input.runtime.authHeaderName,
            )
          : {};
      const startedAt = Date.now();
      const signal = input.signal
        ? AbortSignal.any([input.signal, AbortSignal.timeout(RUN_TIMEOUT_MS)])
        : AbortSignal.timeout(RUN_TIMEOUT_MS);
      try {
        const response = await runtimeHub.requestBrowserApp(
          resolved.attemptID,
          channel,
          new Request(`http://kabiro.internal${input.runtime.chatPath}`, {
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
          input.runtime.chatPath,
        );
        return await parseHttpAdapterResponse(
          response,
          input.runtime.app,
          startedAt,
          input.onDelta,
        );
      } catch (cause) {
        return {
          executed: false,
          reason: "adapter-error",
          error: cause instanceof Error ? cause.message : "HTTP runtime adapter unreachable.",
        };
      }
    },

    async runEvalCommand(input) {
      const ws = await findAwakeWorkspace(database, runtimeHub, input.projectID, input.userID);
      if (!ws) throw new Error("Start your Workspace first to run repository eval suites.");
      const { stdout, stderr, exitCode, failureReason } = await runWorkspaceCommand({
        workspaceCommands,
        onCommandState,
        ws,
        userID: input.userID,
        command: input.command.map(shellQuote).join(" "),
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
