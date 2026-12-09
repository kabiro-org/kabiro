import type { z } from "zod";
import {
  libraryCoverInput,
  mcpChoiceInput,
  mcpConnectInput,
  mcpLibraryView,
  mcpReviewInput,
  mcpSaveInput,
} from "#domain/skills-and-mcp";
import { parseBoundedCommand } from "../../shared/command-error";
import { mcpGrantInput } from "./commands";
import type { createMCPConnections } from "./connections";

const parseMCPCommand = <T>(input: unknown, schema: z.ZodType<T>) =>
  parseBoundedCommand(input, schema, 128_000, "MCP command");

export function createMCPService(
  connections: Pick<ReturnType<typeof createMCPConnections>, "library" | "connect">,
) {
  const library = connections.library;
  return {
    async get(userID: string, projectID?: string) {
      // Project grants and private ownership stay in the existing controller.
      // Validate the projection before native serialization, including SQL arrays.
      return mcpLibraryView.parse(await library.view(userID, projectID));
    },
    save(userID: string, input: z.input<typeof mcpSaveInput>) {
      return library.save(parseMCPCommand(input, mcpSaveInput), userID);
    },
    cover(userID: string, input: z.input<typeof libraryCoverInput>) {
      return library.cover(parseMCPCommand(input, libraryCoverInput), userID);
    },
    choose(userID: string, input: z.input<typeof mcpChoiceInput>) {
      return library.choose(parseMCPCommand(input, mcpChoiceInput), userID);
    },
    connect(userID: string, id: string, input: z.input<typeof mcpConnectInput>) {
      // An admitted credential exchange is not owned by a browser request.
      return connections.connect(id, userID, parseMCPCommand(input, mcpConnectInput));
    },
    review(userID: string, id: string, input: z.input<typeof mcpReviewInput>) {
      const value = parseMCPCommand(input, mcpReviewInput);
      return library.review(id, userID, value.expectedVersion, value.tools);
    },
    grant(userID: string, id: string, input: z.input<typeof mcpGrantInput>) {
      const value = parseMCPCommand(input, mcpGrantInput);
      return library.grant(id, value.projectId, userID, value.enabled, value.expectedVersion);
    },
    disconnect(userID: string, id: string) {
      return library.disconnect(id, userID);
    },
  };
}
