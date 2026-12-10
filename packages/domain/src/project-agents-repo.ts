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

const NUM_OPS: Record<string, (a: number, b: number) => boolean> = {
  ">": (a, b) => a > b,
  ">=": (a, b) => a >= b,
  "<": (a, b) => a < b,
  "<=": (a, b) => a <= b,
  "==": (a, b) => a === b,
  "===": (a, b) => a === b,
  "!=": (a, b) => a !== b,
  "!==": (a, b) => a !== b,
};

/** Safely evaluate a simple human-readable workflow branch label against JSON input (no eval()). */
export function evaluateWorkflowBranchLabel(
  label: string | undefined,
  payload: Record<string, unknown>,
): boolean | null {
  if (!label) return null;
  const trimmed = label.trim();
  if (!trimmed || /^(?:default|fallback|else|auto-resolve)$/i.test(trimmed)) return null;

  const numCmp = trimmed.match(/^(?:([A-Za-z_]\w*)\s*)?(>=|<=|>|<|===?|!==?)\s*(-?\d+(?:\.\d+)?)/);
  if (numCmp) {
    const field = numCmp[1];
    const candidate =
      field && typeof payload[field] === "number"
        ? payload[field]
        : Object.values(payload).find((v): v is number => typeof v === "number");
    const threshold = Number(numCmp[3]);
    const op = NUM_OPS[numCmp[2] ?? ""];
    if (candidate === undefined || !Number.isFinite(threshold)) return null;
    if (op) return op(candidate, threshold);
  }

  const strCmp = trimmed.match(/^([A-Za-z_]\w*)\s*(===?|!==?)\s*['"]?([^'"]+)['"]?$/);
  if (strCmp) {
    const actual = String(payload[strCmp[1] ?? ""] ?? "")
      .trim()
      .toLowerCase();
    const expected = (strCmp[3] ?? "").trim().toLowerCase();
    return (strCmp[2] ?? "===").startsWith("!") ? actual !== expected : actual === expected;
  }

  const needle = trimmed.toLowerCase();
  return Object.values(payload).some(
    (v) => typeof v === "string" && v.toLowerCase().includes(needle),
  );
}

const lineNumberAt = (source: string, index: number): number =>
  source.slice(0, index).split("\n").length;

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
  if (end <= openBrace) end = Math.min(source.length, openBrace + maxChars);
  return source.slice(startIndex, end).trim();
}

type StepDef = {
  id: string;
  label: string;
  description?: string | undefined;
  kind: RepoWorkflowNode["kind"];
  line: number;
  snippet: string;
  referencedAgentId?: string | undefined;
};

