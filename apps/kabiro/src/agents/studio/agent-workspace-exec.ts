import { and, desc, eq, ne, or } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { developmentWorkspace, runtimeAttempt } from "#db/schema";
import type { ProjectAgentChatMessage, ProjectAgentRunStep } from "#domain/project-agents";
import type { RuntimeHub } from "../../coding/runtime/api";
import type { createWorkspaceCommands } from "../../coding/workspace/api";

export type WorkspaceAgentExecutionResult =
  | {
      executed: true;
      outputText: string;
      modelId: string;
      durationMs: number;
      inputTokens: number | null;
      outputTokens: number | null;
      steps: ProjectAgentRunStep[];
      scorerResults?: Array<{ id: string; score: number; reason?: string | undefined }> | undefined;
    }
  | {
      executed: false;
      reason?: "compile-error" | "not-found" | undefined;
      error?: string | undefined;
    };

export type WorkspaceAgentExecutor = (input: {
  userID: string;
  projectID: string;
  mastraRoot: string;
  agentSlug: string;
  message: string;
  history: readonly ProjectAgentChatMessage[];
  scorerIds?: readonly string[] | undefined;
}) => Promise<WorkspaceAgentExecutionResult>;

const RESULT_MARKER = "__KABIRO_AGENT_RUN_RESULT__:";
const RUN_TIMEOUT_MS = 35_000;
const TERMINAL_STATES = new Set(["exited", "failed", "cancelled", "interrupted", "uncertain"]);

const MASTRA_AGENT_LOADER_SNIPPET = `
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
async function loadMastraAgent(mastraRoot, slug, isCandidate) {
  const candidates = ["index.ts", "index.js", "index.mjs"].map((f) =>
    resolve(process.cwd(), mastraRoot, f),
  );
  let mod = null;
  let importError = null;
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      mod = await import(path);
      importError = null;
      break;
    } catch (err) {
      importError = err instanceof Error ? err.message : String(err);
    }
  }
  if (!mod) return { mod: null, host: null, agent: null, importError };
  const host = mod.mastra ?? mod.default;
  let agent = null;
  const target = norm(slug);
  if (host && typeof host.getAgent === "function") {
    try {
      agent = host.getAgent(slug);
    } catch {
      /* Fallback to scanning host.getAgents() below when slug lookup throws */
    }
    if (!agent && typeof host.getAgents === "function") {
      for (const [k, v] of Object.entries(host.getAgents() || {})) {
        if (norm(k) === target || norm(v?.id) === target || norm(v?.name) === target) {
          agent = v;
          break;
        }
      }
    }
  }
  if (!agent) {
    for (const [k, v] of Object.entries(mod)) {
      if (v && typeof v === "object" && isCandidate(v)) {
        if (norm(k).includes(target) || norm(v.id) === target || norm(v.name) === target) {
          agent = v;
          break;
        }
      }
    }
  }
  return { mod, host, agent, importError: null };
}
`.trim();

/**
 * Inline Bun runner executed inside an already-awake project Workspace.
 * Reads target agent & messages strictly from env vars (zero shell interpolation).
 */
