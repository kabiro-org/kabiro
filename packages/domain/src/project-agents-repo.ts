import {
  type AgentsContract,
  type ManifestAgentEntry,
  parseAgentsContract,
} from "./agents-contract";
import {
  AGENT_STUDIO_MAX_KNOWLEDGE_DOC_BYTES,
  type AgentCapabilitiesSummary,
  type AgentMcpServerSummary,
  type AgentReasoningEffort,
  type AgentVoiceSummary,
  EMPTY_AGENT_CAPABILITIES,
  extractMastraRoot,
  isMastraCandidatePath,
  type RepoKnowledgeDoc,
  type RepoProcessorSummary,
  type RepoScorerSummary,
  type RepoToolSummary,
  type RepoWorkflowNode,
  type RepoWorkflowSummary,
  type StudioAgentSummary,
  slugifyAgentName,
} from "./project-agents";
import { parseEvalList } from "./project-agents-evals";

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
const KNOWLEDGE_DOC_RE = /\.(?:md|markdown|txt|csv|json)$/i;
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

function applyWorkflowChainOp(
  nodes: RepoWorkflowNode[],
  prevIds: string[],
  op: RegExpMatchArray,
  index: number,
  opLine: number,
  stepDefs: Map<string, StepDef>,
): string[] {
  const method = op[1];
  const arg = (op[2] ?? "").trim();
  if (method === "then" || method === "dowhile" || method === "dountil") {
    const varName = arg.match(/^([A-Za-z_]\w*)/)?.[1];
    const def = varName ? stepDefs.get(varName) : undefined;
    const nodeId = def?.id ?? varName ?? `${method === "then" ? "step" : "loop"}-${index + 1}`;
    ensureLinkedStep(nodes, prevIds, nodeId, def, "step", opLine, `.${method}(${arg})`);
    return [nodeId];
  }
  if (method === "parallel") {
    const refs = referencedStepVars(arg, stepDefs);
    return (refs.length ? refs : [`parallel-${index + 1}`]).map((varName) => {
      const def = stepDefs.get(varName);
      const nodeId = def?.id ?? varName;
      ensureLinkedStep(nodes, prevIds, nodeId, def, "parallel", opLine, `.parallel(${arg})`);
      return nodeId;
    });
  }
  if (method === "branch") return applyBranchOp(nodes, prevIds, arg, index, opLine, stepDefs);
  return prevIds;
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
    const opLine = lineNumberAt(file.content, wfIdx + (op.index ?? 0));
    prevIds = applyWorkflowChainOp(nodes, prevIds, op, i, opLine, stepDefs);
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

/** Preserves `"minimal"`, `"low"`, `"medium"`, and `"high"` without silently remapping. */
function parseAgentReasoningEffort(source: string): AgentReasoningEffort | null {
  const raw = (strField(source, "reasoningEffort") ?? strField(source, "thinkingLevel"))
    ?.trim()
    .toLowerCase();
  return raw === "minimal" || raw === "low" || raw === "medium" || raw === "high" ? raw : null;
}

const nonEmptyStrings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : [];

function parseLegacyGuardrails(raw: unknown): string[] {
  if (Array.isArray(raw)) return nonEmptyStrings(raw).map((g) => g.trim());
  if (!raw || typeof raw !== "object") return [];
  const gr = raw as Record<string, unknown>;
  return [
    ...nonEmptyStrings(gr["pii"]).map((p) => `PII: ${p}`),
    ...(gr["promptInjection"] === true ? ["Prompt injection"] : []),
    ...nonEmptyStrings(gr["customProcessors"]),
  ];
}

function parseLegacyVoice(raw: unknown): AgentVoiceSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const vr = raw as Record<string, unknown>;
  const mode =
    vr["mode"] === "realtime" || vr["mode"] === "composite" || vr["mode"] === "off"
      ? vr["mode"]
      : undefined;
  if (vr["enabled"] !== true && (!mode || mode === "off")) return null;
  return {
    enabled: true,
    ...(mode ? { mode } : {}),
    ...(typeof vr["provider"] === "string" ? { provider: vr["provider"] } : {}),
    ...(typeof vr["speaker"] === "string" ? { speaker: vr["speaker"] } : {}),
    ...(typeof vr["language"] === "string" ? { language: vr["language"] } : {}),
  };
}

