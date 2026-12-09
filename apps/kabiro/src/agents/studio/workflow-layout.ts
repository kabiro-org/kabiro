import type { RepoWorkflowNode } from "#domain/project-agents";

export const NODE_WIDTH = 248;
export const NODE_HEIGHT = 84;
const LAYER_GAP_X = 348;
const ROW_GAP_Y = 116;
const PAD_X = 48;
const PAD_Y = 48;

export type PositionedNode = {
  node: RepoWorkflowNode;
  x: number;
  y: number;
  layer: number;
};

export type GraphEdge = {
  id: string;
  from: PositionedNode;
  to: PositionedNode;
  label?: string | undefined;
};

export function cubicPoint(tVal: number, p0: number, p1: number, p2: number, p3: number): number {
  const u = 1 - tVal;
  return (
    u * u * u * p0 + 3 * u * u * tVal * p1 + 3 * u * tVal * tVal * p2 + tVal * tVal * tVal * p3
  );
}

function computeDepthLayers(
  nodes: readonly RepoWorkflowNode[],
  nodeMap: ReadonlyMap<string, RepoWorkflowNode>,
  incoming: ReadonlyMap<string, string[]>,
): Map<number, RepoWorkflowNode[]> {
  const depthMap = new Map<string, number>();
  const roots = nodes.filter((n) => (incoming.get(n.id)?.length ?? 0) === 0);
  for (const root of roots.length > 0 ? roots : nodes.slice(0, 1)) depthMap.set(root.id, 0);

  const relaxOnce = () => {
    let changed = false;
    for (const node of nodes) {
      const currentDepth = depthMap.get(node.id);
      if (currentDepth === undefined) continue;
      for (const nextId of node.nextIds) {
        if (!nodeMap.has(nextId) || nextId === node.id) continue;
        const proposed = currentDepth + 1;
        if (proposed > (depthMap.get(nextId) ?? -1) && proposed <= nodes.length) {
          depthMap.set(nextId, proposed);
          changed = true;
        }
      }
    }
    return changed;
  };
  for (let iter = 0; iter < Math.max(nodes.length * 3, 12) && relaxOnce(); iter += 1) {}

  let fallbackDepth = Math.max(0, ...depthMap.values());
  for (const node of nodes) if (!depthMap.has(node.id)) depthMap.set(node.id, ++fallbackDepth);

  const layers = new Map<number, RepoWorkflowNode[]>();
  for (const node of nodes) {
    const d = depthMap.get(node.id) ?? 0;
    const list = layers.get(d) ?? [];
    list.push(node);
    layers.set(d, list);
  }
  return layers;
}

export function layoutWorkflowHorizontalDAG(nodes: readonly RepoWorkflowNode[]): {
  positioned: PositionedNode[];
  edges: GraphEdge[];
  width: number;
  height: number;
} {
  if (nodes.length === 0) return { positioned: [], edges: [], width: 480, height: 240 };

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const n of nodes) {
    for (const target of n.nextIds) if (nodeMap.has(target)) incoming.get(target)?.push(n.id);
  }

  const layers = computeDepthLayers(nodes, nodeMap, incoming);
  const sortedDepths = [...layers.keys()].sort((a, b) => a - b);
  const maxRows = Math.max(1, ...sortedDepths.map((d) => layers.get(d)?.length ?? 1));
  const width = Math.max(640, PAD_X * 2 + (sortedDepths.length - 1) * LAYER_GAP_X + NODE_WIDTH);
  const height = Math.max(340, PAD_Y * 2 + (maxRows - 1) * ROW_GAP_Y + NODE_HEIGHT);

  const positioned: PositionedNode[] = [];
  const posById = new Map<string, PositionedNode>();
  const avgPredY = (id: string) => {
    const ys = (incoming.get(id) ?? [])
      .map((pid) => posById.get(pid)?.y)
      .filter((v): v is number => v !== undefined);
    return ys.length > 0 ? ys.reduce((acc, v) => acc + v, 0) / ys.length : 0;
  };

  sortedDepths.forEach((depth, colIdx) => {
    const layerNodes = [...(layers.get(depth) ?? [])];
    if (colIdx > 0 && layerNodes.length > 1) {
      layerNodes.sort((a, b) => avgPredY(a.id) - avgPredY(b.id));
    }
    const startY = Math.max(
      PAD_Y,
      (height - ((layerNodes.length - 1) * ROW_GAP_Y + NODE_HEIGHT)) / 2,
    );
    layerNodes.forEach((node, rowIdx) => {
      const item: PositionedNode = {
        node,
        x: PAD_X + colIdx * LAYER_GAP_X,
        y: startY + rowIdx * ROW_GAP_Y,
        layer: colIdx,
      };
      positioned.push(item);
      posById.set(node.id, item);
    });
  });

  const edges: GraphEdge[] = positioned.flatMap((item) =>
    item.node.nextIds.flatMap((nextId) => {
      const target = posById.get(nextId);
      return target
        ? [
            {
              id: `${item.node.id}->${target.node.id}`,
              from: item,
              to: target,
              label: item.node.edgeLabels?.[nextId],
            },
          ]
        : [];
    }),
  );

  return { positioned, edges, width, height };
}
