import { monitoringChange, monitoringSave } from "#domain/monitoring";
import { repositoryMirrorCreate, repositoryMirrorRemove } from "#domain/project";
import {
  mcpChoiceInput,
  mcpConnectInput,
  mcpGrantInput,
  mcpReviewInput,
  mcpSaveInput,
} from "#domain/skills-and-mcp";
import {
  noInput as empty,
  idInput as id,
  idAndInput as idWith,
  optionalProjectInput as optProject,
  procedure as p,
  twoIdsAndInput as twoIdsWith,
  schemaInput as v,
} from "./server";

export const integrationsProcedures = {
  // MCP
  getMCPLibrary: p(optProject, (k, a, d) => k.mcp.library.view(a, d?.projectId)),
  saveMCPDefinition: p(v(mcpSaveInput), (k, a, d) => k.mcp.library.save(d, a)),
  saveMCPChoice: p(v(mcpChoiceInput), (k, a, d) => k.mcp.library.choose(d, a)),
  connectMCP: p(idWith(mcpConnectInput), (k, a, d) => k.mcp.connect(d.id, a, d.input)),
  reviewMCPAccess: p(idWith(mcpReviewInput), (k, a, d) =>
    k.mcp.library.review(d.id, a, d.input.tools),
  ),
  grantMCPProject: p(idWith(mcpGrantInput), (k, a, d) =>
    k.mcp.library.grant(d.id, d.input.projectId, a, d.input.enabled),
  ),
  disconnectMCP: p(id, (k, a, d) => k.mcp.library.disconnect(d, a)),

  // Monitoring
  getProjectMonitoring: p(id, (k, a, d) => k.monitoring.view(d, a)),
  saveProjectMonitoring: p(idWith(monitoringSave), (k, a, d) =>
    k.monitoring.save(d.id, a, d.input),
  ),
  disableProjectMonitoring: p(twoIdsWith(monitoringChange), (k, a, d) =>
    k.monitoring.change(d.projectId, d.id, a, "disable", d.input),
  ),
  rotateProjectMonitoring: p(twoIdsWith(monitoringChange), (k, a, d) =>
    k.monitoring.change(d.projectId, d.id, a, "rotate", d.input),
  ),

  // Repository Mirrors
  getRepositoryMirrorProjects: p(empty, (k, a) => k.repositoryMirrors.projects(a)),
  getRepositoryMirrors: p(id, (k, a, d) => k.repositoryMirrors.get(a, d)),
  createRepositoryMirror: p(idWith(repositoryMirrorCreate), (k, a, d) =>
    k.repositoryMirrors.create(a, d.id, d.input),
  ),
  removeRepositoryMirror: p(idWith(repositoryMirrorRemove), (k, a, d) =>
    k.repositoryMirrors.remove(a, d.id, d.input),
  ),
  syncRepositoryMirrors: p(id, (k, a, d) => k.repositoryMirrors.sync(a, d)),
} as const;
