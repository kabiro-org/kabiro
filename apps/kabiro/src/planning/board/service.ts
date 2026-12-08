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
import {
  accountAccess,
  epic,
  knowledgePage,
  knowledgeRevision,
  project,
  projectMembership,
  ticket,
  ticketDependency,
} from "#db/schema";
import { createPlanningTicketIn } from "#db/ticket-authoring";
import { dependencyWouldCycle } from "#domain/ticket/dependency";
import { epicParentWouldCycle } from "#domain/ticket/epic";
import { canPlanTicket } from "#domain/ticket/ticket";
import type { createAccessController } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  type knowledgePageIconInput,
  type moveKnowledgePageInput,
  moveTicketInput,
  type PlanningDependency,
  type PlanningEpic,
  type PlanningKnowledgePage,
  type PlanningKnowledgePageOutline,
  type PlanningKnowledgeRevision,
  type PlanningMembership,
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
  moveKnowledgePage,
  type PlanningTransaction,
  requireProjectAccess,
  setKnowledgePageIcon,
} from "./knowledge-mutations";

type PlanningDatabase = ReturnType<typeof createDatabase>;

const projectFields = {
  id: project.id,
  slug: project.slug,
  name: project.name,
  repositoryUrl: project.repositoryUrl,
  defaultBranch: project.defaultBranch,
  actorTemplatePath: project.actorTemplatePath,
  createdAt: project.createdAt,
  updatedAt: project.updatedAt,
  desktopBackgroundKey: project.desktopBackgroundKey,
};
const membershipFields = {
  projectId: projectMembership.projectId,
  userId: projectMembership.userId,
  role: projectMembership.role,
  manageProject: projectMembership.manageProject,
};
const epicFields = {
  id: epic.id,
  projectId: epic.projectId,
  parentId: epic.parentId,
  title: epic.title,
  description: epic.description,
  version: epic.version,
  createdBy: epic.createdBy,
  createdAt: epic.createdAt,
  updatedAt: epic.updatedAt,
};
const ticketFields = {
  id: ticket.id,
  projectId: ticket.projectId,
  title: ticket.title,
  description: ticket.description,
  state: ticket.state,
  version: ticket.version,
  createdBy: ticket.createdBy,
  createdAt: ticket.createdAt,
  updatedAt: ticket.updatedAt,
  epicId: ticket.epicId,
  trashedAt: ticket.trashedAt,
  trashStopPending: ticket.trashStopPending,
  trashError: ticket.trashError,
  convertedToEpicId: ticket.convertedToEpicId,
  responsibleUserId: ticket.responsibleUserId,
  requirementApprovalId: ticket.requirementApprovalId,
  approvedRequirementRevisionId: ticket.approvedRequirementRevisionId,
  approvedTechnicalDesignRevisionId: ticket.approvedTechnicalDesignRevisionId,
  requirementApprovedBy: ticket.requirementApprovedBy,
  requirementApprovedAt: ticket.requirementApprovedAt,
  approvedMonitoringIncidentId: ticket.approvedMonitoringIncidentId,
  approvedMonitoringPolicyId: ticket.approvedMonitoringPolicyId,
};
const dependencyFields = {
  projectId: ticketDependency.projectId,
  ticketId: ticketDependency.ticketId,
  prerequisiteId: ticketDependency.prerequisiteId,
  createdBy: ticketDependency.createdBy,
  createdAt: ticketDependency.createdAt,
};
const knowledgeOutlineFields = {
  id: knowledgePage.id,
  projectId: knowledgePage.projectId,
  slug: knowledgePage.slug,
  title: knowledgePage.title,
  state: knowledgePage.state,
  version: knowledgePage.version,
  currentRevisionId: knowledgePage.currentRevisionId,
  createdAt: knowledgePage.createdAt,
  updatedAt: knowledgePage.updatedAt,
  parentId: knowledgePage.parentId,
  sortOrder: knowledgePage.sortOrder,
  icon: knowledgePage.icon,
  metadataVersion: knowledgePage.metadataVersion,
};
const knowledgeRevisionFields = {
  id: knowledgeRevision.id,
  pageId: knowledgeRevision.pageId,
  ordinal: knowledgeRevision.ordinal,
  title: knowledgeRevision.title,
  body: knowledgeRevision.body,
  createdAt: knowledgeRevision.createdAt,
};

const mapTimestamps = <T extends { createdAt: Date; updatedAt: Date }>(row: T) => ({
  ...row,
  createdAt: row.createdAt.getTime(),
  updatedAt: row.updatedAt.getTime(),
});
const mapProject = (
  row: Pick<typeof project.$inferSelect, keyof typeof projectFields>,
): PlanningProject => mapTimestamps(row);
const mapMembership = (row: PlanningMembership): PlanningMembership => ({ ...row });
const mapEpic = (row: Pick<typeof epic.$inferSelect, keyof typeof epicFields>): PlanningEpic =>
  mapTimestamps(row);
