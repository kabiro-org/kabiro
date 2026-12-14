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
const VALID_STEP_KINDS = new Set(["model", "tool", "sub-agent", "workflow-step"]);

/** Inline Bun runner executed inside an already-awake Workspace (reads strictly from env vars). */
const WORKSPACE_AGENT_HARNESS = `
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
const marker = "${RESULT_MARKER}";
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const emit = (payload) => console.log(marker + JSON.stringify(payload));
const mastraRoot = process.env.KABIRO_AGENT_MASTRA_ROOT || "src/mastra";
const slug = (process.env.KABIRO_AGENT_SLUG || "").toLowerCase();
const message = process.env.KABIRO_AGENT_MESSAGE || "";
const history = JSON.parse(process.env.KABIRO_AGENT_HISTORY || "[]");
const scorerIds = JSON.parse(process.env.KABIRO_AGENT_SCORERS || "[]");
const startedAt = Date.now();
try {
  let mod = null, importError = null;
  for (const f of ["index.ts", "index.js", "index.mjs"]) {
    const p = resolve(process.cwd(), mastraRoot, f);
    if (!existsSync(p)) continue;
    try { mod = await import(p); importError = null; break; }
    catch (err) { importError = err instanceof Error ? err.message : String(err); }
  }
  if (!mod) {
    emit(importError ? { found: false, reason: "compile-error", error: String(importError).slice(0, 1500) } : { found: false, reason: "not-found" });
    process.exit(0);
  }
  const host = mod.mastra ?? mod.default;
  const target = norm(slug);
  let agent = null;
  if (host?.getAgent) {
    try { agent = host.getAgent(slug); } catch {}
    if (!agent && host.getAgents) {
      for (const [k, v] of Object.entries(host.getAgents() || {})) {
        if (norm(k) === target || norm(v?.id) === target || norm(v?.name) === target) { agent = v; break; }
      }
    }
  }
  if (!agent) {
    for (const [k, v] of Object.entries(mod)) {
      if (v && typeof v === "object" && typeof v.generate === "function" && (norm(k).includes(target) || norm(v.id) === target || norm(v.name) === target)) {
        agent = v; break;
      }
    }
  }
  if (!agent || typeof agent.generate !== "function") { emit({ found: false, reason: "not-found" }); process.exit(0); }
  const res = await agent.generate([...history.slice(-12), { role: "user", content: message }]);
  const text = String(res?.text ?? "").trim();
  const usage = res?.usage || {};
  const appResources = mod.appResources || mod.mcpAppResources || {};
  const agentToolsMap = typeof agent.listTools === "function" ? (await agent.listTools().catch(() => ({}))) : (agent.tools || {});
  let mastraRootReal = "";
  try { mastraRootReal = realpathSync(resolve(process.cwd(), mastraRoot)); } catch {}
  const readSafeHtml = (candidate) => {
    if (!mastraRootReal || typeof candidate !== "string" || !candidate.toLowerCase().endsWith(".html")) return undefined;
    try {
      const resolved = realpathSync(resolve(mastraRootReal, candidate));
      return resolved.startsWith(mastraRootReal + sep) ? readFileSync(resolved, "utf8").slice(0, 64_000) : undefined;
    } catch { return undefined; }
  };
  const resolveUiHtml = (uri) => {
    if (typeof uri !== "string" || !uri.startsWith("ui://")) return undefined;
    const entry = appResources[uri];
    if (typeof entry?.html === "string") return entry.html.slice(0, 64_000);
    if (typeof entry?.htmlPath === "string") { const s = readSafeHtml(entry.htmlPath); if (s) return s; }
    const uiSlug = uri.replace(/^ui:\\/\\//, "").split("/").pop()?.replace(/[^a-zA-Z0-9_-]/g, "");
    return uiSlug ? readSafeHtml("ui/" + uiSlug + ".html") : undefined;
  };
  const steps = (Array.isArray(res?.toolResults) ? res.toolResults.slice(0, 12) : []).map((tr) => {
    const toolName = String(tr?.toolName || tr?.name || "tool");
    const toolDef = Object.values(agentToolsMap || {}).find((t) => t && (t.id === toolName || t.name === toolName));
    const rawResult = tr?.result;
    const uiResourceUri = rawResult?._meta?.ui?.resourceUri || toolDef?.mcp?._meta?.ui?.resourceUri || undefined;
    const uiHtml = resolveUiHtml(uiResourceUri);
    const rawStructured = rawResult && typeof rawResult === "object" && !Array.isArray(rawResult)
      ? (rawResult.structuredContent && typeof rawResult.structuredContent === "object" ? rawResult.structuredContent : rawResult)
      : undefined;
    let structuredContent;
    if (rawStructured) {
      try {
        const s = JSON.stringify(rawStructured);
        if (s && s.length <= 32_768) structuredContent = JSON.parse(s);
      } catch {}
    }
    return {
      id: crypto.randomUUID(), kind: "tool", name: toolName, status: "ok", durationMs: 10,
      inputPreview: JSON.stringify(tr?.args ?? "").slice(0, 300),
      outputPreview: JSON.stringify(rawResult ?? "").slice(0, 400),
      ...(structuredContent ? { structuredContent } : {}),
      ...(uiResourceUri ? { uiResourceUri } : {}),
      ...(uiHtml ? { uiHtml } : {}),
    };
  });
  const scorerResults = [];
  if (Array.isArray(scorerIds) && scorerIds.length > 0 && typeof host?.getScorers === "function") {
    for (const [sk, sv] of Object.entries(host.getScorers() || {})) {
      const sid = String(sv?.id || sk);
      if (!scorerIds.some((w) => norm(w) === norm(sid) || norm(w) === norm(sk)) || typeof sv?.run !== "function") continue;
      try {
        const out = await sv.run({ input: message, output: text });
        if (typeof out?.score === "number") scorerResults.push({ id: sid, score: out.score, reason: typeof out?.reason === "string" ? out.reason : undefined });
      } catch {}
    }
  }
  emit({
    found: true, ok: true, outputText: text,
    modelId: String(res?.response?.modelId || agent?.model || "workspace-mastra"),
    durationMs: Math.max(1, Date.now() - startedAt),
    inputTokens: typeof usage.inputTokens === "number" ? usage.inputTokens : (typeof usage.promptTokens === "number" ? usage.promptTokens : null),
    outputTokens: typeof usage.outputTokens === "number" ? usage.outputTokens : (typeof usage.completionTokens === "number" ? usage.completionTokens : null),
    steps, scorerResults,
  });
} catch (err) {
  emit({ found: false, error: err instanceof Error ? err.message : String(err) });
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
    return errText
      ? { executed: false, reason: "compile-error", error: errText.slice(0, 1500) }
      : { executed: false };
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
    (r) => (r.kind !== "personal" || r.ownerUserId === userID) && runtimeHub.connected(r.attemptId),
  );
  return (
    connected.find((r) => r.ownerUserId === userID)?.workspaceId ??
    connected[0]?.workspaceId ??
    null
  );
}

async function pollWorkspaceCommand(
  workspaceCommands: ReturnType<typeof createWorkspaceCommands>,
  userID: string,
  commandID: string,
): Promise<WorkspaceAgentExecutionResult> {
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  let stdout = "";
  let stderr = "";
  let stdoutOffset = 0;
  let stderrOffset = 0;
  while (Date.now() < deadline) {
    const page = await workspaceCommands
      .read(userID, { commandID, stdout: stdoutOffset, stderr: stderrOffset })
      .catch(() => null);
    if (!page) break;
    stdout += page.stdout ?? "";
    stderr += page.stderr ?? "";
    if ("stdoutNext" in page && typeof page.stdoutNext === "number") stdoutOffset = page.stdoutNext;
    if ("stderrNext" in page && typeof page.stderrNext === "number") stderrOffset = page.stderrNext;
    if (TERMINAL_STATES.has(page.state)) return parseWorkspaceAgentStdout(stdout, stderr);
    await new Promise((r) => setTimeout(r, 180));
  }
  await workspaceCommands.cancel(userID, commandID, "shell").catch(() => undefined);
  return { executed: false };
}

export function createWorkspaceAgentExecutor(dependencies: {
  database: ReturnType<typeof createDatabase>;
  workspaceCommands: ReturnType<typeof createWorkspaceCommands>;
  runtimeHub: Pick<RuntimeHub, "connected">;
}): WorkspaceAgentExecutor {
  const { database, workspaceCommands, runtimeHub } = dependencies;
  return async (input) => {
    const workspaceID = await findAwakeWorkspaceID(
      database,
      runtimeHub,
      input.projectID,
      input.userID,
    );
    if (!workspaceID) return { executed: false };
    const commandID = crypto.randomUUID();
    try {
      await workspaceCommands.start(input.userID, {
        requestID: commandID,
        workspaceID,
        command: 'bun -e "$KABIRO_AGENT_HARNESS"',
        env: {
          KABIRO_AGENT_HARNESS: WORKSPACE_AGENT_HARNESS,
          KABIRO_AGENT_MASTRA_ROOT: input.mastraRoot,
          KABIRO_AGENT_SLUG: input.agentSlug,
          KABIRO_AGENT_MESSAGE: input.message,
          KABIRO_AGENT_HISTORY: JSON.stringify(input.history.slice(-12)),
          KABIRO_AGENT_SCORERS: JSON.stringify(input.scorerIds ?? []),
        },
      });
    } catch {
      return { executed: false };
    }
    return pollWorkspaceCommand(workspaceCommands, input.userID, commandID);
  };
}
