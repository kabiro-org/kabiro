import { and, desc, eq, isNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { developmentWorkspace, runtimeAttempt } from "#db/schema";
import type { ProjectAgentChatMessage, ProjectAgentRunStep } from "#domain/project-agents";
import type { RuntimeHub } from "../../coding/runtime/api";
import type { createWorkspaceCommands } from "../../coding/workspace/api";

type WorkspaceAgentExecutionResult =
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
  | { executed: false };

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

/**
 * Inline Bun runner executed inside an already-awake project Workspace.
 * Reads target agent & messages strictly from env vars (zero shell interpolation).
 */
const WORKSPACE_AGENT_HARNESS = `
import { resolve } from "node:path";
const marker = "${RESULT_MARKER}";
const mastraRoot = process.env.KABIRO_AGENT_MASTRA_ROOT || "src/mastra";
const slug = (process.env.KABIRO_AGENT_SLUG || "").toLowerCase();
const message = process.env.KABIRO_AGENT_MESSAGE || "";
const history = JSON.parse(process.env.KABIRO_AGENT_HISTORY || "[]");
const scorerIds = JSON.parse(process.env.KABIRO_AGENT_SCORERS || "[]");
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const startedAt = Date.now();
try {
  const candidates = [
    resolve(process.cwd(), mastraRoot, "index.ts"),
    resolve(process.cwd(), mastraRoot, "index.js"),
    resolve(process.cwd(), mastraRoot, "index.mjs"),
  ];
  let mod = null;
  for (const path of candidates) {
    try {
      mod = await import(path);
      break;
    } catch {
      /* Try next candidate */
    }
  }
  if (!mod) {
    console.log(marker + JSON.stringify({ found: false }));
    process.exit(0);
  }
  const host = mod.mastra ?? mod.default;
  let agent = null;
  if (host && typeof host.getAgent === "function") {
    try {
      agent = host.getAgent(slug);
    } catch {
      /* Fallback to scanning host.getAgents() below when slug lookup throws */
    }
    if (!agent && typeof host.getAgents === "function") {
      const all = host.getAgents() || {};
      for (const [k, v] of Object.entries(all)) {
        if (norm(k) === norm(slug) || norm(v?.id) === norm(slug) || norm(v?.name) === norm(slug)) {
          agent = v;
          break;
        }
      }
    }
  }
  if (!agent) {
    for (const [k, v] of Object.entries(mod)) {
      if (v && typeof v === "object" && typeof v.generate === "function") {
        if (norm(k).includes(norm(slug)) || norm(v.id) === norm(slug) || norm(v.name) === norm(slug)) {
          agent = v;
          break;
        }
      }
    }
  }
  if (!agent || typeof agent.generate !== "function") {
    console.log(marker + JSON.stringify({ found: false }));
    process.exit(0);
  }
  const messages = [...history.slice(-12), { role: "user", content: message }];
  const res = await agent.generate(messages);
  const text = String(res?.text ?? "").trim();
  const usage = res?.usage || {};
  const steps = [];
  if (Array.isArray(res?.toolResults)) {
    for (const tr of res.toolResults.slice(0, 12)) {
      steps.push({
        id: crypto.randomUUID(),
        kind: "tool",
        name: String(tr?.toolName || tr?.name || "tool"),
        status: "ok",
        durationMs: 10,
        inputPreview: JSON.stringify(tr?.args ?? "").slice(0, 300),
        outputPreview: JSON.stringify(tr?.result ?? "").slice(0, 400),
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
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  let stdout = "";
  let stdoutOffset = 0;
  let stderrOffset = 0;

  while (Date.now() < deadline) {
    const page = await workspaceCommands
      .read(userID, { commandID, stdout: stdoutOffset, stderr: stderrOffset })
      .catch(() => null);
    if (!page) return null;
    if (page.stdout) stdout += page.stdout;
    if ("stdoutNext" in page && typeof page.stdoutNext === "number") stdoutOffset = page.stdoutNext;
    if ("stderrNext" in page && typeof page.stderrNext === "number") stderrOffset = page.stderrNext;
    if (TERMINAL_STATES.has(page.state)) return stdout;
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  return null;
}

function parseWorkspaceAgentStdout(stdout: string): WorkspaceAgentExecutionResult {
  const parsed = extractMarkedJson<{
    found?: boolean;
    ok?: boolean;
    outputText?: string;
    modelId?: string;
    durationMs?: number;
    inputTokens?: number | null;
    outputTokens?: number | null;
    steps?: ProjectAgentRunStep[];
    scorerResults?: Array<{ id: string; score: number; reason?: string }>;
  }>(stdout, RESULT_MARKER);
  if (!parsed?.found || !parsed.ok || typeof parsed.outputText !== "string") {
    return { executed: false };
  }
  return {
    executed: true,
    outputText: parsed.outputText,
    modelId: parsed.modelId || "workspace-mastra",
    durationMs: Math.max(1, Number(parsed.durationMs) || 1),
    inputTokens: typeof parsed.inputTokens === "number" ? parsed.inputTokens : null,
    outputTokens: typeof parsed.outputTokens === "number" ? parsed.outputTokens : null,
    steps: Array.isArray(parsed.steps) ? parsed.steps : [],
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
      ownerUserId: developmentWorkspace.ownerUserId,
      attemptId: runtimeAttempt.id,
    })
    .from(developmentWorkspace)
    .innerJoin(
      runtimeAttempt,
      and(
        eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
        eq(runtimeAttempt.state, "ready"),
        isNull(runtimeAttempt.stopIntendedAt),
      ),
    )
    .where(eq(developmentWorkspace.projectId, projectID))
    .orderBy(desc(runtimeAttempt.generation))
    .limit(12);

  const connected = rows.filter((row) => runtimeHub.connected(row.attemptId));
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
): Promise<{ status: "unavailable" } | { status: "timeout" } | { status: "done"; stdout: string }> {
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

  const stdout = await pollWorkspaceCommandOutput(
    workspaceCommands,
    input.userID,
    commandID,
    input.timeoutMs,
  );
  if (stdout !== null) return { status: "done", stdout };

  await workspaceCommands.cancel(input.userID, commandID, "shell").catch(() => undefined);
  return { status: "timeout" };
}

/**
 * Executes a project's live repo Mastra agent inside an ALREADY-AWAKE Workspace so
 * repo `createTool()`, `processors/`, `scorers/`, and `@mastra/voice-*` run for real.
 * Never wakes paused compute; gracefully falls back to `{ executed: false }`.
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
    return res.status === "done" ? parseWorkspaceAgentStdout(res.stdout) : { executed: false };
  };
}

export type WorkspaceStepExecutionResult =
  | {
      executed: true;
      status: "ok" | "error";
      outputPreview: string;
      outputData?: Record<string, unknown> | undefined;
    }
  | { executed: false };

export type WorkspaceStepExecutor = (input: {
  userID: string;
  projectID: string;
  workflowPath: string;
  stepId: string;
  stepLabel: string;
  payload: Record<string, unknown>;
}) => Promise<WorkspaceStepExecutionResult>;

const STEP_RESULT_MARKER = "__KABIRO_WF_STEP_RESULT__:";
const STEP_TIMEOUT_MS = 12_000;

/**
 * Inline Bun runner executed inside an already-awake project Workspace.
 * Reads step target and JSON payload from env vars (zero shell interpolation).
 */
const WORKSPACE_STEP_HARNESS = `
import { resolve } from "node:path";
const marker = "${STEP_RESULT_MARKER}";
const file = process.env.KABIRO_WF_FILE || "";
const stepId = (process.env.KABIRO_WF_STEP_ID || "").toLowerCase();
const stepLabel = (process.env.KABIRO_WF_STEP_LABEL || "").toLowerCase();
const inputData = JSON.parse(process.env.KABIRO_WF_INPUT || "{}");
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
try {
  const mod = await import(resolve(process.cwd(), file));
  const candidates = [];
  for (const [key, val] of Object.entries(mod)) {
    if (!val || typeof val !== "object") continue;
    if (typeof val.execute === "function") candidates.push({ key, step: val });
    if (val.steps && typeof val.steps === "object") {
      for (const [sk, sv] of Object.entries(val.steps)) {
        if (sv && typeof sv === "object" && typeof sv.execute === "function") {
          candidates.push({ key: sk, step: sv });
        }
      }
    }
  }
  const match = candidates.find(({ key, step }) => {
    const id = norm(step.id || key);
    return id === norm(stepId) || id === norm(stepLabel) || norm(key) === norm(stepId);
  });
  if (!match) {
    console.log(marker + JSON.stringify({ found: false }));
    process.exit(0);
  }
  const out = await match.step.execute({ inputData, resumeData: {}, runtimeContext: new Map() });
  console.log(marker + JSON.stringify({ found: true, ok: true, output: out }));
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.log(marker + JSON.stringify({ found: true, ok: false, error: message }));
}
`.trim();

export function parseWorkspaceStepStdout(stdout: string): WorkspaceStepExecutionResult {
  const parsed = extractMarkedJson<{
    found?: boolean;
    ok?: boolean;
    output?: unknown;
    error?: string;
  }>(stdout, STEP_RESULT_MARKER);
  if (!parsed?.found) return { executed: false };
  if (!parsed.ok) {
    return {
      executed: true,
      status: "error",
      outputPreview: String(parsed.error || "Step threw an error in Workspace.").slice(0, 320),
    };
  }
  const outputData =
    parsed.output && typeof parsed.output === "object" && !Array.isArray(parsed.output)
      ? (parsed.output as Record<string, unknown>)
      : undefined;
  const preview =
    typeof parsed.output === "string"
      ? parsed.output
      : parsed.output !== undefined
        ? JSON.stringify(parsed.output)
        : "Completed in Workspace";
  return {
    executed: true,
    status: "ok",
    outputPreview: `Workspace: ${preview}`.slice(0, 320),
    outputData,
  };
}

/**
 * Dispatches custom TypeScript workflow steps into an ALREADY-AWAKE project Workspace.
 * Never wakes paused compute or spins up a new Workspace (preserves Kabiro lifecycle invariants).
 */
export function createWorkspaceStepExecutor(dependencies: {
  database: ReturnType<typeof createDatabase>;
  workspaceCommands: ReturnType<typeof createWorkspaceCommands>;
  runtimeHub: Pick<RuntimeHub, "connected">;
}): WorkspaceStepExecutor {
  return async (input) => {
    if (!input.workflowPath || !/\.(ts|tsx|mts|js|mjs)$/i.test(input.workflowPath)) {
      return { executed: false };
    }
    const res = await runWorkspaceHarness(dependencies, {
      userID: input.userID,
      projectID: input.projectID,
      command: 'bun -e "$KABIRO_WF_HARNESS"',
      env: {
        KABIRO_WF_HARNESS: WORKSPACE_STEP_HARNESS,
        KABIRO_WF_FILE: input.workflowPath,
        KABIRO_WF_STEP_ID: input.stepId,
        KABIRO_WF_STEP_LABEL: input.stepLabel,
        KABIRO_WF_INPUT: JSON.stringify(input.payload),
      },
      timeoutMs: STEP_TIMEOUT_MS,
    });
    if (res.status === "unavailable") return { executed: false };
    if (res.status === "done") return parseWorkspaceStepStdout(res.stdout);
    return {
      executed: true,
      status: "error",
      outputPreview: `Workspace step timed out after ${Math.round(STEP_TIMEOUT_MS / 1000)}s.`,
    };
  };
}
