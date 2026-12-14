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
  label: string;
  description?: string | undefined;
  kind: RepoWorkflowNode["kind"];
  line: number;
  snippet: string;
  referencedAgentId?: string | undefined;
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
  const openBrace = source.indexOf("{", startIndex);
  if (openBrace === -1) return source.slice(startIndex, startIndex + 240);
  let depth = 0;
  let end = openBrace;
  for (let i = openBrace; i < source.length && i - openBrace < maxChars; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  return source
    .slice(startIndex, end > openBrace ? end : Math.min(source.length, openBrace + maxChars))
    .trim();
}

function classifyStepKind(snippet: string): RepoWorkflowNode["kind"] {
  if (/\bsuspend\s*\(/.test(snippet)) return "suspend";
  if (/\.generate\s*\(|\.stream\s*\(|getAgent\s*\(/.test(snippet)) return "agent";
  return /\bexecute\s*:/.test(snippet) && /fetch\s*\(|tool/i.test(snippet) ? "tool" : "step";
}

function collectWorkflowStepDefs(content: string): Map<string, StepDef> {
  const stepDefs = new Map<string, StepDef>();
  for (const match of content.matchAll(/(?:const|export\s+const)\s+(\w+)\s*=\s*createStep\s*\(/g)) {
    const idx = match.index ?? 0;
    const varName = match[1] ?? "step";
    const snippet = extractBalancedBlock(content, idx);
    const id = strField(snippet, "id") ?? varName;
    const description = strField(snippet, "description");
    const referencedAgentId = snippet.match(/\bgetAgent\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/)?.[1];
    stepDefs.set(varName, {
      id,
      label: id,
      ...(description ? { description } : {}),
      kind: classifyStepKind(snippet),
      line: lineNumberAt(content, idx),
      snippet,
      ...(referencedAgentId ? { referencedAgentId } : {}),
    });
  }
  return stepDefs;
}

function linkNodes(nodes: RepoWorkflowNode[], fromIds: string[], toId: string): void {
  for (const fid of fromIds) {
    const node = nodes.find((n) => n.id === fid);
    if (node && !node.nextIds.includes(toId)) node.nextIds.push(toId);
  }
}

function ensureLinkedStep(
  nodes: RepoWorkflowNode[],
  prevIds: string[],
  nodeId: string,
  def: StepDef | undefined,
  fallbackKind: RepoWorkflowNode["kind"],
  opLine: number,
  fallbackSnippet: string,
): void {
  if (!nodes.some((n) => n.id === nodeId)) {
    nodes.push({
      id: nodeId,
      label: def?.label ?? nodeId,
      ...(def?.description ? { description: def.description } : {}),
      kind: def?.kind ?? fallbackKind,
      nextIds: [],
      line: def?.line ?? opLine,
      codeSnippet: def?.snippet ?? fallbackSnippet,
      ...(def?.referencedAgentId ? { referencedAgentId: def.referencedAgentId } : {}),
    });
  }
  linkNodes(nodes, prevIds, nodeId);
}

const referencedStepVars = (arg: string, stepDefs: Map<string, StepDef>) =>
  [...arg.matchAll(/\b([A-Za-z_]\w*)\b/g)]
    .map((m) => m[1] ?? "")
    .filter((v) => v.length > 0 && stepDefs.has(v));

function applyBranchOp(
  nodes: RepoWorkflowNode[],
  prevIds: string[],
  arg: string,
  index: number,
  opLine: number,
  stepDefs: Map<string, StepDef>,
): string[] {
  const branchId = `branch-${index + 1}`;
  const edgeLabels: Record<string, string> = {};
  const branchNode: RepoWorkflowNode = {
    id: branchId,
    label: "Condition / Branch",
    kind: "branch",
    nextIds: [],
    line: opLine,
    codeSnippet: `.branch(${arg.slice(0, 600)})`,
  };
  nodes.push(branchNode);
  linkNodes(nodes, prevIds, branchId);
  const refs = referencedStepVars(arg, stepDefs);
  if (!refs.length) return [branchId];
  const branchTargets: string[] = [];
  for (const varName of new Set(refs)) {
    const def = stepDefs.get(varName);
    if (!def) continue;
    const rawCond = arg
      .match(new RegExp(`=>\\s*([^,\\]]{1,60}),\\s*${varName}\\b`))?.[1]
      ?.replace(/\s+/g, " ")
      .trim();
    const cleanCond =
      rawCond === "true"
        ? "Default"
        : rawCond?.replace(/\b(?:inputData|getInitData\(\))\./g, "").slice(0, 28) || undefined;
    if (cleanCond) edgeLabels[def.id] = cleanCond;
    ensureLinkedStep(nodes, [branchId], def.id, def, def.kind, def.line, def.snippet);
    branchTargets.push(def.id);
  }
  if (Object.keys(edgeLabels).length > 0) branchNode.edgeLabels = edgeLabels;
  return branchTargets;
}

function parseSingleWorkflow(
  file: RepoFile,
  mastraRoot: string,
  wfIdx: number,
  stepDefs: Map<string, StepDef>,
): RepoWorkflowSummary {
  const wfTail = file.content.slice(wfIdx, wfIdx + 4000);
  const wfId = strField(wfTail, "id") ?? fileStem(file.path, "workflow");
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
  const commitIdx = wfTail.indexOf(".commit()");
  const chainSource = commitIdx === -1 ? wfTail : wfTail.slice(0, commitIdx + 9);
  const chainOps = [
    ...chainSource.matchAll(
      /\.(then|parallel|branch|dowhile|dountil)\s*\(([\s\S]*?)\)(?=\s*\.|\s*;|\s*$)/g,
    ),
  ];

  let prevIds = ["__start__"];
  for (let i = 0; i < chainOps.length; i += 1) {
    const op = chainOps[i];
    if (!op) continue;
    const method = op[1];
    const arg = (op[2] ?? "").trim();
    const opLine = lineNumberAt(file.content, wfIdx + (op.index ?? 0));
    if (method === "then") {
      const varName = arg.match(/^([A-Za-z_]\w*)/)?.[1];
      const def = varName ? stepDefs.get(varName) : undefined;
      const nodeId = def?.id ?? varName ?? `step-${i + 1}`;
      ensureLinkedStep(nodes, prevIds, nodeId, def, "step", opLine, `.then(${arg})`);
      prevIds = [nodeId];
    } else if (method === "parallel") {
      const refs = referencedStepVars(arg, stepDefs);
      prevIds = (refs.length ? refs : [`parallel-${i + 1}`]).map((varName) => {
        const def = stepDefs.get(varName);
        const nodeId = def?.id ?? varName;
        ensureLinkedStep(nodes, prevIds, nodeId, def, "parallel", opLine, `.parallel(${arg})`);
        return nodeId;
      });
    } else if (method === "branch") {
      prevIds = applyBranchOp(nodes, prevIds, arg, i, opLine, stepDefs);
    }
  }

  if (nodes.length === 1 && stepDefs.size > 0) {
    for (const def of stepDefs.values()) {
      ensureLinkedStep(nodes, prevIds, def.id, def, def.kind, def.line, def.snippet);
      prevIds = [def.id];
    }
  }
  nodes.push({ id: "__end__", label: "Output", kind: "end", nextIds: [] });
  linkNodes(nodes, prevIds, "__end__");
  return {
    id: wfId,
    name: strField(wfTail, "description") || wfId,
    path: file.path,
    mastraRoot,
    nodes,
    sourceCode: file.content,
  };
}

function scanInstalledMastraPackages(files: readonly RepoFile[]): Set<string> {
  const installed = new Set<string>();
  for (const file of files) {
    if (!/(?:^|\/)package\.json$/i.test(file.path)) continue;
    const parsed = safeParseJson(file.content) as
      | { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
      | undefined;
    if (!parsed || typeof parsed !== "object") continue;
    for (const deps of [parsed.dependencies, parsed.devDependencies]) {
      if (!deps || typeof deps !== "object") continue;
      for (const pkg of Object.keys(deps)) {
        if (pkg.startsWith("@mastra/") || pkg.startsWith("@chat-adapter/")) installed.add(pkg);
      }
    }
  }
  return installed;
}

function parseEvalList(raw: string): Array<{ name: string; prompt: string; expected: string }> {
  const parsed = safeParseJson(raw);
  return Array.isArray(parsed)
    ? parsed.filter((item): item is { name: string; prompt: string; expected: string } =>
        Boolean(
          item &&
            typeof item === "object" &&
            typeof item.name === "string" &&
            typeof item.prompt === "string" &&
            typeof item.expected === "string",
        ),
      )
    : [];
}

function parseAgentReasoningEffort(source: string): AgentReasoningEffort | null {
  const raw = (strField(source, "reasoningEffort") ?? strField(source, "thinkingLevel"))
    ?.trim()
    .toLowerCase();
  return raw === "minimal" || raw === "low"
    ? "low"
    : raw === "medium" || raw === "high"
      ? raw
      : null;
}

function buildRepoAgentSummary(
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
    reasoningEffort: parseAgentReasoningEffort(source),
    instructionsPreview: meta.instructions.slice(0, 400),
    instructions: meta.instructions,
    skills: meta.skills ?? [],
    knowledgeDocs: meta.knowledgeDocs ?? [],
    capabilities: meta.capabilities ?? { ...DEFAULT_AGENT_CAPABILITIES },
    evals: meta.evals ?? [],
    sourceCode: source,
  };
}

function parseFileBasedRepoAgent(
  file: RepoFile,
  folder: string,
  mastraRoot: string,
  files: readonly RepoFile[],
  fileMap: ReadonlyMap<string, string>,
): RepoAgentSummary {
  const folderPrefix = file.path.replace(/config\.(?:ts|js|mjs)$/, "");
  const skills: ProjectAgentSkill[] = [];
  const knowledgeDocs: ProjectAgentKnowledgeDoc[] = [];
  let evals: Array<{ name: string; prompt: string; expected: string }> = [];
  let capabilities: ProjectAgentCapabilities = { ...DEFAULT_AGENT_CAPABILITIES };

  for (const candidate of files) {
    if (!candidate.path.startsWith(folderPrefix)) continue;
    const rel = candidate.path.slice(folderPrefix.length);
    const skillMatch = rel.match(/^skills\/([^/]+)\/SKILL\.md$/i);
    if (skillMatch?.[1]) {
      const rawSkill = candidate.content.trim();
      const fmName = rawSkill.match(/^---\s*\n[\s\S]*?\bname\s*:\s*(.+)\n[\s\S]*?---/);
      skills.push({
        id: `repo-skill-${skillMatch[1]}`,
        name: fmName?.[1]?.trim() || skillMatch[1],
        content: rawSkill.replace(/^---\s*\n[\s\S]*?---\s*\n?/, "").trim(),
      });
      continue;
    }
    const docMatch = rel.match(/^knowledge\/([^/]+\.md)$/i);
    if (docMatch?.[1]) {
      const content = candidate.content.trim();
      knowledgeDocs.push({
        id: `repo-doc-${docMatch[1]}`,
        name: docMatch[1],
        mediaType: "text/markdown",
        content: content.slice(0, PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES),
        bytes: content.length,
        addedAt: new Date(0).toISOString(),
      });
      continue;
    }
    if (rel === "evals.json") evals = parseEvalList(candidate.content);
    else if (rel === "capabilities.json") {
      const parsed = safeParseJson(candidate.content);
      if (parsed !== undefined) capabilities = normalizeProjectAgentCapabilities(parsed);
    }
  }

  return buildRepoAgentSummary(file.content, {
    id: strField(file.content, "id") ?? folder,
    name: strField(file.content, "name") ?? folder,
    path: file.path,
    mastraRoot,
    instructions: (fileMap.get(`${folderPrefix}instructions.md`) ?? "").trim(),
    skills,
    knowledgeDocs,
    capabilities,
    evals,
  });
}

function parseNamedComponents(
  file: RepoFile,
  mastraRoot: string,
  options: {
    regex: RegExp;
    fallbackId: (match: RegExpMatchArray) => string;
    existing?: readonly { id: string; mastraRoot: string }[];
    filter?: (snippet: string) => boolean;
    useNameField?: boolean;
  },
): RepoProcessorSummary[] {
  const found: RepoProcessorSummary[] = [];
  for (const match of file.content.matchAll(options.regex)) {
    const snippet = extractBalancedBlock(file.content, match.index ?? 0);
    if (options.filter && !options.filter(snippet)) continue;
    const id = strField(snippet, "id") ?? options.fallbackId(match);
    if (
      options.existing &&
      (options.existing.some((item) => item.id === id && item.mastraRoot === mastraRoot) ||
        found.some((item) => item.id === id && item.mastraRoot === mastraRoot))
    )
      continue;
    found.push({
      id,
      name: (options.useNameField !== false ? strField(snippet, "name") : undefined) ?? id,
      description: strField(snippet, "description") ?? "",
      path: file.path,
      mastraRoot,
      sourceCode: snippet,
    });
  }
  return found;
}

function parseInlineRepoAgents(file: RepoFile, mastraRoot: string): RepoAgentSummary[] {
  if (!/new\s+Agent\s*\(/.test(file.content)) return [];
  const agents: RepoAgentSummary[] = [];
  for (const match of file.content.matchAll(/new\s+Agent\s*\(\s*\{/g)) {
    const snippet = extractBalancedBlock(file.content, match.index ?? 0);
    // File-based agents are instantiated in index.ts via `new Agent({ ...fooConfig, ... })`.
    if (/\{\s*\.\.\.\w+Config\b/.test(snippet)) continue;
    const idField = strField(snippet, "id");
    const name = strField(snippet, "name") ?? idField ?? file.path.split("/").pop() ?? "Agent";
    agents.push(
      buildRepoAgentSummary(snippet, {
        id: idField ?? slugifyAgentName(name),
        name,
        path: file.path,
        mastraRoot,
        instructions:
          snippet.match(/\binstructions\s*:\s*["'`]([\s\S]{1,1200}?)["'`]/)?.[1]?.trim() ?? "",
      }),
    );
  }
  return agents;
}

function parseRepoCodeComponents(
  file: RepoFile,
  mastraRoot: string,
  acc: {
    repoAgents: RepoAgentSummary[];
    repoWorkflows: RepoWorkflowSummary[];
    repoTools: RepoToolSummary[];
    repoProcessors: RepoProcessorSummary[];
    repoScorers: RepoScorerSummary[];
  },
): void {
  if (!CODE_FILE_RE.test(file.path)) return;
  acc.repoAgents.push(...parseInlineRepoAgents(file, mastraRoot));
  if (
    /(?:^|\/)processors\//i.test(file.path) ||
    /\bsatisfies\s+Processor\b|\bprocessInput\s*\(|\bprocessOutputResult\s*\(/.test(file.content)
  ) {
    acc.repoProcessors.push(
      ...parseNamedComponents(file, mastraRoot, {
        regex: /(?:const|export\s+const)\s+(\w+)\s*=\s*\{/g,
        fallbackId: (match) => slugifyAgentName(match[1] ?? "processor"),
        existing: acc.repoProcessors,
        filter: (snippet) =>
          /\b(?:processInput|processOutputResult|processOutputStream)\b/.test(snippet),
      }),
    );
  }
  if (/createScorer\s*\(/.test(file.content)) {
    acc.repoScorers.push(
      ...parseNamedComponents(file, mastraRoot, {
        regex: /(?:const|export\s+const)\s+(\w+)\s*=\s*createScorer\s*\(/g,
        fallbackId: (match) => slugifyAgentName(match[1] ?? "scorer"),
        existing: acc.repoScorers,
      }),
    );
  }
  if (/createTool\s*\(/.test(file.content)) {
    const named = parseNamedComponents(file, mastraRoot, {
      regex: /(?:const|export\s+const)\s+(\w+)\s*=\s*createTool\s*\(/g,
      fallbackId: (match) => match[1] ?? "tool",
      useNameField: false,
    });
    acc.repoTools.push(
      ...(named.length
        ? named
        : parseNamedComponents(file, mastraRoot, {
            regex: /createTool\s*\(/g,
            fallbackId: () => fileStem(file.path, "tool"),
            useNameField: false,
          })),
    );
  }
  if (/createWorkflow\s*\(/.test(file.content)) {
    const stepDefs = collectWorkflowStepDefs(file.content);
    for (const m of file.content.matchAll(/(?<!function\s+)\bcreateWorkflow\s*\(\s*\{/g)) {
      acc.repoWorkflows.push(parseSingleWorkflow(file, mastraRoot, m.index ?? 0, stepDefs));
    }
  }
}

/**
 * Statically parses Mastra files from a project repository (`src/mastra/**`) to populate
 * the Agents Studio catalog and read-only repo inventory in 0 seconds without booting a workspace.
 */
export function parseMastraRepoFiles(files: readonly RepoFile[]): {
  mastraRoots: string[];
  installedMastraPackages: string[];
  repoAgents: RepoAgentSummary[];
  repoWorkflows: RepoWorkflowSummary[];
  repoTools: RepoToolSummary[];
  repoProcessors: RepoProcessorSummary[];
  repoScorers: RepoScorerSummary[];
} {
  const mastraRootSet = new Set<string>();
  const installedPkgSet = scanInstalledMastraPackages(files);
  const acc = {
    repoAgents: [] as RepoAgentSummary[],
    repoWorkflows: [] as RepoWorkflowSummary[],
    repoTools: [] as RepoToolSummary[],
    repoProcessors: [] as RepoProcessorSummary[],
    repoScorers: [] as RepoScorerSummary[],
  };
  const fileMap = new Map(files.map((f) => [f.path, f.content]));

  for (const file of files) {
    if (!isMastraCandidatePath(file.path)) continue;
    const mastraRoot = extractMastraRoot(file.path);
    mastraRootSet.add(mastraRoot);
    const configMatch = file.path.match(
      /(?:^|\/)(?:src\/)?mastra\/agents\/([^/]+)\/config\.(?:ts|js|mjs)$/,
    );
    if (configMatch) {
      acc.repoAgents.push(
        parseFileBasedRepoAgent(file, configMatch[1] ?? "agent", mastraRoot, files, fileMap),
      );
      continue;
    }
    parseRepoCodeComponents(file, mastraRoot, acc);
  }

  return {
    mastraRoots: [...mastraRootSet].sort(),
    installedMastraPackages: [...installedPkgSet].sort(),
    ...acc,
  };
}
