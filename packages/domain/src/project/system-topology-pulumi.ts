import { slugifyAgentName } from "./agents";

const IGNORED_PATH = /(?:^|\/)(?:node_modules|dist|build|\.git|\.next|coverage)(?:\/|$)/i;

export function isPulumiInfraPath(path: string): boolean {
  if (IGNORED_PATH.test(path)) return false;
  return (
    /(?:^|\/)infra\/.+\.(?:ts|tsx|mts)$/i.test(path) ||
    /(?:^|\/)pulumi\/.+\.(?:ts|tsx|mts)$/i.test(path) ||
    /(?:^|\/)Pulumi\.ya?ml$/i.test(path)
  );
}

const PULUMI_DATASTORE_HINT =
  /(?:rds|postgres|sql|database|redis|elasticache|cache|queue|sqs|pubsub|bucket|storage|s3|dynamodb|cosmos|mongo|kafka|nats|kv|d1|r2|statefulset)/i;

type ParsedPulumiNode = {
  id: string;
  varName: string;
  kind: "service" | "datastore";
  label: string;
  typeLabel: string;
  repoPath: string;
  matchIndex: number;
};

const IGNORED_PULUMI_CTOR =
  /^(?:URL|Date|Map|Set|Error|RegExp|Promise|pulumi\.Config|pulumi\.StackReference)$/;

const PULUMI_RESOURCE_RE =
  /(?:const|let|var|export\s+const)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*new\s+([A-Za-z_][A-Za-z0-9_.]*)\s*\(\s*["'`]([^"'`]+)["'`]/g;

function collectFilePulumiNodes(
  file: { path: string; content: string },
  internalNodes: ParsedPulumiNode[],
  varToNodeId: Map<string, string>,
): void {
  PULUMI_RESOURCE_RE.lastIndex = 0;
  for (const match of file.content.matchAll(PULUMI_RESOURCE_RE)) {
    const varName = match[1];
    const ctor = match[2];
    const resourceName = match[3];
    if (!varName || !ctor || !resourceName) continue;
    if (!ctor.includes(".") || IGNORED_PULUMI_CTOR.test(ctor)) continue;
    const isDatastore =
      PULUMI_DATASTORE_HINT.test(ctor) || PULUMI_DATASTORE_HINT.test(resourceName);
    const kind: "service" | "datastore" = isDatastore ? "datastore" : "service";
    const id = `${kind}:${slugifyAgentName(resourceName)}`;
    if (!varToNodeId.has(varName)) {
      varToNodeId.set(varName, id);
    }
    if (!internalNodes.some((n) => n.id === id)) {
      internalNodes.push({
        id,
        varName,
        kind,
        label: resourceName,
        typeLabel: ctor,
        repoPath: file.path,
        matchIndex: match.index ?? 0,
      });
    }
  }
}

function collectSnippetDependsOnEdges(
  nodeId: string,
  snippet: string,
  varToNodeId: ReadonlyMap<string, string>,
  edgeKeys: Set<string>,
  edges: Array<{ from: string; to: string; label?: string }>,
): void {
  const depsMatch = /dependsOn\s*:\s*\[([^\]]+)\]/m.exec(snippet);
  if (!depsMatch?.[1]) return;
  for (const token of depsMatch[1].split(",")) {
    const depId = varToNodeId.get(token.trim());
    if (!depId || depId === nodeId) continue;
    const key = `${nodeId}->${depId}`;
    if (edgeKeys.has(key)) continue;
    edgeKeys.add(key);
    edges.push({ from: nodeId, to: depId, label: "dependsOn" });
  }
}

function collectFilePulumiEdges(
  filePath: string,
  content: string,
  internalNodes: readonly ParsedPulumiNode[],
  varToNodeId: ReadonlyMap<string, string>,
  edgeKeys: Set<string>,
  edges: Array<{ from: string; to: string; label?: string }>,
): void {
  const fileNodes = internalNodes
    .filter((n) => n.repoPath === filePath)
    .sort((a, b) => a.matchIndex - b.matchIndex);
  for (let i = 0; i < fileNodes.length; i += 1) {
    const node = fileNodes[i];
    if (!node) continue;
    const nextNode = fileNodes[i + 1];
    const endIdx = nextNode
      ? nextNode.matchIndex
      : Math.min(content.length, node.matchIndex + 2400);
    collectSnippetDependsOnEdges(
      node.id,
      content.slice(node.matchIndex, endIdx),
      varToNodeId,
      edgeKeys,
      edges,
    );
  }
}

export function parsePulumiInfraResources(
  repoFiles: ReadonlyArray<{ path: string; content: string }>,
): {
  nodes: Array<{
    id: string;
    varName: string;
    kind: "service" | "datastore";
    label: string;
    typeLabel: string;
    repoPath: string;
  }>;
  edges: Array<{ from: string; to: string; label?: string }>;
} {
  const internalNodes: ParsedPulumiNode[] = [];
  const varToNodeId = new Map<string, string>();
  const fileEntries = new Map<string, string>();

  for (const file of repoFiles) {
    if (!/\.(?:ts|tsx|mts)$/i.test(file.path) || !isPulumiInfraPath(file.path)) continue;
    fileEntries.set(file.path, file.content);
    collectFilePulumiNodes(file, internalNodes, varToNodeId);
  }

  const edges: Array<{ from: string; to: string; label?: string }> = [];
  const edgeKeys = new Set<string>();
  for (const [filePath, content] of fileEntries) {
    collectFilePulumiEdges(filePath, content, internalNodes, varToNodeId, edgeKeys, edges);
  }

  return {
    nodes: internalNodes.map(({ matchIndex: _matchIndex, ...rest }) => rest),
    edges,
  };
}