function classifyStepKind(snippet: string): RepoWorkflowNode["kind"] {
  if (/\bsuspend\s*\(/.test(snippet)) return "suspend";
  if (/\.generate\s*\(|\.stream\s*\(|getAgent\s*\(/.test(snippet)) return "agent";
  if (/\bexecute\s*:/.test(snippet) && /fetch\s*\(|tool/i.test(snippet)) return "tool";
  return "step";
}

function collectWorkflowStepDefs(content: string): Map<string, StepDef> {
  const stepDefs = new Map<string, StepDef>();
  for (const match of content.matchAll(/(?:const|export\s+const)\s+(\w+)\s*=\s*createStep\s*\(/g)) {
    const idx = match.index ?? 0;
    const varName = match[1] ?? "step";
    const snippet = extractBalancedBlock(content, idx);
    const id = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/)?.[1] ?? varName;
    const description = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/)?.[1];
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
  if (refs.length === 0) return [branchId];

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
  file: { path: string; content: string },
  mastraRoot: string,
  wfIdx: number,
  stepDefs: Map<string, StepDef>,
): RepoWorkflowSummary {
  const wfTail = file.content.slice(wfIdx, wfIdx + 4000);
  const wfId =
    wfTail.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/)?.[1] ??
    file.path
      .split("/")
      .pop()
      ?.replace(/\.\w+$/, "") ??
    "workflow";
  const nameMatch = wfTail.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/)?.[1];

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
      const items = refs.length ? refs : [`parallel-${i + 1}`];
      prevIds = items.map((varName) => {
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
      nodes.push({
        id: def.id,
        label: def.label,
        kind: def.kind,
        nextIds: [],
        line: def.line,
        codeSnippet: def.snippet,
      });
      linkNodes(nodes, prevIds, def.id);
      prevIds = [def.id];
    }
  }

  nodes.push({ id: "__end__", label: "Output", kind: "end", nextIds: [] });
  linkNodes(nodes, prevIds, "__end__");

  return {
    id: wfId,
    name: nameMatch || wfId,
    path: file.path,
    mastraRoot,
    nodes,
    sourceCode: file.content,
  };
}

function parseWorkflowsFromFile(
  file: { path: string; content: string },
  mastraRoot: string,
): RepoWorkflowSummary[] {
  if (!/createWorkflow\s*\(/.test(file.content) || !/\.(?:ts|tsx|js|mjs)$/.test(file.path))
    return [];
  const stepDefs = collectWorkflowStepDefs(file.content);
  return [...file.content.matchAll(/(?<!function\s+)\bcreateWorkflow\s*\(\s*\{/g)].map((m) =>
    parseSingleWorkflow(file, mastraRoot, m.index ?? 0, stepDefs),
  );
}

type RepoFile = { path: string; content: string };

const CODE_FILE_RE = /\.(?:ts|tsx|js|mjs)$/;

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

const strField = (source: string, key: string) =>
  source.match(new RegExp(`\\b${key}\\s*:\\s*["'\`]([^"'\`]+)["'\`]`))?.[1];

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
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is { name: string; prompt: string; expected: string } =>
    Boolean(
      item &&
        typeof item === "object" &&
        typeof item.name === "string" &&
        typeof item.prompt === "string" &&
        typeof item.expected === "string",
    ),
  );
}

function parseAgentReasoningEffort(source: string): AgentReasoningEffort | null {
  const raw = (strField(source, "reasoningEffort") ?? strField(source, "thinkingLevel"))
    ?.trim()
    .toLowerCase();
  if (raw === "minimal" || raw === "low") return "low";
  if (raw === "medium" || raw === "high") return raw;
  return null;
}

function parseFileBasedRepoAgent(
  file: RepoFile,
  folder: string,
  mastraRoot: string,
  files: readonly RepoFile[],
  fileMap: ReadonlyMap<string, string>,
  explicitCapabilitiesAgentIds: Set<string>,
): RepoAgentSummary {
  const folderPrefix = file.path.replace(/config\.(?:ts|js|mjs)$/, "");
  const id = strField(file.content, "id") ?? folder;
  const reasoningEffort = parseAgentReasoningEffort(file.content);
  const instructions = (fileMap.get(`${folderPrefix}instructions.md`) ?? "").trim();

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
    if (rel === "evals.json") {
      evals = parseEvalList(candidate.content);
    } else if (rel === "capabilities.json") {
      const parsed = safeParseJson(candidate.content);
      if (parsed !== undefined) {
        capabilities = normalizeProjectAgentCapabilities(parsed);
        explicitCapabilitiesAgentIds.add(id);
      }
    }
  }

  return {
    id,
    name: strField(file.content, "name") ?? folder,
    description: strField(file.content, "description") ?? "",
    path: file.path,
    mastraRoot,
    model: strField(file.content, "model") ?? null,
    reasoningEffort,
    instructionsPreview: instructions.slice(0, 400),
    instructions,
    skills,
    knowledgeDocs,
    capabilities,
    evals,
    sourceCode: file.content,
  };
}

function parseInlineRepoAgents(file: RepoFile, mastraRoot: string): RepoAgentSummary[] {
  if (!CODE_FILE_RE.test(file.path) || !/new\s+Agent\s*\(/.test(file.content)) return [];
  const agents: RepoAgentSummary[] = [];
  for (const match of file.content.matchAll(/new\s+Agent\s*\(\s*\{/g)) {
    const snippet = extractBalancedBlock(file.content, match.index ?? 0);
    // File-based agents are instantiated in index.ts via `new Agent({ ...fooConfig, ... })`;
    // skip these wrappers so they don't show up as duplicate inline agents.
    if (/\{\s*\.\.\.\w+Config\b/.test(snippet)) continue;
    const idField = strField(snippet, "id");
    const name = strField(snippet, "name") ?? idField ?? file.path.split("/").pop() ?? "Agent";
    const instr =
      snippet.match(/\binstructions\s*:\s*["'`]([\s\S]{1,1200}?)["'`]/)?.[1]?.trim() ?? "";
    agents.push({
      id: idField ?? slugifyAgentName(name),
      name,
      description: strField(snippet, "description") ?? "",
      path: file.path,
      mastraRoot,
      model: strField(snippet, "model") ?? null,
      reasoningEffort: parseAgentReasoningEffort(snippet),
      instructionsPreview: instr.slice(0, 400),
      instructions: instr,
      skills: [],
      knowledgeDocs: [],
      capabilities: { ...DEFAULT_AGENT_CAPABILITIES },
      evals: [],
      sourceCode: snippet,
    });
  }
  return agents;
}

function parseNamedComponents(
  file: RepoFile,
  mastraRoot: string,
  options: {
    regex: RegExp;
    fallbackVar: string;
    existing: readonly { id: string; mastraRoot: string }[];
    filter?: (snippet: string) => boolean;
  },
): RepoProcessorSummary[] {
  const found: RepoProcessorSummary[] = [];
  for (const match of file.content.matchAll(options.regex)) {
    const snippet = extractBalancedBlock(file.content, match.index ?? 0);
    if (options.filter && !options.filter(snippet)) continue;
    const id = strField(snippet, "id") ?? slugifyAgentName(match[1] ?? options.fallbackVar);
    if (
      options.existing.some((item) => item.id === id && item.mastraRoot === mastraRoot) ||
      found.some((item) => item.id === id && item.mastraRoot === mastraRoot)
    )
      continue;
    found.push({
      id,
      name: strField(snippet, "name") ?? id,
      description: strField(snippet, "description") ?? "",
      path: file.path,
      mastraRoot,
      sourceCode: snippet,
    });
  }
  return found;
}

function parseRepoProcessors(
  file: RepoFile,
  mastraRoot: string,
  existing: readonly RepoProcessorSummary[],
): RepoProcessorSummary[] {
  if (
    !CODE_FILE_RE.test(file.path) ||
    !(
      /(?:^|\/)processors\//i.test(file.path) ||
      /\bsatisfies\s+Processor\b/.test(file.content) ||
      /\bprocessInput\s*\(|\bprocessOutputResult\s*\(/.test(file.content)
    )
  )
    return [];
  return parseNamedComponents(file, mastraRoot, {
    regex: /(?:const|export\s+const)\s+(\w+)\s*=\s*\{/g,
    fallbackVar: "processor",
    existing,
    filter: (snippet) =>
      /\b(?:processInput|processOutputResult|processOutputStream)\b/.test(snippet),
  });
}

function parseRepoScorers(
  file: RepoFile,
  mastraRoot: string,
  existing: readonly RepoScorerSummary[],
): RepoScorerSummary[] {
  if (!CODE_FILE_RE.test(file.path) || !/createScorer\s*\(/.test(file.content)) return [];
  return parseNamedComponents(file, mastraRoot, {
    regex: /(?:const|export\s+const)\s+(\w+)\s*=\s*createScorer\s*\(/g,
    fallbackVar: "scorer",
    existing,
  });
}

function parseRepoTools(file: RepoFile, mastraRoot: string): RepoToolSummary[] {
  if (!CODE_FILE_RE.test(file.path) || !/createTool\s*\(/.test(file.content)) return [];
  const makeTool = (snippet: string, fallbackId: string): RepoToolSummary => {
    const id = strField(snippet, "id") ?? fallbackId;
    return {
      id,
      name: id,
      description: strField(snippet, "description") ?? "",
      path: file.path,
      mastraRoot,
      sourceCode: snippet,
    };
  };
  const named = [
    ...file.content.matchAll(/(?:const|export\s+const)\s+(\w+)\s*=\s*createTool\s*\(/g),
  ].map((m) => makeTool(extractBalancedBlock(file.content, m.index ?? 0), m[1] ?? "tool"));
  if (named.length > 0) return named;
  const fallback =
    file.path
      .split("/")
      .pop()
      ?.replace(/\.\w+$/, "") ?? "tool";
  return [...file.content.matchAll(/createTool\s*\(/g)].map((m) =>
    makeTool(extractBalancedBlock(file.content, m.index ?? 0), fallback),
  );
}

function matchReferencedIds(
  items: readonly { id: string }[],
  indexSource: string,
  suffix: string,
): string[] {
  return items
    .filter((item) => {
      const camel = item.id.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
      return (
        indexSource.includes(item.id) ||
        indexSource.includes(`${camel}${suffix}`) ||
        indexSource.includes(camel)
      );
    })
    .map((item) => item.id);
}

const CHANNEL_ADAPTER_PATTERNS: ReadonlyArray<
  readonly [kind: "slack" | "teams" | "discord", pattern: RegExp]
> = [
  ["slack", /@chat-adapter\/slack/],
  ["teams", /@chat-adapter\/teams/],
  ["discord", /@chat-adapter\/discord/],
];

function inferVoiceFromIndex(indexSource: string): ProjectAgentCapabilities["voice"] {
  if (/@mastra\/voice-google-gemini-live/.test(indexSource))
    return { mode: "realtime", provider: "google-gemini-live" };
  if (/@mastra\/voice-openai-realtime/.test(indexSource))
    return { mode: "realtime", provider: "openai-realtime" };
  if (!/CompositeVoice|@mastra\/core\/voice|@mastra\/voice-/.test(indexSource)) return null;
  return {
    mode: "composite",
    inputProvider: /voice-deepgram/.test(indexSource)
      ? "deepgram"
      : /voice-openai/.test(indexSource)
        ? "openai"
        : "in-cluster-whisper",
    outputProvider: /voice-elevenlabs/.test(indexSource)
      ? "elevenlabs"
      : /voice-cartesia/.test(indexSource)
        ? "cartesia"
        : "openai",
  };
}

function inferCapabilitiesFromIndex(
  agent: RepoAgentSummary,
  indexSource: string,
  repoTools: readonly RepoToolSummary[],
  repoProcessors: readonly RepoProcessorSummary[],
  repoScorers: readonly RepoScorerSummary[],
): ProjectAgentCapabilities {
  const byRoot = <T extends { mastraRoot: string }>(items: readonly T[]) =>
    items.filter((item) => item.mastraRoot === agent.mastraRoot);
  const channels = CHANNEL_ADAPTER_PATTERNS.filter(([, re]) => re.test(indexSource)).map(
    ([kind]) => ({ kind, enabled: true }),
  );
  return normalizeProjectAgentCapabilities({
    tools: matchReferencedIds(byRoot(repoTools), indexSource, "Tool"),
    voice: inferVoiceFromIndex(indexSource),
    channels,
    guardrails: {
      pii: [],
      promptInjection: false,
      customProcessors: matchReferencedIds(byRoot(repoProcessors), indexSource, "Processor"),
    },
    scorers: matchReferencedIds(byRoot(repoScorers), indexSource, "Scorer"),
    schedules: [],
    a2a: { enabled: /@mastra\/core\/a2a/.test(indexSource) },
  });
}

/**
 * Statically parses Mastra files from a project repository (`src/mastra/**`) to populate
 * the Agent-IDE views (Repo Agents, Interactive Workflow DAGs with node code, and Custom Tools)
 * in 0 seconds without booting a workspace container.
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
  const repoAgents: RepoAgentSummary[] = [];
  const repoWorkflows: RepoWorkflowSummary[] = [];
  const repoTools: RepoToolSummary[] = [];
  const repoProcessors: RepoProcessorSummary[] = [];
  const repoScorers: RepoScorerSummary[] = [];
  const explicitCapabilitiesAgentIds = new Set<string>();
  const fileMap = new Map(files.map((f) => [f.path, f.content]));

  for (const file of files) {
    if (!isMastraCandidatePath(file.path)) continue;
    const mastraRoot = extractMastraRoot(file.path);
    mastraRootSet.add(mastraRoot);
    const configMatch = file.path.match(
      /(?:^|\/)(?:src\/)?mastra\/agents\/([^/]+)\/config\.(?:ts|js|mjs)$/,
    );
    if (configMatch) {
      repoAgents.push(
        parseFileBasedRepoAgent(
          file,
          configMatch[1] ?? "agent",
          mastraRoot,
          files,
          fileMap,
          explicitCapabilitiesAgentIds,
        ),
      );
      continue;
    }
    repoAgents.push(...parseInlineRepoAgents(file, mastraRoot));
    repoProcessors.push(...parseRepoProcessors(file, mastraRoot, repoProcessors));
    repoScorers.push(...parseRepoScorers(file, mastraRoot, repoScorers));
    repoTools.push(...parseRepoTools(file, mastraRoot));
    repoWorkflows.push(...parseWorkflowsFromFile(file, mastraRoot));
  }

  for (const agent of repoAgents) {
    if (explicitCapabilitiesAgentIds.has(agent.id)) continue;
    const indexSource =
      fileMap.get(`${agent.mastraRoot}/index.ts`) ??
      fileMap.get(`${agent.mastraRoot}/index.js`) ??
      "";
    if (indexSource) {
      agent.capabilities = inferCapabilitiesFromIndex(
        agent,
        indexSource,
        repoTools,
        repoProcessors,
        repoScorers,
      );
    }
  }

  return {
    mastraRoots: [...mastraRootSet].sort(),
    installedMastraPackages: [...installedPkgSet].sort(),
    repoAgents,
    repoWorkflows,
    repoTools,
    repoProcessors,
    repoScorers,
  };
}
