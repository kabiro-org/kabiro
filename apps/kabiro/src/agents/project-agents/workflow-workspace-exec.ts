import type { createDatabase } from "#db/client";
import type { RuntimeHub } from "../../coding/runtime/api";
import type { createWorkspaceCommands } from "../../coding/workspace/api";
import { extractMarkedJson, runWorkspaceHarness } from "./agent-workspace-exec";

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

const RESULT_MARKER = "__KABIRO_WF_STEP_RESULT__:";
const STEP_TIMEOUT_MS = 12_000;

/**
 * Inline Bun runner executed inside an already-awake project Workspace.
 * Reads step target and JSON payload from env vars (zero shell interpolation).
 */
const WORKSPACE_STEP_HARNESS = `
import { resolve } from "node:path";
const marker = "${RESULT_MARKER}";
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
  }>(stdout, RESULT_MARKER);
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
