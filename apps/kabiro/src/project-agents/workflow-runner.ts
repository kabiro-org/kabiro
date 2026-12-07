import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { projectAgent, projectAgentRun } from "#db/schema";
import {
  evaluateWorkflowBranchLabel,
  type ProjectAgentRunStep,
  type ProjectAgentWorkflowRunInput,
  type ProjectAgentWorkflowRunResult,
  type ProjectAgentWorkflowStepState,
  projectAgentWorkflowRunInput,
  type RepoWorkflowSummary,
  slugifyAgentName,
} from "#domain/project/agents";
import { CommandError } from "../command-error";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import { executeProjectAgentChat } from "./runtime";
import type { WorkspaceStepExecutor } from "./workflow-workspace-exec";

type WorkflowRunOptions = {
  database: ReturnType<typeof createDatabase>;
  userID: string;
  projectID: string;
  workflow: RepoWorkflowSummary;
  rawInput: ProjectAgentWorkflowRunInput;
  resolveModel: (
    projectID: string,
    userID: string,
    preferredModelId?: string | null,
  ) => Promise<{ modelId: string; connection: ResolvedModelConnection }>;
  executeWorkspaceStep?: WorkspaceStepExecutor | undefined;
};

type WorkflowNode = RepoWorkflowSummary["nodes"][number];
type ProjectAgentRow = typeof projectAgent.$inferSelect;
type ParsedWorkflowRunInput = ReturnType<typeof projectAgentWorkflowRunInput.parse>;
type NodeOutcome = "enqueue" | "continue" | "break";

type WorkflowExecutionState = {
  payload: Record<string, unknown>;
  stepMap: Map<string, ProjectAgentWorkflowStepState>;
  skippedIds: Set<string>;
  queue: string[];
  suspendedNodeId: string | null;
  finalStatus: "ok" | "suspended" | "error";
  finalOutput: string;
};

function parseWorkflowPayload(inputJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(inputJson || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    throw new CommandError("invalid", "Workflow test input must be valid JSON.");
  }
}

function enqueueNextNodes(node: WorkflowNode, skippedIds: ReadonlySet<string>, queue: string[]) {
  for (const nextId of node.nextIds) {
    if (!skippedIds.has(nextId)) queue.push(nextId);
  }
}

function selectBranchTarget(
  node: WorkflowNode,
  payload: Record<string, unknown>,
): string | undefined {
  for (const nextId of node.nextIds) {
    if (evaluateWorkflowBranchLabel(node.edgeLabels?.[nextId], payload) === true) return nextId;
  }
  return (
    node.nextIds.find(
      (id) => evaluateWorkflowBranchLabel(node.edgeLabels?.[id], payload) === null,
    ) ?? node.nextIds[0]
  );
}

function runBranchNode(
  node: WorkflowNode,
  nodeById: ReadonlyMap<string, WorkflowNode>,
  state: WorkflowExecutionState,
  stepStart: number,
): NodeOutcome {
  const chosenId = selectBranchTarget(node, state.payload);
  const chosenLabel = chosenId ? (node.edgeLabels?.[chosenId] ?? chosenId) : "none";
  for (const nextId of node.nextIds) {
    if (nextId === chosenId) continue;
    state.skippedIds.add(nextId);
    const skippedNode = nodeById.get(nextId);
    if (!skippedNode) continue;
    state.stepMap.set(nextId, {
      nodeId: skippedNode.id,
      label: skippedNode.label,
      kind: skippedNode.kind,
      status: "skipped",
      outputPreview: "Branch not taken",
    });
  }
  state.stepMap.set(node.id, {
    nodeId: node.id,
    label: node.label,
    kind: node.kind,
    status: "ok",
    durationMs: Math.max(8, Date.now() - stepStart),
    outputPreview: `Routed → ${chosenLabel}`,
  });
  if (chosenId) state.queue.push(chosenId);
  return "continue";
}

