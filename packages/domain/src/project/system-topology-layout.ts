import type {
  SystemNodeKind,
  SystemNodePosition,
  SystemTopologyEdge,
  SystemTopologyNode,
} from "./system-topology";

export const SYSTEM_NODE_WIDTH = 248;
export const SYSTEM_NODE_HEIGHT = 96;

export type PositionedSystemNode = {
  node: SystemTopologyNode;
  column: number;
  x: number;
  y: number;
};

export type PositionedSystemEdge = {
  edge: SystemTopologyEdge;
  from: PositionedSystemNode;
  to: PositionedSystemNode;
  path: string;
};

const KIND_COLUMN: Record<SystemNodeKind, number> = {
  release: 0,
  service: 1,
  workflow: 2,
  agent: 2,
  datastore: 3,
  mcp: 3,
};

export function layoutSystemTopologyGraph(
  nodes: readonly SystemTopologyNode[],
  edges: readonly SystemTopologyEdge[],
  customPositions?: Readonly<Record<string, SystemNodePosition>>,
): {
  positioned: PositionedSystemNode[];
  edges: PositionedSystemEdge[];
  width: number;
  height: number;
} {
  if (nodes.length === 0) {
    return { positioned: [], edges: [], width: 760, height: 340 };
  }

  const columns = new Map<number, SystemTopologyNode[]>();
  for (const node of nodes) {
    const col = KIND_COLUMN[node.kind] ?? 1;
    const list = columns.get(col) ?? [];
    list.push(node);
    columns.set(col, list);
  }

  const activeCols = [...columns.keys()].sort((a, b) => a - b);
  const padX = 56;
  const padY = 52;
  const colGap = 112;
  const rowGap = 32;

  const maxRows = Math.max(...activeCols.map((c) => columns.get(c)?.length ?? 1), 1);
  const contentHeight = maxRows * SYSTEM_NODE_HEIGHT + Math.max(0, maxRows - 1) * rowGap;
  let totalHeight = Math.max(380, contentHeight + padY * 2);
  let totalWidth = Math.max(
    820,
    padX * 2 + activeCols.length * SYSTEM_NODE_WIDTH + Math.max(0, activeCols.length - 1) * colGap,
  );

  const byId = new Map<string, PositionedSystemNode>();
  const positioned: PositionedSystemNode[] = [];

  activeCols.forEach((colKey, visualColIdx) => {
    const list = columns.get(colKey) ?? [];
    const colHeight = list.length * SYSTEM_NODE_HEIGHT + Math.max(0, list.length - 1) * rowGap;
    const startY = Math.round((totalHeight - colHeight) / 2);
    const defaultX = padX + visualColIdx * (SYSTEM_NODE_WIDTH + colGap);

    list.forEach((node, rowIdx) => {
      const override = customPositions?.[node.id];
      const x =
        override && Number.isFinite(override.x) ? Math.max(16, Math.round(override.x)) : defaultX;
      const y =
        override && Number.isFinite(override.y)
          ? Math.max(16, Math.round(override.y))
          : startY + rowIdx * (SYSTEM_NODE_HEIGHT + rowGap);
      totalWidth = Math.max(totalWidth, x + SYSTEM_NODE_WIDTH + padX);
      totalHeight = Math.max(totalHeight, y + SYSTEM_NODE_HEIGHT + padY);
      const item: PositionedSystemNode = {
        node,
        column: visualColIdx,
        x,
        y,
      };
      positioned.push(item);
      byId.set(node.id, item);
    });
  });

  const positionedEdges: PositionedSystemEdge[] = [];
  for (const edge of edges) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) continue;
    const x1 = from.x + SYSTEM_NODE_WIDTH;
    const y1 = from.y + SYSTEM_NODE_HEIGHT / 2;
    const x2 = to.x;
    const y2 = to.y + SYSTEM_NODE_HEIGHT / 2;
    const dx = Math.max(48, Math.abs(x2 - x1) * 0.42);
    const spansMultipleCols = Math.abs(to.column - from.column) > 1;
    const sameRow = Math.abs(y1 - y2) < SYSTEM_NODE_HEIGHT * 0.6;
    const arcY = spansMultipleCols && sameRow ? 92 : 0;
    const path = `M ${x1} ${y1} C ${x1 + dx} ${y1 - arcY}, ${x2 - dx} ${y2 - arcY}, ${x2} ${y2}`;
    positionedEdges.push({ edge, from, to, path });
  }

  return {
    positioned,
    edges: positionedEdges,
    width: totalWidth,
    height: totalHeight,
  };
}
