import { z } from "zod";
import { projectAgentOutput } from "#domain/conversation/conversation";

export const projectAgentStructuredOutput = z.object({ output: projectAgentOutput }).strict();

export async function generateProjectResponse(
  input: Parameters<typeof import("./engine").generateProjectResponse>[0],
) {
  input.signal.throwIfAborted();
  const { generateProjectResponse: generate } = await import("./engine");
  input.signal.throwIfAborted();
  return generate(input);
}
