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

export async function executeProjectWorkflowRun(input: {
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
}): Promise<ProjectAgentWorkflowRunResult> {
  const parsedInput = projectAgentWorkflowRunInput.parse(input.rawInput);
  const startedAt = Date.now();
  const { workflow, database, projectID, userID } = input;

  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(parsedInput.inputJson || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    throw new CommandError("invalid", "Workflow test input must be valid JSON.");
  }

  const dbAgents = await database.db
    .select()
    .from(projectAgent)
    .where(eq(projectAgent.projectId, projectID));
  const agentBySlug = new Map(dbAgents.map((a) => [a.slug, a]));

  const nodeById = new Map(workflow.nodes.map((n) => [n.id, n]));
  const stepMap = new Map<string, ProjectAgentWorkflowStepState>();
  for (const prev of parsedInput.priorSteps ?? []) {
    stepMap.set(prev.nodeId, prev);
  }

  const skippedIds = new Set<string>(
    [...stepMap.values()].filter((s) => s.status === "skipped").map((s) => s.nodeId),
  );
  const startNode = workflow.nodes.find((n) => n.kind === "start") ?? workflow.nodes[0];
  const queue: string[] = startNode ? [startNode.id] : [];
  const visited = new Set<string>();
  let suspendedNodeId: string | null = null;
  let finalStatus: "ok" | "suspended" | "error" = "ok";
  let finalOutput = "";

  while (queue.length > 0) {
    const nodeId = queue.shift();
    if (!nodeId || visited.has(nodeId) || skippedIds.has(nodeId)) continue;
    visited.add(nodeId);
    const node = nodeById.get(nodeId);
    if (!node) continue;

    const existing = stepMap.get(node.id);
    const isResumingHere = parsedInput.resumeNodeId === node.id;

    if (existing && existing.status === "ok" && !isResumingHere) {
      for (const nextId of node.nextIds) {
        if (!skippedIds.has(nextId)) queue.push(nextId);
      }
      continue;
    }

    const stepStart = Date.now();
    if (node.kind === "start") {
      stepMap.set(node.id, {
        nodeId: node.id,
        label: node.label,
        kind: node.kind,
        status: "ok",
        durationMs: 4,
        outputPreview: JSON.stringify(payload).slice(0, 220),
      });
    } else if (node.kind === "branch") {
      let chosenId: string | undefined;
      for (const nextId of node.nextIds) {
        const label = node.edgeLabels?.[nextId];
        if (evaluateWorkflowBranchLabel(label, payload) === true) {
          chosenId = nextId;
          break;
        }
      }
      if (!chosenId) {
        chosenId =
          node.nextIds.find(
            (id) => evaluateWorkflowBranchLabel(node.edgeLabels?.[id], payload) === null,
          ) ?? node.nextIds[0];
      }
      const chosenLabel = chosenId ? (node.edgeLabels?.[chosenId] ?? chosenId) : "none";
      for (const nextId of node.nextIds) {
        if (nextId !== chosenId) {
          skippedIds.add(nextId);
          const skippedNode = nodeById.get(nextId);
          if (skippedNode) {
            stepMap.set(nextId, {
              nodeId: skippedNode.id,
              label: skippedNode.label,
              kind: skippedNode.kind,
              status: "skipped",
              outputPreview: "Branch not taken",
            });
          }
        }
      }
      stepMap.set(node.id, {
        nodeId: node.id,
        label: node.label,
        kind: node.kind,
        status: "ok",
        durationMs: Math.max(8, Date.now() - stepStart),
        outputPreview: `Routed → ${chosenLabel}`,
      });
      if (chosenId) queue.push(chosenId);
      continue;
    } else if (node.kind === "suspend") {
      if (!isResumingHere) {
        suspendedNodeId = node.id;
        finalStatus = "suspended";
        stepMap.set(node.id, {
          nodeId: node.id,
          label: node.label,
          kind: node.kind,
          status: "suspended",
          durationMs: Math.max(12, Date.now() - stepStart),
          suspendReason: node.description || "Waiting for human approval",
          outputPreview: "Paused at suspend() gate",
        });
        break;
      }
      if (parsedInput.resumeDecision === "reject") {
        finalStatus = "error";
        finalOutput = parsedInput.resumeNote
          ? `Rejected at ${node.label}: ${parsedInput.resumeNote}`
          : `Rejected at ${node.label}`;
        stepMap.set(node.id, {
          nodeId: node.id,
          label: node.label,
          kind: node.kind,
          status: "error",
          durationMs: Math.max(10, Date.now() - stepStart),
          outputPreview: finalOutput,
        });
        break;
      }
      stepMap.set(node.id, {
        nodeId: node.id,
        label: node.label,
        kind: node.kind,
        status: "ok",
        durationMs: Math.max(10, Date.now() - stepStart),
        outputPreview: parsedInput.resumeNote
          ? `Approved: ${parsedInput.resumeNote}`
          : "Approved by reviewer",
      });
    } else if (node.kind === "agent") {
      const refSlug = slugifyAgentName(node.referencedAgentId ?? node.label);
      const matchedAgent = agentBySlug.get(refSlug);
      let outputPreview = `Grounded response from ${node.referencedAgentId ?? node.label}`;
      if (matchedAgent) {
        try {
          const resolved = await input.resolveModel(projectID, userID, matchedAgent.modelId);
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
            message: `Workflow "${workflow.name}" step "${node.label}" input:\n${JSON.stringify(payload, null, 2)}`,
            history: [],
          });
          outputPreview = result.outputText.slice(0, 420);
        } catch {
          outputPreview = `Simulated ${matchedAgent.name} reply (configure a project model for live inference)`;
        }
      }
      finalOutput = outputPreview;
      stepMap.set(node.id, {
        nodeId: node.id,
        label: node.label,
        kind: node.kind,
        status: "ok",
        durationMs: Math.max(18, Date.now() - stepStart),
        outputPreview,
      });
    } else if (node.kind === "end") {
      const summary = finalOutput || `Completed "${workflow.name}" cleanly.`;
      finalOutput = summary;
      stepMap.set(node.id, {
        nodeId: node.id,
        label: node.label,
        kind: node.kind,
        status: "ok",
        durationMs: 6,
        outputPreview: summary.slice(0, 260),
      });
    } else if (node.kind === "step" || node.kind === "tool") {
      const workspaceResult = input.executeWorkspaceStep
        ? await input.executeWorkspaceStep({
            userID,
            projectID,
            workflowPath: workflow.path,
            stepId: node.id,
            stepLabel: node.label,
            payload,
          })
        : { executed: false as const };

      if (workspaceResult.executed) {
        if (workspaceResult.outputData) {
          payload = { ...payload, ...workspaceResult.outputData };
        }
        finalOutput = workspaceResult.outputPreview;
        stepMap.set(node.id, {
          nodeId: node.id,
          label: node.label,
          kind: node.kind,
          status: workspaceResult.status,
          durationMs: Math.max(14, Date.now() - stepStart),
          outputPreview: workspaceResult.outputPreview,
        });
        if (workspaceResult.status === "error") {
          finalStatus = "error";
          break;
        }
      } else {
        stepMap.set(node.id, {
          nodeId: node.id,
          label: node.label,
          kind: node.kind,
          status: "ok",
          durationMs: Math.max(14, Date.now() - stepStart),
          outputPreview: node.description
            ? `${node.description} (simulated — start a project Workspace to run TypeScript live)`
            : `Simulated ${node.label} (start a project Workspace to run TypeScript live)`,
        });
      }
    } else {
      stepMap.set(node.id, {
        nodeId: node.id,
        label: node.label,
        kind: node.kind,
        status: "ok",
        durationMs: Math.max(14, Date.now() - stepStart),
        outputPreview: node.description || `Completed ${node.label}`,
      });
    }

    for (const nextId of node.nextIds) {
      if (!skippedIds.has(nextId)) queue.push(nextId);
    }
  }

  const orderedSteps: ProjectAgentWorkflowStepState[] = workflow.nodes.map(
    (n) =>
      stepMap.get(n.id) ?? {
        nodeId: n.id,
        label: n.label,
        kind: n.kind,
        status: skippedIds.has(n.id) ? "skipped" : "pending",
      },
  );

  const durationMs = Math.max(1, Date.now() - startedAt);
  const runId = crypto.randomUUID();

  if (finalStatus !== "suspended") {
    const traceSteps: ProjectAgentRunStep[] = orderedSteps
      .filter((s) => s.status === "ok" || s.status === "error")
      .map((s) => ({
        id: crypto.randomUUID(),
        kind: "workflow-step" as const,
        name: s.label,
        status: s.status === "error" ? ("error" as const) : ("ok" as const),
        durationMs: s.durationMs ?? 10,
        outputPreview: s.outputPreview,
      }));
    await database.db.insert(projectAgentRun).values({
      id: runId,
      projectId: projectID,
      agentId: null,
      threadId: workflow.id,
      source: "studio",
      kind: "workflow",
      entityName: workflow.name,
      status: finalStatus === "error" ? "error" : "ok",
      inputText: parsedInput.inputJson.slice(0, 2000),
      outputText: (finalOutput || `Workflow ${workflow.name} finished.`).slice(0, 4000),
      errorMessage: finalStatus === "error" ? finalOutput.slice(0, 1000) : null,
      durationMs,
      steps: traceSteps,
      createdBy: userID,
    });
  }

  return {
    runId,
    workflowId: workflow.id,
    status: finalStatus,
    suspendedNodeId,
    steps: orderedSteps,
    outputText:
      finalOutput ||
      (finalStatus === "suspended"
        ? "Paused for human approval."
        : `Workflow ${workflow.name} completed.`),
    durationMs,
  };
}