const mapTicket = (
  row: Pick<typeof ticket.$inferSelect, keyof typeof ticketFields>,
): PlanningTicket => ({
  ...mapTimestamps(row),
  trashedAt: row.trashedAt ? row.trashedAt.getTime() : null,
  requirementApprovedAt: row.requirementApprovedAt ? row.requirementApprovedAt.getTime() : null,
});
const mapDependency = (
  row: Pick<typeof ticketDependency.$inferSelect, keyof typeof dependencyFields>,
): PlanningDependency => ({ ...row, createdAt: row.createdAt.getTime() });
const mapKnowledgeOutline = (
  row: Pick<typeof knowledgePage.$inferSelect, keyof typeof knowledgeOutlineFields>,
): PlanningKnowledgePageOutline => mapTimestamps(row);
const mapKnowledgeRevision = (
  row: Pick<typeof knowledgeRevision.$inferSelect, keyof typeof knowledgeRevisionFields>,
): PlanningKnowledgeRevision => ({ ...row, createdAt: row.createdAt.getTime() });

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

async function lockTicketForDependency(
  tx: PlanningTransaction,
  projectId: string,
  ticketId: string,
  expectedVersion: number,
) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ticket-dependencies:${projectId}`}, 0))`,
  );
  const locked = await tx.execute<{ version: number }>(sql`
    SELECT version::float8 AS version FROM kabiro.ticket
    WHERE id = ${ticketId}::uuid AND project_id = ${projectId}::uuid AND trashed_at IS NULL AND converted_to_epic_id IS NULL FOR UPDATE
  `);
  if (locked[0]?.version !== expectedVersion) {
    throw new CommandError("conflict", "Ticket version conflict");
  }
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
  return mapTicket(updated);
}

async function assertValidEpicParent(
  tx: PlanningTransaction,
  projectId: string,
  epicId: string | null,
  parentId: string,
) {
  const epics = await tx.query.epic.findMany({
    columns: { id: true, parentId: true },
    where: (row, { eq: whereEq }) => whereEq(row.projectId, projectId),
  });
  if (!epics.some((row) => row.id === parentId)) {
    throw new CommandError("not-found", "Parent Epic not found");
  }
  if (epicId && epicParentWouldCycle(epics, epicId, parentId)) {
    throw new CommandError("conflict", "Epic hierarchy cannot contain a cycle");
  }
}

