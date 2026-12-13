import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import type { monitoringChange, monitoringSave } from "#domain/monitoring";
import {
  repositoryMirrorCommand,
  repositoryMirrorCreate,
  repositoryMirrorRemove,
} from "#domain/project";
import type {
  libraryCoverInput,
  mcpChoiceInput,
  mcpConnectInput,
  mcpReviewInput,
  mcpSaveInput,
} from "#domain/skills-and-mcp";
import type { mcpGrantInput } from "../../integrations/mcp/commands";
import { kabiroFreshWrite, kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

const noArgs = (args: never[]) => args;
const idArg = (args: [id: string]) => args;
const uuid = (value: string) => z.uuid().parse(value);

// --- MCP ---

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

export const connectMCP = createServerFn({ method: "POST" })
  .validator((args: [id: string, input: z.input<typeof mcpConnectInput>]) => args)
  .handler(async ({ data: [id, input] }) =>
    kabiroWrite((context) => context.mcp.connect(context.actorID, uuid(id), input)),
  );

export const reviewMCPAccess = createServerFn({ method: "POST" })
  .validator((args: [id: string, input: z.input<typeof mcpReviewInput>]) => args)
  .handler(async ({ data: [id, input] }) =>
    kabiroWrite((context) => context.mcp.review(context.actorID, uuid(id), input)),
  );

export const grantMCPProject = createServerFn({ method: "POST" })
  .validator((args: [id: string, input: z.input<typeof mcpGrantInput>]) => args)
  .handler(async ({ data: [id, input] }) =>
    kabiroWrite((context) => context.mcp.grant(context.actorID, uuid(id), input)),
  );

export const disconnectMCP = createServerFn({ method: "POST" })
  .validator(idArg)
  .handler(async ({ data: [id] }) =>
    kabiroWrite((context) => context.mcp.disconnect(context.actorID, uuid(id))),
  );

// --- Monitoring ---

export const getProjectMonitoring = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.monitoring.get(context.actorID, uuid(projectID))),
  );

export const saveProjectMonitoring = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof monitoringSave>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) => context.monitoring.save(context.actorID, uuid(projectID), input)),
  );

export const disableProjectMonitoring = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, id: string, input: z.input<typeof monitoringChange>]) => args,
  )
  .handler(async ({ data: [projectID, id, input] }) =>
    kabiroWrite((context) =>
      context.monitoring.disable(context.actorID, uuid(projectID), uuid(id), input),
    ),
  );

export const rotateProjectMonitoring = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, id: string, input: z.input<typeof monitoringChange>]) => args,
  )
  .handler(async ({ data: [projectID, id, input] }) =>
    kabiroFreshWrite((context) =>
      context.monitoring.rotate(context.actorID, uuid(projectID), uuid(id), input),
    ),
  );

// --- Repository Mirrors ---

export const getRepositoryMirrorProjects = createServerFn({ method: "POST" })
  .validator(noArgs)
  .handler(async () =>
    kabiroRead((context) => context.repositoryMirrors.projects(context.actorID)),
  );

export const getRepositoryMirrors = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.repositoryMirrors.get(context.actorID, uuid(projectID))),
  );

export const createRepositoryMirror = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof repositoryMirrorCreate>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite((context) =>
      context.repositoryMirrors.create(
        context.actorID,
        uuid(projectID),
        repositoryMirrorCreate.parse(input),
      ),
    ),
  );

export const removeRepositoryMirror = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof repositoryMirrorRemove>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite((context) =>
      context.repositoryMirrors.remove(
        context.actorID,
        uuid(projectID),
        repositoryMirrorRemove.parse(input),
      ),
    ),
  );

export const syncRepositoryMirrors = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof repositoryMirrorCommand>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite((context) =>
      context.repositoryMirrors.sync(
        context.actorID,
        uuid(projectID),
        repositoryMirrorCommand.parse(input).commandID,
      ),
    ),
  );

registerSharedReads(
  getMCPLibrary,
  getProjectMonitoring,
  getRepositoryMirrorProjects,
  getRepositoryMirrors,
);
