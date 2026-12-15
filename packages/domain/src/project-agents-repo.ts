import {
  type AgentsContract,
  AgentsContractError,
  type ManifestAgentEntry,
  parseAgentsContract,
} from "./agents-contract";
import {
  AGENT_STUDIO_MAX_KNOWLEDGE_DOC_BYTES,
  type AgentCapabilitiesSummary,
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
type Rec = Record<string, unknown>;
type StepDef = Omit<RepoWorkflowNode, "nextIds" | "edgeLabels"> & {
  line: number;
  codeSnippet: string;
};
type RepoAcc = {
  repoAgents: StudioAgentSummary[];
  repoWorkflows: RepoWorkflowSummary[];
  repoTools: RepoToolSummary[];
  repoProcessors: RepoProcessorSummary[];
  repoScorers: RepoScorerSummary[];
};
type Ctx = {
  files: readonly RepoFile[];
  fileMap: ReadonlyMap<string, string>;
  dirty: ReadonlySet<string>;
};

const CODE_RE = /\.(?:ts|tsx|js|mjs)$/;
const DOC_RE = /\.(?:md|markdown|txt|csv|json)$/i;
const WORKFLOW_RE = /(?<!function\s+)\bcreateWorkflow\s*\(\s*\{/;
const asRec = (v: unknown): Rec | null => (v && typeof v === "object" ? (v as Rec) : null);
const str = (r: Rec, k: string) => (typeof r[k] === "string" ? (r[k] as string) : undefined);
const field = (s: string, k: string) =>
  s.match(new RegExp(`\\b${k}\\s*:\\s*["'\`]([^"'\`]+)["'\`]`))?.[1];
const lineAt = (s: string, i: number) => s.slice(0, i).split("\n").length;
const stem = (p: string, fb: string) =>
  p
    .split("/")
    .pop()
    ?.replace(/\.\w+$/, "") ?? fb;
const strings = (v: unknown) =>
  Array.isArray(v)
    ? v.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : [];
const uniq = (xs: readonly string[]) => [...new Set(xs)];
const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};
const opt = <T extends Rec>(obj: T): Partial<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;

function blockAt(src: string, start: number, max = 1400): string {
  const open = src.indexOf("{", start);
  if (open === -1) return src.slice(start, start + 240);
  let [depth, end] = [0, open];
  for (let i = open; i < src.length && i - open < max; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  return src.slice(start, end > open ? end : Math.min(src.length, open + max)).trim();
}

const link = (nodes: RepoWorkflowNode[], from: string[], to: string) => {
  for (const fid of from) {
    const n = nodes.find((x) => x.id === fid);
    if (n && !n.nextIds.includes(to)) n.nextIds.push(to);
  }
};
const linkStep = (nodes: RepoWorkflowNode[], prev: string[], item: StepDef) => {
  if (!nodes.some((n) => n.id === item.id)) nodes.push({ ...item, nextIds: [] });
  link(nodes, prev, item.id);
  return item.id;
};
const refVars = (arg: string, defs: Map<string, StepDef>) =>
  [...arg.matchAll(/\b([A-Za-z_]\w*)\b/g)].map((m) => m[1] ?? "").filter((v) => defs.has(v));

function collectStepDefs(content: string): Map<string, StepDef> {
  const defs = new Map<string, StepDef>();
  for (const m of content.matchAll(/(?:const|export\s+const)\s+(\w+)\s*=\s*createStep\s*\(/g)) {
    const [idx, varName] = [m.index ?? 0, m[1] ?? "step"];
    const s = blockAt(content, idx);
    const id = field(s, "id") ?? varName;
    const kind: RepoWorkflowNode["kind"] = /\bsuspend\s*\(/.test(s)
      ? "suspend"
      : /\.generate\s*\(|\.stream\s*\(|getAgent\s*\(/.test(s)
        ? "agent"
        : /\bexecute\s*:/.test(s) && /fetch\s*\(|tool/i.test(s)
          ? "tool"
          : "step";
    defs.set(varName, {
      id,
      label: id,
      kind,
      line: lineAt(content, idx),
      codeSnippet: s,
      ...opt({
        description: field(s, "description"),
        referencedAgentId: s.match(/\bgetAgent\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/)?.[1],
      }),
    });
  }
  return defs;
}

const fbStep = (
  id: string,
  kind: RepoWorkflowNode["kind"],
  line: number,
  codeSnippet: string,
): StepDef => ({
  id,
  label: id,
  kind,
  line,
  codeSnippet,
});

function applyOp(
  nodes: RepoWorkflowNode[],
  prev: string[],
  op: { method: string; arg: string; i: number; line: number },
  defs: Map<string, StepDef>,
) {
  const { method, arg, i, line } = op;
  if (method === "parallel") {
    const refs = refVars(arg, defs);
    return (refs.length ? refs : [`parallel-${i + 1}`]).map((v) =>
      linkStep(nodes, prev, defs.get(v) ?? fbStep(v, "parallel", line, `.parallel(${arg})`)),
    );
  }
  if (method !== "branch") {
    const v = arg.match(/^([A-Za-z_]\w*)/)?.[1];
    const id = v ?? `${method === "then" ? "step" : "loop"}-${i + 1}`;
    return [
      linkStep(
        nodes,
        prev,
        (v ? defs.get(v) : undefined) ?? fbStep(id, "step", line, `.${method}(${arg})`),
      ),
    ];
  }
  const [bid, edgeLabels] = [`branch-${i + 1}`, {} as Record<string, string>];
  const bNode: RepoWorkflowNode = {
    ...fbStep(bid, "branch", line, `.branch(${arg.slice(0, 600)})`),
    label: "Condition / Branch",
    nextIds: [],
  };
  nodes.push(bNode);
  link(nodes, prev, bid);
  const targets = uniq(refVars(arg, defs)).flatMap((v) => {
    const def = defs.get(v);
    if (!def) return [];
    const raw = arg
      .match(new RegExp(`=>\\s*([^,\\]]{1,60}),\\s*${v}\\b`))?.[1]
      ?.replace(/\s+/g, " ")
      .trim();
    const cond =
      raw === "true"
        ? "Default"
        : raw?.replace(/\b(?:inputData|getInitData\(\))\./g, "").slice(0, 28);
    if (cond) edgeLabels[def.id] = cond;
    return [linkStep(nodes, [bid], def)];
  });
  if (Object.keys(edgeLabels).length) bNode.edgeLabels = edgeLabels;
  return targets.length ? targets : [bid];
}

function parseWorkflow(
  file: RepoFile,
  mastraRoot: string,
  wfIdx: number,
  defs: Map<string, StepDef>,
): RepoWorkflowSummary {
  const tail = file.content.slice(wfIdx, wfIdx + 4000);
  const id = field(tail, "id") ?? stem(file.path, "workflow");
  const nodes: RepoWorkflowNode[] = [
    {
      id: "__start__",
      label: "Trigger / Input",
      kind: "start",
      nextIds: [],
      line: lineAt(file.content, wfIdx),
      codeSnippet: blockAt(file.content, wfIdx, 500),
    },
  ];
  const commit = tail.indexOf(".commit()");
  let [prev, i] = [["__start__"], 0];
  for (const op of (commit === -1 ? tail : tail.slice(0, commit + 9)).matchAll(
    /\.(then|parallel|branch|dowhile|dountil)\s*\(([\s\S]*?)\)(?=\s*\.|\s*;|\s*$)/g,
  )) {
    if (op[1])
      prev = applyOp(
        nodes,
        prev,
        {
          method: op[1],
          arg: (op[2] ?? "").trim(),
          i,
          line: lineAt(file.content, wfIdx + (op.index ?? 0)),
        },
        defs,
      );
    i++;
  }
  if (nodes.length === 1) for (const def of defs.values()) prev = [linkStep(nodes, prev, def)];
  nodes.push({ id: "__end__", label: "Output", kind: "end", nextIds: [] });
  link(nodes, prev, "__end__");
  return {
    id,
    name: field(tail, "description") || id,
    path: file.path,
    mastraRoot,
    nodes,
    sourceCode: file.content,
  };
}

function parseEffort(src: string): AgentReasoningEffort | null {
  const r = (field(src, "reasoningEffort") ?? field(src, "thinkingLevel"))?.trim().toLowerCase();
  return r === "minimal" || r === "low" || r === "medium" || r === "high" ? r : null;
}

function parseLegacyCapabilities(raw: unknown): AgentCapabilitiesSummary {
  const rec = asRec(raw);
  if (!rec) return { ...EMPTY_AGENT_CAPABILITIES };
  const arr = (k: string) => (Array.isArray(rec[k]) ? (rec[k] as unknown[]) : []);
  const mcpServers = arr("mcpServers").flatMap((item) => {
    const s = asRec(item);
    const [id, url] = [String(s?.["id"] ?? ""), String(s?.["url"] ?? "")];
    return s && id && url
      ? [
          {
            id,
            name: String(s["name"] ?? id),
            url,
            enabled: s["enabled"] !== false,
            ...opt({ authEnvVar: str(s, "authEnvVar")?.trim() || undefined }),
          },
        ]
      : [];
  });
  const [gr, grRec] = [rec["guardrails"], asRec(rec["guardrails"])];
  const guardrails = Array.isArray(gr)
    ? strings(gr).map((g) => g.trim())
    : grRec
      ? [
          ...strings(grRec["pii"]).map((p) => `PII: ${p}`),
          ...(grRec["promptInjection"] === true ? ["Prompt injection"] : []),
          ...strings(grRec["customProcessors"]),
        ]
      : [];
  const channels = arr("channels").flatMap((ch) => {
    if (typeof ch === "string" && ch.trim()) return [ch.trim()];
    const c = asRec(ch);
    const kind = c ? str(c, "kind") : undefined;
    return c && c["enabled"] !== false && kind ? [kind] : [];
  });
  const vr = asRec(rec["voice"]);
  const m = vr?.["mode"];
  const mode = m === "realtime" || m === "composite" || m === "off" ? m : undefined;
  const voice: AgentVoiceSummary | null =
    vr && (vr["enabled"] === true || (mode && mode !== "off"))
      ? {
          enabled: true,
          ...opt({
            mode,
            provider: str(vr, "provider"),
            speaker: str(vr, "speaker"),
            language: str(vr, "language"),
          }),
        }
      : null;
  return {
    tools: uniq(strings(rec["tools"])),
    toolsDeclared: Array.isArray(rec["tools"]),
    mcpServers,
    memory: rec["memory"] !== false,
    guardrails: uniq(guardrails),
    scorers: uniq(strings(rec["scorers"])),
    voice,
    channels: uniq(channels),
    workflows: uniq(strings(rec["workflows"])),
  };
}

function extractSubAgents(indexContent: string | undefined, agentId: string): string[] {
  if (!indexContent) return [];
  const target = slugifyAgentName(agentId);
  const out = new Set<string>();
  for (const m of indexContent.matchAll(/new\s+Agent\s*\(\s*\{/g)) {
    const block = blockAt(indexContent, m.index ?? 0, 1200);
    const [id, spread] = [field(block, "id"), block.match(/\{\s*\.\.\.(\w+)Config\b/)?.[1]];
    if (
      !((id && slugifyAgentName(id) === target) || (spread && slugifyAgentName(spread) === target))
    )
      continue;
    for (const part of (block.match(/\bagents\s*:\s*\{([^}]*)\}/)?.[1] ?? "").split(",")) {
      const k = part
        .split(":")[0]
        ?.trim()
        .replace(/^["']|["']$/g, "");
      if (k && /^[a-zA-Z0-9_-]+$/.test(k) && k !== "Agent") out.add(slugifyAgentName(k));
    }
  }
  return [...out];
}

function collectDocs(dirPath: string, files: readonly RepoFile[]): RepoKnowledgeDoc[] {
  const prefix = `${dirPath.replace(/\/+$/, "")}/`;
  return files
    .flatMap((f) => {
      const rel = f.path.startsWith(prefix) ? f.path.slice(prefix.length) : "";
      if (!rel || rel.includes("/") || !DOC_RE.test(rel)) return [];
      const content = f.content.trim();
      return [
        {
          name: rel,
          path: f.path,
          content: content.slice(0, AGENT_STUDIO_MAX_KNOWLEDGE_DOC_BYTES),
          bytes: content.length,
        },
      ];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function scanComponents(
  file: RepoFile,
  mastraRoot: string,
  regex: RegExp,
  fallbackId: (m: RegExpMatchArray) => string,
  opts: {
    existing?: readonly { id: string; mastraRoot: string }[];
    filter?: (s: string) => boolean;
    useName?: boolean;
  } = {},
): RepoProcessorSummary[] {
  const found: RepoProcessorSummary[] = [];
  for (const m of file.content.matchAll(regex)) {
    const sourceCode = blockAt(file.content, m.index ?? 0);
    if (opts.filter && !opts.filter(sourceCode)) continue;
    const id = field(sourceCode, "id") ?? fallbackId(m);
    if (
      [...(opts.existing ?? []), ...found].some((i) => i.id === id && i.mastraRoot === mastraRoot)
    )
      continue;
    found.push({
      id,
      name: (opts.useName !== false ? field(sourceCode, "name") : undefined) ?? id,
      description: field(sourceCode, "description") ?? "",
      path: file.path,
      mastraRoot,
      sourceCode,
    });
  }
  return found;
}

const makeAgent = (
  base: Pick<
    StudioAgentSummary,
    "id" | "name" | "path" | "source" | "hasWorkspaceChanges" | "sourceCode"
  > &
    Partial<StudioAgentSummary>,
): StudioAgentSummary => ({
  slug: slugifyAgentName(base.id || base.name),
  description: "",
  model: null,
  reasoningEffort: null,
  instructionsPath: null,
  instructions: "",
  knowledgeDir: null,
  knowledgeDocs: [],
  evalsPath: null,
  evals: [],
  subAgents: [],
  capabilities: { ...EMPTY_AGENT_CAPABILITIES },
  ...base,
});

const loadAssets = (
  ctx: Ctx,
  p: {
    instructionsPath?: string | undefined;
    knowledgeDir?: string | undefined;
    evalsPath?: string | undefined;
  },
) => ({
  instructionsPath: p.instructionsPath ?? null,
  instructions: p.instructionsPath ? (ctx.fileMap.get(p.instructionsPath) ?? "").trim() : "",
  knowledgeDir: p.knowledgeDir ?? null,
  knowledgeDocs: p.knowledgeDir ? collectDocs(p.knowledgeDir, ctx.files) : [],
  evalsPath: p.evalsPath ?? null,
  evals:
    p.evalsPath && ctx.fileMap.has(p.evalsPath)
      ? parseEvalList(ctx.fileMap.get(p.evalsPath) ?? "")
      : [],
});

function buildManifestAgent(entry: ManifestAgentEntry, ctx: Ctx): StudioAgentSummary {
  const assets = loadAssets(ctx, entry);
  const kPrefix = entry.knowledgeDir ? `${entry.knowledgeDir.replace(/\/+$/, "")}/` : "";
  const watched = [
    ".kabiro/agents.json",
    entry.instructionsPath,
    entry.evalsPath,
    ...assets.knowledgeDocs.map((d) => d.path),
  ].filter(Boolean) as string[];
  const v = entry.capabilities.voice;
  const voice: AgentVoiceSummary | null =
    v?.enabled || (entry.runtime?.kind === "http" && Boolean(entry.runtime.voiceWsPath))
      ? { enabled: true, mode: "realtime", ...opt({ speaker: v?.speaker, language: v?.language }) }
      : null;
  return makeAgent({
    id: entry.id,
    name: entry.name,
    description: entry.description,
    path: entry.instructionsPath ?? ".kabiro/agents.json",
    source: "manifest",
    ...opt({
      mastraRoot:
        entry.instructionsPath && isMastraCandidatePath(entry.instructionsPath)
          ? extractMastraRoot(entry.instructionsPath)
          : undefined,
      runtime: entry.runtime,
      evalCommand: entry.evalCommand,
    }),
    model: entry.model ?? null,
    reasoningEffort: entry.reasoningEffort ?? null,
    ...assets,
    subAgents: entry.subAgents,
    capabilities: { ...entry.capabilities, toolsDeclared: true, voice },
    hasWorkspaceChanges:
      watched.some((p) => ctx.dirty.has(p)) ||
      (Boolean(kPrefix) && [...ctx.dirty].some((p) => p.startsWith(kPrefix))),
    sourceCode: JSON.stringify(entry, null, 2),
  });
}

function buildConfigAgent(
  file: RepoFile,
  folder: string,
  root: string,
  ctx: Ctx,
): StudioAgentSummary {
  const prefix = file.path.replace(/config\.(?:ts|js|mjs)$/, "");
  const id = field(file.content, "id") ?? folder;
  const rawCaps = ctx.fileMap.get(`${prefix}capabilities.json`);
  const idx = ["ts", "js", "mjs"]
    .map((ext) => ctx.fileMap.get(`${root}/index.${ext}`))
    .find(Boolean);
  return makeAgent({
    id,
    name: field(file.content, "name") ?? folder,
    description: field(file.content, "description") ?? "",
    path: file.path,
    source: "mastra",
    mastraRoot: root,
    model: field(file.content, "model") ?? null,
    reasoningEffort: parseEffort(file.content),
    ...loadAssets(ctx, {
      instructionsPath: `${prefix}instructions.md`,
      knowledgeDir: `${prefix}knowledge`,
      evalsPath: `${prefix}evals.json`,
    }),
    subAgents: extractSubAgents(idx, id),
    capabilities: rawCaps
      ? parseLegacyCapabilities(parseJson(rawCaps))
      : { ...EMPTY_AGENT_CAPABILITIES },
    hasWorkspaceChanges: [...ctx.dirty].some((p) => p.startsWith(prefix)),
    sourceCode: file.content,
  });
}

function parseRepoCodeFile(file: RepoFile, root: string, dirty: ReadonlySet<string>, acc: RepoAcc) {
  if (!CODE_RE.test(file.path)) return;
  for (const m of file.content.matchAll(/new\s+Agent\s*\(\s*\{/g)) {
    const s = blockAt(file.content, m.index ?? 0);
    if (/\{\s*\.\.\.\w+Config\b/.test(s)) continue;
    const idField = field(s, "id");
    const name = field(s, "name") ?? idField ?? file.path.split("/").pop() ?? "Agent";
    acc.repoAgents.push(
      makeAgent({
        id: idField ?? slugifyAgentName(name),
        name,
        description: field(s, "description") ?? "",
        path: file.path,
        source: "mastra",
        mastraRoot: root,
        model: field(s, "model") ?? null,
        reasoningEffort: parseEffort(s),
        instructions:
          s.match(/\binstructions\s*:\s*["'`]([\s\S]{1,1200}?)["'`]/)?.[1]?.trim() ?? "",
        hasWorkspaceChanges: dirty.has(file.path),
        sourceCode: s,
      }),
    );
  }
  const push = (
    target: RepoProcessorSummary[],
    re: RegExp,
    fb: (m: RegExpMatchArray) => string,
    opts?: {
      existing?: readonly { id: string; mastraRoot: string }[];
      filter?: (s: string) => boolean;
      useName?: boolean;
    },
  ) => target.push(...scanComponents(file, root, re, fb, opts));

  if (
    /(?:^|\/)processors\//i.test(file.path) ||
    /\bsatisfies\s+Processor\b|\bprocessInput\s*\(|\bprocessOutputResult\s*\(/.test(file.content)
  )
    push(
      acc.repoProcessors,
      /(?:const|export\s+const)\s+(\w+)\s*=\s*\{/g,
      (m) => slugifyAgentName(m[1] ?? "processor"),
      {
        existing: acc.repoProcessors,
        filter: (s) => /\b(?:processInput|processOutputResult|processOutputStream)\b/.test(s),
      },
    );
  if (/createScorer\s*\(/.test(file.content))
    push(
      acc.repoScorers,
      /(?:const|export\s+const)\s+(\w+)\s*=\s*createScorer\s*\(/g,
      (m) => slugifyAgentName(m[1] ?? "scorer"),
      { existing: acc.repoScorers },
    );
  if (/createTool\s*\(/.test(file.content)) {
    const before = acc.repoTools.length;
    push(
      acc.repoTools,
      /(?:const|export\s+const)\s+(\w+)\s*=\s*createTool\s*\(/g,
      (m) => m[1] ?? "tool",
      { useName: false },
    );
    if (acc.repoTools.length === before)
      push(acc.repoTools, /createTool\s*\(/g, () => stem(file.path, "tool"), { useName: false });
  }
  if (/createWorkflow\s*\(/.test(file.content)) {
    const defs = collectStepDefs(file.content);
    for (const m of file.content.matchAll(new RegExp(WORKFLOW_RE.source, "g")))
      acc.repoWorkflows.push(parseWorkflow(file, root, m.index ?? 0, defs));
  }
}

function mergeManifestWorkflows(
  manifest: AgentsContract,
  fileMap: ReadonlyMap<string, string>,
  repoWorkflows: RepoWorkflowSummary[],
) {
  for (const wf of manifest.workflows) {
    if (repoWorkflows.some((e) => e.id === wf.id || e.path === wf.path)) continue;
    const content = fileMap.get(wf.path) ?? "";
    const match = content.match(WORKFLOW_RE);
    const mastraRoot = extractMastraRoot(wf.path);
    repoWorkflows.push(
      match?.index !== undefined
        ? {
            ...parseWorkflow(
              { path: wf.path, content },
              mastraRoot,
              match.index,
              collectStepDefs(content),
            ),
            id: wf.id,
            name: wf.name,
          }
        : {
            id: wf.id,
            name: wf.name,
            path: wf.path,
            mastraRoot,
            nodes: [
              { id: "__start__", label: "Trigger / Input", kind: "start", nextIds: [wf.id] },
              { id: wf.id, label: wf.name, kind: "step", nextIds: ["__end__"], line: 1 },
              { id: "__end__", label: "Output", kind: "end", nextIds: [] },
            ],
            sourceCode: content,
          },
    );
  }
}

function collectMastraPkgs(content: string, pkgs: Set<string>) {
  const p = asRec(parseJson(content));
  for (const deps of [asRec(p?.["dependencies"]), asRec(p?.["devDependencies"])])
    for (const k of Object.keys(deps ?? {}))
      if (k.startsWith("@mastra/") || k.startsWith("@chat-adapter/")) pkgs.add(k);
}

export function parseStudioRepoFiles(
  files: readonly RepoFile[],
  dirtyPaths: readonly string[] = [],
) {
  const ctx: Ctx = {
    files,
    fileMap: new Map(files.map((f) => [f.path, f.content])),
    dirty: new Set(dirtyPaths),
  };
  const [mastraRootSet, pkgs] = [new Set<string>(), new Set<string>()];
  let [manifest, manifestError]: [AgentsContract | null, string | null] = [null, null];
  const manifestRaw = ctx.fileMap.get(".kabiro/agents.json");
  if (manifestRaw !== undefined) {
    try {
      manifest = parseAgentsContract(manifestRaw);
    } catch (cause) {
      manifestError =
        cause instanceof AgentsContractError || cause instanceof Error
          ? cause.message
          : "Failed to parse .kabiro/agents.json";
    }
  }
  const acc: RepoAcc = {
    repoAgents: [],
    repoWorkflows: [],
    repoTools: [],
    repoProcessors: [],
    repoScorers: [],
  };
  for (const file of files) {
    if (/(?:^|\/)package\.json$/i.test(file.path)) collectMastraPkgs(file.content, pkgs);
    if (!isMastraCandidatePath(file.path)) continue;
    const root = extractMastraRoot(file.path);
    mastraRootSet.add(root);
    const cfg = file.path.match(
      /(?:^|\/)(?:src\/)?mastra\/agents\/([^/]+)\/config\.(?:ts|js|mjs)$/,
    );
    if (cfg) acc.repoAgents.push(buildConfigAgent(file, cfg[1] ?? "agent", root, ctx));
    else parseRepoCodeFile(file, root, ctx.dirty, acc);
  }
  if (manifest) {
    const bySlug = new Map(acc.repoAgents.map((a) => [a.slug, a]));
    const manifestAgents = manifest.agents.map((entry) => {
      const s = buildManifestAgent(entry, ctx);
      const match = bySlug.get(s.slug);
      if (match?.mastraRoot && !s.mastraRoot) s.mastraRoot = match.mastraRoot;
      return s;
    });
    const slugs = new Set(manifestAgents.map((a) => a.slug));
    acc.repoAgents = [...manifestAgents, ...acc.repoAgents.filter((a) => !slugs.has(a.slug))];
    mergeManifestWorkflows(manifest, ctx.fileMap, acc.repoWorkflows);
  }
  return {
    hasAgentsManifest: manifest !== null,
    manifestError,
    mastraRoots: [...mastraRootSet].sort(),
    installedMastraPackages: [...pkgs].sort(),
    ...acc,
  };
}
