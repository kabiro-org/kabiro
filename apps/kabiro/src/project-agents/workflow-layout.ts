import type { RepoWorkflowNode } from "#domain/project/agents";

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

function buildIncomingAdjacency(
  nodes: readonly RepoWorkflowNode[],
  nodeMap: ReadonlyMap<string, RepoWorkflowNode>,
): Map<string, string[]> {
  const incoming = new Map<string, string[]>();
  for (const n of nodes) incoming.set(n.id, []);
  for (const n of nodes) {
    for (const target of n.nextIds) {
      if (nodeMap.has(target)) {
        incoming.get(target)?.push(n.id);
      }
    }
  }
  return incoming;
}

function relaxLayerDepthsOnce(
  nodes: readonly RepoWorkflowNode[],
  nodeMap: ReadonlyMap<string, RepoWorkflowNode>,
  depthMap: Map<string, number>,
): boolean {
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
}

function computeTopologicalDepths(
  nodes: readonly RepoWorkflowNode[],
  nodeMap: ReadonlyMap<string, RepoWorkflowNode>,
  incoming: ReadonlyMap<string, string[]>,
): Map<string, number> {
  // Longest-path topological layering (handles parallel fan-out + diamond joins cleanly)
  const depthMap = new Map<string, number>();
  const roots = nodes.filter((n) => (incoming.get(n.id)?.length ?? 0) === 0);
  const startNodes =
    roots.length > 0 ? roots : [nodes[0]].filter((n): n is RepoWorkflowNode => Boolean(n));

  for (const root of startNodes) depthMap.set(root.id, 0);

  const maxIterations = Math.max(nodes.length * 3, 12);
  for (let iter = 0; iter < maxIterations; iter += 1) {
    if (!relaxLayerDepthsOnce(nodes, nodeMap, depthMap)) break;
  }

  let fallbackDepth = Math.max(0, ...depthMap.values());
  for (const node of nodes) {
    if (!depthMap.has(node.id)) {
      fallbackDepth += 1;
      depthMap.set(node.id, fallbackDepth);
    }
  }
  return depthMap;
}

function averagePredecessorY(
  id: string,
  incoming: ReadonlyMap<string, string[]>,
  posById: ReadonlyMap<string, PositionedNode>,
): number {
  const preds = incoming.get(id) ?? [];
  const ys = preds.map((pid) => posById.get(pid)?.y).filter((v): v is number => v !== undefined);
  return ys.length > 0 ? ys.reduce((acc, v) => acc + v, 0) / ys.length : 0;
}

function buildPositionedNodes(params: {
  sortedDepths: readonly number[];
  layers: ReadonlyMap<number, RepoWorkflowNode[]>;
  incoming: ReadonlyMap<string, string[]>;
  canvasHeight: number;
}): { positioned: PositionedNode[]; posById: Map<string, PositionedNode> } {
  const { sortedDepths, layers, incoming, canvasHeight } = params;
  const positioned: PositionedNode[] = [];
  const posById = new Map<string, PositionedNode>();

  for (let colIdx = 0; colIdx < sortedDepths.length; colIdx += 1) {
    const depth = sortedDepths[colIdx];
    if (depth === undefined) continue;
    const layerNodes = [...(layers.get(depth) ?? [])];

    // Barycenter sort by predecessors' y to minimize edge crossings
    if (colIdx > 0 && layerNodes.length > 1) {
      layerNodes.sort(
        (a, b) =>
          averagePredecessorY(a.id, incoming, posById) -
          averagePredecessorY(b.id, incoming, posById),
      );
    }

    const totalColHeight = (layerNodes.length - 1) * ROW_GAP_Y + NODE_HEIGHT;
    const startY = Math.max(PAD_Y, (canvasHeight - totalColHeight) / 2);
    const x = PAD_X + colIdx * LAYER_GAP_X;

    for (let rowIdx = 0; rowIdx < layerNodes.length; rowIdx += 1) {
      const node = layerNodes[rowIdx];
      if (!node) continue;
      const item: PositionedNode = {
        node,
        x,
        y: startY + rowIdx * ROW_GAP_Y,
        layer: colIdx,
      };
      positioned.push(item);
      posById.set(node.id, item);
    }
  }
  return { positioned, posById };
}

function buildGraphEdges(
  positioned: readonly PositionedNode[],
  posById: ReadonlyMap<string, PositionedNode>,
): GraphEdge[] {
  const edges: GraphEdge[] = [];
  for (const item of positioned) {
    for (const nextId of item.node.nextIds) {
      const target = posById.get(nextId);
      if (target) {
        edges.push({
          id: `${item.node.id}->${target.node.id}`,
          from: item,
          to: target,
          label: item.node.edgeLabels?.[nextId],
        });
      }
    }
  }
  return edges;
}

export function layoutWorkflowHorizontalDAG(nodes: readonly RepoWorkflowNode[]): {
  positioned: PositionedNode[];
  edges: GraphEdge[];
  width: number;
  height: number;
} {
  if (nodes.length === 0) return { positioned: [], edges: [], width: 480, height: 240 };

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const incoming = buildIncomingAdjacency(nodes, nodeMap);
  const depthMap = computeTopologicalDepths(nodes, nodeMap, incoming);

  const layers = new Map<number, RepoWorkflowNode[]>();
  for (const node of nodes) {
    const d = depthMap.get(node.id) ?? 0;
    const list = layers.get(d) ?? [];
    list.push(node);
    layers.set(d, list);
  }

  const sortedDepths = [...layers.keys()].sort((a, b) => a - b);
  const maxRows = Math.max(1, ...sortedDepths.map((d) => layers.get(d)?.length ?? 1));
  const canvasWidth = Math.max(
    640,
    PAD_X * 2 + (sortedDepths.length - 1) * LAYER_GAP_X + NODE_WIDTH,
  );
  const canvasHeight = Math.max(340, PAD_Y * 2 + (maxRows - 1) * ROW_GAP_Y + NODE_HEIGHT);

  const { positioned, posById } = buildPositionedNodes({
    sortedDepths,
    layers,
    incoming,
    canvasHeight,
  });
  const edges = buildGraphEdges(positioned, posById);

  return { positioned, edges, width: canvasWidth, height: canvasHeight };
}