const WORKSPACE_AGENT_HARNESS = `
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
const marker = "${RESULT_MARKER}";
const mastraRoot = process.env.KABIRO_AGENT_MASTRA_ROOT || "src/mastra";
const slug = (process.env.KABIRO_AGENT_SLUG || "").toLowerCase();
const message = process.env.KABIRO_AGENT_MESSAGE || "";
const history = JSON.parse(process.env.KABIRO_AGENT_HISTORY || "[]");
const scorerIds = JSON.parse(process.env.KABIRO_AGENT_SCORERS || "[]");
${MASTRA_AGENT_LOADER_SNIPPET}
const startedAt = Date.now();
try {
  const { mod, host, agent, importError } = await loadMastraAgent(
    mastraRoot,
    slug,
    (v) => typeof v.generate === "function",
  );
  if (!mod) {
    console.log(marker + JSON.stringify(
      importError
        ? { found: false, reason: "compile-error", error: String(importError).slice(0, 1500) }
        : { found: false, reason: "not-found" },
    ));
    process.exit(0);
  }
  if (!agent || typeof agent.generate !== "function") {
    console.log(marker + JSON.stringify({ found: false, reason: "not-found" }));
    process.exit(0);
  }
  const messages = [...history.slice(-12), { role: "user", content: message }];
  const res = await agent.generate(messages);
  const text = String(res?.text ?? "").trim();
  const usage = res?.usage || {};
  const steps = [];
  const appResources = mod.appResources || mod.mcpAppResources || {};
  const agentToolsMap = typeof agent.listTools === "function" ? (await agent.listTools().catch(() => ({}))) : (agent.tools || {});
  const mastraRootReal = (() => {
    try { return realpathSync(resolve(process.cwd(), mastraRoot)); } catch { return ""; }
  })();
  const readSafeHtmlInsideRoot = (candidate) => {
    if (!mastraRootReal || typeof candidate !== "string" || !candidate.toLowerCase().endsWith(".html")) return undefined;
    try {
      const resolved = realpathSync(resolve(mastraRootReal, candidate));
      if (!resolved.startsWith(mastraRootReal + sep)) return undefined;
      return readFileSync(resolved, "utf8").slice(0, 64_000);
    } catch {
      return undefined;
    }
  };
  const resolveUiHtml = (uri) => {
    if (typeof uri !== "string" || !uri.startsWith("ui://")) return undefined;
    const entry = appResources[uri];
    if (entry && typeof entry.html === "string") return entry.html.slice(0, 64_000);
    if (entry && typeof entry.htmlPath === "string") {
      const safe = readSafeHtmlInsideRoot(entry.htmlPath);
      if (safe) return safe;
    }
    const slug = uri.replace(/^ui:\\/\\//, "").split("/").pop()?.replace(/[^a-zA-Z0-9_-]/g, "");
    if (!slug) return undefined;
    return readSafeHtmlInsideRoot("ui/" + slug + ".html");
  };
  if (Array.isArray(res?.toolResults)) {
    for (const tr of res.toolResults.slice(0, 12)) {
      const toolName = String(tr?.toolName || tr?.name || "tool");
      const toolDef = Object.values(agentToolsMap || {}).find((t) => t && (t.id === toolName || t.name === toolName));
      const rawResult = tr?.result;
      const uiResourceUri =
        rawResult?._meta?.ui?.resourceUri ||
        toolDef?.mcp?._meta?.ui?.resourceUri ||
        undefined;
      const uiHtml = resolveUiHtml(uiResourceUri);
      const rawStructured =
        rawResult && typeof rawResult === "object" && !Array.isArray(rawResult)
          ? (rawResult.structuredContent && typeof rawResult.structuredContent === "object"
              ? rawResult.structuredContent
              : rawResult)
          : undefined;
      let structuredContent;
      if (rawStructured) {
        try {
          const serialized = JSON.stringify(rawStructured);
          if (serialized && serialized.length <= 32_768) structuredContent = JSON.parse(serialized);
        } catch {
          /* Drop unserializable structured payload */
        }
      }
      steps.push({
        id: crypto.randomUUID(),
        kind: "tool",
        name: toolName,
        status: "ok",
        durationMs: 10,
        inputPreview: JSON.stringify(tr?.args ?? "").slice(0, 300),
        outputPreview: JSON.stringify(rawResult ?? "").slice(0, 400),
        ...(structuredContent ? { structuredContent } : {}),
        ...(uiResourceUri ? { uiResourceUri } : {}),
        ...(uiHtml ? { uiHtml } : {}),
      });
    }
  }
  const scorerResults = [];
  if (Array.isArray(scorerIds) && scorerIds.length > 0 && host && typeof host.getScorers === "function") {
    const scorers = host.getScorers() || {};
    for (const [sk, sv] of Object.entries(scorers)) {
      const sid = String(sv?.id || sk);
      if (!scorerIds.some((wanted) => norm(wanted) === norm(sid) || norm(wanted) === norm(sk))) continue;
      if (sv && typeof sv.run === "function") {
        try {
          const out = await sv.run({ input: message, output: text });
          if (typeof out?.score === "number") {
            scorerResults.push({ id: sid, score: out.score, reason: typeof out?.reason === "string" ? out.reason : undefined });
          }
        } catch {
          /* Individual scorer failure is non-fatal; continue evaluating remaining scorers */
        }
      }
    }
  }
  console.log(marker + JSON.stringify({
    found: true,
    ok: true,
    outputText: text,
    modelId: String(res?.response?.modelId || agent?.model || "workspace-mastra"),
    durationMs: Math.max(1, Date.now() - startedAt),
    inputTokens: typeof usage.inputTokens === "number" ? usage.inputTokens : (typeof usage.promptTokens === "number" ? usage.promptTokens : null),
    outputTokens: typeof usage.outputTokens === "number" ? usage.outputTokens : (typeof usage.completionTokens === "number" ? usage.completionTokens : null),
    steps,
    scorerResults,
  }));
} catch (err) {
  console.log(marker + JSON.stringify({
    found: false,
    error: err instanceof Error ? err.message : String(err),
  }));
}
`.trim();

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

