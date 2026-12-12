import { and, eq, sql as expression, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { mcpSourceInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { agentTurn, auditEvent, libraryItem, type MCPProjectGrantRecord } from "#db/schema";
import {
  type MCPAssignment,
  type MCPRole,
  type MCPTool,
  mcpTool,
  resolveMCPChoice,
  validateMCPSelection,
} from "#domain/skills-and-mcp";
import { projectAuthorityIn } from "../../platform/access/authority";
import { type BlobRef, isBlobRef, readJsonBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import {
  authorizeIn,
  chooseMCPDefault,
  connectionIn,
  lockMCPKeyIn,
  type MCPDatabase,
  recordAccessDecisionIn,
  revisionIn,
  saveMCPLibraryCover,
  saveMCPLibraryEntry,
  selectApprovedTools,
  usableIn,
  viewMCPLibraryIn,
} from "./controller-library";

async function reviewMCPConnection(
  database: MCPDatabase,
  id: string,
  userId: string,
  version: number,
  selected: Array<{ name: string; digest: string }>,
) {
  await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await authorizeIn(sql, id, userId);
    await lockMCPKeyIn(sql, `mcp-connect:${id}`);
    const connection = await connectionIn(sql, id);
    if (connection.version !== version || !["review", "ready"].includes(connection.state))
      throw new CommandError("conflict", "Reconnect before updating enabled MCP tools");
    try {
      validateMCPSelection(z.array(mcpTool).parse(connection.tools), selected);
    } catch (cause) {
      throw new CommandError(
        "conflict",
        cause instanceof Error ? cause.message : "Review the current MCP tool contracts",
      );
    }
    await db.insert(auditEvent).values({
      id: crypto.randomUUID(),
      kind: "mcp.policy_approval",
      scopeType: "connection",
      scopeId: id,
      dedupeKey: `mcp.policy_approval:${id}:${connection.version + 1}`,
      actorId: userId,
      payload: {
        revisionId: connection.revisionId,
        credentialEpoch: connection.credentialEpoch,
        version: connection.version + 1,
        tools: selectApprovedTools(connection.tools, selected),
      },
    });
    const [updated] = await db
      .update(libraryItem)
      .set({
        connectionState: "ready",
        allowedTools: selected,
        connectionVersion: expression<number>`${libraryItem.connectionVersion}+1`,
        connectionUpdatedAt: expression<Date>`now()`,
      })
      .where(
        and(
          eq(libraryItem.kind, "mcp"),
          eq(libraryItem.id, id),
          isNotNull(libraryItem.connectionState),
        ),
      )
      .returning({
        scope: libraryItem.scope,
        projectId: libraryItem.projectId,
        ownerId: libraryItem.ownerId,
        projectGrants: libraryItem.projectGrants,
      });
    if (updated) {
      await notifyInvalidation(
        sql,
        mcpSourceInvalidationEvents({
          scope: updated.scope,
          projectId: updated.projectId,
          ownerId: updated.ownerId,
          grantedProjectIds: Object.keys(updated.projectGrants ?? {}),
        }),
      );
    }
  });
  return { saved: true };
}

async function grantMCPConnection(
  database: MCPDatabase,
  id: string,
  projectId: string,
  userId: string,
  enabled: boolean,
  expectedVersion: number,
) {
  await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const entry = await authorizeIn(sql, id, userId);
    if (entry.scope !== "system")
      throw new CommandError(
        "conflict",
        "Only Kabiro-owned connections may be granted to other Projects",
      );
    await projectAuthorityIn(sql, userId, projectId, true);
    const [connection] = await db
      .select({
        state: libraryItem.connectionState,
        version: libraryItem.connectionVersion,
        credentialEpoch: libraryItem.credentialEpoch,
      })
      .from(libraryItem)
      .where(
        and(
          eq(libraryItem.kind, "mcp"),
          eq(libraryItem.id, id),
          isNotNull(libraryItem.connectionState),
        ),
      )
      .for("update");
    if (!connection?.state || !connection.credentialEpoch)
      throw new CommandError("not-found", "MCP connection not found");
    if (enabled && (connection.state !== "ready" || connection.version !== expectedVersion))
      throw new CommandError("conflict", "Connect this MCP server before granting Project access");
    let updatedGrants:
      | {
          scope: "system" | "project" | "personal";
          projectId: string | null;
          ownerId: string | null;
          projectGrants: Record<string, MCPProjectGrantRecord>;
        }
      | undefined;
    if (enabled) {
      const grantPayload: MCPProjectGrantRecord = {
        credentialEpoch: connection.credentialEpoch,
        grantedBy: userId,
        grantedAt: new Date().toISOString(),
      };
      [updatedGrants] = await db
        .update(libraryItem)
        .set({
          projectGrants: expression<
            Record<string, MCPProjectGrantRecord>
          >`jsonb_set(${libraryItem.projectGrants}, ARRAY[${projectId}::text], ${JSON.stringify(grantPayload)}::jsonb, true)`,
        })
        .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, id)))
        .returning({
          scope: libraryItem.scope,
          projectId: libraryItem.projectId,
          ownerId: libraryItem.ownerId,
          projectGrants: libraryItem.projectGrants,
        });
    } else {
      [updatedGrants] = await db
        .update(libraryItem)
        .set({
          projectGrants: expression<
            Record<string, MCPProjectGrantRecord>
          >`${libraryItem.projectGrants} - ${projectId}::text`,
        })
        .where(and(eq(libraryItem.kind, "mcp"), eq(libraryItem.id, id)))
        .returning({
          scope: libraryItem.scope,
          projectId: libraryItem.projectId,
          ownerId: libraryItem.ownerId,
          projectGrants: libraryItem.projectGrants,
        });
    }
    await recordAccessDecisionIn(sql, {
      connectionId: id,
      actorId: userId,
      credentialEpoch: connection.credentialEpoch,
      projectId,
      action: enabled ? "grant" : "revoke",
    });
    if (updatedGrants) {
      await notifyInvalidation(
        sql,
        mcpSourceInvalidationEvents({
          scope: updatedGrants.scope,
          projectId: updatedGrants.projectId,
          ownerId: updatedGrants.ownerId,
          grantedProjectIds: new Set([
            ...Object.keys(updatedGrants.projectGrants ?? {}),
            projectId,
          ]),
        }),
      );
    }
  });
  return { saved: true };
}

