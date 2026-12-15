import {
  type AgentsContract,
  AgentsContractError,
  type ManifestAgentEntry,
  parseAgentsContract,
} from "./agents-contract";
import {
  AGENT_STUDIO_MAX_KNOWLEDGE_DOC_BYTES,
  type AgentVoiceSummary,
  type RepoKnowledgeDoc,
  type RepoWorkflowSummary,
  type StudioAgentSummary,
  slugifyAgentName,
} from "./project-agents";
import { parseEvalList } from "./project-agents-evals";

type RepoFile = { path: string; content: string };

const DOC_RE = /\.(?:md|markdown|txt|csv|json)$/i;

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

function buildManifestAgent(
  entry: ManifestAgentEntry,
  files: readonly RepoFile[],
  fileMap: ReadonlyMap<string, string>,
  dirty: ReadonlySet<string>,
): StudioAgentSummary {
  const instructionsPath = entry.instructionsPath ?? null;
  const instructions = instructionsPath ? (fileMap.get(instructionsPath) ?? "").trim() : "";
  const knowledgeDir = entry.knowledgeDir ?? null;
  const knowledgeDocs = knowledgeDir ? collectDocs(knowledgeDir, files) : [];
  const evalsPath = entry.evalsPath ?? null;
  const evals =
    evalsPath && fileMap.has(evalsPath) ? parseEvalList(fileMap.get(evalsPath) ?? "") : [];
  const kPrefix = knowledgeDir ? `${knowledgeDir.replace(/\/+$/, "")}/` : "";
  const watched = [
    ".kabiro/agents.json",
    instructionsPath,
    evalsPath,
    ...knowledgeDocs.map((d) => d.path),
  ].filter(Boolean) as string[];
  const v = entry.capabilities.voice;
  const voice: AgentVoiceSummary | null =
    v?.enabled || (entry.runtime?.kind === "http" && Boolean(entry.runtime.voiceWsPath))
      ? {
          enabled: true,
          mode: "realtime",
          ...(v?.speaker !== undefined ? { speaker: v.speaker } : {}),
          ...(v?.language !== undefined ? { language: v.language } : {}),
        }
      : null;
  return {
    slug: slugifyAgentName(entry.id || entry.name),
    id: entry.id,
    name: entry.name,
    description: entry.description,
    path: instructionsPath ?? ".kabiro/agents.json",
    ...(entry.runtime !== undefined ? { runtime: entry.runtime } : {}),
    ...(entry.evalCommand !== undefined ? { evalCommand: entry.evalCommand } : {}),
    model: entry.model ?? null,
    reasoningEffort: entry.reasoningEffort ?? null,
    instructionsPath,
    instructions,
    knowledgeDir,
    knowledgeDocs,
    evalsPath,
    evals,
    subAgents: entry.subAgents,
    capabilities: { ...entry.capabilities, toolsDeclared: true, voice },
    hasWorkspaceChanges:
      watched.some((p) => dirty.has(p)) ||
      (Boolean(kPrefix) && [...dirty].some((p) => p.startsWith(kPrefix))),
    sourceCode: JSON.stringify(entry, null, 2),
  };
}

export function parseStudioRepoFiles(
  files: readonly RepoFile[],
  dirtyPaths: readonly string[] = [],
) {
  const fileMap = new Map(files.map((f) => [f.path, f.content]));
  const dirty = new Set(dirtyPaths);
  let manifest: AgentsContract | null = null;
  let manifestError: string | null = null;
  const manifestRaw = fileMap.get(".kabiro/agents.json");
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
  const repoAgents: StudioAgentSummary[] = manifest
    ? manifest.agents.map((entry) => buildManifestAgent(entry, files, fileMap, dirty))
    : [];
  const repoWorkflows: RepoWorkflowSummary[] = manifest
    ? manifest.workflows.map((wf) => ({
        id: wf.id,
        name: wf.name,
        path: wf.path,
        sourceCode: fileMap.get(wf.path) ?? "",
      }))
    : [];
  return {
    hasAgentsManifest: manifest !== null,
    manifestError,
    repoAgents,
    repoWorkflows,
  };
}