type WorkspaceExecDeps = {
  database: ReturnType<typeof createDatabase>;
  workspaceCommands: ReturnType<typeof createWorkspaceCommands>;
  runtimeHub: Pick<RuntimeHub, "connected">;
};

async function pollWorkspaceCommandOutput(
  workspaceCommands: ReturnType<typeof createWorkspaceCommands>,
  userID: string,
  commandID: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string } | null> {
  const deadline = Date.now() + timeoutMs;
  let stdout = "";
  let stderr = "";
  let stdoutOffset = 0;
  let stderrOffset = 0;

  while (Date.now() < deadline) {
    const page = await workspaceCommands
      .read(userID, { commandID, stdout: stdoutOffset, stderr: stderrOffset })
      .catch(() => null);
    if (!page) return null;
    if (page.stdout) stdout += page.stdout;
    if (page.stderr) stderr += page.stderr;
    if ("stdoutNext" in page && typeof page.stdoutNext === "number") stdoutOffset = page.stdoutNext;
    if ("stderrNext" in page && typeof page.stderrNext === "number") stderrOffset = page.stderrNext;
    if (TERMINAL_STATES.has(page.state)) return { stdout, stderr };
    await new Promise((resolve) => setTimeout(resolve, 180));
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

const VALID_STEP_KINDS = new Set(["model", "tool", "sub-agent", "workflow-step"]);

function sanitizeWorkspaceStep(item: unknown): ProjectAgentRunStep | null {
  if (!item || typeof item !== "object") return null;
  const s = item as Record<string, unknown>;
  const kindStr = String(s["kind"]);
  const kind = VALID_STEP_KINDS.has(kindStr) ? (kindStr as ProjectAgentRunStep["kind"]) : "tool";
  const uiUri =
    typeof s["uiResourceUri"] === "string" && s["uiResourceUri"].startsWith("ui://")
      ? s["uiResourceUri"].slice(0, 512)
      : undefined;
  const uiHtml = typeof s["uiHtml"] === "string" ? s["uiHtml"].slice(0, 64_000) : undefined;
  const structuredContent = parseBoundedStructuredContent(s["structuredContent"]);
  return {
    id: typeof s["id"] === "string" && s["id"] ? s["id"].slice(0, 128) : crypto.randomUUID(),
    kind,
    name: String(s["name"] ?? "tool").slice(0, 160),
    status: s["status"] === "error" ? "error" : "ok",
    durationMs: Math.max(0, Math.min(3_600_000, Number(s["durationMs"]) || 0)),
    ...(typeof s["inputPreview"] === "string"
      ? { inputPreview: s["inputPreview"].slice(0, 1_000) }
      : {}),
    ...(typeof s["outputPreview"] === "string"
      ? { outputPreview: s["outputPreview"].slice(0, 2_000) }
      : {}),
    ...(structuredContent ? { structuredContent } : {}),
    ...(uiUri ? { uiResourceUri: uiUri } : {}),
    ...(uiHtml ? { uiHtml } : {}),
    ...(typeof s["error"] === "string" ? { error: s["error"].slice(0, 1_000) } : {}),
  };
}

function sanitizeWorkspaceSteps(rawSteps: unknown): ProjectAgentRunStep[] {
  if (!Array.isArray(rawSteps)) return [];
  const result: ProjectAgentRunStep[] = [];
  for (const item of rawSteps.slice(0, 24)) {
    const step = sanitizeWorkspaceStep(item);
    if (step) result.push(step);
  }
  return result;
}

export function parseWorkspaceAgentStdout(
  stdout: string,
  stderr = "",
): WorkspaceAgentExecutionResult {
  const parsed = extractMarkedJson<{
    found?: boolean;
    ok?: boolean;
    reason?: string;
    error?: string;
    outputText?: string;
    modelId?: string;
    durationMs?: number;
    inputTokens?: number | null;
    outputTokens?: number | null;
    steps?: ProjectAgentRunStep[];
    scorerResults?: Array<{ id: string; score: number; reason?: string }>;
  }>(stdout, RESULT_MARKER);
  if (!parsed) {
    const errText = stderr.trim();
    if (errText) {
      return {
        executed: false,
        reason: "compile-error",
        error: errText.slice(0, 1500),
      };
    }
    return { executed: false };
  }
  if (!parsed.found || !parsed.ok || typeof parsed.outputText !== "string") {
    const errText = typeof parsed.error === "string" ? parsed.error.trim() : "";
    if (parsed.reason === "compile-error" || (errText && parsed.reason !== "not-found")) {
      return {
        executed: false,
        reason: "compile-error",
        error: (errText || "Failed to load or compile workspace Mastra module.").slice(0, 1500),
      };
    }
    return { executed: false };
  }
  return {
    executed: true,
    outputText: parsed.outputText,
    modelId: parsed.modelId || "workspace-mastra",
    durationMs: Math.max(1, Number(parsed.durationMs) || 1),
    inputTokens: typeof parsed.inputTokens === "number" ? parsed.inputTokens : null,
    outputTokens: typeof parsed.outputTokens === "number" ? parsed.outputTokens : null,
    steps: sanitizeWorkspaceSteps(parsed.steps),
    ...(Array.isArray(parsed.scorerResults) && parsed.scorerResults.length > 0
      ? { scorerResults: parsed.scorerResults }
      : {}),
  };
}

export async function findAwakeWorkspaceID(
  database: ReturnType<typeof createDatabase>,
  runtimeHub: Pick<RuntimeHub, "connected"> | undefined,
  projectID: string,
  userID: string,
): Promise<string | null> {
  if (!runtimeHub) return null;
  const rows = await database.db
    .select({
      workspaceId: developmentWorkspace.id,
      kind: developmentWorkspace.kind,
      ownerUserId: developmentWorkspace.ownerUserId,
      attemptId: runtimeAttempt.id,
    })
    .from(developmentWorkspace)
    .innerJoin(
      runtimeAttempt,
      and(
        eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
        eq(runtimeAttempt.state, "ready"),
      ),
    )
    .where(
      and(
        eq(developmentWorkspace.projectId, projectID),
        or(ne(developmentWorkspace.kind, "personal"), eq(developmentWorkspace.ownerUserId, userID)),
      ),
    )
    .orderBy(desc(runtimeAttempt.generation))
    .limit(12);

  const connected = rows.filter(
    (row) =>
      (row.kind !== "personal" || row.ownerUserId === userID) &&
      runtimeHub.connected(row.attemptId),
  );
  return (
    connected.find((row) => row.ownerUserId === userID)?.workspaceId ??
    connected[0]?.workspaceId ??
    null
  );
}

async function runWorkspaceHarness(
  dependencies: WorkspaceExecDeps,
  input: {
    userID: string;
    projectID: string;
    command: string;
    env: Record<string, string>;
    timeoutMs: number;
  },
): Promise<
  | { status: "unavailable" }
  | { status: "timeout" }
  | { status: "done"; stdout: string; stderr: string }
> {
  const { database, workspaceCommands, runtimeHub } = dependencies;
  const workspaceID = await findAwakeWorkspaceID(
    database,
    runtimeHub,
    input.projectID,
    input.userID,
  );
  if (!workspaceID) return { status: "unavailable" };

  const commandID = crypto.randomUUID();
  try {
    await workspaceCommands.start(input.userID, {
      requestID: commandID,
      workspaceID,
      command: input.command,
      env: input.env,
    });
  } catch {
    return { status: "unavailable" };
  }

  const output = await pollWorkspaceCommandOutput(
    workspaceCommands,
    input.userID,
    commandID,
    input.timeoutMs,
  );
  if (output !== null) return { status: "done", stdout: output.stdout, stderr: output.stderr };

  await workspaceCommands.cancel(input.userID, commandID, "shell").catch(() => undefined);
  return { status: "timeout" };
}

/**
 * Executes a project's live repo Mastra agent inside an ALREADY-AWAKE Workspace so
 * repo `createTool()`, `processors/`, `scorers/`, and `@mastra/voice-*` run for real.
 * Never wakes paused compute; preserves TypeScript/import compile errors explicitly.
 */
export function createWorkspaceAgentExecutor(
  dependencies: WorkspaceExecDeps,
): WorkspaceAgentExecutor {
  return async (input) => {
    const res = await runWorkspaceHarness(dependencies, {
      userID: input.userID,
      projectID: input.projectID,
      command: 'bun -e "$KABIRO_AGENT_HARNESS"',
      env: {
        KABIRO_AGENT_HARNESS: WORKSPACE_AGENT_HARNESS,
        KABIRO_AGENT_MASTRA_ROOT: input.mastraRoot,
        KABIRO_AGENT_SLUG: input.agentSlug,
        KABIRO_AGENT_MESSAGE: input.message,
        KABIRO_AGENT_HISTORY: JSON.stringify(input.history.slice(-12)),
        KABIRO_AGENT_SCORERS: JSON.stringify(input.scorerIds ?? []),
      },
      timeoutMs: RUN_TIMEOUT_MS,
    });
    return res.status === "done"
      ? parseWorkspaceAgentStdout(res.stdout, res.stderr)
      : { executed: false };
  };
}