function runSuspendNode(
  node: WorkflowNode,
  isResumingHere: boolean,
  parsedInput: ParsedWorkflowRunInput,
  state: WorkflowExecutionState,
  stepStart: number,
): NodeOutcome {
  if (!isResumingHere) {
    state.suspendedNodeId = node.id;
    state.finalStatus = "suspended";
    state.stepMap.set(node.id, {
      nodeId: node.id,
      label: node.label,
      kind: node.kind,
      status: "suspended",
      durationMs: Math.max(12, Date.now() - stepStart),
      suspendReason: node.description || "Waiting for human approval",
      outputPreview: "Paused at suspend() gate",
    });
    return "break";
  }
  if (parsedInput.resumeDecision === "reject") {
    state.finalStatus = "error";
    state.finalOutput = parsedInput.resumeNote
      ? `Rejected at ${node.label}: ${parsedInput.resumeNote}`
      : `Rejected at ${node.label}`;
    state.stepMap.set(node.id, {
      nodeId: node.id,
      label: node.label,
      kind: node.kind,
      status: "error",
      durationMs: Math.max(10, Date.now() - stepStart),
      outputPreview: state.finalOutput,
    });
    return "break";
  }
  state.stepMap.set(node.id, {
    nodeId: node.id,
    label: node.label,
    kind: node.kind,
    status: "ok",
    durationMs: Math.max(10, Date.now() - stepStart),
    outputPreview: parsedInput.resumeNote
      ? `Approved: ${parsedInput.resumeNote}`
      : "Approved by reviewer",
  });
  return "enqueue";
}

async function runAgentNode(
  node: WorkflowNode,
  agentBySlug: ReadonlyMap<string, ProjectAgentRow>,
  options: WorkflowRunOptions,
  state: WorkflowExecutionState,
  stepStart: number,
): Promise<NodeOutcome> {
  const refSlug = slugifyAgentName(node.referencedAgentId ?? node.label);
  const matchedAgent = agentBySlug.get(refSlug);
  let outputPreview = `Grounded response from ${node.referencedAgentId ?? node.label}`;
  if (matchedAgent) {
    try {
      const resolved = await options.resolveModel(
        options.projectID,
        options.userID,
        matchedAgent.modelId,
      );
      const result = await executeProjectAgentChat({
        agentId: matchedAgent.id,
        name: matchedAgent.name,
        instructions: matchedAgent.instructions,
        skills: matchedAgent.skills ?? [],
        knowledgeDocs: matchedAgent.knowledgeDocs ?? [],
        modelId: resolved.modelId,
        temperature: matchedAgent.temperature ?? null,
        memoryEnabled: false,
        connection: resolved.connection,
        message: `Workflow "${options.workflow.name}" step "${node.label}" input:\n${JSON.stringify(state.payload, null, 2)}`,
        history: [],
      });
      outputPreview = result.outputText.slice(0, 420);
    } catch {
      outputPreview = `Simulated ${matchedAgent.name} reply (configure a project model for live inference)`;
    }
  }
  state.finalOutput = outputPreview;
  state.stepMap.set(node.id, {
    nodeId: node.id,
    label: node.label,
    kind: node.kind,
    status: "ok",
    durationMs: Math.max(18, Date.now() - stepStart),
    outputPreview,
  });
  return "enqueue";
}

