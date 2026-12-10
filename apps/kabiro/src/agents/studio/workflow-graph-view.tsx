import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type {
  ProjectAgentWorkflowRunResult,
  ProjectAgentWorkflowStepState,
  RepoWorkflowNode,
  RepoWorkflowSummary,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon, type IconName } from "../../app/ui/icon";
import { runProjectAgentWorkflow } from "../../platform/server-functions/project-agents";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import {
  type GraphEdge,
  layoutWorkflowHorizontalDAG,
  type PositionedNode,
} from "./agent-detail-helpers";
import { AgentOrb } from "./agent-orb";
import {
  bindWorkflowCanvasEvents,
  WorkflowGraphEdges,
  WorkflowGraphNodes,
  WorkflowZoomDock,
} from "./workflow-graph-canvas";
import { WorkflowGraphHeader, WorkflowInspectorAside } from "./workflow-node-inspector";

type WorkflowInsertCategory = "actions" | "logic" | "human";
type WorkflowInsertActionItem = {
  id: string;
  category: WorkflowInsertCategory;
  key: Parameters<typeof t>[0];
  icon: IconName | "orb";
  tile: string;
  instruction: string;
};

const WORKFLOW_INSERT_ACTIONS: readonly WorkflowInsertActionItem[] = (
  [
    [
      "trigger-agent",
      "actions",
      "desktop.agentsWorkflowAddTriggerAgent",
      "orb",
      "",
      "an agent step calling mastra.getAgent(...) to generate or classify a response",
    ],
    [
      "call-function",
      "actions",
      "desktop.agentsWorkflowAddCallFunction",
      "ide",
      "bg-code text-ink",
      "a typed createStep function that transforms or validates data",
    ],
    [
      "use-mcp",
      "actions",
      "desktop.agentsWorkflowAddUseMcp",
      "link",
      "bg-accent text-river-deep",
      "a tool step that calls a connected MCP server or external API",
    ],
    [
      "branch-condition",
      "logic",
      "desktop.agentsWorkflowAddBranch",
      "epic",
      "bg-[color-mix(in_srgb,var(--color-warning)_18%,transparent)] text-ink",
      "a .branch(...) conditional router with explicit predicates for each path",
    ],
    [
      "parallel-steps",
      "logic",
      "desktop.agentsWorkflowAddParallel",
      "epic",
      "bg-accent text-river-deep",
      "a .parallel([...]) fan-out running two independent steps concurrently",
    ],
    [
      "human-approval",
      "human",
      "desktop.agentsWorkflowAddApproval",
      "check",
      "bg-[color-mix(in_srgb,var(--color-warning)_20%,transparent)] text-ink",
      "a human-in-the-loop approval gate using suspend() and resumeSchema",
    ],
    [
      "escalate-team",
      "human",
      "desktop.agentsWorkflowAddEscalate",
      "agent",
      "bg-accent-strong text-river-deep",
      "an escalation handoff step that notifies a team or creates a follow-up ticket",
    ],
  ] as const
).map(([id, category, key, icon, tile, instruction]) => ({
  id,
  category,
  key,
  icon,
  tile,
  instruction,
}));

const INSERT_CATEGORIES: ReadonlyArray<{
  id: WorkflowInsertCategory;
  key: Parameters<typeof t>[0];
  icon: IconName;
}> = [
  { id: "logic", key: "desktop.agentsWorkflowAddCategoryLogic", icon: "epic" },
  { id: "actions", key: "desktop.agentsWorkflowAddCategoryActions", icon: "play" },
  { id: "human", key: "desktop.agentsWorkflowAddCategoryHuman", icon: "check" },
];

