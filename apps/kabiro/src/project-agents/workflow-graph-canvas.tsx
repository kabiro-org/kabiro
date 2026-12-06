import { For, Show } from "solid-js";
import type { ProjectAgentWorkflowStepState, RepoWorkflowNode } from "#domain/project/agents";
import { t } from "../i18n/client";
import { Icon, type IconName } from "../icon";
import { AgentOrb } from "./agent-orb";
import {
  cubicPoint,
  type GraphEdge,
  NODE_HEIGHT,
  NODE_WIDTH,
  type PositionedNode,
} from "./workflow-layout";

export function nodeVisual(kind: RepoWorkflowNode["kind"]): {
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

export function WorkflowGraphEdges(props: {
  width: number;
  height: number;
  edges: readonly GraphEdge[];
  activeNodeId: string | undefined;
  openMenuEdgeId: string | undefined;
  onToggleInsertMenu: (edge: GraphEdge, x: number, y: number) => void;
}) {
  return (
    <>
      <svg
        class="pointer-events-none absolute inset-0 overflow-visible"
        width={props.width}
        height={props.height}
        style={{ width: `${props.width}px`, height: `${props.height}px` }}
        aria-hidden="true"
      >
        <For each={props.edges}>
          {(edge) => {
            const x1 = edge.from.x + NODE_WIDTH;
            const y1 = edge.from.y + NODE_HEIGHT / 2;
            const x2 = edge.to.x;
            const y2 = edge.to.y + NODE_HEIGHT / 2;
            const dx = Math.max(46, Math.abs(x2 - x1) * 0.48);
            const isConnected = () =>
              props.activeNodeId === edge.from.node.id || props.activeNodeId === edge.to.node.id;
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
                  stroke={isConnected() ? "var(--color-river-deep)" : "var(--border-strong)"}
                  stroke-width="1.5"
                />
                <circle
                  cx={x2}
                  cy={y2}
                  r="3.5"
                  fill="rgb(var(--surface-rgb))"
                  stroke={isConnected() ? "var(--color-river-deep)" : "var(--border-strong)"}
                  stroke-width="1.5"
                />
              </g>
            );
          }}
        </For>
      </svg>

      <For each={props.edges}>
        {(edge) => {
          const x1 = edge.from.x + NODE_WIDTH;
          const y1 = edge.from.y + NODE_HEIGHT / 2;
          const x2 = edge.to.x;
          const y2 = edge.to.y + NODE_HEIGHT / 2;
          const dx = Math.max(46, Math.abs(x2 - x1) * 0.48);
          const plusT = edge.label ? 0.16 : 0.5;
          const plusX = cubicPoint(plusT, x1, x1 + dx, x2 - dx, x2);
          const plusY = cubicPoint(plusT, y1, y1, y2, y2);
          const badgeX = cubicPoint(0.56, x1, x1 + dx, x2 - dx, x2);
          const badgeY = cubicPoint(0.56, y1, y1, y2, y2);
          const isMenuOpen = () => props.openMenuEdgeId === edge.id;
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
                  props.onToggleInsertMenu(edge, plusX, plusY);
                }}
              >
                <Icon name="plus" />
              </button>
            </>
          );
        }}
      </For>
    </>
  );
}

function runStatusPillClass(status: string): string {
  if (status === "ok") {
    return "bg-[color-mix(in_srgb,var(--color-success)_18%,transparent)] text-[var(--color-success)]";
  }
  if (status === "suspended") {
    return "bg-[color-mix(in_srgb,var(--color-warning)_22%,transparent)] text-ink";
  }
  if (status === "error") {
    return "bg-[color-mix(in_srgb,var(--color-danger)_18%,transparent)] text-danger";
  }
  return "bg-code text-ink-faint";
}

function runStatusLabel(status: string, durationMs: number | undefined): string {
  if (status === "ok") return `✓ ${durationMs ?? 0}ms`;
  if (status === "suspended") return "⏸";
  if (status === "error") return "✕";
  if (status === "skipped") return t("desktop.agentsWorkflowRunSkipped");
  return "…";
}

