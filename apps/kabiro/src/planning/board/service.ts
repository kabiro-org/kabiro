import {
  and,
  asc,
  desc,
  eq,
  exists,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { createDatabase } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import {
  accountAccess,
  epic,
  type KnowledgeRevisionRecord,
  knowledgePage,
  project,
  projectMembership,
  ticket,
  ticketDependency,
} from "#db/schema";
import { createPlanningTicketIn } from "#db/ticket-authoring";
import { canPlanTicket } from "#domain/ticket";
import type { createAccessController } from "../../platform/access/api";
import { type BlobRef, readJsonBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  type knowledgePageIconInput,
  type moveKnowledgePageInput,
  moveTicketInput,
  type PlanningKnowledgePage,
  type PlanningProject,
  type PlanningTicket,
  parseTicketSearchTokens,
  planningBoardQueryInput,
  planningFindTicketsQueryInput,
  planningKnowledgePageQueryInput,
  planningTrashQueryInput,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
  updateTicketInput,
} from "./contracts";
import {
  addTicketDependency,
  createEpic,
  removeTicketDependency,
  updateEpic,
} from "./epic-and-dependency-mutations";
import {
  moveKnowledgePage,
  type PlanningTransaction,
  requireProjectAccess,
  setKnowledgePageIcon,
} from "./knowledge-mutations";
import {
  dependencyFields,
  epicFields,
  knowledgeOutlineFields,
  mapDependency,
  mapEpic,
  mapKnowledgeOutline,
  mapKnowledgeRevision,
  mapMembership,
  mapProject,
  mapTicket,
  membershipFields,
  projectFields,
  ticketFields,
} from "./projections";

type PlanningDatabase = ReturnType<typeof createDatabase>;

function isAttachmentContextError(cause: unknown): cause is Error & { code: "23514" } {
  return (
    cause instanceof Error && "code" in cause && (cause as { code?: unknown }).code === "23514"
  );
}

async function isSystemManagerIn(db: PlanningTransaction, userID: string): Promise<boolean> {
  const [account] = await db
    .select({
      disabledAt: accountAccess.disabledAt,
      directoryDisabledAt: accountAccess.directoryDisabledAt,
      administratorSince: accountAccess.administratorSince,
    })
    .from(accountAccess)
    .where(eq(accountAccess.userId, userID))
    .for("share");
  if (!account || account.disabledAt || account.directoryDisabledAt) {
    throw new CommandError("forbidden", "Account access is disabled");
  }
  return Boolean(account.administratorSince);
}

async function assertEditableTicket(
  tx: PlanningTransaction,
  projectId: string,
  ticketId: string,
  expectedVersion: number,
) {
  const current = await tx.query.ticket.findFirst({
    where: (row, { eq: whereEq }) => whereEq(row.id, ticketId),
  });
  if (current?.trashedAt) throw new CommandError("conflict", "Restore the Ticket before editing");
  if (current?.convertedToEpicId) {
    throw new CommandError("conflict", "Open the Epic instead of editing the original intent");
  }
  if (!current || current.projectId !== projectId || current.version !== expectedVersion) {
    throw new CommandError("conflict", "Ticket version conflict");
  }
  return current;
}

async function casUpdateTicket(
  tx: PlanningTransaction,
  projectId: string,
  ticketId: string,
  expectedVersion: number,
  patch: Partial<typeof ticket.$inferInsert>,
  conflictMessage: string,
): Promise<PlanningTicket> {
  const [updated] = await tx
    .update(ticket)
    .set({ ...patch, version: expectedVersion + 1, updatedAt: new Date() })
    .where(
      and(
        eq(ticket.id, ticketId),
        eq(ticket.projectId, projectId),
        eq(ticket.version, expectedVersion),
      ),
    )
    .returning(ticketFields);
  if (!updated) throw new CommandError("conflict", conflictMessage);
  await notifyInvalidation(
    tx,
    ticketInvalidationEvents({
      projectId,
      ticketId,
      planning: true,
      conversation: true,
    }),
  );
  return mapTicket(updated);
}

export function createPlanningService(
  database: PlanningDatabase,
  access?: Pick<ReturnType<typeof createAccessController>, "isSystemManager">,
) {
  function withUserTx<T>(
    userID: string,
    run: (tx: PlanningTransaction, uid: string) => Promise<T>,
  ): Promise<T> {
    const uid = z.uuid().parse(userID);
    return database.db.transaction((tx) => run(tx, uid));
  }

  function withProjectTx<T>(
    userID: string,
    projectID: string,
    run: (tx: PlanningTransaction, uid: string) => Promise<T>,
  ): Promise<T> {
    const pid = z.uuid().parse(projectID);
    return withUserTx(userID, async (tx, uid) => {
      await requireProjectAccess(tx, uid, pid);
      return run(tx, uid);
    });
  }

  return {
    async listProjects(userID: string) {
      const uid = z.uuid().parse(userID);
      const systemManager = access ? await access.isSystemManager(uid) : undefined;
      return database.db.transaction(async (tx) => {
        const isManager =
          systemManager !== undefined ? systemManager : await isSystemManagerIn(tx, uid);
        const memberships = (
          await tx
            .select(membershipFields)
            .from(projectMembership)
            .where(eq(projectMembership.userId, uid))
        ).map(mapMembership);
        if (!isManager && memberships.length === 0) {
          return { projects: [] as PlanningProject[], memberships };
        }
        const rows = await tx
          .select(projectFields)
          .from(project)
          .where(
            isManager
              ? undefined
              : inArray(
                  project.id,
                  memberships.map((row) => row.projectId),
                ),
          )
          .orderBy(desc(project.createdAt));
        return { projects: rows.map(mapProject), memberships };
      });
    },

    getProjectBoard(
      userID: string,
      projectID: string,
      options?: { activeLimit?: number; historyLimit?: number },
    ) {
      const parsed = planningBoardQueryInput.parse({
        projectId: projectID,
        ...(options?.activeLimit !== undefined ? { activeLimit: options.activeLimit } : {}),
        ...(options?.historyLimit !== undefined ? { historyLimit: options.historyLimit } : {}),
      });
      return withProjectTx(userID, parsed.projectId, async (tx) => {
        const activeFilter = and(
          eq(ticket.projectId, parsed.projectId),
          isNull(ticket.trashedAt),
          isNull(ticket.convertedToEpicId),
        );
        const [activeRows, historyRows, prerequisiteRows, epicRows, dependencyRows] =
          await Promise.all([
            tx
              .select(ticketFields)
              .from(ticket)
              .where(and(activeFilter, notInArray(ticket.state, ["done", "cancelled"])))
              .orderBy(desc(ticket.updatedAt))
              .limit(parsed.activeLimit),
            tx
              .select(ticketFields)
              .from(ticket)
              .where(and(activeFilter, inArray(ticket.state, ["done", "cancelled"])))
              .orderBy(desc(ticket.updatedAt))
              .limit(parsed.historyLimit),
            tx
              .select(ticketFields)
              .from(ticket)
              .where(
                and(
                  eq(ticket.projectId, parsed.projectId),
                  exists(
                    tx
                      .select({ one: sql`1` })
                      .from(ticketDependency)
                      .where(
                        and(
                          eq(ticketDependency.projectId, parsed.projectId),
                          eq(ticketDependency.prerequisiteId, ticket.id),
                        ),
                      ),
                  ),
                ),
              ),
            tx
              .select(epicFields)
              .from(epic)
              .where(eq(epic.projectId, parsed.projectId))
              .orderBy(asc(epic.title)),
            tx
              .select(dependencyFields)
              .from(ticketDependency)
              .where(eq(ticketDependency.projectId, parsed.projectId)),
          ]);
        return {
          activeTickets: activeRows.map(mapTicket),
          historyTickets: historyRows.map(mapTicket),
          prerequisiteTickets: prerequisiteRows.map(mapTicket),
          epics: epicRows.map(mapEpic),
          dependencies: dependencyRows.map(mapDependency),
        };
      });
    },

    listTrashTickets(userID: string, projectID: string, limit = 51) {
      const parsed = planningTrashQueryInput.parse({ projectId: projectID, limit });
      return withProjectTx(userID, parsed.projectId, async (tx) => {
        const rows = await tx
          .select(ticketFields)
          .from(ticket)
          .where(and(eq(ticket.projectId, parsed.projectId), isNotNull(ticket.trashedAt)))
          .orderBy(desc(ticket.trashedAt))
          .limit(parsed.limit);
        return { tickets: rows.map(mapTicket) };
      });
    },

    findTickets(userID: string, projectID: string, text: string) {
      const parsed = planningFindTicketsQueryInput.parse({ projectId: projectID, text });
      const tokens = parseTicketSearchTokens(parsed.text);
      return withProjectTx(userID, parsed.projectId, async (tx) => {
        const conditions: SQL[] = [
          eq(ticket.projectId, parsed.projectId),
          isNull(ticket.trashedAt),
          isNull(ticket.convertedToEpicId),
        ];
        for (const token of tokens) {
          if (token.idRange) {
            const range = token.idRange.maxExclusive
              ? and(gte(ticket.id, token.idRange.min), lt(ticket.id, token.idRange.maxExclusive))
              : gte(ticket.id, token.idRange.min);
            const matched = or(ilike(ticket.title, token.pattern), range);
            if (matched) conditions.push(matched);
          } else {
            conditions.push(ilike(ticket.title, token.pattern));
          }
        }
        const rows = await tx
          .select(ticketFields)
          .from(ticket)
          .where(and(...conditions))
          .orderBy(desc(ticket.updatedAt))
          .limit(51);
        return { tickets: rows.map(mapTicket) };
      });
    },

    listKnowledgeOutline(userID: string, projectID: string) {
      return withProjectTx(userID, projectID, async (tx) => {
        const rows = await tx
          .select(knowledgeOutlineFields)
          .from(knowledgePage)
          .where(and(eq(knowledgePage.projectId, projectID), eq(knowledgePage.state, "active")))
          .orderBy(asc(knowledgePage.title));
        return { pages: rows.map(mapKnowledgeOutline) };
      });
    },

    getKnowledgePage(
      userID: string,
      projectID: string,
      pageID: string,
    ): Promise<PlanningKnowledgePage | null> {
      const parsed = planningKnowledgePageQueryInput.parse({
        projectId: projectID,
        pageId: pageID,
      });
      return withProjectTx(userID, parsed.projectId, async (tx) => {
        const [pageRow] = await tx
          .select({
            ...knowledgeOutlineFields,
            revisions: knowledgePage.revisions,
          })
          .from(knowledgePage)
          .where(
            and(
              eq(knowledgePage.projectId, parsed.projectId),
              eq(knowledgePage.id, parsed.pageId),
              eq(knowledgePage.state, "active"),
            ),
          )
          .limit(1);
        if (!pageRow) return null;
        const { revisions, ...outlineRow } = pageRow;
        const outline = mapKnowledgeOutline(outlineRow);
        if (!pageRow.currentRevisionId) return outline;
        const decodedRevisions = await readJsonBlob<KnowledgeRevisionRecord[]>(
          revisions as BlobRef | KnowledgeRevisionRecord[],
        );
        const revisionRow = (Array.isArray(decodedRevisions) ? decodedRevisions : []).find(
          (entry) => entry.id === pageRow.currentRevisionId,
        );
        return revisionRow
          ? { ...outline, currentRevision: mapKnowledgeRevision(pageRow.id, revisionRow) }
          : outline;
      });
    },

    async setProjectBackground(
      userID: string,
      rawInput: z.input<typeof projectBackgroundInput>,
    ): Promise<PlanningProject> {
      const args = projectBackgroundInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx, uid) => {
        const managers = await tx.execute<{ allowed: boolean }>(sql`
          WITH administrator AS (SELECT user_id FROM kabiro.account_access
            WHERE user_id=${uid}::uuid AND administrator_since IS NOT NULL FOR SHARE)
          SELECT EXISTS(SELECT 1 FROM administrator) OR EXISTS(
            SELECT 1 FROM kabiro.project_membership
            WHERE project_id=${args.projectId}::uuid AND user_id=${uid}::uuid AND manage_project
          ) AS allowed`);
        if (!managers[0]?.allowed) {
          throw new CommandError("forbidden", "Project Manager access required");
        }
        const [updated] = await tx
          .update(project)
          .set({ desktopBackgroundKey: args.desktopBackgroundKey, updatedAt: new Date() })
          .where(eq(project.id, args.projectId))
          .returning(projectFields);
        if (!updated) throw new CommandError("not-found", "Project not found");
        await notifyInvalidation(tx, { projectId: args.projectId, scope: "projects" });
        return mapProject(updated);
      });
    },

    async createTicket(
      userID: string,
      rawInput: z.input<typeof createTicketInput>,
    ): Promise<PlanningTicket> {
      const args = createTicketInput.parse(rawInput);
      return withUserTx(userID, async (tx, uid) => {
        try {
          await createPlanningTicketIn(tx, uid, args);
        } catch (cause) {
          if (cause instanceof CommandError || cause instanceof z.ZodError) throw cause;
          if (isAttachmentContextError(cause)) throw new CommandError("invalid", cause.message);
          if (cause instanceof Error && cause.message === "Project not found") {
            throw new CommandError("not-found", "Project not found");
          }
          if (cause instanceof Error && cause.message.includes("already created")) {
            throw new CommandError("conflict", cause.message);
          }
          throw cause;
        }
        const [created] = await tx
          .select(ticketFields)
          .from(ticket)
          .where(and(eq(ticket.id, args.id), eq(ticket.projectId, args.projectId)))
          .limit(1);
        if (!created) throw new CommandError("not-found", "Ticket not found");
        return mapTicket(created);
      });
    },

    async updateTicket(
      userID: string,
      rawInput: z.input<typeof updateTicketInput>,
    ): Promise<PlanningTicket> {
      const args = updateTicketInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx, uid) => {
        const current = await assertEditableTicket(
          tx,
          args.projectId,
          args.ticketId,
          args.expectedVersion,
        );
        if (args.description !== undefined) {
          try {
            await bindAttachmentReferencesIn(tx, {
              projectId: args.projectId,
              actorId: uid,
              kind: "ticket",
              referenceId: args.ticketId,
              content: args.description,
              shared: true,
            });
          } catch (cause) {
            if (isAttachmentContextError(cause)) throw new CommandError("invalid", cause.message);
            throw cause;
          }
        }
        return casUpdateTicket(
          tx,
          args.projectId,
          current.id,
          args.expectedVersion,
          {
            ...(args.title === undefined ? {} : { title: args.title }),
            ...(args.description === undefined ? {} : { description: args.description }),
          },
          "Ticket update failed",
        );
      });
    },

    async moveTicket(
      userID: string,
      rawInput: z.input<typeof moveTicketInput>,
    ): Promise<PlanningTicket> {
      const args = moveTicketInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx) => {
        const current = await assertEditableTicket(
          tx,
          args.projectId,
          args.ticketId,
          args.expectedVersion,
        );
        if (!canPlanTicket(current.state, args.state)) {
          throw new CommandError("conflict", "Ticket state is lifecycle-protected");
        }
        return casUpdateTicket(
          tx,
          args.projectId,
          current.id,
          args.expectedVersion,
          { state: args.state },
          "Ticket version conflict",
        );
      });
    },

    async assignTicketEpic(
      userID: string,
      rawInput: z.input<typeof assignTicketEpicInput>,
    ): Promise<PlanningTicket> {
      const args = assignTicketEpicInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx) => {
        const current = await tx.query.ticket.findFirst({
          where: (row, { and: whereAnd, eq: whereEq }) =>
            whereAnd(whereEq(row.id, args.ticketId), whereEq(row.projectId, args.projectId)),
        });
        if (!current || current.version !== args.expectedVersion) {
          throw new CommandError("conflict", "Ticket version conflict");
        }
        if (current.trashedAt) {
          throw new CommandError("conflict", "Restore the Ticket before editing");
        }
        if (current.convertedToEpicId) {
          throw new CommandError(
            "conflict",
            "Open the Epic instead of editing the original intent",
          );
        }
        if (args.epicId) {
          const target = await tx.query.epic.findFirst({
            where: (row, { and: whereAnd, eq: whereEq }) =>
              whereAnd(whereEq(row.id, args.epicId ?? ""), whereEq(row.projectId, args.projectId)),
          });
          if (!target) throw new CommandError("not-found", "Epic not found");
        }
        return casUpdateTicket(
          tx,
          args.projectId,
          args.ticketId,
          args.expectedVersion,
          { epicId: args.epicId },
          "Ticket version conflict",
        );
      });
    },

    async createEpic(userID: string, rawInput: z.input<typeof createEpicInput>) {
      const args = createEpicInput.parse(rawInput);
      return withUserTx(userID, (tx, uid) => createEpic(tx, uid, args));
    },

    async updateEpic(userID: string, rawInput: z.input<typeof updateEpicInput>) {
      const args = updateEpicInput.parse(rawInput);
      return withUserTx(userID, (tx, uid) => updateEpic(tx, uid, args));
    },

    async addTicketDependency(userID: string, rawInput: z.input<typeof ticketDependencyInput>) {
      const args = ticketDependencyInput.parse(rawInput);
      return withUserTx(userID, (tx, uid) => addTicketDependency(tx, uid, args));
    },

    async removeTicketDependency(userID: string, rawInput: z.input<typeof ticketDependencyInput>) {
      const args = ticketDependencyInput.parse(rawInput);
      return withUserTx(userID, (tx, uid) => removeTicketDependency(tx, uid, args));
    },

    async moveKnowledgePage(userID: string, rawInput: z.input<typeof moveKnowledgePageInput>) {
      return withUserTx(userID, (tx, uid) => moveKnowledgePage(tx, uid, rawInput));
    },

    async setKnowledgePageIcon(userID: string, rawInput: z.input<typeof knowledgePageIconInput>) {
      return withUserTx(userID, (tx, uid) => setKnowledgePageIcon(tx, uid, rawInput));
    },
  };
}