function parseLegacyChannels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const ch of raw) {
    if (typeof ch === "string" && ch.trim()) out.push(ch.trim());
    else if (ch && typeof ch === "object") {
      const cr = ch as Record<string, unknown>;
      if (cr["enabled"] !== false && typeof cr["kind"] === "string") out.push(cr["kind"]);
    }
  }
  return out;
}

function parseLegacyCapabilitiesJson(raw: unknown): AgentCapabilitiesSummary {
  if (!raw || typeof raw !== "object") return { ...EMPTY_AGENT_CAPABILITIES };
  const rec = raw as Record<string, unknown>;
  const mcpServers: AgentMcpServerSummary[] = Array.isArray(rec["mcpServers"])
    ? rec["mcpServers"]
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
        .map((s) => ({
          id: String(s["id"] ?? ""),
          name: String(s["name"] ?? s["id"] ?? ""),
          url: String(s["url"] ?? ""),
          ...(typeof s["authEnvVar"] === "string" && s["authEnvVar"].trim()
            ? { authEnvVar: s["authEnvVar"].trim() }
            : {}),
          enabled: s["enabled"] !== false,
        }))
        .filter((s) => Boolean(s.id && s.url))
    : [];
  return {
    tools: [...new Set(nonEmptyStrings(rec["tools"]))],
    toolsDeclared: Array.isArray(rec["tools"]),
    mcpServers,
    memory: rec["memory"] !== false,
    guardrails: [...new Set(parseLegacyGuardrails(rec["guardrails"]))],
    scorers: [...new Set(nonEmptyStrings(rec["scorers"]))],
    voice: parseLegacyVoice(rec["voice"]),
    channels: [...new Set(parseLegacyChannels(rec["channels"]))],
    workflows: [...new Set(nonEmptyStrings(rec["workflows"]))],
  };
}

