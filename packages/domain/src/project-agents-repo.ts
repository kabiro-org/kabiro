import {
  type AgentReasoningEffort,
  DEFAULT_AGENT_CAPABILITIES,
  extractMastraRoot,
  isMastraCandidatePath,
  normalizeProjectAgentCapabilities,
  PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES,
  type ProjectAgentCapabilities,
  type ProjectAgentKnowledgeDoc,
  type ProjectAgentSkill,
  type RepoAgentSummary,
  type RepoProcessorSummary,
  type RepoScorerSummary,
  type RepoToolSummary,
  type RepoWorkflowNode,
  type RepoWorkflowSummary,
  slugifyAgentName,
} from "./project-agents";

type RepoFile = { path: string; content: string };
type StepDef = {
  id: string;
  description?: string;
  kind: RepoWorkflowNode["kind"];
  line: number;
  snippet: string;
  referencedAgentId?: string;
};

const CODE_FILE_RE = /\.(?:ts|tsx|js|mjs)$/;
const fileStem = (path: string, fallback: string) =>
  path
    .split("/")
    .pop()
    ?.replace(/\.\w+$/, "") ?? fallback;
const strField = (source: string, key: string) =>
  source.match(new RegExp(`\\b${key}\\s*:\\s*["'\`]([^"'\`]+)["'\`]`))?.[1];