function WorkflowInsertMenu(props: {
  edge: GraphEdge;
  left: number;
  top: number;
  category: WorkflowInsertCategory;
  onCategoryChange: (next: WorkflowInsertCategory) => void;
  onPickAction: (item: WorkflowInsertActionItem) => void;
}) {
  return (
    <div
      data-insert-popover="true"
      role="dialog"
      aria-label="Add workflow step"
      class="absolute z-30 grid w-[372px] gap-1.5 rounded-2xl border border-line-strong bg-[rgb(var(--surface-rgb))] p-2 shadow-float"
      style={{ left: `${props.left}px`, top: `${props.top}px` }}
    >
      <div class="border-b border-line-subtle px-2 pt-0.5 pb-1.5 font-mono text-[10.5px] text-ink-muted">
        {t("desktop.agentsWorkflowInsertBetween", {
          from: props.edge.from.node.label,
          to: props.edge.to.node.label,
        })}
      </div>
      <div class="grid grid-cols-[132px_minmax(0,1fr)] gap-1.5">
        <div class="grid content-start gap-0.5 border-r border-line-subtle pr-1.5">
          <For each={INSERT_CATEGORIES}>
            {(cat) => (
              <button
                type="button"
                data-active={props.category === cat.id ? "true" : "false"}
                class="flex w-full cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2 py-1.5 text-left text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink data-[active=true]:bg-accent data-[active=true]:font-semibold data-[active=true]:text-river-deep [&_svg]:size-3.5"
                onClick={() => props.onCategoryChange(cat.id)}
              >
                <Icon name={cat.icon} />
                <span class="truncate">{t(cat.key)}</span>
              </button>
            )}
          </For>
        </div>
        <div class="grid content-start gap-0.5 pl-0.5">
          <For each={WORKFLOW_INSERT_ACTIONS.filter((a) => a.category === props.category)}>
            {(action) => (
              <button
                type="button"
                class="flex w-full cursor-pointer items-center gap-2.5 rounded-lg border-0 bg-transparent px-2 py-1.5 text-left text-xs font-medium text-ink transition-colors hover:bg-code"
                onClick={() => props.onPickAction(action)}
              >
                <Show
                  when={action.icon === "orb"}
                  fallback={
                    <span
                      class={`inline-grid size-5.5 flex-none place-items-center rounded-md [&_svg]:size-3 ${action.tile}`}
                    >
                      <Icon name={action.icon as IconName} />
                    </span>
                  }
                >
                  <AgentOrb seed="workflow-new-agent" size={20} />
                </Show>
                <span class="truncate">{t(action.key)}</span>
              </button>
            )}
          </For>
        </div>
      </div>
    </div>
  );
}

export interface WorkflowGraphViewProps {
  projectID?: string | undefined;
  workflows: readonly RepoWorkflowSummary[];
  selectedWorkflowId?: string | undefined;
  replayInput?: { id: string; inputJson: string } | undefined;
  onSelectWorkflow?: ((workflowId: string) => void) | undefined;
  onWorkflowRunCompleted?: (() => Promise<void>) | undefined;
  onBackToStudio?: (() => void) | undefined;
  onToggleSidebar?: (() => void) | undefined;
  onBuildWorkflow: () => void;
  onEditStepWithAI: (input: { title: string; prompt: string }) => void;
  onOpenReferencedAgent?: ((agentId: string) => void) | undefined;
  onOpenPreview?: (() => void) | undefined;
  onOpenIDE?: (() => void) | undefined;
}

function resolveArrowNavigationTarget(
  key: string,
  current: RepoWorkflowNode | undefined,
  positioned: readonly PositionedNode[],
  edges: readonly GraphEdge[],
): string | undefined {
  if (!current || positioned.length === 0) return undefined;
  const currentPos = positioned.find((p) => p.node.id === current.id);
  if (!currentPos) return undefined;
  if (key === "ArrowRight") return current.nextIds[0];
  if (key === "ArrowLeft") return edges.find((e) => e.to.node.id === current.id)?.from.node.id;
  const sameCol = positioned.filter((p) => p.layer === currentPos.layer).sort((a, b) => a.y - b.y);
  const idx = sameCol.findIndex((p) => p.node.id === current.id);
  return sameCol[key === "ArrowDown" ? idx + 1 : idx - 1]?.node.id;
}

export type WorkflowTestRunnerState = ReturnType<typeof useWorkflowTestRunner>;