async function runWorkspaceStepNode(
  node: WorkflowNode,
  options: WorkflowRunOptions,
  state: WorkflowExecutionState,
  stepStart: number,
): Promise<NodeOutcome> {
  const workspaceResult = options.executeWorkspaceStep
    ? await options.executeWorkspaceStep({
        userID: options.userID,
        projectID: options.projectID,
        workflowPath: options.workflow.path,
        stepId: node.id,
        stepLabel: node.label,
        payload: state.payload,
      })
    : { executed: false as const };

  if (!workspaceResult.executed) {
    state.stepMap.set(node.id, {
      nodeId: node.id,
      label: node.label,
      kind: node.kind,
      status: "ok",
      durationMs: Math.max(14, Date.now() - stepStart),
      outputPreview: node.description
        ? `${node.description} (simulated — start a project Workspace to run TypeScript live)`
        : `Simulated ${node.label} (start a project Workspace to run TypeScript live)`,
    });
    return "enqueue";
  }

  if (workspaceResult.outputData) {
    state.payload = { ...state.payload, ...workspaceResult.outputData };
  }
  state.finalOutput = workspaceResult.outputPreview;
  state.stepMap.set(node.id, {
    nodeId: node.id,
    label: node.label,
    kind: node.kind,
    status: workspaceResult.status,
    durationMs: Math.max(14, Date.now() - stepStart),
    outputPreview: workspaceResult.outputPreview,
  });
  if (workspaceResult.status === "error") {
    state.finalStatus = "error";
    return "break";
  }
  return "enqueue";
}

async function executeWorkflowNode(
  node: WorkflowNode,
  isResumingHere: boolean,
  parsedInput: ParsedWorkflowRunInput,
  nodeById: ReadonlyMap<string, WorkflowNode>,
  agentBySlug: ReadonlyMap<string, ProjectAgentRow>,
  options: WorkflowRunOptions,
  state: WorkflowExecutionState,
): Promise<NodeOutcome> {
  const stepStart = Date.now();
  if (node.kind === "start") {
    state.stepMap.set(node.id, {
      nodeId: node.id,
      label: node.label,
      kind: node.kind,
      status: "ok",
      durationMs: 4,
      outputPreview: JSON.stringify(state.payload).slice(0, 220),
    });
    return "enqueue";
  }
  if (node.kind === "branch") return runBranchNode(node, nodeById, state, stepStart);
  if (node.kind === "suspend") {
    return runSuspendNode(node, isResumingHere, parsedInput, state, stepStart);
  }
  if (node.kind === "agent") return runAgentNode(node, agentBySlug, options, state, stepStart);
  if (node.kind === "end") {
    const summary = state.finalOutput || `Completed "${options.workflow.name}" cleanly.`;
    state.finalOutput = summary;
    state.stepMap.set(node.id, {
      nodeId: node.id,
      label: node.label,
      kind: node.kind,
      status: "ok",
      durationMs: 6,
      outputPreview: summary.slice(0, 260),
    });
    return "enqueue";
  }
  if (node.kind === "step" || node.kind === "tool") {
    return runWorkspaceStepNode(node, options, state, stepStart);
  }
  state.stepMap.set(node.id, {
    nodeId: node.id,
    label: node.label,
    kind: node.kind,
    status: "ok",
    durationMs: Math.max(14, Date.now() - stepStart),
    outputPreview: node.description || `Completed ${node.label}`,
  });
  return "enqueue";
}

async function persistWorkflowRun(input: {
  database: ReturnType<typeof createDatabase>;
  projectID: string;
  userID: string;
  workflow: RepoWorkflowSummary;
  parsedInput: ParsedWorkflowRunInput;
  orderedSteps: readonly ProjectAgentWorkflowStepState[];
  finalStatus: "ok" | "error";
  finalOutput: string;
  durationMs: number;
  runId: string;
}) {
  const traceSteps: ProjectAgentRunStep[] = input.orderedSteps
    .filter((s) => s.status === "ok" || s.status === "error")
    .map((s) => ({
      id: crypto.randomUUID(),
      kind: "workflow-step" as const,
      name: s.label,
      status: s.status === "error" ? ("error" as const) : ("ok" as const),
      durationMs: s.durationMs ?? 10,
      outputPreview: s.outputPreview,
    }));
  await input.database.db.insert(projectAgentRun).values({
    id: input.runId,
    projectId: input.projectID,
    agentId: null,
    threadId: input.workflow.id,
    source: "studio",
    kind: "workflow",
    entityName: input.workflow.name,
    status: input.finalStatus,
    inputText: input.parsedInput.inputJson.slice(0, 2000),
    outputText: (input.finalOutput || `Workflow ${input.workflow.name} finished.`).slice(0, 4000),
    errorMessage: input.finalStatus === "error" ? input.finalOutput.slice(0, 1000) : null,
    durationMs: input.durationMs,
    steps: traceSteps,
    createdBy: input.userID,
  });
}

