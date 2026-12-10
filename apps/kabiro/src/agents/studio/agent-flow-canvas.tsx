import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { ProjectAgentWorkflowStepState, RepoWorkflowNode } from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Icon, type IconName } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import {
  type GraphEdge,
  layoutWorkflowHorizontalDAG,
  type PositionedNode,
  type UnifiedAgentFlow,
} from "./agent-detail-helpers";
import { AgentOrb } from "./agent-orb";
import {
  bindWorkflowCanvasEvents,
  WorkflowGraphEdges,
  WorkflowGraphNodes,
} from "./workflow-graph-canvas";

type InsertActionItem = {
  id: string;
  kind: RepoWorkflowNode["kind"];
  key: Parameters<typeof t>[0];
  icon: IconName | "orb";
  tile: string;
  placeholder: string;
  instruction: string;
};

type PendingFlowStep = {
  id: string;
  afterNodeId: string;
  beforeNodeId: string;
  kind: RepoWorkflowNode["kind"];
  label: string;
  description: string;
};

const INSERT_ACTIONS: readonly InsertActionItem[] = [
  {
    id: "branch-condition",
    kind: "branch",
    key: "desktop.agentsWorkflowAddBranch",
    icon: "epic",
    tile: "bg-[color-mix(in_srgb,var(--color-warning)_18%,transparent)] text-ink",
    placeholder: "e.g. Route VIP members directly to live support",
    instruction: "a .branch(...) conditional router with explicit predicates for each path",
  },
  {
    id: "call-function",
    kind: "tool",
    key: "desktop.agentsWorkflowAddCallFunction",
    icon: "ide",
    tile: "bg-code text-ink",
    placeholder: "e.g. Validate German postal code and normalize fuel type",
    instruction: "a typed createStep function that transforms or validates data",
  },
  {
    id: "use-mcp",
    kind: "tool",
    key: "desktop.agentsWorkflowAddUseMcp",
    icon: "link",
    tile: "bg-accent text-river-deep",
    placeholder: "e.g. Fetch customer contract status from CRM MCP",
    instruction: "a tool step that calls a connected MCP server or external API",
  },
  {
    id: "trigger-agent",
    kind: "agent",
    key: "desktop.agentsWorkflowAddTriggerAgent",
    icon: "orb",
    tile: "",
    placeholder: "e.g. Summarize tool results in friendly German",
    instruction: "an agent step calling mastra.getAgent(...) to generate or classify a response",
  },
  {
    id: "human-approval",
    kind: "suspend",
    key: "desktop.agentsWorkflowAddApproval",
    icon: "check",
    tile: "bg-[color-mix(in_srgb,var(--color-warning)_20%,transparent)] text-ink",
    placeholder: "e.g. Require advisor sign-off before sending quote",
    instruction: "a human-in-the-loop approval gate using suspend() and resumeSchema",
  },
];

function injectPendingSteps(
  baseNodes: readonly RepoWorkflowNode[],
  pending: readonly PendingFlowStep[],
): RepoWorkflowNode[] {
  if (pending.length === 0) return [...baseNodes];
  const nodes: RepoWorkflowNode[] = baseNodes.map((n) => ({
    ...n,
    nextIds: [...n.nextIds],
    ...(n.edgeLabels ? { edgeLabels: { ...n.edgeLabels } } : {}),
  }));
  for (const step of pending) {
    const from = nodes.find((n) => n.id === step.afterNodeId);
    if (!from) continue;
    const edgeIdx = from.nextIds.indexOf(step.beforeNodeId);
    const preservedLabel = from.edgeLabels?.[step.beforeNodeId];
    if (edgeIdx >= 0) from.nextIds[edgeIdx] = step.id;
    else from.nextIds.push(step.id);
    if (preservedLabel && from.edgeLabels) {
      delete from.edgeLabels[step.beforeNodeId];
      from.edgeLabels[step.id] = preservedLabel;
    }
    nodes.push({
      id: step.id,
      label: step.label,
      kind: step.kind,
      description: step.description,
      nextIds: [step.beforeNodeId],
    });
  }
  return nodes;
}

function computeFitZoom(scroller: HTMLDivElement, width: number, height: number): number {
  const availW = Math.max(240, scroller.clientWidth - 48);
  const availH = Math.max(220, scroller.clientHeight - 84);
  const ratio = Math.min(availW / width, availH / height, 1);
  return Number(Math.max(0.28, Math.min(1, ratio)).toFixed(2));
}

