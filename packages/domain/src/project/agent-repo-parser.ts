import {
  extractMastraRoot,
  isMastraCandidatePath,
  PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES,
  type ProjectAgentKnowledgeDoc,
  type ProjectAgentSkill,
  type RepoAgentSummary,
  type RepoProcessorSummary,
  type RepoScorerSummary,
  type RepoToolSummary,
  type RepoWorkflowSummary,
  slugifyAgentName,
} from "./agent-schemas";
import { extractBalancedBlock, parseWorkflowsFromFile } from "./agent-workflows";
import {
  DEFAULT_AGENT_CAPABILITIES,
  normalizeProjectAgentCapabilities,
  type ProjectAgentCapabilities,
} from "./mastra-integrations";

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
  const tempMatch = file.content.match(/\btemperature\s*:\s*(-?\d+(?:\.\d+)?)/);
  const parsedTemp = tempMatch?.[1] !== undefined ? Number(tempMatch[1]) : null;
  const temperature =
    parsedTemp !== null && Number.isFinite(parsedTemp) && parsedTemp >= 0 && parsedTemp <= 2
      ? parsedTemp
      : null;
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
    temperature,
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
      temperature: null,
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