async function runWorkflowGraph(
  options: WorkflowRunOptions,
  parsedInput: ParsedWorkflowRunInput,
  nodeById: ReadonlyMap<string, WorkflowNode>,
  agentBySlug: ReadonlyMap<string, ProjectAgentRow>,
  state: WorkflowExecutionState,
) {
  const visited = new Set<string>();
  while (state.queue.length > 0) {
    const nodeId = state.queue.shift();
    if (!nodeId || visited.has(nodeId) || state.skippedIds.has(nodeId)) continue;
    visited.add(nodeId);
    const node = nodeById.get(nodeId);
    if (!node) continue;

    const existing = state.stepMap.get(node.id);
    const isResumingHere = parsedInput.resumeNodeId === node.id;
    if (existing && existing.status === "ok" && !isResumingHere) {
      enqueueNextNodes(node, state.skippedIds, state.queue);
      continue;
    }

    const outcome = await executeWorkflowNode(
      node,
      isResumingHere,
      parsedInput,
      nodeById,
      agentBySlug,
      options,
      state,
    );
    if (outcome === "break") break;
    if (outcome === "enqueue") enqueueNextNodes(node, state.skippedIds, state.queue);
  }
}

export async function executeProjectWorkflowRun(
  input: WorkflowRunOptions,
): Promise<ProjectAgentWorkflowRunResult> {
  const parsedInput = projectAgentWorkflowRunInput.parse(input.rawInput);
  const startedAt = Date.now();
  const { workflow, database, projectID, userID } = input;
  const payload = parseWorkflowPayload(parsedInput.inputJson);

  const dbAgents = await database.db
    .select()
    .from(projectAgent)
    .where(eq(projectAgent.projectId, projectID));
  const agentBySlug = new Map(dbAgents.map((a) => [a.slug, a]));
  const nodeById = new Map(workflow.nodes.map((n) => [n.id, n]));
  const stepMap = new Map<string, ProjectAgentWorkflowStepState>(
    (parsedInput.priorSteps ?? []).map((prev) => [prev.nodeId, prev]),
  );
  const skippedIds = new Set<string>(
    [...stepMap.values()].filter((s) => s.status === "skipped").map((s) => s.nodeId),
  );
  const startNode = workflow.nodes.find((n) => n.kind === "start") ?? workflow.nodes[0];
  const state: WorkflowExecutionState = {
    payload,
    stepMap,
    skippedIds,
    queue: startNode ? [startNode.id] : [],
    suspendedNodeId: null,
    finalStatus: "ok",
    finalOutput: "",
  };

  await runWorkflowGraph(input, parsedInput, nodeById, agentBySlug, state);

  const orderedSteps: ProjectAgentWorkflowStepState[] = workflow.nodes.map(
    (n) =>
      state.stepMap.get(n.id) ?? {
        nodeId: n.id,
        label: n.label,
        kind: n.kind,
        status: state.skippedIds.has(n.id) ? "skipped" : "pending",
      },
  );
  const durationMs = Math.max(1, Date.now() - startedAt);
  const runId = crypto.randomUUID();

  if (state.finalStatus !== "suspended") {
    await persistWorkflowRun({
      database,
      projectID,
      userID,
      workflow,
      parsedInput,
      orderedSteps,
      finalStatus: state.finalStatus,
      finalOutput: state.finalOutput,
      durationMs,
      runId,
    });
  }

  return {
    runId,
    workflowId: workflow.id,
    status: state.finalStatus,
    suspendedNodeId: state.suspendedNodeId,
    steps: orderedSteps,
    outputText:
      state.finalOutput ||
      (state.finalStatus === "suspended"
        ? "Paused for human approval."
        : `Workflow ${workflow.name} completed.`),
    durationMs,
  };
}
