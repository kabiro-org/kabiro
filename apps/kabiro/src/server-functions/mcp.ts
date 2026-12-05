import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import type { libraryCoverInput } from "#domain/conversation/library-covers";
import type {
  mcpChoiceInput,
  mcpConnectInput,
  mcpReviewInput,
  mcpSaveInput,
} from "#domain/conversation/mcp-library";
import type { mcpGrantInput, mcpSharingInput } from "../mcp/commands";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getMCPLibrary = createServerFn({
  method: "POST",
  strict: { input: false, output: false },
})
  .validator((args: [projectID?: string | undefined]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.mcp.get(context.actorID, z.uuid().optional().parse(projectID))),
  );
export const saveMCPDefinition = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof mcpSaveInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.mcp.save(context.actorID, input)),
  );
export const saveMCPCover = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof libraryCoverInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.mcp.cover(context.actorID, input)),
  );
export const saveMCPChoice = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof mcpChoiceInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.mcp.choose(context.actorID, input)),
  );
export const proposeMCPSharing = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof mcpSharingInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.mcp.propose(context.actorID, input)),
  );
export const acceptMCPSharing = createServerFn({ method: "POST" })
  .validator((args: [id: string]) => args)
  .handler(async ({ data: [id] }) =>
    kabiroWrite((context) => context.mcp.accept(context.actorID, z.uuid().parse(id))),
  );
export const connectMCP = createServerFn({ method: "POST" })
  .validator((args: [id: string, input: z.input<typeof mcpConnectInput>]) => args)
  .handler(async ({ data: [id, input] }) =>
    kabiroWrite((context) => context.mcp.connect(context.actorID, z.uuid().parse(id), input)),
  );
export const reviewMCPAccess = createServerFn({ method: "POST" })
  .validator((args: [id: string, input: z.input<typeof mcpReviewInput>]) => args)
  .handler(async ({ data: [id, input] }) =>
    kabiroWrite((context) => context.mcp.review(context.actorID, z.uuid().parse(id), input)),
  );
export const grantMCPProject = createServerFn({ method: "POST" })
  .validator((args: [id: string, input: z.input<typeof mcpGrantInput>]) => args)
  .handler(async ({ data: [id, input] }) =>
    kabiroWrite((context) => context.mcp.grant(context.actorID, z.uuid().parse(id), input)),
  );
export const disconnectMCP = createServerFn({ method: "POST" })
  .validator((args: [id: string]) => args)
  .handler(async ({ data: [id] }) =>
    kabiroWrite((context) => context.mcp.disconnect(context.actorID, z.uuid().parse(id))),
  );

registerSharedReads(getMCPLibrary);
