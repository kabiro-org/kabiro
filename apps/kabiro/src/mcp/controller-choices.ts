import { and, eq, sql as expression } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  libraryChoice,
  libraryShareProposal,
  mcpLibrary,
  mcpRevision as mcpRevisionTable,
} from "#db/schema";
import { defaultLibraryCover } from "#domain/conversation/library-covers";
import { mcpChoiceInput } from "#domain/conversation/mcp-library";
import { projectAuthorityIn, requireActiveAccountIn } from "../access/authority";
import { CommandError } from "../command-error";
import { initializeLibraryCoverIn, libraryCoversIn } from "../library-covers/api";
import { viewMCPLibraryIn } from "./controller-library";
import {
  authorizeIn,
  capabilitiesIn,
  connectionIn,
  hasScopeManagerAccess,
  lockMCPKeyIn,
  type MCPDatabase,
  NIL_UUID,
  revisionIn,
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

export async function proposeMCPShare(
  database: MCPDatabase,
  id: string,
  revisionId: string,
  target: "project" | "system",
  projectId: string | undefined,
  userId: string,
) {
  await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await requireActiveAccountIn(sql, userId);
    const revision = await revisionIn(sql, revisionId);
    const entry = await authorizeIn(sql, revision.libraryId, userId);
    if (entry.scope !== "personal")
      throw new CommandError("conflict", "Only personal definitions need sharing review");
    if (target === "project") {
      if (!projectId) throw new CommandError("conflict", "Choose a Project for sharing");
      await projectAuthorityIn(sql, userId, projectId);
    }
    const targetProjectId = target === "project" ? (projectId ?? null) : null;
    const [previous] = await db
      .select({
        kind: libraryShareProposal.kind,
        revisionId: libraryShareProposal.revisionId,
        target: libraryShareProposal.target,
        projectId: libraryShareProposal.projectId,
        proposedBy: libraryShareProposal.proposedBy,
      })
      .from(libraryShareProposal)
      .where(eq(libraryShareProposal.id, id));
    if (previous) {
      if (
        previous.kind !== "mcp" ||
        previous.revisionId !== revisionId ||
        previous.target !== target ||
        previous.projectId !== targetProjectId ||
        previous.proposedBy !== userId
      )
        throw new CommandError("conflict", "Sharing identity was reused");
      return;
    }
    await db.insert(libraryShareProposal).values({
      id,
      kind: "mcp",
      revisionId,
      target,
      projectId: targetProjectId,
      state: "proposed",
      proposedBy: userId,
    });
  });
  return { saved: true };
}

export async function acceptMCPShare(database: MCPDatabase, id: string, userId: string) {
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [proposal] = await db
      .select({
        revisionId: libraryShareProposal.revisionId,
        target: libraryShareProposal.target,
        projectId: libraryShareProposal.projectId,
        accepted: libraryShareProposal.acceptedLibraryId,
      })
      .from(libraryShareProposal)
      .where(and(eq(libraryShareProposal.id, id), eq(libraryShareProposal.kind, "mcp")))
      .for("update");
    if (!proposal) throw new CommandError("not-found", "MCP sharing proposal not found");
    const access = await capabilitiesIn(sql, userId, proposal.projectId ?? undefined);
    if (!hasScopeManagerAccess(access, proposal.target, proposal.projectId ?? undefined))
      throw new CommandError(
        "forbidden",
        "Manager access is required to accept shared definitions",
      );
    if (proposal.accepted) return { libraryId: proposal.accepted };
    const revision = await revisionIn(sql, proposal.revisionId);
    const libraryId = crypto.randomUUID();
    await db.insert(mcpLibrary).values({
      id: libraryId,
      scope: proposal.target,
      projectId: proposal.projectId,
    });
    const cover = (await libraryCoversIn(sql, "mcp", [revision.libraryId])).get(revision.libraryId);
    if (cover || revision.content.provider === "custom")
      await initializeLibraryCoverIn(
        sql,
        "mcp",
        libraryId,
        cover?.key ?? defaultLibraryCover(libraryId),
        userId,
      );
    await db.insert(mcpRevisionTable).values({
      id: crypto.randomUUID(),
      libraryId,
      revision: 1,
      content: revision.content,
      digest: revision.digest,
      createdBy: userId,
    });
    await db
      .update(libraryShareProposal)
      .set({
        state: "accepted",
        acceptedLibraryId: libraryId,
        acceptedBy: userId,
        acceptedAt: expression<Date>`now()`,
        updatedAt: expression<Date>`now()`,
        completedAt: expression<Date>`now()`,
      })
      .where(and(eq(libraryShareProposal.id, id), eq(libraryShareProposal.kind, "mcp")));
    return { libraryId };
  });
}