async function disconnectMCPConnection(database: MCPDatabase, id: string, userId: string) {
  await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await authorizeIn(sql, id, userId);
    const [disconnected] = await db
      .update(libraryItem)
      .set({
        connectionState: "revoked",
        secretKey: null,
        allowedTools: [],
        connectionVersion: expression<number>`${libraryItem.connectionVersion}+1`,
        connectionUpdatedAt: expression<Date>`now()`,
      })
      .where(
        and(
          eq(libraryItem.kind, "mcp"),
          eq(libraryItem.id, id),
          isNotNull(libraryItem.connectionState),
        ),
      )
      .returning({
        scope: libraryItem.scope,
        projectId: libraryItem.projectId,
        ownerId: libraryItem.ownerId,
        projectGrants: libraryItem.projectGrants,
      });
    if (disconnected) {
      await notifyInvalidation(
        sql,
        mcpSourceInvalidationEvents({
          scope: disconnected.scope,
          projectId: disconnected.projectId,
          ownerId: disconnected.ownerId,
          grantedProjectIds: Object.keys(disconnected.projectGrants ?? {}),
        }),
      );
    }
    const [connection] = await db
      .select({ epoch: libraryItem.credentialEpoch })
      .from(libraryItem)
      .where(
        and(
          eq(libraryItem.kind, "mcp"),
          eq(libraryItem.id, id),
          isNotNull(libraryItem.connectionState),
        ),
      );
    if (connection?.epoch)
      await recordAccessDecisionIn(sql, {
        connectionId: id,
        actorId: userId,
        credentialEpoch: connection.epoch,
        projectId: null,
        action: "disconnect",
      });
  });
  return { saved: true };
}

async function admitMCPTurnIn(
  sql: DatabaseTransaction,
  turnId: string,
  projectId: string,
  userId: string,
  role: MCPRole,
  personal = true,
) {
  const view = await viewMCPLibraryIn(sql, userId, projectId);
  for (const entry of view.entries) {
    const choice = resolveMCPChoice(view.choices, entry.id, role, personal);
    if (!choice || choice.state === "disable") continue;
    const connection = entry.connection;
    if (
      !connection ||
      connection.revisionId !== choice.revisionId ||
      connection.state !== "ready"
    ) {
      if (choice.state === "required")
        throw new CommandError(
          "conflict",
          `Required MCP connection "${entry.revisions[0]?.content.name}" is unavailable`,
        );
      continue;
    }
    const full = await connectionIn(sql, connection.id);
    await usableIn(sql, full, projectId, userId);
    const approvedTools = full.tools.filter((tool) =>
      full.allowedTools.some((allowed) => allowed.name === tool.name),
    );
    const payload = {
      turnId,
      connectionId: full.id,
      credentialEpoch: full.credentialEpoch,
      revisionId: full.revisionId,
      policyVersion: full.version,
      tools: approvedTools,
      required: choice.state === "required",
    };
    await drizzleTransaction(sql)
      .update(agentTurn)
      .set({
        meta: expression`CASE WHEN COALESCE(${agentTurn.meta}->'admittedMcp', '{}'::jsonb) ? ${full.id} THEN ${agentTurn.meta} ELSE jsonb_set(${agentTurn.meta}, '{admittedMcp}', jsonb_set(COALESCE(${agentTurn.meta}->'admittedMcp', '{}'::jsonb), ARRAY[${full.id}::text], ${JSON.stringify(payload)}::jsonb, true), true) END`,
      })
      .where(eq(agentTurn.id, turnId));
  }
}

async function listMCPTurnAssignments(
  database: MCPDatabase,
  turnId: string,
): Promise<MCPAssignment[]> {
  const [row] = await database.db
    .select({
      admittedMcp: expression<
        Record<string, Record<string, unknown>>
      >`COALESCE(${agentTurn.meta}->'admittedMcp', '{}'::jsonb)`,
    })
    .from(agentTurn)
    .where(eq(agentTurn.id, turnId));
  const entries = Object.entries(row?.admittedMcp ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return Promise.all(
    entries.map(async ([connectionId, rawPayload]) => {
      const payload = await readJsonBlob<Record<string, unknown>>(
        rawPayload as BlobRef | Record<string, unknown>,
      );
      const rawTools = payload["tools"];
      const tools = isBlobRef(rawTools)
        ? await readJsonBlob<MCPTool[]>(rawTools)
        : Array.isArray(rawTools)
          ? (rawTools as MCPTool[])
          : [];
      return {
        connectionId,
        credentialEpoch: String(payload["credentialEpoch"] ?? ""),
        revisionId: String(payload["revisionId"] ?? ""),
        policyVersion: Number(payload["policyVersion"] ?? 0),
        tools,
        required: Boolean(payload["required"]),
      };
    }),
  );
}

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
