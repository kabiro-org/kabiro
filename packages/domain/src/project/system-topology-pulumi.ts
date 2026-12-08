import { IGNORED_REPO_PATH } from "../schema-primitives";
import { slugifyAgentName } from "./agents";

export const isPulumiInfraPath = (path: string): boolean =>
  !IGNORED_REPO_PATH.test(path) &&
  (/(?:^|\/)(?:infra|pulumi)\/.+\.(?:ts|tsx|mts)$/i.test(path) ||
    /(?:^|\/)Pulumi\.ya?ml$/i.test(path));

const PULUMI_DATASTORE_HINT =
  /(?:rds|postgres|sql|database|redis|elasticache|cache|queue|sqs|pubsub|bucket|storage|s3|dynamodb|cosmos|mongo|kafka|nats|kv|d1|r2|statefulset)/i;
const IGNORED_PULUMI_CTOR =
  /^(?:URL|Date|Map|Set|Error|RegExp|Promise|pulumi\.Config|pulumi\.StackReference)$/;
const PULUMI_RESOURCE_RE =
  /(?:const|let|var|export\s+const)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*new\s+([A-Za-z_][A-Za-z0-9_.]*)\s*\(\s*["'`]([^"'`]+)["'`]/g;

type ParsedPulumiNode = {
  id: string;
  varName: string;
  kind: "service" | "datastore";
  label: string;
  typeLabel: string;
  repoPath: string;
  matchIndex: number;
};

function collectFilePulumiNodes(
  file: { path: string; content: string },
  internalNodes: ParsedPulumiNode[],
  varToNodeId: Map<string, string>,
): void {
  for (const match of file.content.matchAll(PULUMI_RESOURCE_RE)) {
    const [, varName, ctor, resourceName] = match;
    if (!varName || !ctor || !resourceName || !ctor.includes(".") || IGNORED_PULUMI_CTOR.test(ctor))
      continue;
    const kind: "service" | "datastore" =
      PULUMI_DATASTORE_HINT.test(ctor) || PULUMI_DATASTORE_HINT.test(resourceName)
        ? "datastore"
        : "service";
    const id = `${kind}:${slugifyAgentName(resourceName)}`;
    if (!varToNodeId.has(varName)) varToNodeId.set(varName, id);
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

function collectFileEdges(
  content: string,
  fileNodes: readonly ParsedPulumiNode[],
  varToNodeId: ReadonlyMap<string, string>,
  edgeKeys: Set<string>,
  edges: Array<{ from: string; to: string; label?: string }>,
): void {
  for (let i = 0; i < fileNodes.length; i += 1) {
    const node = fileNodes[i];
    if (!node) continue;
    const endIdx = fileNodes[i + 1]?.matchIndex ?? Math.min(content.length, node.matchIndex + 2400);
    const deps = /dependsOn\s*:\s*\[([^\]]+)\]/m.exec(content.slice(node.matchIndex, endIdx))?.[1];
    if (!deps) continue;
    for (const token of deps.split(",")) {
      const depId = varToNodeId.get(token.trim());
      const key = `${node.id}->${depId}`;
      if (!depId || depId === node.id || edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      edges.push({ from: node.id, to: depId, label: "dependsOn" });
    }
  }
}

export function parsePulumiInfraResources(
  repoFiles: ReadonlyArray<{ path: string; content: string }>,
): {
  nodes: Array<Omit<ParsedPulumiNode, "matchIndex">>;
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
    const fileNodes = internalNodes
      .filter((n) => n.repoPath === filePath)
      .sort((a, b) => a.matchIndex - b.matchIndex);
    collectFileEdges(content, fileNodes, varToNodeId, edgeKeys, edges);
  }

  return { nodes: internalNodes.map(({ matchIndex: _, ...rest }) => rest), edges };
}