const lineNumberAt = (source: string, index: number) => source.slice(0, index).split("\n").length;

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function extractBalancedBlock(source: string, startIndex: number, maxChars = 1400): string {
  const open = source.indexOf("{", startIndex);
  if (open === -1) return source.slice(startIndex, startIndex + 240);
  let depth = 0;
  let end = open;
  for (let i = open; i < source.length && i - open < maxChars; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  return source
    .slice(startIndex, end > open ? end : Math.min(source.length, open + maxChars))
    .trim();
}

const classifyStepKind = (snippet: string): RepoWorkflowNode["kind"] =>
  /\bsuspend\s*\(/.test(snippet)
    ? "suspend"
    : /\.generate\s*\(|\.stream\s*\(|getAgent\s*\(/.test(snippet)
      ? "agent"
      : /\bexecute\s*:/.test(snippet) && /fetch\s*\(|tool/i.test(snippet)
        ? "tool"
        : "step";

function collectStepDefs(content: string): Map<string, StepDef> {
  const defs = new Map<string, StepDef>();
  for (const m of content.matchAll(/(?:const|export\s+const)\s+(\w+)\s*=\s*createStep\s*\(/g)) {
    const idx = m.index ?? 0;
    const varName = m[1] ?? "step";
    const snippet = extractBalancedBlock(content, idx);
    const description = strField(snippet, "description");
    const referencedAgentId = snippet.match(/\bgetAgent\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/)?.[1];
    defs.set(varName, {
      id: strField(snippet, "id") ?? varName,
      ...(description ? { description } : {}),
      kind: classifyStepKind(snippet),
      line: lineNumberAt(content, idx),
      snippet,
      ...(referencedAgentId ? { referencedAgentId } : {}),
    });
  }
  return defs;
}

const linkNodes = (nodes: RepoWorkflowNode[], fromIds: string[], toId: string) => {
  for (const fid of fromIds) {
    const node = nodes.find((n) => n.id === fid);
    if (node && !node.nextIds.includes(toId)) node.nextIds.push(toId);
  }
};

function ensureLinkedStep(
  nodes: RepoWorkflowNode[],
  prevIds: string[],
  id: string,
  def: StepDef | undefined,
  fallbackKind: RepoWorkflowNode["kind"],
  line: number,
  fallbackSnippet: string,
) {
  if (!nodes.some((n) => n.id === id)) {
    nodes.push({
      id,
      label: def?.id ?? id,
      ...(def?.description ? { description: def.description } : {}),
      kind: def?.kind ?? fallbackKind,
      nextIds: [],
      line: def?.line ?? line,
      codeSnippet: def?.snippet ?? fallbackSnippet,
      ...(def?.referencedAgentId ? { referencedAgentId: def.referencedAgentId } : {}),
    });
  }
  linkNodes(nodes, prevIds, id);
}

const stepVarsIn = (arg: string, defs: Map<string, StepDef>) =>
  [...arg.matchAll(/\b([A-Za-z_]\w*)\b/g)]
    .map((m) => m[1] ?? "")
    .filter((v) => v.length > 0 && defs.has(v));

function extractBranchCondition(arg: string, varName: string): string | undefined {
  const raw = arg
    .match(new RegExp(`=>\\s*([^,\\]]{1,60}),\\s*${varName}\\b`))?.[1]
    ?.replace(/\s+/g, " ")
    .trim();
  if (raw === "true") return "Default";
  return raw?.replace(/\b(?:inputData|getInitData\(\))\./g, "").slice(0, 28) || undefined;
}

function applyBranchOp(
  nodes: RepoWorkflowNode[],
  prev: string[],
  arg: string,
  index: number,
  line: number,
  defs: Map<string, StepDef>,
): string[] {
  const branchId = `branch-${index + 1}`;
  const edgeLabels: Record<string, string> = {};
  const branchNode: RepoWorkflowNode = {
    id: branchId,
    label: "Condition / Branch",
    kind: "branch",
    nextIds: [],
    line,
    codeSnippet: `.branch(${arg.slice(0, 600)})`,
  };
  nodes.push(branchNode);
  linkNodes(nodes, prev, branchId);
  const targets: string[] = [];
  for (const v of new Set(stepVarsIn(arg, defs))) {
    const def = defs.get(v);
    if (!def) continue;
    const cond = extractBranchCondition(arg, v);
    if (cond) edgeLabels[def.id] = cond;
    ensureLinkedStep(nodes, [branchId], def.id, def, def.kind, def.line, def.snippet);
    targets.push(def.id);
  }
  if (Object.keys(edgeLabels).length) branchNode.edgeLabels = edgeLabels;
  return targets.length ? targets : [branchId];
}

function applyWorkflowOp(
  nodes: RepoWorkflowNode[],
  prev: string[],
  method: string | undefined,
  arg: string,
  index: number,
  line: number,
  defs: Map<string, StepDef>,
): string[] {
  if (method === "then") {
    const varName = arg.match(/^([A-Za-z_]\w*)/)?.[1];
    const def = varName ? defs.get(varName) : undefined;
    const nodeId = def?.id ?? varName ?? `step-${index + 1}`;
    ensureLinkedStep(nodes, prev, nodeId, def, "step", line, `.then(${arg})`);
    return [nodeId];
  }
  if (method === "parallel") {
    const refs = stepVarsIn(arg, defs);
    return (refs.length ? refs : [`parallel-${index + 1}`]).map((v) => {
      const def = defs.get(v);
      const nodeId = def?.id ?? v;
      ensureLinkedStep(nodes, prev, nodeId, def, "parallel", line, `.parallel(${arg})`);
      return nodeId;
    });
  }
  if (method === "branch") return applyBranchOp(nodes, prev, arg, index, line, defs);
  return prev;
}

function parseWorkflow(
  file: RepoFile,
  mastraRoot: string,
  wfIdx: number,
  defs: Map<string, StepDef>,
): RepoWorkflowSummary {
  const tail = file.content.slice(wfIdx, wfIdx + 4000);
  const id = strField(tail, "id") ?? fileStem(file.path, "workflow");
  const nodes: RepoWorkflowNode[] = [
    {
      id: "__start__",
      label: "Trigger / Input",
      kind: "start",
      nextIds: [],
      line: lineNumberAt(file.content, wfIdx),
      codeSnippet: extractBalancedBlock(file.content, wfIdx, 500),
    },
  ];
  const commitIdx = tail.indexOf(".commit()");
  const chain = commitIdx === -1 ? tail : tail.slice(0, commitIdx + 9);
  const ops = [
    ...chain.matchAll(
      /\.(then|parallel|branch|dowhile|dountil)\s*\(([\s\S]*?)\)(?=\s*\.|\s*;|\s*$)/g,
    ),
  ];

  let prev = ["__start__"];
  for (const [i, op] of ops.entries()) {
    const line = lineNumberAt(file.content, wfIdx + (op.index ?? 0));
    prev = applyWorkflowOp(nodes, prev, op[1], (op[2] ?? "").trim(), i, line, defs);
  }

  if (nodes.length === 1 && defs.size > 0) {
    for (const def of defs.values()) {
      ensureLinkedStep(nodes, prev, def.id, def, def.kind, def.line, def.snippet);
      prev = [def.id];
    }
  }
  nodes.push({ id: "__end__", label: "Output", kind: "end", nextIds: [] });
  linkNodes(nodes, prev, "__end__");
  return {
    id,
    name: strField(tail, "description") || id,
    path: file.path,
    mastraRoot,
    nodes,
    sourceCode: file.content,
  };
}

function parseReasoning(source: string): AgentReasoningEffort | null {
  const raw = (strField(source, "reasoningEffort") ?? strField(source, "thinkingLevel"))
    ?.trim()
    .toLowerCase();
  return raw === "minimal" || raw === "low"
    ? "low"
    : raw === "medium" || raw === "high"
      ? raw
      : null;
}

function buildAgent(
  source: string,
  meta: {
    id: string;
    name: string;
    path: string;
    mastraRoot: string;
    instructions: string;
    skills?: ProjectAgentSkill[];
    knowledgeDocs?: ProjectAgentKnowledgeDoc[];
    capabilities?: ProjectAgentCapabilities;
    evals?: Array<{ name: string; prompt: string; expected: string }>;
  },
): RepoAgentSummary {
  return {
    id: meta.id,
    name: meta.name,
    description: strField(source, "description") ?? "",
    path: meta.path,
    mastraRoot: meta.mastraRoot,
    model: strField(source, "model") ?? null,
    reasoningEffort: parseReasoning(source),
    instructionsPreview: meta.instructions.slice(0, 400),
    instructions: meta.instructions,
    skills: meta.skills ?? [],
    knowledgeDocs: meta.knowledgeDocs ?? [],
    capabilities: meta.capabilities ?? { ...DEFAULT_AGENT_CAPABILITIES },
    evals: meta.evals ?? [],
    sourceCode: source,
  };
}

function parseFileBasedAgent(
  file: RepoFile,
  folder: string,
  mastraRoot: string,
  files: readonly RepoFile[],
  fileMap: ReadonlyMap<string, string>,
): RepoAgentSummary {
  const prefix = file.path.replace(/config\.(?:ts|js|mjs)$/, "");
  const skills: ProjectAgentSkill[] = [];
  const knowledgeDocs: ProjectAgentKnowledgeDoc[] = [];
  let evals: Array<{ name: string; prompt: string; expected: string }> = [];
  let capabilities: ProjectAgentCapabilities = { ...DEFAULT_AGENT_CAPABILITIES };

  for (const f of files) {
    if (!f.path.startsWith(prefix)) continue;
    const rel = f.path.slice(prefix.length);
    const sk = rel.match(/^skills\/([^/]+)\/SKILL\.md$/i)?.[1];
    if (sk) {
      const raw = f.content.trim();
      const fm = raw.match(/^---\s*\n[\s\S]*?\bname\s*:\s*(.+)\n[\s\S]*?---/)?.[1]?.trim();
      skills.push({
        id: `repo-skill-${sk}`,
        name: fm || sk,
        content: raw.replace(/^---\s*\n[\s\S]*?---\s*\n?/, "").trim(),
      });
      continue;
    }
    const doc = rel.match(/^knowledge\/([^/]+\.md)$/i)?.[1];
    if (doc) {
      const content = f.content.trim();
      knowledgeDocs.push({
        id: `repo-doc-${doc}`,
        name: doc,
        mediaType: "text/markdown",
        content: content.slice(0, PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES),
        bytes: content.length,
        addedAt: new Date(0).toISOString(),
      });
      continue;
    }
    if (rel === "evals.json") {
      const parsed = safeParseJson(f.content);
      if (Array.isArray(parsed))
        evals = parsed.filter((i): i is { name: string; prompt: string; expected: string } =>
          Boolean(
            i &&
              typeof i === "object" &&
              typeof i.name === "string" &&
              typeof i.prompt === "string" &&
              typeof i.expected === "string",
          ),
        );
    } else if (rel === "capabilities.json") {
      const parsed = safeParseJson(f.content);
      if (parsed !== undefined) capabilities = normalizeProjectAgentCapabilities(parsed);
    }
  }

  return buildAgent(file.content, {
    id: strField(file.content, "id") ?? folder,
    name: strField(file.content, "name") ?? folder,
    path: file.path,
    mastraRoot,
    instructions: (fileMap.get(`${prefix}instructions.md`) ?? "").trim(),
    skills,
    knowledgeDocs,
    capabilities,
    evals,
  });
}

function parseNamedComponents(
  file: RepoFile,
  mastraRoot: string,
  regex: RegExp,
  fallbackId: (match: RegExpMatchArray) => string,
  opts?: {
    existing?: readonly { id: string; mastraRoot: string }[];
    filter?: (snippet: string) => boolean;
    useNameField?: boolean;
  },
): RepoProcessorSummary[] {
  const found: RepoProcessorSummary[] = [];
  for (const m of file.content.matchAll(regex)) {
    const snippet = extractBalancedBlock(file.content, m.index ?? 0);
    if (opts?.filter && !opts.filter(snippet)) continue;
    const id = strField(snippet, "id") ?? fallbackId(m);
    if (
      opts?.existing &&
      (opts.existing.some((x) => x.id === id && x.mastraRoot === mastraRoot) ||
        found.some((x) => x.id === id && x.mastraRoot === mastraRoot))
    )
      continue;
    found.push({
      id,
      name: (opts?.useNameField !== false ? strField(snippet, "name") : undefined) ?? id,
      description: strField(snippet, "description") ?? "",
      path: file.path,
      mastraRoot,
      sourceCode: snippet,
    });
  }
  return found;
}

function collectMastraPackages(content: string, installedPkgs: Set<string>) {
  const parsed = safeParseJson(content) as
    | { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
    | undefined;
  for (const deps of [parsed?.dependencies, parsed?.devDependencies]) {
    if (!deps || typeof deps !== "object") continue;
    for (const pkg of Object.keys(deps))
      if (pkg.startsWith("@mastra/") || pkg.startsWith("@chat-adapter/")) installedPkgs.add(pkg);
  }
}

function parseInlineAgents(file: RepoFile, root: string): RepoAgentSummary[] {
  const agents: RepoAgentSummary[] = [];
  for (const m of file.content.matchAll(/new\s+Agent\s*\(\s*\{/g)) {
    const snippet = extractBalancedBlock(file.content, m.index ?? 0);
    if (/\{\s*\.\.\.\w+Config\b/.test(snippet)) continue;
    const idField = strField(snippet, "id");
    const name = strField(snippet, "name") ?? idField ?? file.path.split("/").pop() ?? "Agent";
    agents.push(
      buildAgent(snippet, {
        id: idField ?? slugifyAgentName(name),
        name,
        path: file.path,
        mastraRoot: root,
        instructions:
          snippet.match(/\binstructions\s*:\s*["'`]([\s\S]{1,1200}?)["'`]/)?.[1]?.trim() ?? "",
      }),
    );
  }
  return agents;
}

function parseMastraCodeFile(
  file: RepoFile,
  root: string,
  collectors: {
    repoAgents: RepoAgentSummary[];
    repoWorkflows: RepoWorkflowSummary[];
    repoTools: RepoToolSummary[];
    repoProcessors: RepoProcessorSummary[];
    repoScorers: RepoScorerSummary[];
  },
) {
  if (/new\s+Agent\s*\(/.test(file.content))
    collectors.repoAgents.push(...parseInlineAgents(file, root));
  if (
    /(?:^|\/)processors\//i.test(file.path) ||
    /\bsatisfies\s+Processor\b|\bprocessInput\s*\(|\bprocessOutputResult\s*\(/.test(file.content)
  ) {
    collectors.repoProcessors.push(
      ...parseNamedComponents(
        file,
        root,
        /(?:const|export\s+const)\s+(\w+)\s*=\s*\{/g,
        (m) => slugifyAgentName(m[1] ?? "processor"),
        {
          existing: collectors.repoProcessors,
          filter: (s) => /\b(?:processInput|processOutputResult|processOutputStream)\b/.test(s),
        },
      ),
    );
  }
  if (/createScorer\s*\(/.test(file.content)) {
    collectors.repoScorers.push(
      ...parseNamedComponents(
        file,
        root,
        /(?:const|export\s+const)\s+(\w+)\s*=\s*createScorer\s*\(/g,
        (m) => slugifyAgentName(m[1] ?? "scorer"),
        { existing: collectors.repoScorers },
      ),
    );
  }
  if (/createTool\s*\(/.test(file.content)) {
    const named = parseNamedComponents(
      file,
      root,
      /(?:const|export\s+const)\s+(\w+)\s*=\s*createTool\s*\(/g,
      (m) => m[1] ?? "tool",
      { useNameField: false },
    );
    collectors.repoTools.push(
      ...(named.length
        ? named
        : parseNamedComponents(file, root, /createTool\s*\(/g, () => fileStem(file.path, "tool"), {
            useNameField: false,
          })),
    );
  }
  if (/createWorkflow\s*\(/.test(file.content)) {
    const defs = collectStepDefs(file.content);
    for (const m of file.content.matchAll(/(?<!function\s+)\bcreateWorkflow\s*\(\s*\{/g))
      collectors.repoWorkflows.push(parseWorkflow(file, root, m.index ?? 0, defs));
  }
}

/** Statically parses Mastra files from a project repository (`src/mastra/**`) for Agents Studio. */
export function parseMastraRepoFiles(files: readonly RepoFile[]): {
  mastraRoots: string[];
  installedMastraPackages: string[];
  repoAgents: RepoAgentSummary[];
  repoWorkflows: RepoWorkflowSummary[];
  repoTools: RepoToolSummary[];
  repoProcessors: RepoProcessorSummary[];
  repoScorers: RepoScorerSummary[];
} {
  const mastraRoots = new Set<string>();
  const installedPkgs = new Set<string>();
  const collectors = {
    repoAgents: [] as RepoAgentSummary[],
    repoWorkflows: [] as RepoWorkflowSummary[],
    repoTools: [] as RepoToolSummary[],
    repoProcessors: [] as RepoProcessorSummary[],
    repoScorers: [] as RepoScorerSummary[],
  };
  const fileMap = new Map(files.map((f) => [f.path, f.content]));

  for (const f of files) {
    if (/(?:^|\/)package\.json$/i.test(f.path)) collectMastraPackages(f.content, installedPkgs);
    if (!isMastraCandidatePath(f.path)) continue;
    const root = extractMastraRoot(f.path);
    mastraRoots.add(root);
    const configFolder = f.path.match(
      /(?:^|\/)(?:src\/)?mastra\/agents\/([^/]+)\/config\.(?:ts|js|mjs)$/,
    )?.[1];
    if (configFolder) {
      collectors.repoAgents.push(parseFileBasedAgent(f, configFolder, root, files, fileMap));
      continue;
    }
    if (!CODE_FILE_RE.test(f.path)) continue;
    parseMastraCodeFile(f, root, collectors);
  }

  return {
    mastraRoots: [...mastraRoots].sort(),
    installedMastraPackages: [...installedPkgs].sort(),
    ...collectors,
  };
}