export function WorkflowGraphNodes(props: {
  positioned: readonly PositionedNode[];
  activeNodeId: string | undefined;
  runStepByNodeId: ReadonlyMap<string, ProjectAgentWorkflowStepState>;
  onSelectNode: (nodeId: string) => void;
}) {
  return (
    <For each={props.positioned}>
      {(item) => {
        const visual = nodeVisual(item.node.kind);
        const isSelected = () => props.activeNodeId === item.node.id;
        const runStep = () => props.runStepByNodeId.get(item.node.id);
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
            onClick={() => props.onSelectNode(item.node.id)}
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
                <AgentOrb seed={item.node.referencedAgentId ?? item.node.id} size={26} />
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
                    {(dot) => <span class={`size-1.5 flex-none rounded-full ${dot()}`} />}
                  </Show>
                }
              >
                <span
                  class={`flex-none rounded-pill px-1.5 py-0.5 font-mono text-[9.5px] font-semibold ${runStatusPillClass(runStatus())}`}
                >
                  {runStatusLabel(runStatus(), runStep()?.durationMs)}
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
  );
}

export function bindWorkflowCanvasEvents(params: {
  scroller: HTMLDivElement;
  getPanning: () => boolean;
  setPanning: (value: boolean) => void;
  clearInsertMenu: () => void;
  adjustZoom: (delta: number) => void;
  resolveArrowTarget: (key: string) => string | undefined;
  onSelectNode: (nodeId: string) => void;
}): () => void {
  const { scroller } = params;
  let panStart: { x: number; y: number; scrollLeft: number; scrollTop: number } | null = null;

  const onDown = (event: MouseEvent) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, [data-insert-popover]")) return;
    params.clearInsertMenu();
    params.setPanning(true);
    panStart = {
      x: event.clientX,
      y: event.clientY,
      scrollLeft: scroller.scrollLeft,
      scrollTop: scroller.scrollTop,
    };
  };
  const onMove = (event: MouseEvent) => {
    if (!params.getPanning() || !panStart) return;
    scroller.scrollLeft = panStart.scrollLeft - (event.clientX - panStart.x);
    scroller.scrollTop = panStart.scrollTop - (event.clientY - panStart.y);
  };
  const onUp = () => {
    if (!params.getPanning()) return;
    params.setPanning(false);
    panStart = null;
  };
  const onWheel = (event: WheelEvent) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    params.adjustZoom(event.deltaY < 0 ? 0.08 : -0.08);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const tag = (event.target as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (!["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    const targetId = params.resolveArrowTarget(event.key);
    if (targetId) {
      event.preventDefault();
      params.clearInsertMenu();
      params.onSelectNode(targetId);
    }
  };

  scroller.addEventListener("mousedown", onDown);
  scroller.addEventListener("wheel", onWheel, { passive: false });
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
  window.addEventListener("keydown", onKeyDown);
  return () => {
    scroller.removeEventListener("mousedown", onDown);
    scroller.removeEventListener("wheel", onWheel);
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
    window.removeEventListener("keydown", onKeyDown);
  };
}

export function WorkflowZoomDock(props: {
  zoom: number;
  hasProject: boolean;
  inspectorOpen: boolean;
  inspectorTab: "code" | "run";
  onZoomOut: () => void;
  onZoomReset: () => void;
  onZoomIn: () => void;
  onFitView: () => void;
  onToggleTab: (tab: "code" | "run") => void;
}) {
  return (
    <div class="pointer-events-auto absolute bottom-4 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_88%,transparent)] px-2 py-1 shadow-float backdrop-blur-md">
      <button
        type="button"
        class="inline-grid size-6.5 cursor-pointer place-items-center rounded-pill border-0 bg-transparent font-mono text-xs text-ink-muted hover:bg-code hover:text-ink"
        aria-label="Zoom out"
        onClick={props.onZoomOut}
      >
        −
      </button>
      <button
        type="button"
        class="cursor-pointer rounded-pill border-0 bg-transparent px-2 py-0.5 font-mono text-[11px] tabular-nums text-ink hover:bg-code"
        onClick={props.onZoomReset}
      >
        {Math.round(props.zoom * 100)}%
      </button>
      <button
        type="button"
        class="inline-grid size-6.5 cursor-pointer place-items-center rounded-pill border-0 bg-transparent font-mono text-xs text-ink-muted hover:bg-code hover:text-ink"
        aria-label="Zoom in"
        onClick={props.onZoomIn}
      >
        +
      </button>
      <span class="mx-0.5 h-3.5 w-px bg-line-subtle" aria-hidden="true" />
      <button
        type="button"
        class="cursor-pointer rounded-pill border-0 bg-transparent px-2 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-code hover:text-ink"
        onClick={props.onFitView}
      >
        {t("desktop.agentsWorkflowFitView")}
      </button>
      <Show when={props.hasProject}>
        <button
          type="button"
          data-active={props.inspectorOpen && props.inspectorTab === "run" ? "true" : "false"}
          class="inline-flex cursor-pointer items-center gap-1 rounded-pill border-0 bg-transparent px-2 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-code hover:text-ink data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3"
          onClick={() => props.onToggleTab("run")}
        >
          <Icon name="play" />
          <span>{t("desktop.agentsWorkflowTabRun")}</span>
        </button>
      </Show>
      <button
        type="button"
        data-active={props.inspectorOpen && props.inspectorTab === "code" ? "true" : "false"}
        class="inline-flex cursor-pointer items-center gap-1 rounded-pill border-0 bg-transparent px-2 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-code hover:text-ink data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3"
        onClick={() => props.onToggleTab("code")}
      >
        <Icon name="ide" />
        <span>{t("desktop.agentsWorkflowToggleCode")}</span>
      </button>
    </div>
  );
}
