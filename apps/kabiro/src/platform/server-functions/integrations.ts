import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { monitoringChange, monitoringSave } from "#domain/monitoring";
import {
  repositoryMirrorCommand,
  repositoryMirrorCreate,
  repositoryMirrorRemove,
} from "#domain/project";
import {
  libraryCoverInput,
  mcpChoiceInput,
  mcpConnectInput,
  mcpReviewInput,
  mcpSaveInput,
} from "#domain/skills-and-mcp";
import { mcpGrantInput } from "../../integrations/mcp/commands";
import { freshWriteMiddleware, idArg, noArgs, writeMiddleware, zodArgs } from "./context";
import { registerSharedReads } from "./shared-reads";

// --- MCP ---

const mcpLibraryArgs = z.tuple([z.uuid().optional()]);

export const getMCPLibrary = createServerFn({
  method: "POST",
  strict: { input: false, output: false },
})
  .validator((args: [projectID?: string | undefined]) => mcpLibraryArgs.parse(args ?? []))
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.mcp.get(kabiro.actorID, projectID),
  );

export const saveMCPDefinition = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(mcpSaveInput))
  .handler(({ data: [input], context: { kabiro } }) => kabiro.mcp.save(kabiro.actorID, input));

export const saveMCPCover = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(libraryCoverInput))
  .handler(({ data: [input], context: { kabiro } }) => kabiro.mcp.cover(kabiro.actorID, input));

export const saveMCPChoice = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(mcpChoiceInput))
  .handler(({ data: [input], context: { kabiro } }) => kabiro.mcp.choose(kabiro.actorID, input));

export const connectMCP = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), mcpConnectInput))
  .handler(({ data: [id, input], context: { kabiro } }) =>
    kabiro.mcp.connect(kabiro.actorID, id, input),
  );

export const reviewMCPAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), mcpReviewInput))
  .handler(({ data: [id, input], context: { kabiro } }) =>
    kabiro.mcp.review(kabiro.actorID, id, input),
  );

export const grantMCPProject = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), mcpGrantInput))
  .handler(({ data: [id, input], context: { kabiro } }) =>
    kabiro.mcp.grant(kabiro.actorID, id, input),
  );

export const disconnectMCP = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [id], context: { kabiro } }) => kabiro.mcp.disconnect(kabiro.actorID, id));

// --- Monitoring ---

export const getProjectMonitoring = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.monitoring.get(kabiro.actorID, projectID),
  );

export const saveProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), monitoringSave))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.monitoring.save(kabiro.actorID, projectID, input),
  );

export const disableProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), z.uuid(), monitoringChange))
  .handler(({ data: [projectID, id, input], context: { kabiro } }) =>
    kabiro.monitoring.disable(kabiro.actorID, projectID, id, input),
  );

export const rotateProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(z.uuid(), z.uuid(), monitoringChange))
  .handler(({ data: [projectID, id, input], context: { kabiro } }) =>
    kabiro.monitoring.rotate(kabiro.actorID, projectID, id, input),
  );

// --- Repository Mirrors ---

export const getRepositoryMirrorProjects = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(({ context: { kabiro } }) => kabiro.repositoryMirrors.projects(kabiro.actorID));

export const getRepositoryMirrors = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.repositoryMirrors.get(kabiro.actorID, projectID),
  );

export const createRepositoryMirror = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(z.uuid(), repositoryMirrorCreate))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.repositoryMirrors.create(kabiro.actorID, projectID, input),
  );

export const removeRepositoryMirror = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(z.uuid(), repositoryMirrorRemove))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.repositoryMirrors.remove(kabiro.actorID, projectID, input),
  );

export const syncRepositoryMirrors = createServerFn({ method: "POST" })
  .middleware([freshWriteMiddleware])
  .validator(zodArgs(z.uuid(), repositoryMirrorCommand))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.repositoryMirrors.sync(kabiro.actorID, projectID, input.commandID),
  );

registerSharedReads(
  getMCPLibrary,
  getProjectMonitoring,
  getRepositoryMirrorProjects,
  getRepositoryMirrors,
);