function useWorkflowTestRunner(
  props: WorkflowGraphViewProps,
  activeWorkflow: () => RepoWorkflowSummary | undefined,
  onSelectNode: (id: string) => void,
  onOpenRunTab: () => void,
) {
  const [runInputJson, setRunInputJson] = createSignal(
    '{\n  "message": "I need a 780 EUR refund.",\n  "amountEur": 780\n}',
  );
  const [replayHintVisible, setReplayHintVisible] = createSignal(false);
  const [runResult, setRunResult] = createSignal<ProjectAgentWorkflowRunResult | null>(null);
  const [runError, setRunError] = createSignal("");
  const [runningWorkflow, setRunningWorkflow] = createSignal(false);
  const [resumeNote, setResumeNote] = createSignal("");

  createChangeEffect(
    () => props.replayInput?.id,
    (replayId) => {
      if (!replayId || !props.replayInput) return;
      onOpenRunTab();
      setRunResult(null);
      setRunError("");
      setRunInputJson(props.replayInput.inputJson);
      setReplayHintVisible(true);
    },
  );

  const runStepByNodeId = createMemo(() => {
    const map = new Map<string, ProjectAgentWorkflowStepState>();
    for (const step of runResult()?.steps ?? []) map.set(step.nodeId, step);
    return map;
  });

  async function execute(resume?: { nodeId: string; decision: "approve" | "reject" }) {
    const wf = activeWorkflow();
    const projectID = props.projectID;
    if (!wf || !projectID || runningWorkflow()) return;
    setRunningWorkflow(true);
    setRunError("");
    setReplayHintVisible(false);
    try {
      const result = await serverCall(
        runProjectAgentWorkflow({
          data: [
            projectID,
            {
              workflowId: wf.id,
              inputJson: runInputJson(),
              ...(resume
                ? {
                    resumeNodeId: resume.nodeId,
                    resumeDecision: resume.decision,
                    resumeNote: resumeNote().trim() || undefined,
                    priorSteps: runResult()?.steps,
                  }
                : {}),
            },
          ],
        }),
      );
      setRunResult(result);
      setResumeNote("");
      if (result.suspendedNodeId) {
        onSelectNode(result.suspendedNodeId);
      } else {
        const endNode = wf.nodes.find((n) => n.kind === "end");
        if (endNode) onSelectNode(endNode.id);
        await props.onWorkflowRunCompleted?.();
      }
    } catch (cause) {
      setRunError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setRunningWorkflow(false);
    }
  }

  return {
    runInputJson,
    setRunInputJson,
    replayHintVisible,
    setReplayHintVisible,
    runResult,
    setRunResult,
    runError,
    setRunError,
    runningWorkflow,
    resumeNote,
    setResumeNote,
    runStepByNodeId,
    execute,
    reset: () => {
      setRunResult(null);
      setRunError("");
      setReplayHintVisible(false);
    },
  };
}

function computeFitZoom(scroller: HTMLDivElement, width: number, height: number): number {
  const availW = Math.max(320, scroller.clientWidth - 40);
  const availH = Math.max(240, scroller.clientHeight - 88);
  const ratio = Math.min(availW / width, availH / height, 1);
  return Number(Math.max(0.42, Math.min(1, ratio)).toFixed(2));
}

function WorkflowEmptyState(props: { onBuildWorkflow: () => void }) {
  return (
    <div class="mx-auto flex max-w-lg flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
      <span class="inline-grid size-12 place-items-center rounded-2xl bg-accent/80 text-river-deep">
        <Icon name="epic" />
      </span>
      <div class="grid gap-1.5">
        <h2 class="m-0 font-sans text-base font-semibold text-ink">
          {t("desktop.agentsWorkflowsEmptyTitle")}
        </h2>
        <p class="m-0 text-sm leading-relaxed text-ink-muted">
          {t("desktop.agentsWorkflowsEmptyBody")}
        </p>
      </div>
      <Button type="button" class="primary-button" onClick={props.onBuildWorkflow}>
        <Icon name="plus" />
        <span>{t("desktop.agentsWorkflowsBuildNew")}</span>
      </Button>
    </div>
  );
}

