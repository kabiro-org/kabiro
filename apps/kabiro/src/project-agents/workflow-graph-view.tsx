import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type {
  ProjectAgentWorkflowRunResult,
  ProjectAgentWorkflowStepState,
  RepoWorkflowNode,
  RepoWorkflowSummary,
} from "#domain/project/agents";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { Icon, type IconName } from "../icon";
import { runProjectAgentWorkflow } from "../server-functions/project-agents";
import { serverCall } from "../server-functions/result";
import { Button } from "../ui/button";
import { ChoiceSelect } from "../ui/select";
import { SettingsScopeTabs } from "../ui/settings-controls";
import { AgentOrb } from "./agent-orb";
import { CodeSnippetBlock } from "./code-snippet-block";
import {
  cubicPoint,
  type GraphEdge,
  layoutWorkflowHorizontalDAG,
  NODE_HEIGHT,
  NODE_WIDTH,
} from "./workflow-layout";
import { WorkflowRunPanel } from "./workflow-run-panel";

export { CodeSnippetBlock } from "./code-snippet-block";

export interface WorkflowGraphViewProps {
  projectID?: string | undefined;
  workflows: readonly RepoWorkflowSummary[];
  selectedWorkflowId?: string | undefined;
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

function nodeVisual(kind: RepoWorkflowNode["kind"]): {
  label: string;
  icon: IconName;
  tile: string;
  footerFallback: string;
  dotColor?: string | undefined;
} {
  switch (kind) {
    case "start":
      return {
        label: "Trigger",
        icon: "play",
        tile: "bg-[color-mix(in_srgb,var(--color-success)_16%,transparent)] text-[var(--color-success)]",
        footerFallback: "Starts on manual run",
      };
    case "agent":
      return {
        label: "Agent",
        icon: "agent",
        tile: "bg-accent-strong text-river-deep",
        footerFallback: "Invoke project agent",
        dotColor: "bg-[var(--color-success)]",
      };
    case "tool":
      return {
        label: "Function",
        icon: "ide",
        tile: "bg-code text-ink",
        footerFallback: "Execute typed step",
      };
    case "branch":
      return {
        label: "Condition",
        icon: "epic",
        tile: "bg-[color-mix(in_srgb,var(--color-warning)_18%,transparent)] text-ink",
        footerFallback: "Route by condition",
        dotColor: "bg-[var(--color-warning)]",
      };
    case "parallel":
      return {
        label: "Parallel",
        icon: "epic",
        tile: "bg-accent text-river-deep",
        footerFallback: "Run concurrently",
      };
    case "suspend":
      return {
        label: "Approval",
        icon: "check",
        tile: "bg-[color-mix(in_srgb,var(--color-warning)_20%,transparent)] text-ink",
        footerFallback: "Wait for human sign-off",
        dotColor: "bg-[var(--color-warning)]",
      };
    case "end":
      return {
        label: "Output",
        icon: "check",
        tile: "bg-[color-mix(in_srgb,var(--color-success)_16%,transparent)] text-[var(--color-success)]",
        footerFallback: "Return verified result",
        dotColor: "bg-[var(--color-success)]",
      };
    default:
      return {
        label: "Step",
        icon: "ide",
        tile: "bg-code text-ink-soft",
        footerFallback: "Transform payload",
      };
  }
}

type InsertCategory = "actions" | "logic" | "human";

type InsertActionItem = {
  id: string;
  category: InsertCategory;
  label: () => string;
  icon: IconName | "orb";
  tile: string;
  instruction: string;
};

const INSERT_ACTIONS: readonly InsertActionItem[] = [
  {
    id: "trigger-agent",
    category: "actions",
    label: () => t("desktop.agentsWorkflowAddTriggerAgent"),
    icon: "orb",
    tile: "",
    instruction: "an agent step calling mastra.getAgent(...) to generate or classify a response",
  },
  {
    id: "call-function",
    category: "actions",
    label: () => t("desktop.agentsWorkflowAddCallFunction"),
    icon: "ide",
    tile: "bg-code text-ink",
    instruction: "a typed createStep function that transforms or validates data",
  },
  {
    id: "use-mcp",
    category: "actions",
    label: () => t("desktop.agentsWorkflowAddUseMcp"),
    icon: "link",
    tile: "bg-accent text-river-deep",
    instruction: "a tool step that calls a connected MCP server or external API",
  },
  {
    id: "branch-condition",
    category: "logic",
    label: () => t("desktop.agentsWorkflowAddBranch"),
    icon: "epic",
    tile: "bg-[color-mix(in_srgb,var(--color-warning)_18%,transparent)] text-ink",
    instruction: "a .branch(...) conditional router with explicit predicates for each path",
  },
  {
    id: "parallel-steps",
    category: "logic",
    label: () => t("desktop.agentsWorkflowAddParallel"),
    icon: "epic",
    tile: "bg-accent text-river-deep",
    instruction: "a .parallel([...]) fan-out running two independent steps concurrently",
  },
  {
    id: "human-approval",
    category: "human",
    label: () => t("desktop.agentsWorkflowAddApproval"),
    icon: "check",
    tile: "bg-[color-mix(in_srgb,var(--color-warning)_20%,transparent)] text-ink",
    instruction: "a human-in-the-loop approval gate using suspend() and resumeSchema",
  },
  {
    id: "escalate-team",
    category: "human",
    label: () => t("desktop.agentsWorkflowAddEscalate"),
    icon: "agent",
    tile: "bg-accent-strong text-river-deep",
    instruction: "an escalation handoff step that notifies a team or creates a follow-up ticket",
  },
];

export function WorkflowGraphView(props: WorkflowGraphViewProps) {
  const [localWorkflowId, setLocalWorkflowId] = createSignal<string | undefined>(undefined);
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | undefined>(undefined);
  const [zoom, setZoom] = createSignal(0.92);
  const [inspectorOpen, setInspectorOpen] = createSignal(true);
  const [inspectorTab, setInspectorTab] = createSignal<"code" | "run">("code");
  const [runInputJson, setRunInputJson] = createSignal(
    '{\n  "message": "I need a 780 EUR refund.",\n  "amountEur": 780\n}',
  );
  const [runResult, setRunResult] = createSignal<ProjectAgentWorkflowRunResult | null>(null);
  const [runError, setRunError] = createSignal("");
  const [runningWorkflow, setRunningWorkflow] = createSignal(false);
  const [resumeNote, setResumeNote] = createSignal("");
  const [insertMenu, setInsertMenu] = createSignal<{
    edge: GraphEdge;
    x: number;
    y: number;
  } | null>(null);
  const [insertCategory, setInsertCategory] = createSignal<InsertCategory>("actions");
  const [panning, setPanning] = createSignal(false);

  let canvasScroller: HTMLDivElement | undefined;
  let panStart: { x: number; y: number; scrollLeft: number; scrollTop: number } | null = null;

  const activeWorkflowId = () => props.selectedWorkflowId ?? localWorkflowId();
  const activeWorkflow = createMemo(
    () => props.workflows.find((w) => w.id === activeWorkflowId()) ?? props.workflows[0],
  );

  function chooseWorkflow(id: string) {
    setLocalWorkflowId(id);
    setSelectedNodeId(undefined);
    setInsertMenu(null);
    setRunResult(null);
    setRunError("");
    props.onSelectWorkflow?.(id);
  }

  const runStepByNodeId = createMemo(() => {
    const map = new Map<string, ProjectAgentWorkflowStepState>();
    for (const step of runResult()?.steps ?? []) {
      map.set(step.nodeId, step);
    }
    return map;
  });

  async function executeWorkflowTest(resume?: { nodeId: string; decision: "approve" | "reject" }) {
    const wf = activeWorkflow();
    const projectID = props.projectID;
    if (!wf || !projectID || runningWorkflow()) return;
    setRunningWorkflow(true);
    setRunError("");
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
        setSelectedNodeId(result.suspendedNodeId);
      } else {
        const endNode = wf.nodes.find((n) => n.kind === "end");
        if (endNode) setSelectedNodeId(endNode.id);
        await props.onWorkflowRunCompleted?.();
      }
    } catch (cause) {
      setRunError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setRunningWorkflow(false);
    }
  }

  const nodeLabelById = createMemo(() => {
    const map = new Map<string, string>();
    for (const n of activeWorkflow()?.nodes ?? []) {
      map.set(n.id, n.label);
    }
    return map;
  });

  const graph = createMemo(() => layoutWorkflowHorizontalDAG(activeWorkflow()?.nodes ?? []));

  const activeNode = createMemo(() => {
    const wf = activeWorkflow();
    if (!wf) return undefined;
    return wf.nodes.find((n) => n.id === selectedNodeId()) ?? wf.nodes[1] ?? wf.nodes[0];
  });

  function fitToView() {
    if (!canvasScroller) {
      setZoom(0.85);
      return;
    }
    const g = graph();
    const availW = Math.max(320, canvasScroller.clientWidth - 40);
    const availH = Math.max(240, canvasScroller.clientHeight - 88);
    const ratio = Math.min(availW / g.width, availH / g.height, 1);
    setZoom(Number(Math.max(0.42, Math.min(1, ratio)).toFixed(2)));
    canvasScroller.scrollTo({ left: 0, top: 0 });
  }

  createEffect(
    () => `${activeWorkflow()?.id ?? ""}:${inspectorOpen()}`,
    () => {
      queueMicrotask(() => fitToView());
    },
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
      const scroller = canvasScroller;
      if (!scroller) return;
      const onDown = (event: MouseEvent) => {
        if (event.button !== 0) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest("button, [data-insert-popover]")) return;
        setInsertMenu(null);
        setPanning(true);
        panStart = {
          x: event.clientX,
          y: event.clientY,
          scrollLeft: scroller.scrollLeft,
          scrollTop: scroller.scrollTop,
        };
      };
      const onMove = (event: MouseEvent) => {
        if (!panning() || !panStart) return;
        scroller.scrollLeft = panStart.scrollLeft - (event.clientX - panStart.x);
        scroller.scrollTop = panStart.scrollTop - (event.clientY - panStart.y);
      };
      const onUp = () => {
        if (!panning()) return;
        setPanning(false);
        panStart = null;
      };
      const onWheel = (event: WheelEvent) => {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        const delta = event.deltaY < 0 ? 0.08 : -0.08;
        setZoom((z) => Number(Math.max(0.42, Math.min(1.4, z + delta)).toFixed(2)));
      };
      const onKeyDown = (event: KeyboardEvent) => {
        const tag = (event.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        if (
          event.key !== "ArrowRight" &&
          event.key !== "ArrowLeft" &&
          event.key !== "ArrowUp" &&
          event.key !== "ArrowDown"
        ) {
          return;
        }
        const current = activeNode();
        const nodes = graph().positioned;
        if (!current || nodes.length === 0) return;
        const currentPos = nodes.find((p) => p.node.id === current.id);
        if (!currentPos) return;

        let targetId: string | undefined;
        if (event.key === "ArrowRight") {
          targetId = current.nextIds[0];
        } else if (event.key === "ArrowLeft") {
          const prev = graph().edges.find((e) => e.to.node.id === current.id);
          targetId = prev?.from.node.id;
        } else {
          const sameCol = nodes
            .filter((p) => p.layer === currentPos.layer)
            .sort((a, b) => a.y - b.y);
          const idx = sameCol.findIndex((p) => p.node.id === current.id);
          const neighbor = sameCol[event.key === "ArrowDown" ? idx + 1 : idx - 1];
          targetId = neighbor?.node.id;
        }
        if (targetId) {
          event.preventDefault();
          setInsertMenu(null);
          setSelectedNodeId(targetId);
        }
      };
      scroller.addEventListener("mousedown", onDown);
      scroller.addEventListener("wheel", onWheel, { passive: false });
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      window.addEventListener("keydown", onKeyDown);
      onCleanup(() => {
        scroller.removeEventListener("mousedown", onDown);
        scroller.removeEventListener("wheel", onWheel);
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        window.removeEventListener("keydown", onKeyDown);
      });
    },
  );

  const workflowStats = createMemo(() => {
    const nodes = activeWorkflow()?.nodes ?? [];
    const agentCount = nodes.filter((n) => n.kind === "agent").length;
    return { total: nodes.length, agentCount };
  });

  function triggerInsertAction(edge: GraphEdge, item: InsertActionItem) {
    const wf = activeWorkflow();
    setInsertMenu(null);
    props.onEditStepWithAI({
      title: `${item.label()}: after ${edge.from.node.label}`,
      prompt: `Insert ${item.instruction} between "${edge.from.node.label}" and "${edge.to.node.label}" in ${wf?.path ?? "src/mastra/workflows/"} (workflow "${wf?.id ?? ""}"). Ask me for any missing business logic details before editing.`,
    });
  }

  return (
    <div class="flex h-full min-h-0 flex-col bg-transparent">
      <header class="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle bg-transparent px-5 py-2.5">
        <div class="flex min-w-0 items-center gap-2">
          <Show when={props.onToggleSidebar}>
            <button
              type="button"
              class="inline-grid size-7 cursor-pointer place-items-center rounded-xs border-0 bg-transparent text-ink-muted hover:bg-code hover:text-ink"
              title={t("desktop.agentsToggleSidebar")}
              aria-label={t("desktop.agentsToggleSidebar")}
              onClick={() => props.onToggleSidebar?.()}
            >
              <Icon name="agent-panel" />
            </button>
          </Show>
          <Show when={props.onBackToStudio}>
            <button
              type="button"
              class="cursor-pointer rounded-xs border-0 bg-transparent px-1.5 py-1 text-xs font-medium text-ink-muted hover:bg-code hover:text-ink"
              onClick={() => props.onBackToStudio?.()}
            >
              ← {t("desktop.agentsStudioHome")}
            </button>
            <span class="text-xs text-ink-faint">/</span>
          </Show>
          <Show
            when={props.workflows.length > 1}
            fallback={
              <h1 class="m-0 truncate font-sans text-sm font-semibold leading-tight text-ink">
                {activeWorkflow()?.name ?? t("desktop.agentsWorkflowsTitle")}
              </h1>
            }
          >
            <ChoiceSelect
              aria-label={t("desktop.agentsWorkflowsTitle")}
              class="min-h-7 max-w-[260px] py-0.5 text-xs font-semibold"
              value={activeWorkflow()?.id ?? ""}
              options={props.workflows.map((wf) => ({ value: wf.id, label: wf.name }))}
              onChange={(next) => chooseWorkflow(next)}
            />
          </Show>
          <Show when={workflowStats().total > 0}>
            <span class="hidden flex-none rounded-pill border border-line-subtle bg-card/70 px-2 py-0.5 font-mono text-[10.5px] text-ink-muted sm:inline-flex">
              {t("desktop.agentsWorkflowStepsCount", { count: workflowStats().total })}
              <Show when={workflowStats().agentCount > 0}>
                {` · ${t("desktop.agentsWorkflowAgentsCount", { count: workflowStats().agentCount })}`}
              </Show>
            </span>
          </Show>
          <Show when={activeWorkflow()?.path}>
            {(path) => (
              <span class="hidden truncate font-mono text-[11px] text-ink-faint xl:inline">
                {path()}
              </span>
            )}
          </Show>
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            class="quiet-button h-7.5 px-2.5 text-xs"
            onClick={() => props.onBuildWorkflow()}
          >
            <Icon name="plus" />
            <span>{t("desktop.agentsWorkflowsBuildNew")}</span>
          </Button>
        </div>
      </header>

      <Show
        when={props.workflows.length > 0}
        fallback={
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
            <Button type="button" class="primary-button" onClick={() => props.onBuildWorkflow()}>
              <Icon name="plus" />
              <span>{t("desktop.agentsWorkflowsBuildNew")}</span>
            </Button>
          </div>
        }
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
                    <svg
                      class="pointer-events-none absolute inset-0 overflow-visible"
                      width={graph().width}
                      height={graph().height}
                      style={{
                        width: `${graph().width}px`,
                        height: `${graph().height}px`,
                      }}
                      aria-hidden="true"
                    >
                      <For each={graph().edges}>
                        {(edge) => {
                          const x1 = edge.from.x + NODE_WIDTH;
                          const y1 = edge.from.y + NODE_HEIGHT / 2;
                          const x2 = edge.to.x;
                          const y2 = edge.to.y + NODE_HEIGHT / 2;
                          const dx = Math.max(46, Math.abs(x2 - x1) * 0.48);
                          const isConnected = () =>
                            activeNode()?.id === edge.from.node.id ||
                            activeNode()?.id === edge.to.node.id;
                          return (
                            <g>
                              <path
                                d={`M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`}
                                fill="none"
                                stroke={
                                  isConnected()
                                    ? "var(--color-river-deep)"
                                    : "color-mix(in srgb, var(--color-ink) 22%, transparent)"
                                }
                                stroke-width={isConnected() ? "2" : "1.5"}
                              />
                              <circle
                                cx={x1}
                                cy={y1}
                                r="3.5"
                                fill="rgb(var(--surface-rgb))"
                                stroke={
                                  isConnected() ? "var(--color-river-deep)" : "var(--border-strong)"
                                }
                                stroke-width="1.5"
                              />
                              <circle
                                cx={x2}
                                cy={y2}
                                r="3.5"
                                fill="rgb(var(--surface-rgb))"
                                stroke={
                                  isConnected() ? "var(--color-river-deep)" : "var(--border-strong)"
                                }
                                stroke-width="1.5"
                              />
                            </g>
                          );
                        }}
                      </For>
                    </svg>

                    <For each={graph().edges}>
                      {(edge) => {
                        const x1 = edge.from.x + NODE_WIDTH;
                        const y1 = edge.from.y + NODE_HEIGHT / 2;
                        const x2 = edge.to.x;
                        const y2 = edge.to.y + NODE_HEIGHT / 2;
                        const dx = Math.max(46, Math.abs(x2 - x1) * 0.48);
                        const hasLabel = Boolean(edge.label);
                        const plusT = hasLabel ? 0.16 : 0.5;
                        const plusX = cubicPoint(plusT, x1, x1 + dx, x2 - dx, x2);
                        const plusY = cubicPoint(plusT, y1, y1, y2, y2);
                        const badgeX = cubicPoint(0.56, x1, x1 + dx, x2 - dx, x2);
                        const badgeY = cubicPoint(0.56, y1, y1, y2, y2);
                        const isMenuOpen = () => insertMenu()?.edge.id === edge.id;
                        return (
                          <>
                            <Show when={edge.label}>
                              {(lbl) => (
                                <span
                                  class="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-pill border border-line-subtle bg-card px-2 py-0.5 font-mono text-[10px] font-medium text-ink-soft shadow-control"
                                  style={{ left: `${badgeX}px`, top: `${badgeY}px` }}
                                >
                                  {lbl()}
                                </span>
                              )}
                            </Show>
                            <button
                              type="button"
                              data-open={isMenuOpen() ? "true" : "false"}
                              class="absolute inline-grid size-5.5 -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-full border border-line-subtle bg-card text-ink-faint opacity-80 shadow-control transition-all hover:scale-110 hover:border-line-accent hover:text-river-deep hover:opacity-100 data-[open=true]:scale-110 data-[open=true]:border-river-deep data-[open=true]:bg-accent data-[open=true]:text-river-deep data-[open=true]:opacity-100 [&_svg]:size-3"
                              style={{ left: `${plusX}px`, top: `${plusY}px` }}
                              title={`${edge.from.node.label} → + → ${edge.to.node.label}`}
                              aria-label={`Insert step between ${edge.from.node.label} and ${edge.to.node.label}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (isMenuOpen()) {
                                  setInsertMenu(null);
                                  return;
                                }
                                setInsertCategory("actions");
                                setInsertMenu({ edge, x: plusX, y: plusY });
                              }}
                            >
                              <Icon name="plus" />
                            </button>
                          </>
                        );
                      }}
                    </For>

                    <For each={graph().positioned}>
                      {(item) => {
                        const visual = nodeVisual(item.node.kind);
                        const isSelected = () => activeNode()?.id === item.node.id;
                        const runStep = () => runStepByNodeId().get(item.node.id);
                        const runStatus = () => runStep()?.status ?? "idle";
                        const footerText = () =>
                          runStep()?.outputPreview
                            ? runStep()?.outputPreview
                            : item.node.referencedAgentId
                              ? `agent · ${item.node.referencedAgentId}`
                              : item.node.description || visual.footerFallback;
                        return (
                          <button
                            type="button"
                            data-selected={isSelected() ? "true" : "false"}
                            data-run-status={runStatus()}
                            class="group absolute flex cursor-pointer flex-col overflow-hidden rounded-2xl border border-line-subtle bg-card p-0 text-left shadow-card transition-all hover:border-line-strong hover:shadow-float data-[run-status=error]:border-danger data-[run-status=ok]:border-[color-mix(in_srgb,var(--color-success)_65%,var(--line-subtle))] data-[run-status=skipped]:opacity-40 data-[run-status=suspended]:border-[var(--color-warning)] data-[run-status=suspended]:ring-2 data-[run-status=suspended]:ring-[color-mix(in_srgb,var(--color-warning)_28%,transparent)] data-[selected=true]:border-river-deep data-[selected=true]:shadow-[0_10px_28px_color-mix(in_srgb,var(--color-river-deep)_16%,transparent)] data-[selected=true]:ring-2 data-[selected=true]:ring-[color-mix(in_srgb,var(--color-river-deep)_20%,transparent)]"
                            style={{
                              left: `${item.x}px`,
                              top: `${item.y}px`,
                              width: `${NODE_WIDTH}px`,
                              height: `${NODE_HEIGHT}px`,
                            }}
                            onClick={() => {
                              setInsertMenu(null);
                              setSelectedNodeId(item.node.id);
                              setInspectorOpen(true);
                            }}
                          >
                            <div class="flex min-h-0 flex-1 items-center gap-2.5 px-3">
                              <Show
                                when={item.node.kind === "agent"}
                                fallback={
                                  <span
                                    class={`inline-grid size-7 flex-none place-items-center rounded-lg [&_svg]:size-3.5 ${visual.tile}`}
                                  >
                                    <Icon name={visual.icon} />
                                  </span>
                                }
                              >
                                <AgentOrb
                                  seed={item.node.referencedAgentId ?? item.node.id}
                                  size={26}
                                />
                              </Show>

                              <div class="flex min-w-0 flex-1 items-baseline gap-1">
                                <span class="truncate font-sans text-[13px] font-semibold leading-tight text-ink">
                                  {item.node.label}
                                </span>
                                <span class="flex-none text-[10.5px] font-normal text-ink-faint">
                                  · {visual.label}
                                </span>
                              </div>

                              <Show
                                when={runStatus() !== "idle"}
                                fallback={
                                  <Show when={visual.dotColor}>
                                    {(dot) => (
                                      <span class={`size-1.5 flex-none rounded-full ${dot()}`} />
                                    )}
                                  </Show>
                                }
                              >
                                <span
                                  class={`flex-none rounded-pill px-1.5 py-0.5 font-mono text-[9.5px] font-semibold ${
                                    runStatus() === "ok"
                                      ? "bg-[color-mix(in_srgb,var(--color-success)_18%,transparent)] text-[var(--color-success)]"
                                      : runStatus() === "suspended"
                                        ? "bg-[color-mix(in_srgb,var(--color-warning)_22%,transparent)] text-ink"
                                        : runStatus() === "error"
                                          ? "bg-[color-mix(in_srgb,var(--color-danger)_18%,transparent)] text-danger"
                                          : "bg-code text-ink-faint"
                                  }`}
                                >
                                  {runStatus() === "ok"
                                    ? `✓ ${runStep()?.durationMs ?? 0}ms`
                                    : runStatus() === "suspended"
                                      ? "⏸"
                                      : runStatus() === "error"
                                        ? "✕"
                                        : runStatus() === "skipped"
                                          ? t("desktop.agentsWorkflowRunSkipped")
                                          : "…"}
                                </span>
                              </Show>
                            </div>

                            <div class="flex items-center justify-between gap-2 border-t border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_3.5%,transparent)] px-3 py-1.5">
                              <span class="truncate rounded-xs border border-line-subtle/70 bg-card/75 px-1.5 py-0.5 font-mono text-[10px] text-ink-soft">
                                {footerText()}
                              </span>
                            </div>
                          </button>
                        );
                      }}
                    </For>

                    <Show when={insertMenu()}>
                      {(menu) => {
                        const clampedLeft = () =>
                          Math.max(16, Math.min(menu().x - 16, graph().width - 388));
                        const popoverTop = () => menu().y + 24;
                        return (
                          <div
                            data-insert-popover="true"
                            role="dialog"
                            aria-label="Add workflow step"
                            class="absolute z-30 grid w-[372px] gap-1.5 rounded-2xl border border-line-strong bg-[rgb(var(--surface-rgb))] p-2 shadow-float"
                            style={{
                              left: `${clampedLeft()}px`,
                              top: `${popoverTop()}px`,
                            }}
                          >
                            <div class="border-b border-line-subtle px-2 pt-0.5 pb-1.5 font-mono text-[10.5px] text-ink-muted">
                              {t("desktop.agentsWorkflowInsertBetween", {
                                from: menu().edge.from.node.label,
                                to: menu().edge.to.node.label,
                              })}
                            </div>
                            <div class="grid grid-cols-[132px_minmax(0,1fr)] gap-1.5">
                              <div class="grid content-start gap-0.5 border-r border-line-subtle pr-1.5">
                                <For
                                  each={[
                                    {
                                      id: "logic" as const,
                                      label: () => t("desktop.agentsWorkflowAddCategoryLogic"),
                                      icon: "epic" as const,
                                    },
                                    {
                                      id: "actions" as const,
                                      label: () => t("desktop.agentsWorkflowAddCategoryActions"),
                                      icon: "play" as const,
                                    },
                                    {
                                      id: "human" as const,
                                      label: () => t("desktop.agentsWorkflowAddCategoryHuman"),
                                      icon: "check" as const,
                                    },
                                  ]}
                                >
                                  {(cat) => {
                                    const active = () => insertCategory() === cat.id;
                                    return (
                                      <button
                                        type="button"
                                        data-active={active() ? "true" : "false"}
                                        class="flex w-full cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2 py-1.5 text-left text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink data-[active=true]:bg-accent data-[active=true]:font-semibold data-[active=true]:text-river-deep [&_svg]:size-3.5"
                                        onClick={() => setInsertCategory(cat.id)}
                                      >
                                        <Icon name={cat.icon} />
                                        <span class="truncate">{cat.label()}</span>
                                      </button>
                                    );
                                  }}
                                </For>
                              </div>

                              <div class="grid content-start gap-0.5 pl-0.5">
                                <For
                                  each={INSERT_ACTIONS.filter(
                                    (a) => a.category === insertCategory(),
                                  )}
                                >
                                  {(action) => (
                                    <button
                                      type="button"
                                      class="flex w-full cursor-pointer items-center gap-2.5 rounded-lg border-0 bg-transparent px-2 py-1.5 text-left text-xs font-medium text-ink transition-colors hover:bg-code"
                                      onClick={() => triggerInsertAction(menu().edge, action)}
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
                                      <span class="truncate">{action.label()}</span>
                                    </button>
                                  )}
                                </For>
                              </div>
                            </div>
                          </div>
                        );
                      }}
                    </Show>
                  </div>
                </div>
              </div>
            </div>

            <div class="pointer-events-auto absolute bottom-4 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_88%,transparent)] px-2 py-1 shadow-float backdrop-blur-md">
              <button
                type="button"
                class="inline-grid size-6.5 cursor-pointer place-items-center rounded-pill border-0 bg-transparent font-mono text-xs text-ink-muted hover:bg-code hover:text-ink"
                aria-label="Zoom out"
                onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.1).toFixed(2))))}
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
                class="inline-grid size-6.5 cursor-pointer place-items-center rounded-pill border-0 bg-transparent font-mono text-xs text-ink-muted hover:bg-code hover:text-ink"
                aria-label="Zoom in"
                onClick={() => setZoom((z) => Math.min(1.4, Number((z + 0.1).toFixed(2))))}
              >
                +
              </button>
              <span class="mx-0.5 h-3.5 w-px bg-line-subtle" aria-hidden="true" />
              <button
                type="button"
                class="cursor-pointer rounded-pill border-0 bg-transparent px-2 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-code hover:text-ink"
                onClick={() => fitToView()}
              >
                {t("desktop.agentsWorkflowFitView")}
              </button>
              <Show when={props.projectID}>
                <button
                  type="button"
                  data-active={inspectorOpen() && inspectorTab() === "run" ? "true" : "false"}
                  class="inline-flex cursor-pointer items-center gap-1 rounded-pill border-0 bg-transparent px-2 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-code hover:text-ink data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3"
                  onClick={() => {
                    if (inspectorOpen() && inspectorTab() === "run") {
                      setInspectorOpen(false);
                    } else {
                      setInspectorTab("run");
                      setInspectorOpen(true);
                    }
                  }}
                >
                  <Icon name="play" />
                  <span>{t("desktop.agentsWorkflowTabRun")}</span>
                </button>
              </Show>
              <button
                type="button"
                data-active={inspectorOpen() && inspectorTab() === "code" ? "true" : "false"}
                class="inline-flex cursor-pointer items-center gap-1 rounded-pill border-0 bg-transparent px-2 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-code hover:text-ink data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3"
                onClick={() => {
                  if (inspectorOpen() && inspectorTab() === "code") {
                    setInspectorOpen(false);
                  } else {
                    setInspectorTab("code");
                    setInspectorOpen(true);
                  }
                }}
              >
                <Icon name="ide" />
                <span>{t("desktop.agentsWorkflowToggleCode")}</span>
              </button>
            </div>
          </div>

          <Show when={inspectorOpen()}>
            <aside
              class="flex min-h-0 flex-col gap-3.5 overflow-hidden bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] p-5"
              aria-label={t("desktop.agentsWorkflowsNodeInspector")}
            >
              <Show when={props.projectID}>
                <div class="flex items-center justify-between gap-2 border-b border-line-subtle pb-3">
                  <SettingsScopeTabs
                    label={t("desktop.agentsWorkflowsNodeInspector")}
                    value={inspectorTab()}
                    options={[
                      { id: "code", label: t("desktop.agentsWorkflowTabCode") },
                      { id: "run", label: t("desktop.agentsWorkflowTabRun") },
                    ]}
                    onChange={(next) => setInspectorTab(next)}
                  />
                  <Show when={inspectorTab() === "run" && runResult()}>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted hover:text-ink"
                      onClick={() => {
                        setRunResult(null);
                        setRunError("");
                      }}
                    >
                      {t("desktop.agentsWorkflowRunReset")}
                    </button>
                  </Show>
                </div>
              </Show>

              <Show
                when={inspectorTab() === "code"}
                fallback={
                  <WorkflowRunPanel
                    inputJson={runInputJson()}
                    onInputJsonChange={setRunInputJson}
                    running={runningWorkflow()}
                    error={runError()}
                    result={runResult()}
                    stepByNodeId={runStepByNodeId()}
                    resumeNote={resumeNote()}
                    onResumeNoteChange={setResumeNote}
                    onRun={() => void executeWorkflowTest()}
                    onResume={(nodeId, decision) => void executeWorkflowTest({ nodeId, decision })}
                    onSelectNode={(nodeId) => setSelectedNodeId(nodeId)}
                  />
                }
              >
                <Show
                  when={activeNode()}
                  fallback={
                    <p class="m-0 text-xs text-ink-muted">
                      {t("desktop.agentsWorkflowsSelectNode")}
                    </p>
                  }
                >
                  {(node) => {
                    const visual = () => nodeVisual(node().kind);
                    const snippetLines = () => {
                      const snippet = node().codeSnippet;
                      return snippet ? snippet.replace(/\n$/, "").split("\n").length : 1;
                    };
                    const hlStart = () => node().line;
                    const hlEnd = () =>
                      node().line
                        ? (node().line ?? 1) + Math.max(0, snippetLines() - 1)
                        : undefined;
                    return (
                      <div class="flex min-h-0 flex-1 flex-col gap-3.5">
                        <div class="flex flex-wrap items-start justify-between gap-3">
                          <div class="flex min-w-0 items-start gap-2.5">
                            <Show
                              when={node().kind === "agent"}
                              fallback={
                                <span
                                  class={`mt-0.5 inline-grid size-8 flex-none place-items-center rounded-xl [&_svg]:size-4 ${visual().tile}`}
                                >
                                  <Icon name={visual().icon} />
                                </span>
                              }
                            >
                              <AgentOrb
                                seed={node().referencedAgentId ?? node().id}
                                size={32}
                                class="mt-0.5"
                              />
                            </Show>
                            <div class="grid min-w-0 gap-0.5">
                              <h2 class="m-0 font-sans text-base font-semibold leading-tight text-ink">
                                {node().label}
                              </h2>
                              <Show
                                when={node().description}
                                fallback={
                                  <span class="text-xs text-ink-muted">{visual().label}</span>
                                }
                              >
                                {(desc) => (
                                  <p class="m-0 text-xs leading-relaxed text-ink-muted">{desc()}</p>
                                )}
                              </Show>
                            </div>
                          </div>

                          <Show when={node().kind !== "end"}>
                            <Button
                              type="button"
                              class="primary-button h-7.5 flex-none px-3 text-xs"
                              onClick={() => {
                                const wf = activeWorkflow();
                                props.onEditStepWithAI({
                                  title: `Update workflow step: ${node().label}`,
                                  prompt: `Update the workflow step "${node().label}" in ${wf?.path ?? "src/mastra/workflows/"}${node().line ? `:${node().line}` : ""} (workflow "${wf?.id ?? ""}"). Ask me what behavior, condition, or schema change I want for this step before editing.`,
                                });
                              }}
                            >
                              <Icon name="agent" />
                              <span>{t("desktop.agentsWorkflowEditStep")}</span>
                            </Button>
                          </Show>
                        </div>

                        <Show
                          when={
                            (node().referencedAgentId && props.onOpenReferencedAgent) ||
                            node().nextIds.length > 0
                          }
                        >
                          <div class="flex flex-wrap items-center gap-1.5">
                            <Show when={node().referencedAgentId && props.onOpenReferencedAgent}>
                              <button
                                type="button"
                                class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border-0 bg-accent py-1 pr-2.5 pl-1.5 text-xs font-medium text-river-deep transition-colors hover:bg-accent-strong"
                                onClick={() => {
                                  const refId = node().referencedAgentId;
                                  if (refId) props.onOpenReferencedAgent?.(refId);
                                }}
                              >
                                <AgentOrb seed={node().referencedAgentId ?? "agent"} size={16} />
                                <span>
                                  {t("desktop.agentsWorkflowReferencedAgent")}:{" "}
                                  {node().referencedAgentId} →
                                </span>
                              </button>
                            </Show>
                            <For each={node().nextIds}>
                              {(nextId) => (
                                <button
                                  type="button"
                                  class="cursor-pointer rounded-pill border border-line-subtle bg-transparent px-2.5 py-0.5 font-mono text-[11px] text-ink-soft hover:border-line-accent hover:text-ink"
                                  onClick={() => setSelectedNodeId(nextId)}
                                >
                                  → {nodeLabelById().get(nextId) ?? nextId}
                                </button>
                              )}
                            </For>
                          </div>
                        </Show>

                        <Show when={activeWorkflow()?.sourceCode ?? node().codeSnippet}>
                          {(fullSource) => (
                            <CodeSnippetBlock
                              code={fullSource()}
                              filePath={
                                activeWorkflow()?.path
                                  ? `${activeWorkflow()?.path}${node().line ? `:${node().line}` : ""}`
                                  : undefined
                              }
                              startLine={activeWorkflow()?.sourceCode ? 1 : node().line}
                              highlightStartLine={hlStart()}
                              highlightEndLine={hlEnd()}
                              language="typescript"
                              onOpenIDE={props.onOpenIDE}
                            />
                          )}
                        </Show>
                      </div>
                    );
                  }}
                </Show>
              </Show>
            </aside>
          </Show>
        </div>
      </Show>
    </div>
  );
}
