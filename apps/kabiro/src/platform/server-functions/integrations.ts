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
  idAndInput,
  idInput,
  noInput,
  schemaInput,
  twoIdsAndInput,
  withActor,
  writeMiddleware,
} from "./context";

// --- MCP ---

const optionalProjectInput = schemaInput(
  z.strictObject({ projectId: z.uuid().optional() }).optional(),
);

export const getMCPLibrary = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(optionalProjectInput)
  .handler(withActor((kabiro, actor, input) => kabiro.mcp.library.view(actor, input?.projectId)));

export const saveMCPDefinition = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(mcpSaveInput))
  .handler(withActor((kabiro, actor, input) => kabiro.mcp.library.save(input, actor)));

export const saveMCPChoice = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(mcpChoiceInput))
  .handler(withActor((kabiro, actor, input) => kabiro.mcp.library.choose(input, actor)));

export const saveMCPCover = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(schemaInput(libraryCoverInput))
  .handler(withActor((kabiro, actor, input) => kabiro.mcp.library.saveCover(input, actor)));

export const connectMCP = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(mcpConnectInput))
  .handler(withActor((kabiro, actor, { id, input }) => kabiro.mcp.connect(id, actor, input)));

export const reviewMCPAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(mcpReviewInput))
  .handler(
    withActor((kabiro, actor, { id, input }) => kabiro.mcp.library.review(id, actor, input.tools)),
  );

export const grantMCPProject = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(mcpGrantInput))
  .handler(
    withActor((kabiro, actor, { id, input }) =>
      kabiro.mcp.library.grant(id, input.projectId, actor, input.enabled),
    ),
  );

export const disconnectMCP = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.mcp.library.disconnect(id, actor)));

// --- Monitoring ---

export const getProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.monitoring.view(id, actor)));

export const saveProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(monitoringSave))
  .handler(
    withActor((kabiro, actor, { id: projectID, input }) =>
      kabiro.monitoring.save(projectID, actor, input),
    ),
  );

export const disableProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsAndInput(monitoringChange))
  .handler(
    withActor((kabiro, actor, { projectId, id, input }) =>
      kabiro.monitoring.change(projectId, id, actor, "disable", input),
    ),
  );

export const rotateProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsAndInput(monitoringChange))
  .handler(
    withActor((kabiro, actor, { projectId, id, input }) =>
      kabiro.monitoring.change(projectId, id, actor, "rotate", input),
    ),
  );

// --- Repository Mirrors ---

export const getRepositoryMirrorProjects = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(noInput)
  .handler(withActor((kabiro, actor) => kabiro.repositoryMirrors.projects(actor)));

export const getRepositoryMirrors = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(withActor((kabiro, actor, id) => kabiro.repositoryMirrors.get(actor, id)));

export const createRepositoryMirror = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(repositoryMirrorCreate))
  .handler(
    withActor((kabiro, actor, { id, input }) => kabiro.repositoryMirrors.create(actor, id, input)),
  );

export const removeRepositoryMirror = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(repositoryMirrorRemove))
  .handler(
    withActor((kabiro, actor, { id, input }) => kabiro.repositoryMirrors.remove(actor, id, input)),
  );

export const syncRepositoryMirrors = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idAndInput(repositoryMirrorCommand))
  .handler(
    withActor((kabiro, actor, { id: projectID, input }) =>
      kabiro.repositoryMirrors.sync(actor, projectID, input.commandID),
    ),
  );