function resolveArrowNavigation(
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

const DOCK_ZOOM_BTN =
  "inline-grid size-6.5 cursor-pointer place-items-center rounded-pill border-0 bg-transparent font-mono text-xs text-ink-muted hover:bg-code hover:text-ink";

export interface AgentFlowCanvasProps {
  flow: UnifiedAgentFlow;
  agentSlug: string;
  selectedNodeId: string | undefined;
  runStepByNodeId: ReadonlyMap<string, ProjectAgentWorkflowStepState>;
  onSelectNode: (node: RepoWorkflowNode) => void;
  onInsertStepWithAI: (input: { title: string; prompt: string }) => void;
  onBuildStepInBackground?: ((input: { title: string; prompt: string }) => void) | undefined;
  onRequestCapability?: ((input: { title: string; description: string }) => void) | undefined;
  onViewOrchestrator?: (() => void) | undefined;
  onOpenWorkflowRun?: (() => void) | undefined;
}

export function AgentFlowCanvas(props: AgentFlowCanvasProps) {
  const [zoom, setZoom] = createSignal(0.88);
  const [panning, setPanning] = createSignal(false);
  const [insertMenu, setInsertMenu] = createSignal<{
    edge: GraphEdge;
    x: number;
    y: number;
    selectedAction?: InsertActionItem | undefined;
  } | null>(null);
  const [stepName, setStepName] = createSignal("");
  const [stepGoal, setStepGoal] = createSignal("");
  const [pendingSteps, setPendingSteps] = createSignal<PendingFlowStep[]>([]);

  let canvasScroller: HTMLDivElement | undefined;
  let stepNameInputRef: HTMLInputElement | undefined;

  const flowNodes = createMemo(() => injectPendingSteps(props.flow.nodes, pendingSteps()));
  const graph = createMemo(() => layoutWorkflowHorizontalDAG(flowNodes()));
  const activeNode = createMemo(() => {
    const id = props.selectedNodeId;
    return (
      flowNodes().find((n) => n.id === id) ??
      flowNodes().find((n) => n.kind === "agent") ??
      flowNodes()[0]
    );
  });

  // Clear optimistic pulsing nodes automatically once the repo workflow updates via SSE.
  let lastWorkflowSignature = "";
  createEffect(
    () =>
      `${props.agentSlug}:${props.flow.workflow?.id ?? ""}:${props.flow.workflow?.sourceCode.length ?? 0}:${props.flow.nodes.length}`,
    (sig) => {
      if (lastWorkflowSignature && lastWorkflowSignature !== sig) {
        setPendingSteps([]);
      }
      lastWorkflowSignature = sig;
    },
  );

  function fitToView() {
    if (!canvasScroller) {
      setZoom(0.84);
      return;
    }
    if (canvasScroller.clientWidth === 0 || canvasScroller.clientHeight === 0) return;
    setZoom(computeFitZoom(canvasScroller, graph().width, graph().height));
    canvasScroller.scrollTo({ left: 0, top: 0 });
  }

  createEffect(
    () => `${props.agentSlug}:${flowNodes().length}:${props.flow.workflow?.id ?? ""}`,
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

  createChangeEffect(
    () => props.agentSlug,
    () => {
      if (!canvasScroller) return;
      const scroller = canvasScroller;
      let hadSize = scroller.clientWidth > 0 && scroller.clientHeight > 0;
      const observer =
        typeof ResizeObserver === "undefined"
          ? undefined
          : new ResizeObserver(() => {
              const hasSize = scroller.clientWidth > 0 && scroller.clientHeight > 0;
              if (hasSize && !hadSize) {
                hadSize = true;
                fitToView();
              } else if (!hasSize) {
                hadSize = false;
              }
            });
      observer?.observe(scroller);
      const unbind = bindWorkflowCanvasEvents({
        scroller,
        getPanning: panning,
        setPanning,
        clearInsertMenu: () => setInsertMenu(null),
        adjustZoom: (delta) =>
          setZoom((z) => Number(Math.max(0.38, Math.min(1.35, z + delta)).toFixed(2))),
        resolveArrowTarget: (key) =>
          resolveArrowNavigation(key, activeNode(), graph().positioned, graph().edges),
        onSelectNode: (id) => {
          const found = props.flow.nodes.find((n) => n.id === id);
          if (found) props.onSelectNode(found);
        },
      });
      onCleanup(() => {
        observer?.disconnect();
        unbind();
      });
    },
  );

  function buildStepPrompt(edge: GraphEdge, item: InsertActionItem, label: string, goal: string) {
    const wf = props.flow.workflow;
    const location = wf
      ? `${wf.path} (workflow "${wf.id}")`
      : `a new Mastra workflow for agent "${props.agentSlug}"`;
    const details = goal ? ` Goal: ${goal}.` : "";
    return `Insert ${item.instruction} named "${label}" between "${edge.from.node.label}" and "${edge.to.node.label}" in ${location}.${details} Wire it cleanly into the workflow for agent "${props.agentSlug}" and run typecheck to verify.`;
  }

  function submitInlineBuild(edge: GraphEdge, item: InsertActionItem) {
    const label = stepName().trim() || t(item.key);
    const goal = stepGoal().trim();
    const prompt = buildStepPrompt(edge, item, label, goal);
    setInsertMenu(null);
    setStepName("");
    setStepGoal("");
    if (!props.onBuildStepInBackground) {
      props.onInsertStepWithAI({ title: `${label}: after ${edge.from.node.label}`, prompt });
      return;
    }
    const pending: PendingFlowStep = {
      id: `__pending__:${crypto.randomUUID().slice(0, 8)}`,
      afterNodeId: edge.from.node.id,
      beforeNodeId: edge.to.node.id,
      kind: item.kind,
      label,
      description: goal || t(item.key),
    };
    setPendingSteps((prev) => [...prev, pending]);
    props.onBuildStepInBackground({ title: `Build step: ${label}`, prompt });
  }

  return (
    <div
      data-agent-flow-canvas="true"
      class="group/canvas relative flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <Show when={props.flow.workflow}>
        {(wf) => (
          <div class="pointer-events-none absolute top-3 left-3 z-10 inline-flex items-center gap-1.5 rounded-pill border border-line-subtle bg-card/90 px-2.5 py-1 text-[11px] font-medium text-ink-soft shadow-control backdrop-blur-sm">
            <span class="size-1.5 rounded-full bg-river-deep" />
            <span class="max-w-[260px] truncate">{wf().name}</span>
          </div>
        )}
      </Show>

      <Show when={pendingSteps().length > 0}>
        <div class="absolute top-3 right-3 z-10 inline-flex items-center gap-2 rounded-pill border border-river-deep/40 bg-card/95 py-1 pr-2 pl-2.5 text-[11px] font-medium text-ink shadow-float backdrop-blur-sm">
          <span class="size-1.5 animate-pulse rounded-full bg-river-deep" />
          <span class="max-w-[200px] truncate">Building "{pendingSteps().at(-1)?.label}"…</span>
          <Show when={props.onViewOrchestrator}>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-river-deep hover:underline"
              onClick={() => props.onViewOrchestrator?.()}
            >
              View →
            </button>
          </Show>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
            aria-label="Dismiss building indicator"
            onClick={() => setPendingSteps([])}
          >
            ×
          </button>
        </div>
      </Show>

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
                  setStepName("");
                  setStepGoal("");
                  setInsertMenu({ edge, x, y });
                }}
              />
              <WorkflowGraphNodes
                positioned={graph().positioned}
                activeNodeId={activeNode()?.id}
                runStepByNodeId={props.runStepByNodeId}
                onSelectNode={(nodeId) => {
                  setInsertMenu(null);
                  if (nodeId.startsWith("__pending__:")) {
                    props.onViewOrchestrator?.();
                    return;
                  }
                  const found = props.flow.nodes.find((n) => n.id === nodeId);
                  if (found) props.onSelectNode(found);
                }}
              />

              <Show when={insertMenu()}>
                {(menu) => (
                  <div
                    data-insert-popover="true"
                    role="dialog"
                    aria-label="Add step"
                    class="absolute z-30 grid w-72 origin-top-left gap-1 rounded-xl border border-line-strong bg-[rgb(var(--surface-rgb))] p-2 shadow-float"
                    style={{
                      left: `${Math.max(16, Math.min(menu().x - 16, graph().width - 304))}px`,
                      top: `${menu().y + 20}px`,
                      transform: `scale(${(1 / zoom()).toFixed(3)})`,
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    <Show
                      when={menu().selectedAction}
                      fallback={
                        <>
                          <div class="border-b border-line-subtle px-2 py-1 font-mono text-[10px] text-ink-muted">
                            {t("desktop.agentsWorkflowInsertBetween", {
                              from: menu().edge.from.node.label,
                              to: menu().edge.to.node.label,
                            })}
                          </div>
                          <For each={INSERT_ACTIONS}>
                            {(action) => (
                              <button
                                type="button"
                                class="flex w-full cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2 py-1.5 text-left text-xs font-medium text-ink transition-colors hover:bg-code"
                                onClick={() => {
                                  setInsertMenu({ ...menu(), selectedAction: action });
                                  queueMicrotask(() => stepNameInputRef?.focus());
                                }}
                              >
                                <Show
                                  when={action.icon === "orb"}
                                  fallback={
                                    <span
                                      class={`inline-grid size-5 flex-none place-items-center rounded-md [&_svg]:size-3 ${action.tile}`}
                                    >
                                      <Icon name={action.icon as IconName} />
                                    </span>
                                  }
                                >
                                  <AgentOrb seed="new-agent-step" size={18} />
                                </Show>
                                <span class="truncate">{t(action.key)}</span>
                              </button>
                            )}
                          </For>
                        </>
                      }
                    >
                      {(action) => (
                        <form
                          class="grid gap-2 p-1"
                          onSubmit={(e) => {
                            e.preventDefault();
                            submitInlineBuild(menu().edge, action());
                          }}
                        >
                          <div class="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-muted hover:text-ink"
                              onClick={() =>
                                setInsertMenu({ ...menu(), selectedAction: undefined })
                              }
                            >
                              ← {t(action().key)}
                            </button>
                            <button
                              type="button"
                              class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                              aria-label="Close"
                              onClick={() => setInsertMenu(null)}
                            >
                              ×
                            </button>
                          </div>
                          <Input
                            ref={stepNameInputRef}
                            type="text"
                            class="h-8 w-full rounded-sm border border-line-subtle bg-window px-2.5 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-line-accent focus:outline-none"
                            placeholder="Step name (e.g. check-membership)"
                            value={stepName()}
                            onValueChange={setStepName}
                          />
                          <Textarea
                            rows={2}
                            class="w-full resize-none rounded-sm border border-line-subtle bg-window px-2.5 py-1.5 text-xs text-ink placeholder:text-ink-faint focus:border-line-accent focus:outline-none"
                            placeholder={action().placeholder}
                            value={stepGoal()}
                            onValueChange={setStepGoal}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.shiftKey) {
                                e.preventDefault();
                                submitInlineBuild(menu().edge, action());
                              }
                            }}
                          />
                          <div class="flex items-center justify-between gap-2 pt-0.5">
                            <span class="text-[10.5px] text-ink-faint">
                              Builds on session branch
                            </span>
                            <button
                              type="submit"
                              class="primary-button inline-flex h-7.5 cursor-pointer items-center gap-1 rounded-sm px-3 text-xs font-medium"
                            >
                              <span>Add to session</span>
                            </button>
                          </div>
                        </form>
                      )}
                    </Show>
                  </div>
                )}
              </Show>
            </div>
          </div>
        </div>
      </div>

      <div class="pointer-events-auto absolute bottom-4 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_88%,transparent)] px-2 py-1 shadow-float backdrop-blur-md">
        <button
          type="button"
          class={DOCK_ZOOM_BTN}
          aria-label="Zoom out"
          onClick={() => setZoom((z) => Math.max(0.38, Number((z - 0.1).toFixed(2))))}
        >
          −
        </button>
        <button
          type="button"
          class="cursor-pointer rounded-pill border-0 bg-transparent px-2 py-0.5 font-mono text-[11px] tabular-nums text-ink hover:bg-code"
          onClick={() => setZoom(1)}
        >
          {Math.round(zoom() * 100)}%
        </button>
        <button
          type="button"
          class={DOCK_ZOOM_BTN}
          aria-label="Zoom in"
          onClick={() => setZoom((z) => Math.min(1.35, Number((z + 0.1).toFixed(2))))}
        >
          +
        </button>
        <span class="mx-0.5 h-3.5 w-px bg-line-subtle" aria-hidden="true" />
        <button
          type="button"
          class="cursor-pointer rounded-pill border-0 bg-transparent px-2 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-code hover:text-ink"
          onClick={fitToView}
        >
          {t("desktop.agentsWorkflowFitView")}
        </button>
        <Show when={props.flow.isRealWorkflow && props.onOpenWorkflowRun}>
          <span class="mx-0.5 h-3.5 w-px bg-line-subtle" aria-hidden="true" />
          <button
            type="button"
            class="inline-flex flex-none cursor-pointer items-center gap-1 whitespace-nowrap rounded-pill border-0 bg-transparent px-2 py-0.5 text-[11px] font-medium text-river-deep hover:bg-accent [&_svg]:size-3"
            onClick={() => props.onOpenWorkflowRun?.()}
          >
            <Icon name="play" />
            <span>{t("desktop.agentsWorkflowTabRun")}</span>
          </button>
        </Show>
      </div>
    </div>
  );
}
