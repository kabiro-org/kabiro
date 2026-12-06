import { and, desc, eq, isNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { developmentWorkspace, runtimeAttempt } from "#db/schema";
import type { ProjectAgentChatMessage, ProjectAgentRunStep } from "#domain/project/agents";
import type { RuntimeHub } from "../runtime/transport-api";
import type { createWorkspaceCommands } from "../workspace/api";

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

export function parseWorkspaceAgentStdout(stdout: string): WorkspaceAgentExecutionResult {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    const idx = line.indexOf(RESULT_MARKER);
    if (idx < 0) continue;
    try {
      const parsed = JSON.parse(line.slice(idx + RESULT_MARKER.length)) as {
        found?: boolean;
        ok?: boolean;
        outputText?: string;
        modelId?: string;
        durationMs?: number;
        inputTokens?: number | null;
        outputTokens?: number | null;
        steps?: ProjectAgentRunStep[];
        scorerResults?: Array<{ id: string; score: number; reason?: string }>;
      };
      if (!parsed.found || !parsed.ok || typeof parsed.outputText !== "string") {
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
    } catch {
      return { executed: false };
    }
  }
  return { executed: false };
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
  const personal = connected.find((row) => row.ownerUserId === userID);
  return personal?.workspaceId ?? connected[0]?.workspaceId ?? null;
}

/**
 * Executes a project's live repo Mastra agent inside an ALREADY-AWAKE Workspace so
 * repo `createTool()`, `processors/`, `scorers/`, and `@mastra/voice-*` run for real.
 * Never wakes paused compute; gracefully falls back to `{ executed: false }`.
 */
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

    const deadline = Date.now() + RUN_TIMEOUT_MS;
    let stdout = "";
    let stdoutOffset = 0;
    let stderrOffset = 0;

    while (Date.now() < deadline) {
      const page = await workspaceCommands
        .read(input.userID, {
          commandID,
          stdout: stdoutOffset,
          stderr: stderrOffset,
        })
        .catch(() => null);
      if (!page) break;
      if (page.stdout) stdout += page.stdout;
      if ("stdoutNext" in page && typeof page.stdoutNext === "number") {
        stdoutOffset = page.stdoutNext;
      }
      if ("stderrNext" in page && typeof page.stderrNext === "number") {
        stderrOffset = page.stderrNext;
      }
      if (TERMINAL_STATES.has(page.state)) {
        return parseWorkspaceAgentStdout(stdout);
      }
      await new Promise((resolve) => setTimeout(resolve, 180));
    }

    await workspaceCommands.cancel(input.userID, commandID, "shell").catch(() => undefined);
    return { executed: false };
  };
}
