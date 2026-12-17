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
import type { createDatabase } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import {
  epic,
  knowledgePage,
  project,
  projectMembership,
  ticket,
  ticketDependency,
} from "#db/schema";
import { createPlanningTicketIn } from "#db/ticket-authoring";
import { hasParentCycle } from "#domain/schema-primitives";
import { canPlanTicket, dependencyWouldCycle } from "#domain/ticket";
import type { createAccessController } from "../../platform/access/api";
import { requireActiveAccountIn } from "../../platform/access/authority";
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
} from "./contracts";
import {
  moveKnowledgePage,
  type PlanningTransaction,
  requireProjectAccess,
  setKnowledgePageIcon,
} from "./knowledge-mutations";

const cols = <T extends object, const K extends readonly (keyof T)[]>(t: T, keys: K) =>
  Object.fromEntries(keys.map((k) => [k, t[k]])) as Pick<T, K[number]>;

const projectFields = cols(project, [
  "id",
  "slug",
  "name",
  "desktopBackgroundKey",
  "repositoryUrl",
  "defaultBranch",
  "actorTemplatePath",
  "createdAt",
  "updatedAt",
]);
const membershipFields = cols(projectMembership, ["projectId", "userId", "role", "manageProject"]);
const epicFields = cols(epic, [
  "id",
  "projectId",
  "parentId",
  "title",
  "description",
  "version",
  "createdBy",
  "createdAt",
  "updatedAt",
]);
const ticketFields = cols(ticket, [
  "id",
  "projectId",
  "title",
  "description",
  "state",
  "version",
  "createdBy",
  "createdAt",
  "updatedAt",
  "epicId",
  "trashedAt",
  "trashStopPending",
  "trashError",
  "convertedToEpicId",
  "responsibleUserId",
  "approvedRequirementRevisionId",
  "approvedTechnicalDesignRevisionId",
  "requirementApprovedBy",
  "requirementApprovedAt",
]);
const dependencyFields = cols(ticketDependency, [
  "projectId",
  "ticketId",
  "prerequisiteId",
  "createdBy",
  "createdAt",
]);
const knowledgeOutlineFields = cols(knowledgePage, [
  "id",
  "projectId",
  "slug",
  "title",
  "state",
  "version",
  "currentRevisionId",
  "createdAt",
  "updatedAt",
  "parentId",
  "sortOrder",
  "icon",
]);

const withMs = <T extends { createdAt: Date; updatedAt: Date }>(r: T) => ({
  ...r,
  createdAt: r.createdAt.getTime(),
  updatedAt: r.updatedAt.getTime(),
});
const mapTicket = (
  r: Pick<typeof ticket.$inferSelect, keyof typeof ticketFields>,
): PlanningTicket => ({
  ...withMs(r),
  trashedAt: r.trashedAt?.getTime() ?? null,
  requirementApprovedAt: r.requirementApprovedAt?.getTime() ?? null,
});

function rethrowCreateTicketError(cause: unknown): never {
  if (cause instanceof CommandError || cause instanceof z.ZodError) throw cause;
  if (cause instanceof Error) {
    if ("code" in cause && (cause as { code?: unknown }).code === "23514")
      throw new CommandError("invalid", cause.message);
    if (cause.message === "Project not found") throw new CommandError("not-found", cause.message);
    if (cause.message.includes("already created"))
      throw new CommandError("conflict", cause.message);
  }
  throw cause;
}

async function assertEditableTicket(
  tx: PlanningTransaction,
  projectId: string,
  ticketId: string,
  expectedVersion: number,
  strictConflictOnly = false,
) {
  const current = await tx.query.ticket.findFirst({ where: { id: ticketId } });
  if (!strictConflictOnly && current?.trashedAt)
    throw new CommandError("conflict", "Restore the Ticket before editing");
  if (!strictConflictOnly && current?.convertedToEpicId)
    throw new CommandError("conflict", "Open the Epic instead of editing the original intent");
  if (
    !current ||
    current.projectId !== projectId ||
    current.version !== expectedVersion ||
    (strictConflictOnly && (current.trashedAt || current.convertedToEpicId))
  )
    throw new CommandError("conflict", "Ticket version conflict");
  return current;
}