export function WorkflowGraphView(props: WorkflowGraphViewProps) {
  const [localWorkflowId, setLocalWorkflowId] = createSignal<string | undefined>(undefined);
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | undefined>(undefined);
  const [zoom, setZoom] = createSignal(0.92);
  const [inspectorOpen, setInspectorOpen] = createSignal(true);
  const [inspectorTab, setInspectorTab] = createSignal<"code" | "run">("code");
  const [insertMenu, setInsertMenu] = createSignal<{
    edge: GraphEdge;
    x: number;
    y: number;
  } | null>(null);
  const [insertCategory, setInsertCategory] = createSignal<WorkflowInsertCategory>("actions");
  const [panning, setPanning] = createSignal(false);

  let canvasScroller: HTMLDivElement | undefined;

  const activeWorkflow = createMemo(
    () =>
      props.workflows.find((w) => w.id === (props.selectedWorkflowId ?? localWorkflowId())) ??
      props.workflows[0],
  );
  const graph = createMemo(() => layoutWorkflowHorizontalDAG(activeWorkflow()?.nodes ?? []));
  const activeNode = createMemo(() => {
    const wf = activeWorkflow();
    if (!wf) return undefined;
    return wf.nodes.find((n) => n.id === selectedNodeId()) ?? wf.nodes[1] ?? wf.nodes[0];
  });
  const nodeLabelById = createMemo(() => {
    const map = new Map<string, string>();
    for (const n of activeWorkflow()?.nodes ?? []) map.set(n.id, n.label);
    return map;
  });
  const workflowStats = createMemo(() => {
    const nodes = activeWorkflow()?.nodes ?? [];
    return { total: nodes.length, agentCount: nodes.filter((n) => n.kind === "agent").length };
  });

  const runner = useWorkflowTestRunner(
    props,
    activeWorkflow,
    (id) => setSelectedNodeId(id),
    () => {
      setInspectorOpen(true);
      setInspectorTab("run");
    },
  );

  function fitToView() {
    if (!canvasScroller) {
      setZoom(0.85);
      return;
    }
    setZoom(computeFitZoom(canvasScroller, graph().width, graph().height));
    canvasScroller.scrollTo({ left: 0, top: 0 });
  }

  createEffect(
    () => `${activeWorkflow()?.id ?? ""}:${inspectorOpen()}`,
    () => queueMicrotask(() => fitToView()),
  );

  createEffect(
    () => Boolean(insertMenu()),
    (open) => {
      if (!open) return;
      const onKey = (event: KeyboardEvent) => {
        if (event.key === "Escape") setInsertMenu(null);
      };
      window.addEventListener("keydown", onKey);
      onCleanup(() => window.removeEventListener("keydown", onKey));
    },
  );

  createEffect(
    () => activeWorkflow()?.id,
    () => {
      if (!canvasScroller) return;
      onCleanup(
        bindWorkflowCanvasEvents({
          scroller: canvasScroller,
          getPanning: panning,
          setPanning,
          clearInsertMenu: () => setInsertMenu(null),
          adjustZoom: (delta) =>
            setZoom((z) => Number(Math.max(0.42, Math.min(1.4, z + delta)).toFixed(2))),
          resolveArrowTarget: (key) =>
            resolveArrowNavigationTarget(key, activeNode(), graph().positioned, graph().edges),
          onSelectNode: setSelectedNodeId,
        }),
      );
    },
  );

  function triggerInsertAction(edge: GraphEdge, item: WorkflowInsertActionItem) {
    const wf = activeWorkflow();
    setInsertMenu(null);
    props.onEditStepWithAI({
      title: `${t(item.key)}: after ${edge.from.node.label}`,
      prompt: `Insert ${item.instruction} between "${edge.from.node.label}" and "${edge.to.node.label}" in ${wf?.path ?? "src/mastra/workflows/"} (workflow "${wf?.id ?? ""}"). Ask me for any missing business logic details before editing.`,
    });
  }

  return (
    <div class="flex h-full min-h-0 flex-col bg-transparent">
      <WorkflowGraphHeader
        workflows={props.workflows}
        activeWorkflow={activeWorkflow()}
        stats={workflowStats()}
        onChooseWorkflow={(id) => {
          setLocalWorkflowId(id);
          setSelectedNodeId(undefined);
          setInsertMenu(null);
          runner.reset();
          props.onSelectWorkflow?.(id);
        }}
        onToggleSidebar={props.onToggleSidebar}
        onBackToStudio={props.onBackToStudio}
        onBuildWorkflow={props.onBuildWorkflow}
      />

      <Show
        when={props.workflows.length > 0}
        fallback={<WorkflowEmptyState onBuildWorkflow={() => props.onBuildWorkflow()} />}
      >
        <div
          class={`grid min-h-0 flex-1 grid-cols-1 ${
            inspectorOpen() ? "lg:grid-cols-[minmax(0,1fr)_440px]" : "lg:grid-cols-1"
          }`}
        >
          <div
            class={`relative flex min-h-0 flex-col ${
              inspectorOpen() ? "border-b border-line-subtle lg:border-r lg:border-b-0" : ""
            }`}
          >
            <div
              ref={canvasScroller}
              class={`min-h-0 flex-1 overflow-auto bg-[radial-gradient(circle,color-mix(in_srgb,var(--color-ink)_9%,transparent)_1px,transparent_1px)] [background-size:22px_22px] ${
                panning() ? "cursor-grabbing select-none" : "cursor-grab"
              }`}
            >
              <div class="flex min-h-full min-w-full w-max p-6 pb-20">
                <div
                  class="relative m-auto flex-none"
                  style={{
                    width: `${Math.ceil(graph().width * zoom())}px`,
                    height: `${Math.ceil(graph().height * zoom())}px`,
                  }}
                >
                  <div
                    class="relative origin-top-left"
                    style={{
                      width: `${graph().width}px`,
                      height: `${graph().height}px`,
                      transform: `scale(${zoom()})`,
                    }}
                  >
                    <WorkflowGraphEdges
                      width={graph().width}
                      height={graph().height}
                      edges={graph().edges}
                      activeNodeId={activeNode()?.id}
                      openMenuEdgeId={insertMenu()?.edge.id}
                      onToggleInsertMenu={(edge, x, y) => {
                        if (insertMenu()?.edge.id === edge.id) {
                          setInsertMenu(null);
                          return;
                        }
                        setInsertCategory("actions");
                        setInsertMenu({ edge, x, y });
                      }}
                    />
                    <WorkflowGraphNodes
                      positioned={graph().positioned}
                      activeNodeId={activeNode()?.id}
                      runStepByNodeId={runner.runStepByNodeId()}
                      onSelectNode={(nodeId) => {
                        setInsertMenu(null);
                        setSelectedNodeId(nodeId);
                        setInspectorOpen(true);
                      }}
                    />
                    <Show when={insertMenu()}>
                      {(menu) => (
                        <WorkflowInsertMenu
                          edge={menu().edge}
                          left={Math.max(16, Math.min(menu().x - 16, graph().width - 388))}
                          top={menu().y + 24}
                          category={insertCategory()}
                          onCategoryChange={setInsertCategory}
                          onPickAction={(action) => triggerInsertAction(menu().edge, action)}
                        />
                      )}
                    </Show>
                  </div>
                </div>
              </div>
            </div>

            <WorkflowZoomDock
              zoom={zoom()}
              hasProject={Boolean(props.projectID)}
              inspectorOpen={inspectorOpen()}
              inspectorTab={inspectorTab()}
              onZoomOut={() => setZoom((z) => Math.max(0.5, Number((z - 0.1).toFixed(2))))}
              onZoomReset={() => setZoom(1)}
              onZoomIn={() => setZoom((z) => Math.min(1.4, Number((z + 0.1).toFixed(2))))}
              onFitView={fitToView}
              onToggleTab={(tab) => {
                if (inspectorOpen() && inspectorTab() === tab) setInspectorOpen(false);
                else {
                  setInspectorTab(tab);
                  setInspectorOpen(true);
                }
              }}
            />
          </div>

          <Show when={inspectorOpen()}>
            <WorkflowInspectorAside
              hasProject={Boolean(props.projectID)}
              inspectorTab={inspectorTab()}
              onInspectorTabChange={setInspectorTab}
              workflow={activeWorkflow()}
              activeNode={activeNode()}
              nodeLabelById={nodeLabelById()}
              runner={runner}
              onSelectNode={setSelectedNodeId}
              onEditStepWithAI={props.onEditStepWithAI}
              onOpenReferencedAgent={props.onOpenReferencedAgent}
              onOpenIDE={props.onOpenIDE}
            />
          </Show>
        </div>
      </Show>
    </div>
  );
}
