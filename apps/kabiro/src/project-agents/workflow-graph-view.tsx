import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import type {
  ProjectAgentWorkflowRunResult,
  ProjectAgentWorkflowStepState,
  RepoWorkflowNode,
  RepoWorkflowSummary,
} from "#domain/project/agents";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { runProjectAgentWorkflow } from "../server-functions/project-agents";
import { serverCall } from "../server-functions/result";
import { Button } from "../ui/button";
import {
  bindWorkflowCanvasEvents,
  WorkflowGraphEdges,
  WorkflowGraphNodes,
  WorkflowZoomDock,
} from "./workflow-graph-canvas";
import {
  type WorkflowInsertActionItem,
  type WorkflowInsertCategory,
  WorkflowInsertMenu,
} from "./workflow-insert-menu";
import {
  type GraphEdge,
  layoutWorkflowHorizontalDAG,
  type PositionedNode,
} from "./workflow-layout";
import { WorkflowGraphHeader, WorkflowInspectorAside } from "./workflow-node-inspector";

export { CodeSnippetBlock } from "./code-snippet-block";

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

  createEffect(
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
      title: `${item.label()}: after ${edge.from.node.label}`,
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
              <div class="flex min-h-full min-w-full items-center justify-center p-5 pb-20">
                <div
                  class="relative flex-none"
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
              runInputJson={runner.runInputJson()}
              onRunInputJsonChange={runner.setRunInputJson}
              replayHintVisible={runner.replayHintVisible()}
              onDismissReplayHint={() => runner.setReplayHintVisible(false)}
              runningWorkflow={runner.runningWorkflow()}
              runError={runner.runError()}
              runResult={runner.runResult()}
              runStepByNodeId={runner.runStepByNodeId()}
              resumeNote={runner.resumeNote()}
              onResumeNoteChange={runner.setResumeNote}
              onResetRun={() => {
                runner.setRunResult(null);
                runner.setRunError("");
              }}
              onRun={() => void runner.execute()}
              onResume={(nodeId, decision) => void runner.execute({ nodeId, decision })}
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
