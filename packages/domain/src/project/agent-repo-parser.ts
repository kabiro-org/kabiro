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

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function scanInstalledMastraPackages(files: readonly RepoFile[]): Set<string> {
  const installedPkgSet = new Set<string>();
  for (const file of files) {
    if (!/(?:^|\/)package\.json$/i.test(file.path)) continue;
    const parsed = safeParseJson(file.content) as
      | { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
      | undefined;
    if (!parsed || typeof parsed !== "object") continue;
    for (const deps of [parsed.dependencies, parsed.devDependencies]) {
      if (!deps || typeof deps !== "object") continue;
      for (const pkg of Object.keys(deps)) {
        if (pkg.startsWith("@mastra/") || pkg.startsWith("@chat-adapter/")) {
          installedPkgSet.add(pkg);
        }
      }
    }
  }
  return installedPkgSet;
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
  const idMatch = file.content.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
  const nameMatch = file.content.match(/\bname\s*:\s*["'`]([^"'`]+)["'`]/);
  const descMatch = file.content.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
  const modelMatch = file.content.match(/\bmodel\s*:\s*["'`]([^"'`]+)["'`]/);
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
      const body = rawSkill.replace(/^---\s*\n[\s\S]*?---\s*\n?/, "").trim();
      skills.push({
        id: `repo-skill-${skillMatch[1]}`,
        name: fmName?.[1]?.trim() || skillMatch[1],
        content: body,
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
      continue;
    }
    if (rel === "capabilities.json") {
      const parsed = safeParseJson(candidate.content);
      if (parsed !== undefined) {
        capabilities = normalizeProjectAgentCapabilities(parsed);
        explicitCapabilitiesAgentIds.add(idMatch?.[1] ?? folder);
      }
    }
  }

  return {
    id: idMatch?.[1] ?? folder,
    name: nameMatch?.[1] ?? folder,
    description: descMatch?.[1] ?? "",
    path: file.path,
    mastraRoot,
    model: modelMatch?.[1] ?? null,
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
  if (!/new\s+Agent\s*\(/.test(file.content) || !/\.(?:ts|tsx|js|mjs)$/.test(file.path)) {
    return [];
  }
  const agents: RepoAgentSummary[] = [];
  for (const match of file.content.matchAll(/new\s+Agent\s*\(\s*\{/g)) {
    const snippet = extractBalancedBlock(file.content, match.index ?? 0);
    const idMatch = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
    const nameMatch = snippet.match(/\bname\s*:\s*["'`]([^"'`]+)["'`]/);
    const descMatch = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
    const modelMatch = snippet.match(/\bmodel\s*:\s*["'`]([^"'`]+)["'`]/);
    const instrMatch = snippet.match(/\binstructions\s*:\s*["'`]([\s\S]{1,1200}?)["'`]/);
    const name = nameMatch?.[1] ?? idMatch?.[1] ?? file.path.split("/").pop() ?? "Agent";
    const instr = instrMatch?.[1]?.trim() ?? "";
    agents.push({
      id: idMatch?.[1] ?? slugifyAgentName(name),
      name,
      description: descMatch?.[1] ?? "",
      path: file.path,
      mastraRoot,
      model: modelMatch?.[1] ?? null,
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

function parseRepoProcessors(
  file: RepoFile,
  mastraRoot: string,
  existing: readonly RepoProcessorSummary[],
): RepoProcessorSummary[] {
  if (
    !/\.(?:ts|tsx|js|mjs)$/.test(file.path) ||
    !(
      /(?:^|\/)processors\//i.test(file.path) ||
      /\bsatisfies\s+Processor\b/.test(file.content) ||
      /\bprocessInput\s*\(|\bprocessOutputResult\s*\(/.test(file.content)
    )
  ) {
    return [];
  }
  const found: RepoProcessorSummary[] = [];
  for (const match of file.content.matchAll(/(?:const|export\s+const)\s+(\w+)\s*=\s*\{/g)) {
    const varName = match[1] ?? "processor";
    const snippet = extractBalancedBlock(file.content, match.index ?? 0);
    if (!/\b(?:processInput|processOutputResult|processOutputStream)\b/.test(snippet)) continue;
    const idMatch = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
    const nameMatch = snippet.match(/\bname\s*:\s*["'`]([^"'`]+)["'`]/);
    const descMatch = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
    const id = idMatch?.[1] ?? slugifyAgentName(varName);
    if (
      !existing.some((p) => p.id === id && p.mastraRoot === mastraRoot) &&
      !found.some((p) => p.id === id && p.mastraRoot === mastraRoot)
    ) {
      found.push({
        id,
        name: nameMatch?.[1] ?? id,
        description: descMatch?.[1] ?? "",
        path: file.path,
        mastraRoot,
        sourceCode: snippet,
      });
    }
  }
  return found;
}

function parseRepoScorers(
  file: RepoFile,
  mastraRoot: string,
  existing: readonly RepoScorerSummary[],
): RepoScorerSummary[] {
  if (!/createScorer\s*\(/.test(file.content) || !/\.(?:ts|tsx|js|mjs)$/.test(file.path)) {
    return [];
  }
  const found: RepoScorerSummary[] = [];
  const regex = /(?:const|export\s+const)\s+(\w+)\s*=\s*createScorer\s*\(/g;
  for (const match of file.content.matchAll(regex)) {
    const varName = match[1] ?? "scorer";
    const snippet = extractBalancedBlock(file.content, match.index ?? 0);
    const idMatch = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
    const nameMatch = snippet.match(/\bname\s*:\s*["'`]([^"'`]+)["'`]/);
    const descMatch = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
    const id = idMatch?.[1] ?? slugifyAgentName(varName);
    if (
      !existing.some((s) => s.id === id && s.mastraRoot === mastraRoot) &&
      !found.some((s) => s.id === id && s.mastraRoot === mastraRoot)
    ) {
      found.push({
        id,
        name: nameMatch?.[1] ?? id,
        description: descMatch?.[1] ?? "",
        path: file.path,
        mastraRoot,
        sourceCode: snippet,
      });
    }
  }
  return found;
}

function parseRepoTools(file: RepoFile, mastraRoot: string): RepoToolSummary[] {
  if (!/createTool\s*\(/.test(file.content) || !/\.(?:ts|tsx|js|mjs)$/.test(file.path)) {
    return [];
  }
  const tools: RepoToolSummary[] = [];
  const namedRegex = /(?:const|export\s+const)\s+(\w+)\s*=\s*createTool\s*\(/g;
  for (const match of file.content.matchAll(namedRegex)) {
    const varName = match[1] ?? "tool";
    const snippet = extractBalancedBlock(file.content, match.index ?? 0);
    const idMatch = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
    const descMatch = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
    tools.push({
      id: idMatch?.[1] ?? varName,
      name: idMatch?.[1] ?? varName,
      description: descMatch?.[1] ?? "",
      path: file.path,
      mastraRoot,
      sourceCode: snippet,
    });
  }
  if (tools.length > 0) return tools;

  for (const match of file.content.matchAll(/createTool\s*\(/g)) {
    const snippet = extractBalancedBlock(file.content, match.index ?? 0);
    const idMatch = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
    const descMatch = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
    const id =
      idMatch?.[1] ??
      file.path
        .split("/")
        .pop()
        ?.replace(/\.\w+$/, "") ??
      "tool";
    tools.push({
      id,
      name: id,
      description: descMatch?.[1] ?? "",
      path: file.path,
      mastraRoot,
      sourceCode: snippet,
    });
  }
  return tools;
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

function inferVoiceFromIndex(indexSource: string): ProjectAgentCapabilities["voice"] {
  if (/@mastra\/voice-google-gemini-live/.test(indexSource)) {
    return { mode: "realtime", provider: "google-gemini-live" };
  }
  if (/@mastra\/voice-openai-realtime/.test(indexSource)) {
    return { mode: "realtime", provider: "openai-realtime" };
  }
  if (/CompositeVoice|@mastra\/core\/voice|@mastra\/voice-/.test(indexSource)) {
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
  return null;
}

function inferCapabilitiesFromIndex(
  agent: RepoAgentSummary,
  indexSource: string,
  repoTools: readonly RepoToolSummary[],
  repoProcessors: readonly RepoProcessorSummary[],
  repoScorers: readonly RepoScorerSummary[],
): ProjectAgentCapabilities {
  const rootTools = repoTools.filter((t) => t.mastraRoot === agent.mastraRoot);
  const rootProcessors = repoProcessors.filter((p) => p.mastraRoot === agent.mastraRoot);
  const rootScorers = repoScorers.filter((s) => s.mastraRoot === agent.mastraRoot);

  const channels: ProjectAgentCapabilities["channels"] = [];
  if (/@chat-adapter\/slack/.test(indexSource)) channels.push({ kind: "slack", enabled: true });
  if (/@chat-adapter\/teams/.test(indexSource)) channels.push({ kind: "teams", enabled: true });
  if (/@chat-adapter\/discord/.test(indexSource)) channels.push({ kind: "discord", enabled: true });

  return normalizeProjectAgentCapabilities({
    tools: matchReferencedIds(rootTools, indexSource, "Tool"),
    voice: inferVoiceFromIndex(indexSource),
    channels,
    guardrails: {
      pii: [],
      promptInjection: false,
      customProcessors: matchReferencedIds(rootProcessors, indexSource, "Processor"),
    },
    scorers: matchReferencedIds(rootScorers, indexSource, "Scorer"),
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
    if (!indexSource) continue;
    agent.capabilities = inferCapabilitiesFromIndex(
      agent,
      indexSource,
      repoTools,
      repoProcessors,
      repoScorers,
    );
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
