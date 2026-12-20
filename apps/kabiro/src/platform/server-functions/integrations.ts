import { createServerFn } from "@tanstack/solid-start";
import { monitoringChange, monitoringSave } from "#domain/monitoring";
import { repositoryMirrorCreate, repositoryMirrorRemove } from "#domain/project";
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
  noInput as empty,
  idInput as id,
  idAndInput as idWith,
  optionalProjectInput as optProject,
  withActor as run,
  twoIdsAndInput as twoIdsWith,
  schemaInput as v,
  writeMiddleware,
} from "./context";

// MCP
export const getMCPLibrary = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(optProject)
  .handler(run((kabiro, a, d) => kabiro.mcp.library.view(a, d?.projectId)));
export const saveMCPDefinition = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(mcpSaveInput))
  .handler(run((kabiro, a, d) => kabiro.mcp.library.save(d, a)));
export const saveMCPChoice = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(mcpChoiceInput))
  .handler(run((kabiro, a, d) => kabiro.mcp.library.choose(d, a)));
export const saveMCPCover = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(v(libraryCoverInput))
  .handler(run((kabiro, a, d) => kabiro.mcp.library.saveCover(d, a)));
export const connectMCP = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(mcpConnectInput))
  .handler(run((kabiro, a, d) => kabiro.mcp.connect(d.id, a, d.input)));
export const reviewMCPAccess = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(mcpReviewInput))
  .handler(run((kabiro, a, d) => kabiro.mcp.library.review(d.id, a, d.input.tools)));
export const grantMCPProject = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(mcpGrantInput))
  .handler(
    run((kabiro, a, d) => kabiro.mcp.library.grant(d.id, d.input.projectId, a, d.input.enabled)),
  );
export const disconnectMCP = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.mcp.library.disconnect(d, a)));

// Monitoring
export const getProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.monitoring.view(d, a)));
export const saveProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(monitoringSave))
  .handler(run((kabiro, a, d) => kabiro.monitoring.save(d.id, a, d.input)));
export const disableProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsWith(monitoringChange))
  .handler(
    run((kabiro, a, d) => kabiro.monitoring.change(d.projectId, d.id, a, "disable", d.input)),
  );
export const rotateProjectMonitoring = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(twoIdsWith(monitoringChange))
  .handler(
    run((kabiro, a, d) => kabiro.monitoring.change(d.projectId, d.id, a, "rotate", d.input)),
  );

// Repository Mirrors
export const getRepositoryMirrorProjects = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(empty)
  .handler(run((kabiro, a) => kabiro.repositoryMirrors.projects(a)));
export const getRepositoryMirrors = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.repositoryMirrors.get(a, d)));
export const createRepositoryMirror = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(repositoryMirrorCreate))
  .handler(run((kabiro, a, d) => kabiro.repositoryMirrors.create(a, d.id, d.input)));
export const removeRepositoryMirror = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(idWith(repositoryMirrorRemove))
  .handler(run((kabiro, a, d) => kabiro.repositoryMirrors.remove(a, d.id, d.input)));
export const syncRepositoryMirrors = createServerFn({ method: "POST" })
  .middleware([writeMiddleware])
  .validator(id)
  .handler(run((kabiro, a, d) => kabiro.repositoryMirrors.sync(a, d)));
