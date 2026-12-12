import { createMemo, createSignal, onCleanup } from "solid-js";
import type { ProjectAgentWorkflowStepState, RepoWorkflowNode } from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import {
  type GraphEdge,
  layoutWorkflowHorizontalDAG,
  type PositionedNode,
  type UnifiedAgentFlow,
} from "./agent-detail-helpers";
import {
  bindWorkflowCanvasEvents,
  WorkflowGraphEdges,
  WorkflowGraphNodes,
} from "./workflow-graph-canvas";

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
): RepoWorkflowNode | undefined {
  if (!current) return positioned[0]?.node;
  if (key === "ArrowRight") {
    const out = edges.find((e) => e.from.node.id === current.id);
    return out?.to.node;
  }
  if (key === "ArrowLeft") {
    const inc = edges.find((e) => e.to.node.id === current.id);
    return inc?.from.node;
  }
  const idx = positioned.findIndex((p) => p.node.id === current.id);
  if (idx < 0) return undefined;
  const nextIdx = key === "ArrowDown" ? idx + 1 : idx - 1;
  return positioned[Math.max(0, Math.min(positioned.length - 1, nextIdx))]?.node;
}

/**
 * Pure read-only architecture map of an agent's capabilities and flow.
 * Clicking any node selects and opens its configuration or source preview in the inspector.
 */
export function AgentFlowCanvas(props: {
  flow: UnifiedAgentFlow;
  agentSlug: string;
  selectedNodeId: string | undefined;
  runStepByNodeId: ReadonlyMap<string, ProjectAgentWorkflowStepState>;
  onSelectNode: (node: RepoWorkflowNode) => void;
}) {
  let scrollerEl: HTMLDivElement | undefined;
  let cleanupCanvasEvents: (() => void) | undefined;
  const [zoom, setZoom] = createSignal(0.85);
  const [panning, setPanning] = createSignal(false);
  const [hasFitted, setHasFitted] = createSignal(false);

  onCleanup(() => {
    cleanupCanvasEvents?.();
    cleanupCanvasEvents = undefined;
  });

  const layout = createMemo(() => layoutWorkflowHorizontalDAG(props.flow.nodes));

  function fitToViewport() {
    if (!scrollerEl) return;
    const { width, height } = layout();
    setZoom(computeFitZoom(scrollerEl, width, height));
    scrollerEl.scrollTo({ left: 0, top: 0 });
  }

  createChangeEffect(
    () => props.agentSlug,
    () => {
      setHasFitted(false);
    },
  );

  createChangeEffect(
    () => [layout(), hasFitted()] as const,
    ([{ width, height }, fitted]) => {
      if (fitted || !scrollerEl) return;
      queueMicrotask(() => {
        if (!scrollerEl) return;
        setZoom(computeFitZoom(scrollerEl, width, height));
        setHasFitted(true);
      });
    },
  );

  function selectNodeById(nodeId: string) {
    const match = layout().positioned.find((p) => p.node.id === nodeId)?.node;
    if (match) props.onSelectNode(match);
  }

  function bindCanvas(el: HTMLElement) {
    scrollerEl = el as HTMLDivElement;
    cleanupCanvasEvents?.();
    cleanupCanvasEvents = bindWorkflowCanvasEvents({
      scroller: el,
      getPanning: panning,
      setPanning,
      adjustZoom: (delta) =>
        setZoom((z) => Number(Math.max(0.28, Math.min(1.6, z + delta)).toFixed(2))),
      resolveArrowTarget: (key) => {
        const current = layout().positioned.find((p) => p.node.id === props.selectedNodeId)?.node;
        return resolveArrowNavigation(key, current, layout().positioned, layout().edges)?.id;
      },
      onSelectNode: selectNodeById,
    });
  }

  return (
    <div
      data-agent-flow-canvas="true"
      class="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[radial-gradient(color-mix(in_srgb,var(--color-ink)_11%,transparent)_1px,transparent_1px)] bg-[length:20px_20px]"
    >
      <section
        ref={bindCanvas}
        aria-label={t("desktop.agentsFlowToggle")}
        class={`relative flex min-h-0 flex-1 overflow-auto p-6 outline-none focus-visible:ring-1 focus-visible:ring-river-deep/50 ${
          panning() ? "cursor-grabbing select-none" : "cursor-grab"
        }`}
      >
        <div
          class="relative m-auto flex-none"
          style={{
            width: `${Math.round(layout().width * zoom())}px`,
            height: `${Math.round(layout().height * zoom())}px`,
          }}
        >
          <div
            class="relative origin-top-left"
            style={{
              width: `${layout().width}px`,
              height: `${layout().height}px`,
              transform: `scale(${zoom()})`,
            }}
          >
            <WorkflowGraphEdges
              width={layout().width}
              height={layout().height}
              edges={layout().edges}
              activeNodeId={props.selectedNodeId}
            />
            <WorkflowGraphNodes
              positioned={layout().positioned}
              activeNodeId={props.selectedNodeId}
              runStepByNodeId={props.runStepByNodeId}
              onSelectNode={selectNodeById}
            />
          </div>
        </div>
      </section>

      <div class="pointer-events-none absolute right-3 bottom-3 left-3 z-20 flex items-center justify-center">
        <div class="pointer-events-auto inline-flex items-center gap-1 rounded-pill border border-line-subtle bg-card/95 px-2 py-1 text-[11px] text-ink shadow-float backdrop-blur-sm">
          <button
            type="button"
            class="cursor-pointer rounded-pill border-0 bg-transparent px-1.5 py-0.5 text-ink-muted hover:bg-code hover:text-ink"
            aria-label="Zoom out"
            onClick={() => setZoom((z) => Number(Math.max(0.28, z - 0.1).toFixed(2)))}
          >
            −
          </button>
          <span class="min-w-9 text-center font-mono text-[10.5px] tabular-nums text-ink-muted">
            {Math.round(zoom() * 100)}%
          </span>
          <button
            type="button"
            class="cursor-pointer rounded-pill border-0 bg-transparent px-1.5 py-0.5 text-ink-muted hover:bg-code hover:text-ink"
            aria-label="Zoom in"
            onClick={() => setZoom((z) => Number(Math.min(1.6, z + 0.1).toFixed(2)))}
          >
            +
          </button>
          <span class="mx-0.5 h-3 w-px bg-line-subtle" aria-hidden="true" />
          <button
            type="button"
            class="cursor-pointer rounded-pill border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-code hover:text-ink"
            onClick={fitToViewport}
          >
            Fit
          </button>
        </div>
      </div>
    </div>
  );
}
