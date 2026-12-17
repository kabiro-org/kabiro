import {
  isSafeAgentContentPath,
  isSafeRepoRelativePath,
  upsertAgentsManifestEntry,
} from "./agents-contract";
import { slugifyAgentName } from "./project-agents";

const FORBIDDEN_ROOT_SEGMENTS = new Set([".git", ".forgejo", ".kabiro"]);

export function validateAgentRoot(raw: string | undefined): string {
  if (raw === undefined) return "agents";
  if (raw.includes("\0") || raw.includes("\\"))
    throw new Error("Invalid agent folder path: backslashes and null bytes are not allowed.");
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "agents";
  if (
    trimmed.length > 200 ||
    !isSafeAgentContentPath(trimmed) ||
    trimmed.split("/").some((seg) => FORBIDDEN_ROOT_SEGMENTS.has(seg.toLowerCase()))
  )
    throw new Error(`Invalid agent folder path: "${trimmed}".`);
  return trimmed;
}

export function generateStarterAgentScaffold(input: {
  agentRoot?: string | undefined;
  name: string;
  description: string;
  instructions: string;
  model?: string | undefined;
  existingManifest?: string | undefined;
}): { slug: string; files: Array<{ path: string; content: string }> } {
  const slug = slugifyAgentName(input.name);
  const agentDir = `${validateAgentRoot(input.agentRoot)}/${slug}`;
  const instructionsPath = `${agentDir}/instructions.md`;
  const knowledgeDir = `${agentDir}/knowledge`;
  const evalsPath = `${agentDir}/evals.json`;
  if (
    !isSafeRepoRelativePath(instructionsPath) ||
    !isSafeRepoRelativePath(knowledgeDir) ||
    !isSafeRepoRelativePath(evalsPath)
  )
    throw new Error("Generated agent paths failed repository safety validation.");
  return {
    slug,
    files: [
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
          model: input.model?.trim() || "openai/gpt-6.1-sol",
          instructionsPath,
          knowledgeDir,
          evalsPath,
        }),
      },
    ],
  };
}