export function createPlanningService(
  database: PlanningDatabase,
  access?: Pick<ReturnType<typeof createAccessController>, "isSystemManager">,
) {
  function withProjectTx<T>(
    userID: string,
    projectID: string,
    run: (tx: PlanningTransaction, uid: string) => Promise<T>,
  ): Promise<T> {
    const uid = z.uuid().parse(userID);
    const pid = z.uuid().parse(projectID);
    return database.db.transaction(async (tx) => {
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
          .select(knowledgeOutlineFields)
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
        const outline = mapKnowledgeOutline(pageRow);
        if (!pageRow.currentRevisionId) return outline;
        const [revisionRow] = await tx
          .select(knowledgeRevisionFields)
          .from(knowledgeRevision)
          .where(
            and(
              eq(knowledgeRevision.id, pageRow.currentRevisionId),
              eq(knowledgeRevision.pageId, pageRow.id),
            ),
          )
          .limit(1);
        return revisionRow
          ? { ...outline, currentRevision: mapKnowledgeRevision(revisionRow) }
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
        return mapProject(updated);
      });
    },

    async createTicket(
      userID: string,
      rawInput: z.input<typeof createTicketInput>,
    ): Promise<PlanningTicket> {
      const uid = z.uuid().parse(userID);
      const args = createTicketInput.parse(rawInput);
      return database.db.transaction(async (tx) => {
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
        if (current.trashedAt)
          throw new CommandError("conflict", "Restore the Ticket before editing");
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

    async createEpic(
      userID: string,
      rawInput: z.input<typeof createEpicInput>,
    ): Promise<PlanningEpic> {
      const args = createEpicInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx, uid) => {
        const lockedProject = await tx.execute(
          sql`SELECT id FROM kabiro.project WHERE id = ${args.projectId}::uuid FOR UPDATE`,
        );
        if (!lockedProject.length) throw new CommandError("not-found", "Project not found");
        if (args.parentId) await assertValidEpicParent(tx, args.projectId, null, args.parentId);
        const [inserted] = await tx
          .insert(epic)
          .values({ ...args, createdBy: uid })
          .returning(epicFields);
        if (!inserted) throw new CommandError("conflict", "Epic creation failed");
        return mapEpic(inserted);
      });
    },

    async updateEpic(
      userID: string,
      rawInput: z.input<typeof updateEpicInput>,
    ): Promise<PlanningEpic> {
      const args = updateEpicInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx) => {
        await tx.execute(
          sql`SELECT id FROM kabiro.project WHERE id = ${args.projectId}::uuid FOR UPDATE`,
        );
        const current = await tx.query.epic.findFirst({
          where: (row, { and: whereAnd, eq: whereEq }) =>
            whereAnd(whereEq(row.id, args.epicId), whereEq(row.projectId, args.projectId)),
        });
        if (!current || current.version !== args.expectedVersion) {
          throw new CommandError("conflict", "Epic version conflict");
        }
        if (args.parentId) {
          await assertValidEpicParent(tx, args.projectId, current.id, args.parentId);
        }
        const [updated] = await tx
          .update(epic)
          .set({
            ...(args.title === undefined ? {} : { title: args.title }),
            ...(args.description === undefined ? {} : { description: args.description }),
            ...(args.parentId === undefined ? {} : { parentId: args.parentId }),
            version: current.version + 1,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(epic.id, current.id),
              eq(epic.projectId, args.projectId),
              eq(epic.version, args.expectedVersion),
            ),
          )
          .returning(epicFields);
        if (!updated) throw new CommandError("conflict", "Epic version conflict");
        return mapEpic(updated);
      });
    },

    async addTicketDependency(
      userID: string,
      rawInput: z.input<typeof ticketDependencyInput>,
    ): Promise<{ dependency: PlanningDependency; version: number }> {
      const args = ticketDependencyInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx, uid) => {
        await lockTicketForDependency(tx, args.projectId, args.ticketId, args.expectedVersion);
        const [target] = await tx
          .select({ trashedAt: ticket.trashedAt, convertedToEpicId: ticket.convertedToEpicId })
          .from(ticket)
          .where(and(eq(ticket.id, args.prerequisiteId), eq(ticket.projectId, args.projectId)))
          .limit(1);
        if (!target) throw new CommandError("not-found", "Prerequisite Ticket not found");
        if (target.trashedAt)
          throw new CommandError("conflict", "Restore the prerequisite Ticket before linking");
        if (target.convertedToEpicId)
          throw new CommandError("conflict", "Link an Epic member instead of the original intent");
        const admitted = await tx.query.change.findFirst({
          columns: { id: true },
          where: (row, { eq: whereEq }) => whereEq(row.ticketId, args.ticketId),
        });
        if (admitted) {
          throw new CommandError(
            "conflict",
            "Implementation has already been admitted. Create a new Ticket for new prerequisites.",
          );
        }
        const dependencies = await tx
          .select({
            ticketId: ticketDependency.ticketId,
            prerequisiteId: ticketDependency.prerequisiteId,
          })
          .from(ticketDependency)
          .where(eq(ticketDependency.projectId, args.projectId));
        if (
          dependencies.some(
            (edge) =>
              edge.ticketId === args.ticketId && edge.prerequisiteId === args.prerequisiteId,
          )
        ) {
          throw new CommandError("conflict", "This prerequisite is already linked");
        }
        if (dependencyWouldCycle(dependencies, args.ticketId, args.prerequisiteId)) {
          throw new CommandError("conflict", "Ticket dependencies cannot contain a cycle");
        }
        const [inserted] = await tx
          .insert(ticketDependency)
          .values({
            projectId: args.projectId,
            ticketId: args.ticketId,
            prerequisiteId: args.prerequisiteId,
            createdBy: uid,
          })
          .returning(dependencyFields);
        if (!inserted) throw new CommandError("conflict", "Dependency creation failed");
        const nextVersion = args.expectedVersion + 1;
        await tx
          .update(ticket)
          .set({ version: nextVersion, updatedAt: new Date() })
          .where(eq(ticket.id, args.ticketId));
        return { dependency: mapDependency(inserted), version: nextVersion };
      });
    },

    async removeTicketDependency(
      userID: string,
      rawInput: z.input<typeof ticketDependencyInput>,
    ): Promise<{ ticketId: string; prerequisiteId: string; version: number }> {
      const args = ticketDependencyInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx) => {
        await lockTicketForDependency(tx, args.projectId, args.ticketId, args.expectedVersion);
        const removed = await tx
          .delete(ticketDependency)
          .where(
            and(
              eq(ticketDependency.projectId, args.projectId),
              eq(ticketDependency.ticketId, args.ticketId),
              eq(ticketDependency.prerequisiteId, args.prerequisiteId),
            ),
          )
          .returning({ ticketId: ticketDependency.ticketId });
        if (removed.length !== 1)
          throw new CommandError("not-found", "Prerequisite Ticket not found");
        const nextVersion = args.expectedVersion + 1;
        await tx
          .update(ticket)
          .set({ version: nextVersion, updatedAt: new Date() })
          .where(eq(ticket.id, args.ticketId));
        return {
          ticketId: args.ticketId,
          prerequisiteId: args.prerequisiteId,
          version: nextVersion,
        };
      });
    },

    async moveKnowledgePage(userID: string, rawInput: z.input<typeof moveKnowledgePageInput>) {
      const uid = z.uuid().parse(userID);
      return database.db.transaction((tx) => moveKnowledgePage(tx, uid, rawInput));
    },

    async setKnowledgePageIcon(userID: string, rawInput: z.input<typeof knowledgePageIconInput>) {
      const uid = z.uuid().parse(userID);
      return database.db.transaction((tx) => setKnowledgePageIcon(tx, uid, rawInput));
    },
  };
}
