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

  const resourceRe =
    /(?:const|let|var|export\s+const)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*new\s+([A-Za-z_][A-Za-z0-9_.]*)\s*\(\s*["'`]([^"'`]+)["'`]/g;

  for (const file of repoFiles) {
    if (!/\.(?:ts|tsx|mts)$/i.test(file.path) || !isPulumiInfraPath(file.path)) continue;
    fileEntries.set(file.path, file.content);
    resourceRe.lastIndex = 0;
    for (const match of file.content.matchAll(resourceRe)) {
      const varName = match[1];
      const ctor = match[2];
      const resourceName = match[3];
      if (!varName || !ctor || !resourceName) continue;
      if (
        /^(?:URL|Date|Map|Set|Error|RegExp|Promise|pulumi\.Config|pulumi\.StackReference)$/.test(
          ctor,
        )
      ) {
        continue;
      }
      if (!ctor.includes(".")) continue;
      const isDatastore =
        PULUMI_DATASTORE_HINT.test(ctor) || PULUMI_DATASTORE_HINT.test(resourceName);
      const kind: "service" | "datastore" = isDatastore ? "datastore" : "service";
      const slug = slugifyAgentName(resourceName);
      const id = `${kind}:${slug}`;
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

  const edges: Array<{ from: string; to: string; label?: string }> = [];
  const edgeKeys = new Set<string>();
  for (const [filePath, content] of fileEntries) {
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
      const snippet = content.slice(node.matchIndex, endIdx);
      const depsMatch = /dependsOn\s*:\s*\[([^\]]+)\]/m.exec(snippet);
      if (depsMatch?.[1]) {
        for (const token of depsMatch[1].split(",")) {
          const depVar = token.trim();
          const depId = varToNodeId.get(depVar);
          if (depId && depId !== node.id) {
            const key = `${node.id}->${depId}`;
            if (!edgeKeys.has(key)) {
              edgeKeys.add(key);
              edges.push({ from: node.id, to: depId, label: "dependsOn" });
            }
          }
        }
      }
    }
  }

  return {
    nodes: internalNodes.map(({ matchIndex: _matchIndex, ...rest }) => rest),
    edges,
  };
}
