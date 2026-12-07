import { and, eq, sql as expression } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { libraryChoice } from "#db/schema";
import { mcpChoiceInput } from "#domain/conversation/mcp-library";
import { CommandError } from "../command-error";
import { viewMCPLibraryIn } from "./controller-library";
import {
  capabilitiesIn,
  connectionIn,
  hasScopeManagerAccess,
  lockMCPKeyIn,
  type MCPDatabase,
  NIL_UUID,
  usableIn,
} from "./controller-types";

type ChoiceInput = typeof mcpChoiceInput._output;

async function validateMCPChoiceTargetIn(
  sql: DatabaseTransaction,
  userId: string,
  input: ChoiceInput,
): Promise<{ contextId: string; ownerId: string }> {
  const access = await capabilitiesIn(sql, userId, input.projectId);
  if (!input.projectId && input.scope !== "system")
    throw new CommandError("conflict", "Select a Project before choosing MCP connections");
  if (
    !hasScopeManagerAccess(access, input.scope, input.projectId) ||
    (input.scope === "personal" && input.state === "required")
  )
    throw new CommandError("forbidden", "You cannot change these MCP defaults");
  const view = await viewMCPLibraryIn(sql, userId, input.projectId);
  const entry = view.entries.find((item) => item.id === input.libraryId);
  const revision = entry?.revisions.find((item) => item.id === input.revisionId);
  if (!entry || !revision) throw new CommandError("not-found", "MCP revision not found");
  if (input.scope !== "personal" && entry.scope === "personal")
    throw new CommandError("conflict", "Create a shared definition before setting shared defaults");
  if (input.scope === "system" && entry.scope !== "system")
    throw new CommandError("conflict", "Kabiro defaults require a Kabiro-owned entry");
  if (!revision.content.roles.includes(input.role))
    throw new CommandError("conflict", "MCP entry is unavailable for this work type");
  if (input.state === "enable" || input.state === "required") {
    const connection = await connectionIn(sql, input.libraryId);
    if (connection.state !== "ready" || connection.revisionId !== input.revisionId)
      throw new CommandError(
        "conflict",
        "Connect and review this exact MCP version before enabling it",
      );
    if (input.projectId) await usableIn(sql, connection, input.projectId, userId);
  }
  const contextId = input.scope === "system" ? NIL_UUID : input.projectId;
  if (!contextId) throw new CommandError("conflict", "MCP choices require a Project context");
  return { contextId, ownerId: input.scope === "personal" ? userId : NIL_UUID };
}

export async function chooseMCPDefault(database: MCPDatabase, value: unknown, userId: string) {
  const input = mcpChoiceInput.parse(value);
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const { contextId, ownerId } = await validateMCPChoiceTargetIn(sql, userId, input);
    await lockMCPKeyIn(
      sql,
      `mcp-choice:${input.libraryId}:${contextId}:${ownerId}:${input.role}:${input.scope}`,
    );
    const [current] = await db
      .select({ version: libraryChoice.version })
      .from(libraryChoice)
      .where(
        and(
          eq(libraryChoice.kind, "mcp"),
          eq(libraryChoice.libraryId, input.libraryId),
          eq(libraryChoice.scope, input.scope),
          eq(libraryChoice.contextId, contextId),
          eq(libraryChoice.userId, ownerId),
          eq(libraryChoice.role, input.role),
        ),
      );
    if ((current?.version ?? 0) !== input.expectedVersion)
      throw new CommandError("conflict", "The MCP choice changed. Reload before saving");
    await db
      .insert(libraryChoice)
      .values({
        id: crypto.randomUUID(),
        kind: "mcp",
        libraryId: input.libraryId,
        scope: input.scope,
        contextId,
        userId: ownerId,
        role: input.role,
        state: input.state,
        revisionId: input.revisionId,
        version: input.expectedVersion + 1,
        createdBy: userId,
      })
      .onConflictDoUpdate({
        target: [
          libraryChoice.kind,
          libraryChoice.libraryId,
          libraryChoice.scope,
          libraryChoice.contextId,
          libraryChoice.userId,
          libraryChoice.role,
        ],
        set: {
          state: input.state,
          revisionId: input.revisionId,
          version: input.expectedVersion + 1,
          updatedAt: expression`now()`,
        },
      });
    return { saved: true };
  });
}
