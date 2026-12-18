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
  mcpGrantInput,
  mcpReviewInput,
  mcpSaveInput,
} from "#domain/skills-and-mcp";
import { idArg, noArgs, writeMiddleware, zodArgs } from "./context";

// --- MCP ---

const mcpLibraryArgs = z.tuple([z.uuid().optional()]);

export const getMCPLibrary = createServerFn({
  method: "POST",
  strict: { input: false, output: false },
})
  .validator((args: [projectID?: string | undefined]) => mcpLibraryArgs.parse(args ?? []))
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.mcp.library.view(kabiro.actorID, projectID),
  );

export const saveMCPDefinition = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(mcpSaveInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.mcp.library.save(input, kabiro.actorID),
  );

export const saveMCPChoice = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(mcpChoiceInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.mcp.library.choose(input, kabiro.actorID),
  );

export const saveMCPCover = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(libraryCoverInput))
  .handler(({ data: [input], context: { kabiro } }) =>
    kabiro.mcp.library.saveCover(input, kabiro.actorID),
  );

export const connectMCP = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), mcpConnectInput))
  .handler(({ data: [id, input], context: { kabiro } }) =>
    kabiro.mcp.connect(id, kabiro.actorID, input),
  );

export const reviewMCPAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), mcpReviewInput))
  .handler(({ data: [id, input], context: { kabiro } }) =>
    kabiro.mcp.library.review(id, kabiro.actorID, input.tools),
  );

export const grantMCPProject = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), mcpGrantInput))
  .handler(({ data: [id, input], context: { kabiro } }) =>
    kabiro.mcp.library.grant(id, input.projectId, kabiro.actorID, input.enabled),
  );

export const disconnectMCP = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(({ data: [id], context: { kabiro } }) =>
    kabiro.mcp.library.disconnect(id, kabiro.actorID),
  );

// --- Monitoring ---

export const getProjectMonitoring = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(({ data: [projectID], context: { kabiro } }) =>
    kabiro.monitoring.view(projectID, kabiro.actorID),
  );

export const saveProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), monitoringSave))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.monitoring.save(projectID, kabiro.actorID, input),
  );

export const disableProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), z.uuid(), monitoringChange))
  .handler(({ data: [projectID, id, input], context: { kabiro } }) =>
    kabiro.monitoring.change(projectID, id, kabiro.actorID, "disable", input),
  );

export const rotateProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), z.uuid(), monitoringChange))
  .handler(({ data: [projectID, id, input], context: { kabiro } }) =>
    kabiro.monitoring.change(projectID, id, kabiro.actorID, "rotate", input),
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
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), repositoryMirrorCreate))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.repositoryMirrors.create(kabiro.actorID, projectID, input),
  );

export const removeRepositoryMirror = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), repositoryMirrorRemove))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.repositoryMirrors.remove(kabiro.actorID, projectID, input),
  );

export const syncRepositoryMirrors = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(z.uuid(), repositoryMirrorCommand))
  .handler(({ data: [projectID, input], context: { kabiro } }) =>
    kabiro.repositoryMirrors.sync(kabiro.actorID, projectID, input.commandID),
  );
