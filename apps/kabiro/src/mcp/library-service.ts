import type { DatabaseTransaction } from "#db/client";
import type { MCPRole } from "#domain/conversation/mcp-library";
import {
  admitMCPTurnIn,
  disconnectMCPConnection,
  grantMCPConnection,
  listMCPTurnAssignments,
  reviewMCPConnection,
} from "./controller-admission";
import { chooseMCPDefault } from "./controller-choices";
import { saveMCPLibraryCover, saveMCPLibraryEntry, viewMCPLibraryIn } from "./controller-library";
import {
  authorizeIn,
  connectionIn,
  type MCPDatabase,
  revisionIn,
  usableIn,
} from "./controller-types";

export function createMCPLibrary(database: MCPDatabase) {
  return {
    authorizeIn,
    connectionIn,
    revisionIn,
    usableIn,
    viewIn: viewMCPLibraryIn,
    view: (userId: string, projectId?: string) =>
      database.client.begin((sql) => viewMCPLibraryIn(sql, userId, projectId)),
    save: (value: unknown, userId: string) => saveMCPLibraryEntry(database, value, userId),
    cover: (value: unknown, userId: string) => saveMCPLibraryCover(database, value, userId),
    choose: (value: unknown, userId: string) => chooseMCPDefault(database, value, userId),
    review: (
      id: string,
      userId: string,
      version: number,
      selected: Array<{ name: string; digest: string }>,
    ) => reviewMCPConnection(database, id, userId, version, selected),
    grant: (
      id: string,
      projectId: string,
      userId: string,
      enabled: boolean,
      expectedVersion: number,
    ) => grantMCPConnection(database, id, projectId, userId, enabled, expectedVersion),
    disconnect: (id: string, userId: string) => disconnectMCPConnection(database, id, userId),
    admitIn: (
      sql: DatabaseTransaction,
      turnId: string,
      projectId: string,
      userId: string,
      role: MCPRole,
      personal = true,
    ) => admitMCPTurnIn(sql, turnId, projectId, userId, role, personal),
    assignments: (turnId: string) => listMCPTurnAssignments(database, turnId),
  };
}