async function casUpdateTicket(
  tx: PlanningTransaction,
  projectId: string,
  ticketId: string,
  expectedVersion: number,
  patch: Partial<typeof ticket.$inferInsert>,
): Promise<PlanningTicket> {
  const [updated] = await tx
    .update(ticket)
    .set({ ...patch, version: expectedVersion + 1, updatedAt: new Date() })
    .where(
      and(
        eq(ticket.id, ticketId),
        eq(ticket.projectId, projectId),
        isNull(ticket.trashedAt),
        isNull(ticket.convertedToEpicId),
        eq(ticket.version, expectedVersion),
      ),
    )
    .returning(ticketFields);
  if (!updated) throw new CommandError("conflict", "Ticket version conflict");
  await notifyInvalidation(
    tx,
    ticketInvalidationEvents({ projectId, ticketId, planning: true, conversation: true }),
  );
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
    where: { projectId },
  });
  if (!epics.some((row) => row.id === parentId))
    throw new CommandError("not-found", "Parent Epic not found");
  if (epicId && hasParentCycle(epics, epicId, parentId))
    throw new CommandError("conflict", "Epic hierarchy cannot contain a cycle");
}

export function createPlanningService(
  database: ReturnType<typeof createDatabase>,
  access?: Pick<ReturnType<typeof createAccessController>, "isSystemManager">,
) {
  const withUserTx = <T>(
    userID: string,
    run: (tx: PlanningTransaction, uid: string) => Promise<T>,
  ) => {
    const uid = z.uuid().parse(userID);
    return database.db.transaction((tx) => run(tx, uid));
  };
  const withProjectTx = <T>(
    userID: string,
    projectID: string,
    run: (tx: PlanningTransaction, uid: string) => Promise<T>,
    manage = false,
  ) => {
    const pid = z.uuid().parse(projectID);
    return withUserTx(userID, async (tx, uid) => {
      await requireProjectAccess(tx, uid, pid, true, manage);
      return run(tx, uid);
    });
  };
  const withProjectRead = async <T>(
    userID: string,
    projectID: string,
    run: (db: PlanningTransaction, uid: string) => Promise<T>,
  ) => {
    const uid = z.uuid().parse(userID);
    await requireProjectAccess(database.db, uid, z.uuid().parse(projectID), false);
    return run(database.db, uid);
  };

  return {
    async listProjects(userID: string) {
      const uid = z.uuid().parse(userID);
      const isManager = access
        ? await access.isSystemManager(uid)
        : (await requireActiveAccountIn(database.db, uid)).systemManager;
      const { db } = database;
      const [memberships, projectRows] = await Promise.all([
        db
          .select(membershipFields)
          .from(projectMembership)
          .where(eq(projectMembership.userId, uid)),
        db
          .select(projectFields)
          .from(project)
          .where(
            isManager
              ? undefined
              : exists(
                  db
                    .select({ one: sql`1` })
                    .from(projectMembership)
                    .where(
                      and(
                        eq(projectMembership.projectId, project.id),
                        eq(projectMembership.userId, uid),
                      ),
                    ),
                ),
          )
          .orderBy(desc(project.createdAt)),
      ]);
      return { projects: projectRows.map(withMs), memberships };
    },

    getProjectBoard(
      userID: string,
      projectID: string,
      options?: { activeLimit?: number; historyLimit?: number },
    ) {
      const parsed = planningBoardQueryInput.parse({ projectId: projectID, ...options });
      return withProjectRead(userID, parsed.projectId, async (db) => {
        const live = and(
          eq(ticket.projectId, parsed.projectId),
          isNull(ticket.trashedAt),
          isNull(ticket.convertedToEpicId),
        );
        const [activeRows, historyRows, prereqRows, epicRows, depRows] = await Promise.all([
          db
            .select(ticketFields)
            .from(ticket)
            .where(and(live, notInArray(ticket.state, ["done", "cancelled"])))
            .orderBy(desc(ticket.updatedAt))
            .limit(parsed.activeLimit),
          db
            .select(ticketFields)
            .from(ticket)
            .where(and(live, inArray(ticket.state, ["done", "cancelled"])))
            .orderBy(desc(ticket.updatedAt))
            .limit(parsed.historyLimit),
          db
            .select(ticketFields)
            .from(ticket)
            .where(
              and(
                eq(ticket.projectId, parsed.projectId),
                exists(
                  db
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
          db
            .select(epicFields)
            .from(epic)
            .where(eq(epic.projectId, parsed.projectId))
            .orderBy(asc(epic.title)),
          db
            .select(dependencyFields)
            .from(ticketDependency)
            .where(eq(ticketDependency.projectId, parsed.projectId)),
        ]);
        return {
          activeTickets: activeRows.map(mapTicket),
          historyTickets: historyRows.map(mapTicket),
          prerequisiteTickets: prereqRows.map(mapTicket),
          epics: epicRows.map(withMs),
          dependencies: depRows.map((r) => ({ ...r, createdAt: r.createdAt.getTime() })),
        };
      });
    },

    listTrashTickets(userID: string, projectID: string, limit = 51) {
      const parsed = planningTrashQueryInput.parse({ projectId: projectID, limit });
      return withProjectRead(userID, parsed.projectId, async (db) => ({
        tickets: (
          await db
            .select(ticketFields)
            .from(ticket)
            .where(and(eq(ticket.projectId, parsed.projectId), isNotNull(ticket.trashedAt)))
            .orderBy(desc(ticket.trashedAt))
            .limit(parsed.limit)
        ).map(mapTicket),
      }));
    },

    findTickets(userID: string, projectID: string, text: string) {
      const parsed = planningFindTicketsQueryInput.parse({ projectId: projectID, text });
      const tokens = parseTicketSearchTokens(parsed.text);
      return withProjectRead(userID, parsed.projectId, async (db) => {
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
          } else conditions.push(ilike(ticket.title, token.pattern));
        }
        return {
          tickets: (
            await db
              .select(ticketFields)
              .from(ticket)
              .where(and(...conditions))
              .orderBy(desc(ticket.updatedAt))
              .limit(51)
          ).map(mapTicket),
        };
      });
    },

    listKnowledgeOutline: (userID: string, projectID: string) =>
      withProjectRead(userID, projectID, async (db) => ({
        pages: (
          await db
            .select(knowledgeOutlineFields)
            .from(knowledgePage)
            .where(and(eq(knowledgePage.projectId, projectID), eq(knowledgePage.state, "active")))
            .orderBy(
              sql`(${knowledgePage.parentId} IS NOT NULL)`,
              asc(knowledgePage.sortOrder),
              asc(knowledgePage.title),
            )
        ).map(withMs),
      })),

    async getKnowledgePage(
      userID: string,
      projectID: string,
      pageID: string,
    ): Promise<PlanningKnowledgePage | null> {
      const parsed = planningKnowledgePageQueryInput.parse({
        projectId: projectID,
        pageId: pageID,
      });
      const row = await withProjectRead(
        userID,
        parsed.projectId,
        async (db) =>
          (
            await db
              .select({ ...knowledgeOutlineFields, currentBody: knowledgePage.currentBody })
              .from(knowledgePage)
              .where(
                and(
                  eq(knowledgePage.projectId, parsed.projectId),
                  eq(knowledgePage.id, parsed.pageId),
                  eq(knowledgePage.state, "active"),
                ),
              )
              .limit(1)
          )[0] ?? null,
      );
      if (!row) return null;
      const { currentBody, ...outlineRow } = row;
      const outline = withMs(outlineRow);
      return row.currentRevisionId
        ? {
            ...outline,
            currentRevision: {
              id: row.currentRevisionId,
              pageId: row.id,
              ordinal: row.version,
              title: row.title,
              body: currentBody,
              createdAt: row.updatedAt.getTime(),
            },
          }
        : outline;
    },

    async setProjectBackground(
      userID: string,
      rawInput: z.input<typeof projectBackgroundInput>,
    ): Promise<PlanningProject> {
      const args = projectBackgroundInput.parse(rawInput);
      return withProjectTx(
        userID,
        args.projectId,
        async (tx) => {
          const [updated] = await tx
            .update(project)
            .set({ desktopBackgroundKey: args.desktopBackgroundKey, updatedAt: new Date() })
            .where(eq(project.id, args.projectId))
            .returning(projectFields);
          if (!updated) throw new CommandError("not-found", "Project not found");
          await notifyInvalidation(tx, { projectId: args.projectId, scope: "projects" });
          return withMs(updated);
        },
        true,
      );
    },

    createTicket(
      userID: string,
      rawInput: z.input<typeof createTicketInput>,
    ): Promise<PlanningTicket> {
      const args = createTicketInput.parse(rawInput);
      return withUserTx(userID, async (tx, uid) => {
        try {
          await createPlanningTicketIn(tx, uid, args);
        } catch (cause) {
          rethrowCreateTicketError(cause);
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

    moveTicket(userID: string, rawInput: z.input<typeof moveTicketInput>): Promise<PlanningTicket> {
      const args = moveTicketInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx) => {
        const current = await assertEditableTicket(
          tx,
          args.projectId,
          args.ticketId,
          args.expectedVersion,
        );
        if (!canPlanTicket(current.state, args.state))
          throw new CommandError("conflict", "Ticket state is lifecycle-protected");
        return casUpdateTicket(tx, args.projectId, current.id, args.expectedVersion, {
          state: args.state,
        });
      });
    },

    assignTicketEpic(
      userID: string,
      rawInput: z.input<typeof assignTicketEpicInput>,
    ): Promise<PlanningTicket> {
      const args = assignTicketEpicInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx) => {
        await assertEditableTicket(tx, args.projectId, args.ticketId, args.expectedVersion);
        if (
          args.epicId &&
          !(await tx.query.epic.findFirst({
            where: { id: args.epicId, projectId: args.projectId },
          }))
        )
          throw new CommandError("not-found", "Epic not found");
        return casUpdateTicket(tx, args.projectId, args.ticketId, args.expectedVersion, {
          epicId: args.epicId,
        });
      });
    },

    createEpic(userID: string, rawInput: z.input<typeof createEpicInput>) {
      const args = createEpicInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx, uid) => {
        if (args.parentId) await assertValidEpicParent(tx, args.projectId, null, args.parentId);
        const [inserted] = await tx
          .insert(epic)
          .values({ ...args, createdBy: uid })
          .returning(epicFields);
        if (!inserted) throw new CommandError("conflict", "Epic creation failed");
        await notifyInvalidation(tx, { projectId: args.projectId, scope: "planning" });
        return withMs(inserted);
      });
    },

    updateEpic(userID: string, rawInput: z.input<typeof updateEpicInput>) {
      const args = updateEpicInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx) => {
        const current = await tx.query.epic.findFirst({
          where: { id: args.epicId, projectId: args.projectId },
        });
        if (!current || current.version !== args.expectedVersion)
          throw new CommandError("conflict", "Epic version conflict");
        if (args.parentId)
          await assertValidEpicParent(tx, args.projectId, current.id, args.parentId);
        const [updated] = await tx
          .update(epic)
          .set({
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(args.parentId !== undefined ? { parentId: args.parentId } : {}),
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
        await notifyInvalidation(tx, { projectId: args.projectId, scope: "planning" });
        return withMs(updated);
      });
    },

    addTicketDependency(userID: string, rawInput: z.input<typeof ticketDependencyInput>) {
      const args = ticketDependencyInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx, uid) => {
        await assertEditableTicket(tx, args.projectId, args.ticketId, args.expectedVersion, true);
        const [[target], admitted, dependencies] = await Promise.all([
          tx
            .select({ trashedAt: ticket.trashedAt, convertedToEpicId: ticket.convertedToEpicId })
            .from(ticket)
            .where(and(eq(ticket.id, args.prerequisiteId), eq(ticket.projectId, args.projectId)))
            .limit(1),
          tx.query.change.findFirst({ columns: { id: true }, where: { ticketId: args.ticketId } }),
          tx
            .select({
              ticketId: ticketDependency.ticketId,
              prerequisiteId: ticketDependency.prerequisiteId,
            })
            .from(ticketDependency)
            .where(eq(ticketDependency.projectId, args.projectId)),
        ]);
        if (!target) throw new CommandError("not-found", "Prerequisite Ticket not found");
        if (target.trashedAt)
          throw new CommandError("conflict", "Restore the prerequisite Ticket before linking");
        if (target.convertedToEpicId)
          throw new CommandError("conflict", "Link an Epic member instead of the original intent");
        if (admitted)
          throw new CommandError(
            "conflict",
            "Implementation has already been admitted. Create a new Ticket for new prerequisites.",
          );
        if (
          dependencies.some(
            (e) => e.ticketId === args.ticketId && e.prerequisiteId === args.prerequisiteId,
          )
        )
          throw new CommandError("conflict", "This prerequisite is already linked");
        if (dependencyWouldCycle(dependencies, args.ticketId, args.prerequisiteId))
          throw new CommandError("conflict", "Ticket dependencies cannot contain a cycle");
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
        const bumped = await casUpdateTicket(
          tx,
          args.projectId,
          args.ticketId,
          args.expectedVersion,
          {},
        );
        return {
          dependency: { ...inserted, createdAt: inserted.createdAt.getTime() },
          version: bumped.version,
        };
      });
    },

    removeTicketDependency(userID: string, rawInput: z.input<typeof ticketDependencyInput>) {
      const args = ticketDependencyInput.parse(rawInput);
      return withProjectTx(userID, args.projectId, async (tx) => {
        await assertEditableTicket(tx, args.projectId, args.ticketId, args.expectedVersion, true);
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
        const bumped = await casUpdateTicket(
          tx,
          args.projectId,
          args.ticketId,
          args.expectedVersion,
          {},
        );
        return {
          ticketId: args.ticketId,
          prerequisiteId: args.prerequisiteId,
          version: bumped.version,
        };
      });
    },

    moveKnowledgePage: (userID: string, rawInput: z.input<typeof moveKnowledgePageInput>) =>
      withUserTx(userID, (tx, uid) => moveKnowledgePage(tx, uid, rawInput)),
    setKnowledgePageIcon: (userID: string, rawInput: z.input<typeof knowledgePageIconInput>) =>
      withUserTx(userID, (tx, uid) => setKnowledgePageIcon(tx, uid, rawInput)),
  };
}
