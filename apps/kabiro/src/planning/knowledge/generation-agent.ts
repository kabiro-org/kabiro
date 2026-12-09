import type { WikiGenerationOutput } from "#domain/knowledge";
import type { WikiGenerationInput } from "./generation-prompts";

export async function generateWiki(input: WikiGenerationInput): Promise<WikiGenerationOutput> {
  input.signal.throwIfAborted();
  const { generateWiki: generate } = await import("./generation-workflow");
  input.signal.throwIfAborted();
  return generate(input);
}
