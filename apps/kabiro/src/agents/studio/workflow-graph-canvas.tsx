import { For, Show } from "solid-js";
import type { ProjectAgentWorkflowStepState, RepoWorkflowNode } from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { Icon, type IconName } from "../../app/ui/icon";
import {
  cubicPoint,
  type GraphEdge,
  NODE_HEIGHT,
  NODE_WIDTH,
  type PositionedNode,
} from "./agent-detail-helpers";
import { AgentOrb } from "./agent-orb";

type NodeVisualMeta = {
  label: string;
  icon: IconName;
  tile: string;
  footerFallback: string;
  dotColor?: string | undefined;
};

const SUCCESS_TILE =
  "bg-[color-mix(in_srgb,var(--color-success)_16%,transparent)] text-[var(--color-success)]";
const NODE_VISUAL_SPECS: Record<
  RepoWorkflowNode["kind"],
  [string, IconName, string, string, string?]
> = {
  start: ["Trigger", "play", SUCCESS_TILE, "Starts on manual run"],
  agent: [
    "Agent",
    "agent",
    "bg-accent-strong text-river-deep",
    "Invoke project agent",
    "bg-[var(--color-success)]",
  ],
  tool: ["Function", "ide", "bg-code text-ink", "Execute typed step"],
  branch: [
    "Condition",
    "epic",
    "bg-[color-mix(in_srgb,var(--color-warning)_18%,transparent)] text-ink",
    "Route by condition",
    "bg-[var(--color-warning)]",
  ],
  parallel: ["Parallel", "epic", "bg-accent text-river-deep", "Run concurrently"],
  suspend: [
    "Approval",
    "check",
    "bg-[color-mix(in_srgb,var(--color-warning)_20%,transparent)] text-ink",
    "Wait for human sign-off",
    "bg-[var(--color-warning)]",
  ],
  end: ["Output", "check", SUCCESS_TILE, "Return verified result", "bg-[var(--color-success)]"],
  step: ["Step", "ide", "bg-code text-ink-soft", "Transform payload"],
};

export function nodeVisual(kind: RepoWorkflowNode["kind"]): NodeVisualMeta {
  const [label, icon, tile, footerFallback, dotColor] =
    NODE_VISUAL_SPECS[kind] ?? NODE_VISUAL_SPECS.step;
  return { label, icon, tile, footerFallback, dotColor };
}

