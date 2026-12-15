import {
  isSafeAgentContentPath,
  isSafeRepoRelativePath,
  upsertAgentsManifestEntry,
} from "./agents-contract";
import { slugifyAgentName } from "./project-agents";

type GeneratedFile = { path: string; content: string };

const FORBIDDEN_ROOT_SEGMENTS = new Set([".git", ".forgejo", ".kabiro"]);

/**
 * Validates and normalizes an optional repository-relative folder for agent assets
 * (e.g. `agents` or `apps/assistant-api/agents`).
 */
export function validateAgentRoot(raw: string | undefined): string {
  if (raw === undefined) return "agents";
  if (raw.includes("\0") || raw.includes("\\")) {
    throw new Error("Invalid agent folder path: backslashes and null bytes are not allowed.");
  }
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "agents";
  if (
    trimmed.length > 200 ||
    !isSafeAgentContentPath(trimmed) ||
    trimmed.split("/").some((seg) => FORBIDDEN_ROOT_SEGMENTS.has(seg.toLowerCase()))
  ) {
    throw new Error(`Invalid agent folder path: "${trimmed}".`);
  }
  return trimmed;
}

/**
 * Generates framework-agnostic starter files for a brand-new project agent
 * (`instructions.md`, `evals.json`, and a non-destructive `.kabiro/agents.json` entry).
 */
export function generateStarterAgentScaffold(input: {
  agentRoot?: string | undefined;
  name: string;
  description: string;
  instructions: string;
  model?: string | undefined;
  existingManifest?: string | undefined;
}): { slug: string; files: GeneratedFile[] } {
  const slug = slugifyAgentName(input.name);
  const cleanRoot = validateAgentRoot(input.agentRoot);
  const agentDir = `${cleanRoot}/${slug}`;
  const model = input.model?.trim() || "openai/gpt-6.1-sol";

  const instructionsPath = `${agentDir}/instructions.md`;
  const knowledgeDir = `${agentDir}/knowledge`;
  const evalsPath = `${agentDir}/evals.json`;
  if (
    !isSafeRepoRelativePath(instructionsPath) ||
    !isSafeRepoRelativePath(knowledgeDir) ||
    !isSafeRepoRelativePath(evalsPath)
  ) {
    throw new Error("Generated agent paths failed repository safety validation.");
  }

  const files: GeneratedFile[] = [
    {
      path: instructionsPath,
      content: `${input.instructions.trim() || `You are ${input.name.trim()}.`}\n`,
    },
    { path: evalsPath, content: "[]\n" },
    {
      path: ".kabiro/agents.json",
      content: upsertAgentsManifestEntry(input.existingManifest, {
        id: slug,
        name: input.name.trim(),
        description: input.description.trim(),
        model,
        instructionsPath,
        knowledgeDir,
        evalsPath,
      }),
    },
  ];

  return { slug, files };
}
