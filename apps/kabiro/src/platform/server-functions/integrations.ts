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
import {
  authMiddleware,
  idAnd,
  idArg,
  noArgs,
  twoIdsAnd,
  withActor,
  writeMiddleware,
  zodArgs,
} from "./context";

// --- MCP ---

const mcpLibraryArgs = z.union([z.tuple([]), z.tuple([z.uuid()])]);

export const getMCPLibrary = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((args: never[] | [string]): [] | [string] => mcpLibraryArgs.parse(args))
  .handler(withActor((kabiro, actor, args) => kabiro.mcp.library.view(actor, ...args)));

export const saveMCPDefinition = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(mcpSaveInput))
  .handler(withActor((kabiro, actor, args) => kabiro.mcp.library.save(...args, actor)));

export const saveMCPChoice = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(mcpChoiceInput))
  .handler(withActor((kabiro, actor, args) => kabiro.mcp.library.choose(...args, actor)));

export const saveMCPCover = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(zodArgs(libraryCoverInput))
  .handler(withActor((kabiro, actor, args) => kabiro.mcp.library.saveCover(...args, actor)));

export const connectMCP = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(mcpConnectInput))
  .handler(withActor((kabiro, actor, [id, input]) => kabiro.mcp.connect(id, actor, input)));

export const reviewMCPAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(mcpReviewInput))
  .handler(
    withActor((kabiro, actor, [id, input]) => kabiro.mcp.library.review(id, actor, input.tools)),
  );

export const grantMCPProject = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(mcpGrantInput))
  .handler(
    withActor((kabiro, actor, [id, input]) =>
      kabiro.mcp.library.grant(id, input.projectId, actor, input.enabled),
    ),
  );

export const disconnectMCP = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.mcp.library.disconnect(...args, actor)));

// --- Monitoring ---

export const getProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.monitoring.view(...args, actor)));

export const saveProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(monitoringSave))
  .handler(
    withActor((kabiro, actor, [projectID, input]) =>
      kabiro.monitoring.save(projectID, actor, input),
    ),
  );

export const disableProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsAnd(monitoringChange))
  .handler(
    withActor((kabiro, actor, [projectID, id, input]) =>
      kabiro.monitoring.change(projectID, id, actor, "disable", input),
    ),
  );

export const rotateProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsAnd(monitoringChange))
  .handler(
    withActor((kabiro, actor, [projectID, id, input]) =>
      kabiro.monitoring.change(projectID, id, actor, "rotate", input),
    ),
  );

// --- Repository Mirrors ---

export const getRepositoryMirrorProjects = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noArgs)
  .handler(withActor((kabiro, actor) => kabiro.repositoryMirrors.projects(actor)));

export const getRepositoryMirrors = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idArg)
  .handler(withActor((kabiro, actor, args) => kabiro.repositoryMirrors.get(actor, ...args)));

export const createRepositoryMirror = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(repositoryMirrorCreate))
  .handler(withActor((kabiro, actor, args) => kabiro.repositoryMirrors.create(actor, ...args)));

export const removeRepositoryMirror = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(repositoryMirrorRemove))
  .handler(withActor((kabiro, actor, args) => kabiro.repositoryMirrors.remove(actor, ...args)));

export const syncRepositoryMirrors = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAnd(repositoryMirrorCommand))
  .handler(
    withActor((kabiro, actor, [projectID, input]) =>
      kabiro.repositoryMirrors.sync(actor, projectID, input.commandID),
    ),
  );