function edgeGeometry(edge: GraphEdge) {
  const x1 = edge.from.x + NODE_WIDTH;
  const y1 = edge.from.y + NODE_HEIGHT / 2;
  const x2 = edge.to.x;
  const y2 = edge.to.y + NODE_HEIGHT / 2;
  return { x1, y1, x2, y2, dx: Math.max(46, Math.abs(x2 - x1) * 0.48) };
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
            const { x1, y1, x2, y2, dx } = edgeGeometry(edge);
            const isConnected = () =>
              props.activeNodeId === edge.from.node.id || props.activeNodeId === edge.to.node.id;
            const endpointStroke = () =>
              isConnected() ? "var(--color-river-deep)" : "var(--border-strong)";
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
                <For
                  each={
                    [
                      [x1, y1],
                      [x2, y2],
                    ] as const
                  }
                >
                  {([cx, cy]) => (
                    <circle
                      cx={cx}
                      cy={cy}
                      r="3.5"
                      fill="rgb(var(--surface-rgb))"
                      stroke={endpointStroke()}
                      stroke-width="1.5"
                    />
                  )}
                </For>
              </g>
            );
          }}
        </For>
      </svg>

      <For each={props.edges}>
        {(edge) => {
          const { x1, y1, x2, y2, dx } = edgeGeometry(edge);
          const plusT = edge.label ? 0.84 : 0.5;
          const plusX = cubicPoint(plusT, x1, x1 + dx, x2 - dx, x2);
          const plusY = cubicPoint(plusT, y1, y1, y2, y2);
          const badgeX = cubicPoint(0.46, x1, x1 + dx, x2 - dx, x2);
          const badgeY = cubicPoint(0.46, y1, y1, y2, y2);
          return (
            <>
              <Show when={edge.label}>
                {(lbl) => (
                  <span
                    class="pointer-events-none absolute max-w-[122px] -translate-x-1/2 -translate-y-1/2 truncate whitespace-nowrap rounded-pill border border-line-subtle bg-card px-2 py-0.5 font-mono text-[10px] font-medium text-ink-soft shadow-control"
                    style={{ left: `${badgeX}px`, top: `${badgeY}px` }}
                    title={lbl()}
                  >
                    {lbl()}
                  </span>
                )}
              </Show>
              <button
                type="button"
                data-open={props.openMenuEdgeId === edge.id ? "true" : "false"}
                class="absolute inline-grid size-5 -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-full border border-line-subtle bg-card text-ink-faint opacity-25 shadow-control transition-all group-hover/canvas:opacity-75 hover:scale-110 hover:border-line-accent hover:text-river-deep hover:opacity-100 focus-visible:opacity-100 data-[open=true]:scale-110 data-[open=true]:border-river-deep data-[open=true]:bg-accent data-[open=true]:text-river-deep data-[open=true]:opacity-100 [&_svg]:size-3"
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

const RUN_STATUS_PILL: Record<string, string> = {
  ok: "bg-[color-mix(in_srgb,var(--color-success)_18%,transparent)] text-[var(--color-success)]",
  suspended: "bg-[color-mix(in_srgb,var(--color-warning)_22%,transparent)] text-ink",
  error: "bg-[color-mix(in_srgb,var(--color-danger)_18%,transparent)] text-danger",
};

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
        const isPending = () => item.node.id.startsWith("__pending__:");
        const isSelected = () => props.activeNodeId === item.node.id;
        const runStep = () => props.runStepByNodeId.get(item.node.id);
        const runStatus = () => runStep()?.status ?? "idle";
        const footerText = () =>
          isPending()
            ? "Building via Orchestrator · View →"
            : runStep()?.outputPreview
              ? runStep()?.outputPreview
              : item.node.description ||
                (item.node.referencedAgentId
                  ? `agent · ${item.node.referencedAgentId}`
                  : visual.footerFallback);

        return (
          <button
            type="button"
            data-selected={isSelected() ? "true" : "false"}
            data-pending={isPending() ? "true" : "false"}
            data-run-status={runStatus()}
            class="group absolute flex cursor-pointer flex-col overflow-hidden rounded-2xl border border-line-subtle bg-card p-0 text-left shadow-card transition-all hover:border-line-strong hover:shadow-float data-[pending=true]:border-dashed data-[pending=true]:border-river-deep/80 data-[pending=true]:bg-[color-mix(in_srgb,var(--color-river-deep)_8%,var(--material-panel))] data-[pending=true]:shadow-[0_0_24px_color-mix(in_srgb,var(--color-river-deep)_24%,transparent)] data-[pending=true]:ring-2 data-[pending=true]:ring-[color-mix(in_srgb,var(--color-river-deep)_22%,transparent)] data-[run-status=error]:border-danger data-[run-status=ok]:border-[color-mix(in_srgb,var(--color-success)_65%,var(--line-subtle))] data-[run-status=skipped]:opacity-40 data-[run-status=suspended]:border-[var(--color-warning)] data-[run-status=suspended]:ring-2 data-[run-status=suspended]:ring-[color-mix(in_srgb,var(--color-warning)_28%,transparent)] data-[selected=true]:border-river-deep data-[selected=true]:shadow-[0_10px_28px_color-mix(in_srgb,var(--color-river-deep)_16%,transparent)] data-[selected=true]:ring-2 data-[selected=true]:ring-[color-mix(in_srgb,var(--color-river-deep)_20%,transparent)]"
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
                    class={`inline-grid size-7 flex-none place-items-center rounded-lg [&_svg]:size-3.5 ${visual.tile} ${isPending() ? "animate-pulse" : ""}`}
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
                when={isPending()}
                fallback={
                  <Show
                    when={runStatus() !== "idle"}
                    fallback={
                      <Show when={visual.dotColor}>
                        {(dot) => <span class={`size-1.5 flex-none rounded-full ${dot()}`} />}
                      </Show>
                    }
                  >
                    <span
                      class={`flex-none rounded-pill px-1.5 py-0.5 font-mono text-[9.5px] font-semibold ${RUN_STATUS_PILL[runStatus()] ?? "bg-code text-ink-faint"}`}
                    >
                      {runStatusLabel(runStatus(), runStep()?.durationMs)}
                    </span>
                  </Show>
                }
              >
                <span class="inline-flex flex-none items-center gap-1 rounded-pill bg-accent px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-river-deep">
                  <span class="size-1.5 animate-pulse rounded-full bg-river-deep" />
                  <span>Building</span>
                </span>
              </Show>
            </div>

            <div class="flex items-center justify-between gap-2 border-t border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_3.5%,transparent)] px-3 py-1.5">
              <span
                class={`truncate rounded-xs border px-1.5 py-0.5 font-mono text-[10px] ${
                  isPending()
                    ? "border-river-deep/35 bg-accent/60 text-river-deep"
                    : "border-line-subtle/70 bg-card/75 text-ink-soft"
                }`}
              >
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

  const listeners: Array<[EventTarget, string, EventListener, AddEventListenerOptions?]> = [
    [scroller, "mousedown", onDown as EventListener],
    [scroller, "wheel", onWheel as EventListener, { passive: false }],
    [window, "mousemove", onMove as EventListener],
    [window, "mouseup", onUp as EventListener],
    [window, "keydown", onKeyDown as EventListener],
  ];
  for (const [target, event, handler, opts] of listeners)
    target.addEventListener(event, handler, opts);
  return () => {
    for (const [target, event, handler] of listeners) target.removeEventListener(event, handler);
  };
}

const DOCK_TAB_BTN =
  "inline-flex cursor-pointer items-center gap-1 rounded-pill border-0 bg-transparent px-2 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-code hover:text-ink data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3";
const DOCK_ZOOM_BTN =
  "inline-grid size-6.5 cursor-pointer place-items-center rounded-pill border-0 bg-transparent font-mono text-xs text-ink-muted hover:bg-code hover:text-ink";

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
      <button type="button" class={DOCK_ZOOM_BTN} aria-label="Zoom out" onClick={props.onZoomOut}>
        −
      </button>
      <button
        type="button"
        class="cursor-pointer rounded-pill border-0 bg-transparent px-2 py-0.5 font-mono text-[11px] tabular-nums text-ink hover:bg-code"
        onClick={props.onZoomReset}
      >
        {Math.round(props.zoom * 100)}%
      </button>
      <button type="button" class={DOCK_ZOOM_BTN} aria-label="Zoom in" onClick={props.onZoomIn}>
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
          class={DOCK_TAB_BTN}
          onClick={() => props.onToggleTab("run")}
        >
          <Icon name="play" />
          <span>{t("desktop.agentsWorkflowTabRun")}</span>
        </button>
      </Show>
      <button
        type="button"
        data-active={props.inspectorOpen && props.inspectorTab === "code" ? "true" : "false"}
        class={DOCK_TAB_BTN}
        onClick={() => props.onToggleTab("code")}
      >
        <Icon name="ide" />
        <span>{t("desktop.agentsWorkflowToggleCode")}</span>
      </button>
    </div>
  );
}
