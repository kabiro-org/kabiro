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
  if (nodes.length === 0) return { positioned: [], edges: [], width: 760, height: 340 };

  const columns = new Map<number, SystemTopologyNode[]>();
  for (const node of nodes) {
    const col = KIND_COLUMN[node.kind] ?? 1;
    columns.set(col, [...(columns.get(col) ?? []), node]);
  }

  const activeCols = [...columns.keys()].sort((a, b) => a - b);
  const [padX, padY, colGap, rowGap] = [56, 52, 112, 32];
  const span = (count: number, size: number, gap: number) =>
    count * size + Math.max(0, count - 1) * gap;

  const maxRows = Math.max(...activeCols.map((c) => columns.get(c)?.length ?? 1), 1);
  let totalHeight = Math.max(380, span(maxRows, SYSTEM_NODE_HEIGHT, rowGap) + padY * 2);
  let totalWidth = Math.max(820, padX * 2 + span(activeCols.length, SYSTEM_NODE_WIDTH, colGap));

  const byId = new Map<string, PositionedSystemNode>();
  const positioned: PositionedSystemNode[] = [];

  activeCols.forEach((colKey, visualColIdx) => {
    const list = columns.get(colKey) ?? [];
    const startY = Math.round((totalHeight - span(list.length, SYSTEM_NODE_HEIGHT, rowGap)) / 2);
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
      const item: PositionedSystemNode = { node, column: visualColIdx, x, y };
      positioned.push(item);
      byId.set(node.id, item);
    });
  });

  const positionedEdges = edges.flatMap((edge) => {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) return [];
    const [x1, y1] = [from.x + SYSTEM_NODE_WIDTH, from.y + SYSTEM_NODE_HEIGHT / 2];
    const [x2, y2] = [to.x, to.y + SYSTEM_NODE_HEIGHT / 2];
    const dx = Math.max(48, Math.abs(x2 - x1) * 0.42);
    const arcY =
      Math.abs(to.column - from.column) > 1 && Math.abs(y1 - y2) < SYSTEM_NODE_HEIGHT * 0.6
        ? 92
        : 0;
    return [
      {
        edge,
        from,
        to,
        path: `M ${x1} ${y1} C ${x1 + dx} ${y1 - arcY}, ${x2 - dx} ${y2 - arcY}, ${x2} ${y2}`,
      },
    ];
  });

  return { positioned, edges: positionedEdges, width: totalWidth, height: totalHeight };
}