/** Extracts `agents: { key: varName }` sub-agent wiring from `<mastraRoot>/index.ts` for a given agent. */
function extractMastraSubAgentsByConfig(
  indexContent: string | undefined,
  agentId: string,
): string[] {
  if (!indexContent) return [];
  const normalizedTarget = slugifyAgentName(agentId);
  const results = new Set<string>();
  for (const match of indexContent.matchAll(/new\s+Agent\s*\(\s*\{/g)) {
    const block = extractBalancedBlock(indexContent, match.index ?? 0, 1200);
    const idInBlock = strField(block, "id");
    const cfgSpread = block.match(/\{\s*\.\.\.(\w+)Config\b/)?.[1];
    const matchesThis =
      (idInBlock && slugifyAgentName(idInBlock) === normalizedTarget) ||
      (cfgSpread && slugifyAgentName(cfgSpread) === normalizedTarget);
    if (!matchesThis) continue;
    const subBlock = block.match(/\bagents\s*:\s*\{([^}]*)\}/)?.[1];
    if (!subBlock) continue;
    for (const part of subBlock.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const key = trimmed
        .split(":")[0]
        ?.trim()
        .replace(/^["']|["']$/g, "");
      if (key && /^[a-zA-Z0-9_-]+$/.test(key) && key !== "Agent")
        results.add(slugifyAgentName(key));
    }
  }
  return [...results];
}

function collectKnowledgeDocsFromDir(
  dirPath: string,
  files: readonly RepoFile[],
): RepoKnowledgeDoc[] {
  const prefix = `${dirPath.replace(/\/+$/, "")}/`;
  const docs: RepoKnowledgeDoc[] = [];
  for (const candidate of files) {
    if (!candidate.path.startsWith(prefix)) continue;
    const rel = candidate.path.slice(prefix.length);
    if (rel.includes("/") || !KNOWLEDGE_DOC_RE.test(rel)) continue;
    const content = candidate.content.trim();
    docs.push({
      name: rel,
      path: candidate.path,
      content: content.slice(0, AGENT_STUDIO_MAX_KNOWLEDGE_DOC_BYTES),
      bytes: content.length,
    });
  }
  return docs.sort((a, b) => a.name.localeCompare(b.name));
}

function parseFileBasedMastraAgent(
  file: RepoFile,
  folder: string,
  mastraRoot: string,
  files: readonly RepoFile[],
  fileMap: ReadonlyMap<string, string>,
  dirtyPathSet: ReadonlySet<string>,
): StudioAgentSummary {
  const folderPrefix = file.path.replace(/config\.(?:ts|js|mjs)$/, "");
  const instructionsPath = `${folderPrefix}instructions.md`;
  const knowledgeDir = `${folderPrefix}knowledge`;
  const evalsPath = `${folderPrefix}evals.json`;
  const rawEvals = fileMap.get(evalsPath);
  const rawCaps = fileMap.get(`${folderPrefix}capabilities.json`);
  const capabilities = rawCaps
    ? parseLegacyCapabilitiesJson(safeParseJson(rawCaps))
    : { ...EMPTY_AGENT_CAPABILITIES };
  const id = strField(file.content, "id") ?? folder;
  const name = strField(file.content, "name") ?? folder;
  const slug = slugifyAgentName(id || name);
  const indexContent =
    fileMap.get(`${mastraRoot}/index.ts`) ??
    fileMap.get(`${mastraRoot}/index.js`) ??
    fileMap.get(`${mastraRoot}/index.mjs`);
  const subAgents = extractMastraSubAgentsByConfig(indexContent, id);
  const hasWorkspaceChanges = [...dirtyPathSet].some((p) => p.startsWith(folderPrefix));

  return {
    slug,
    id,
    name,
    description: strField(file.content, "description") ?? "",
    path: file.path,
    source: "mastra",
    mastraRoot,
    model: strField(file.content, "model") ?? null,
    reasoningEffort: parseAgentReasoningEffort(file.content),
    instructionsPath,
    instructions: (fileMap.get(instructionsPath) ?? "").trim(),
    knowledgeDir,
    knowledgeDocs: collectKnowledgeDocsFromDir(knowledgeDir, files),
    evalsPath,
    evals: rawEvals ? parseEvalList(rawEvals) : [],
    subAgents,
    capabilities,
    hasWorkspaceChanges,
    sourceCode: file.content,
  };
}

function buildManifestAgentSummary(
  entry: ManifestAgentEntry,
  files: readonly RepoFile[],
  fileMap: ReadonlyMap<string, string>,
  dirtyPathSet: ReadonlySet<string>,
): StudioAgentSummary {
  const instructions = entry.instructionsPath
    ? (fileMap.get(entry.instructionsPath) ?? "").trim()
    : "";
  const knowledgeDocs = entry.knowledgeDir
    ? collectKnowledgeDocsFromDir(entry.knowledgeDir, files)
    : [];
  const rawEvals = entry.evalsPath ? fileMap.get(entry.evalsPath) : undefined;
  const cap = entry.capabilities;
  const watchedPaths = [
    ".kabiro/agents.json",
    entry.instructionsPath,
    entry.evalsPath,
    ...knowledgeDocs.map((d) => d.path),
  ].filter((p): p is string => Boolean(p));
  const hasWorkspaceChanges =
    watchedPaths.some((p) => dirtyPathSet.has(p)) ||
    Boolean(
      entry.knowledgeDir &&
        [...dirtyPathSet].some((p) => p.startsWith(`${entry.knowledgeDir?.replace(/\/+$/, "")}/`)),
    );

  return {
    slug: slugifyAgentName(entry.id),
    id: entry.id,
    name: entry.name,
    description: entry.description,
    path: entry.instructionsPath ?? ".kabiro/agents.json",
    source: "manifest",
    ...(entry.instructionsPath && isMastraCandidatePath(entry.instructionsPath)
      ? { mastraRoot: extractMastraRoot(entry.instructionsPath) }
      : {}),
    model: entry.model ?? null,
    reasoningEffort: entry.reasoningEffort ?? null,
    instructionsPath: entry.instructionsPath ?? null,
    instructions,
    knowledgeDir: entry.knowledgeDir ?? null,
    knowledgeDocs,
    evalsPath: entry.evalsPath ?? null,
    evals: rawEvals ? parseEvalList(rawEvals) : [],
    subAgents: entry.subAgents,
    capabilities: {
      tools: cap.tools,
      toolsDeclared: true,
      mcpServers: cap.mcpServers,
      memory: cap.memory,
      guardrails: cap.guardrails,
      scorers: cap.scorers,
      voice:
        cap.voice?.enabled || (entry.runtime?.kind === "http" && Boolean(entry.runtime.voiceWsPath))
          ? {
              enabled: true,
              mode: "realtime",
              ...(cap.voice?.speaker ? { speaker: cap.voice.speaker } : {}),
              ...(cap.voice?.language ? { language: cap.voice.language } : {}),
            }
          : null,
      channels: cap.channels,
      workflows: cap.workflows,
    },
    ...(entry.runtime ? { runtime: entry.runtime } : {}),
    ...(entry.evalCommand ? { evalCommand: entry.evalCommand } : {}),
    hasWorkspaceChanges,
    sourceCode: JSON.stringify(entry, null, 2),
  };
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

function parseInlineMastraAgents(
  file: RepoFile,
  mastraRoot: string,
  dirtyPathSet: ReadonlySet<string>,
): StudioAgentSummary[] {
  if (!/new\s+Agent\s*\(/.test(file.content)) return [];
  const agents: StudioAgentSummary[] = [];
  for (const match of file.content.matchAll(/new\s+Agent\s*\(\s*\{/g)) {
    const snippet = extractBalancedBlock(file.content, match.index ?? 0);
    if (/\{\s*\.\.\.\w+Config\b/.test(snippet)) continue;
    const idField = strField(snippet, "id");
    const name = strField(snippet, "name") ?? idField ?? file.path.split("/").pop() ?? "Agent";
    const id = idField ?? slugifyAgentName(name);
    const instructions =
      snippet.match(/\binstructions\s*:\s*["'`]([\s\S]{1,1200}?)["'`]/)?.[1]?.trim() ?? "";
    agents.push({
      slug: slugifyAgentName(id),
      id,
      name,
      description: strField(snippet, "description") ?? "",
      path: file.path,
      source: "mastra",
      mastraRoot,
      model: strField(snippet, "model") ?? null,
      reasoningEffort: parseAgentReasoningEffort(snippet),
      instructionsPath: null,
      instructions,
      knowledgeDir: null,
      knowledgeDocs: [],
      evalsPath: null,
      evals: [],
      subAgents: [],
      capabilities: { ...EMPTY_AGENT_CAPABILITIES },
      hasWorkspaceChanges: dirtyPathSet.has(file.path),
      sourceCode: snippet,
    });
  }
  return agents;
}

function parseRepoCodeComponents(
  file: RepoFile,
  mastraRoot: string,
  dirtyPathSet: ReadonlySet<string>,
  acc: {
    repoAgents: StudioAgentSummary[];
    repoWorkflows: RepoWorkflowSummary[];
    repoTools: RepoToolSummary[];
    repoProcessors: RepoProcessorSummary[];
    repoScorers: RepoScorerSummary[];
  },
): void {
  if (!CODE_FILE_RE.test(file.path)) return;
  acc.repoAgents.push(...parseInlineMastraAgents(file, mastraRoot, dirtyPathSet));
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
 * Discovers project agents, workflows, tools, processors, and scorers from repository files
 * in 0 seconds without booting a workspace:
 * 1. Primary source: `.kabiro/agents.json` (framework-agnostic contract).
 * 2. Zero-config fallback: Mastra files (`src/mastra/**`).
 */
export function parseStudioRepoFiles(
  files: readonly RepoFile[],
  dirtyPaths: readonly string[] = [],
): {
  hasAgentsManifest: boolean;
  mastraRoots: string[];
  installedMastraPackages: string[];
  repoAgents: StudioAgentSummary[];
  repoWorkflows: RepoWorkflowSummary[];
  repoTools: RepoToolSummary[];
  repoProcessors: RepoProcessorSummary[];
  repoScorers: RepoScorerSummary[];
} {
  const dirtyPathSet = new Set(dirtyPaths);
  const mastraRootSet = new Set<string>();
  const installedPkgSet = scanInstalledMastraPackages(files);
  const fileMap = new Map(files.map((f) => [f.path, f.content]));

  const acc = {
    repoAgents: [] as StudioAgentSummary[],
    repoWorkflows: [] as RepoWorkflowSummary[],
    repoTools: [] as RepoToolSummary[],
    repoProcessors: [] as RepoProcessorSummary[],
    repoScorers: [] as RepoScorerSummary[],
  };

  let manifest: AgentsContract | null = null;
  const manifestRaw = fileMap.get(".kabiro/agents.json");
  if (manifestRaw) {
    try {
      manifest = parseAgentsContract(manifestRaw);
    } catch {
      manifest = null;
    }
  }

  for (const file of files) {
    if (!isMastraCandidatePath(file.path)) continue;
    const mastraRoot = extractMastraRoot(file.path);
    mastraRootSet.add(mastraRoot);
    const configMatch = file.path.match(
      /(?:^|\/)(?:src\/)?mastra\/agents\/([^/]+)\/config\.(?:ts|js|mjs)$/,
    );
    if (configMatch) {
      acc.repoAgents.push(
        parseFileBasedMastraAgent(
          file,
          configMatch[1] ?? "agent",
          mastraRoot,
          files,
          fileMap,
          dirtyPathSet,
        ),
      );
      continue;
    }
    parseRepoCodeComponents(file, mastraRoot, dirtyPathSet, acc);
  }

  if (manifest) {
    const mastraBySlug = new Map(acc.repoAgents.map((a) => [a.slug, a]));
    const manifestAgents = manifest.agents.map((entry) => {
      const summary = buildManifestAgentSummary(entry, files, fileMap, dirtyPathSet);
      const mastraMatch = mastraBySlug.get(summary.slug);
      if (mastraMatch && !summary.mastraRoot && mastraMatch.mastraRoot) {
        summary.mastraRoot = mastraMatch.mastraRoot;
      }
      return summary;
    });
    const manifestSlugs = new Set(manifestAgents.map((a) => a.slug));
    const extraMastraAgents = acc.repoAgents.filter((a) => !manifestSlugs.has(a.slug));
    acc.repoAgents = [...manifestAgents, ...extraMastraAgents];

    for (const wf of manifest.workflows) {
      if (
        acc.repoWorkflows.some((existing) => existing.id === wf.id || existing.path === wf.path)
      ) {
        continue;
      }
      const wfContent = fileMap.get(wf.path) ?? "";
      if (wfContent && /createWorkflow\s*\(/.test(wfContent)) {
        const stepDefs = collectWorkflowStepDefs(wfContent);
        const match = wfContent.match(/(?<!function\s+)\bcreateWorkflow\s*\(\s*\{/);
        if (match?.index !== undefined) {
          const parsed = parseSingleWorkflow(
            { path: wf.path, content: wfContent },
            extractMastraRoot(wf.path),
            match.index,
            stepDefs,
          );
          acc.repoWorkflows.push({ ...parsed, id: wf.id, name: wf.name });
          continue;
        }
      }
      acc.repoWorkflows.push({
        id: wf.id,
        name: wf.name,
        path: wf.path,
        mastraRoot: extractMastraRoot(wf.path),
        nodes: [
          { id: "__start__", label: "Trigger / Input", kind: "start", nextIds: [wf.id] },
          { id: wf.id, label: wf.name, kind: "step", nextIds: ["__end__"], line: 1 },
          { id: "__end__", label: "Output", kind: "end", nextIds: [] },
        ],
        sourceCode: wfContent,
      });
    }
  }

  return {
    hasAgentsManifest: manifest !== null,
    mastraRoots: [...mastraRootSet].sort(),
    installedMastraPackages: [...installedPkgSet].sort(),
    ...acc,
  };
}
