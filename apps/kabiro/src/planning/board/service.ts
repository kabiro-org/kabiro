import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DbExecutor, runSerializableTransaction } from "#db/client";
import { notifyTicketInboxSubscribersIn } from "#db/inbox";
import { notifyInvalidation } from "#db/invalidation";
import {
  authUser,
  epic,
  knowledgePage,
  project,
  projectMembership,
  ticket,
  ticketDependency,
} from "#db/schema";
import { createPlanningTicketIn } from "#db/ticket-authoring";
import { hasParentCycle } from "#domain/schema-primitives";
import { canPlanTicket, dependencyWouldCycle, type TicketState } from "#domain/ticket";
import { projectAuthorityIn, requireActiveAccountIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { moveKnowledgePage } from "../knowledge/page-operations";
import { liveTicketIn, notifyTicketIn } from "../tickets/service";
import {
  type assignTicketEpicInput,
  type createEpicInput,
  type createTicketInput,
  type moveKnowledgePageInput,
  type moveTicketInput,
  type PlanningKnowledgePage,
  type PlanningProject,
  type PlanningTicket,
  projectBackgroundInput,
  type ticketDependencyInput,
  type updateEpicInput,
} from "./contracts";

const cols = <T extends object, const K extends readonly (keyof T)[]>(t: T, keys: K) =>
  Object.fromEntries(keys.map((k) => [k, t[k]])) as Pick<T, K[number]>;

const projectFields = cols(project, [
  "id",
  "slug",
  "name",
  "desktopBackgroundKey",
  "repositoryUrl",
  "defaultBranch",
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
  "runState",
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
  "responsibleUserId",
  "requirementApprovedAt",
]);
const boardTicketFields = {
  ...ticketFields,
  description: sql<string>`CASE WHEN length(${ticket.description}) > 240 THEN left(${ticket.description}, 240) || '…' ELSE ${ticket.description} END`,
  criteriaCount: ticket.criteriaCount,
  responsibleName: authUser.name,
};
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
  "version",
  "createdAt",
  "updatedAt",
  "parentId",
  "sortOrder",
  "icon",
]);
const ALL_STATES: readonly TicketState[] = [
  "inbox",
  "backlog",
  "ready",
  "in-progress",
  "cancelled",
  "done",
];

const withMs = <T extends { createdAt: Date; updatedAt: Date }>(
  r: T,
): Omit<T, "createdAt" | "updatedAt"> & { createdAt: number; updatedAt: number } => ({
  ...r,
  createdAt: r.createdAt.getTime(),
  updatedAt: r.updatedAt.getTime(),
});
const mapTicket = ({
  criteriaCount,
  responsibleName,
  ...r
}: Pick<typeof ticket.$inferSelect, keyof typeof ticketFields> & {
  criteriaCount?: number | null | undefined;
  responsibleName?: string | null | undefined;
}): PlanningTicket => ({
  ...withMs(r),
  trashedAt: r.trashedAt?.getTime() ?? null,
  requirementApprovedAt: r.requirementApprovedAt?.getTime() ?? null,
  ...(typeof criteriaCount === "number" ? { criteriaCount } : {}),
  ...(responsibleName ? { responsibleName } : {}),
});

const loadTicketMeta = async (tx: DbExecutor, ticketId: string, projectId: string) =>
  (
    await tx
      .select({
        trashedAt: ticket.trashedAt,
        branchName: ticket.branchName,
      })
      .from(ticket)
      .where(and(eq(ticket.id, ticketId), eq(ticket.projectId, projectId)))
      .limit(1)
  )[0];

async function updateTicketMeta(
  tx: DbExecutor,
  opts: {
    projectId: string;
    ticketId: string;
    patch: Partial<typeof ticket.$inferInsert>;
    targetState?: TicketState;
  },
): Promise<PlanningTicket> {
  const { projectId, ticketId, patch, targetState } = opts;
  const allowedStates = targetState
    ? ALL_STATES.filter((s) => canPlanTicket(s, targetState))
    : undefined;
  const [updated] = await tx
    .update(ticket)
    .set({ ...patch, updatedAt: new Date() })
    .where(
      and(
        eq(ticket.id, ticketId),
        liveTicketIn(projectId),
        ...(allowedStates ? [inArray(ticket.state, allowedStates)] : []),
        ...(targetState
          ? [isNull(ticket.mergeSha), isNull(ticket.deliveryApproval), isNull(ticket.branchName)]
          : []),
      ),
    )
    .returning(ticketFields);
  if (!updated) {
    const [cur] = await tx
      .select({
        trashedAt: ticket.trashedAt,
        projectId: ticket.projectId,
        state: ticket.state,
        mergeSha: ticket.mergeSha,
        deliveryApproval: ticket.deliveryApproval,
        branchName: ticket.branchName,
      })
      .from(ticket)
      .where(eq(ticket.id, ticketId))
      .limit(1);
    if (cur?.trashedAt) throw new CommandError("conflict", "Restore the Ticket before editing");
    if (
      targetState &&
      cur &&
      cur.projectId === projectId &&
      (!canPlanTicket(cur.state, targetState) ||
        cur.mergeSha ||
        cur.deliveryApproval ||
        cur.branchName)
    )
      throw new CommandError("conflict", "Ticket state is lifecycle-protected");
    throw new CommandError("not-found", "Ticket not found");
  }
  await notifyTicketIn(tx, projectId, ticketId);
  if (targetState) await notifyTicketInboxSubscribersIn(tx, ticketId);
  return mapTicket(updated);
}

async function assertValidEpicParent(
  tx: DbExecutor,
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

function assertValidDependencyLink(
  owner: Awaited<ReturnType<typeof loadTicketMeta>>,
  target: Awaited<ReturnType<typeof loadTicketMeta>>,
  deps: readonly { ticketId: string; prerequisiteId: string }[],
  ticketId: string,
  prerequisiteId: string,
) {
  if (!owner) throw new CommandError("not-found", "Ticket not found");
  if (owner.trashedAt) throw new CommandError("conflict", "Restore the Ticket before editing");
  if (!target) throw new CommandError("not-found", "Prerequisite Ticket not found");
  if (target.trashedAt)
    throw new CommandError("conflict", "Restore the prerequisite Ticket before linking");
  if (owner.branchName !== null)
    throw new CommandError(
      "conflict",
      "Implementation has already been admitted. Create a new Ticket for new prerequisites.",
    );
  if (deps.some((e) => e.ticketId === ticketId && e.prerequisiteId === prerequisiteId))
    throw new CommandError("conflict", "This prerequisite is already linked");
  if (dependencyWouldCycle(deps, ticketId, prerequisiteId))
    throw new CommandError("conflict", "Ticket dependencies cannot contain a cycle");
}

export function createPlanningService(
  database: ReturnType<typeof createDatabase>,
  options: { onRetireTicketWorkspace?: (ticketID: string) => Promise<void> } = {},
) {
  const withProjectTx = <T>(
    userID: string,
    projectID: string,
    run: (tx: DbExecutor) => Promise<T>,
    manage = false,
    serializable = false,
  ) => {
    const authorized = async (tx: DbExecutor) => {
      await projectAuthorityIn(tx, userID, projectID, manage);
      return run(tx);
    };
    return serializable
      ? runSerializableTransaction(database.db, authorized)
      : database.db.transaction(authorized);
  };
  const withProjectRead = async <T>(
    userID: string,
    projectID: string,
    run: (db: DbExecutor) => Promise<T>,
  ) => {
    await projectAuthorityIn(database.db, userID, projectID);
    return run(database.db);
  };

  return {
    async listProjects(userID: string) {
      const { db } = database;
      const isManager = (await requireActiveAccountIn(db, userID)).systemManager;
      const [memberships, projectRows] = await Promise.all([
        db
          .select(membershipFields)
          .from(projectMembership)
          .where(eq(projectMembership.userId, userID)),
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
                        eq(projectMembership.userId, userID),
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
      const [activeLimit, historyLimit] = [
        options?.activeLimit ?? 201,
        options?.historyLimit ?? 51,
      ];
      return withProjectRead(userID, projectID, async (db) => {
        const live = liveTicketIn(projectID);
        const queryTickets = (cond: ReturnType<typeof and>, limit: number) =>
          db
            .select(boardTicketFields)
            .from(ticket)
            .leftJoin(authUser, eq(authUser.id, ticket.responsibleUserId))
            .where(cond)
            .orderBy(desc(ticket.updatedAt), desc(ticket.id))
            .limit(limit)
            .then((r) => r.map(mapTicket));
        const [activeTickets, historyTickets, epicRows] = await Promise.all([
          queryTickets(and(live, notInArray(ticket.state, ["done", "cancelled"])), activeLimit),
          queryTickets(and(live, inArray(ticket.state, ["done", "cancelled"])), historyLimit),
          db
            .select(epicFields)
            .from(epic)
            .where(eq(epic.projectId, projectID))
            .orderBy(asc(epic.title))
            .limit(200),
        ]);
        const boardIds = [...activeTickets.map((t) => t.id), ...historyTickets.map((t) => t.id)];
        const seen = new Set(boardIds);
        const depRows = boardIds.length
          ? await db
              .select(dependencyFields)
              .from(ticketDependency)
              .where(
                and(
                  eq(ticketDependency.projectId, projectID),
                  or(
                    inArray(ticketDependency.ticketId, boardIds),
                    inArray(ticketDependency.prerequisiteId, boardIds),
                  ),
                ),
              )
              .orderBy(desc(ticketDependency.createdAt))
              .limit(1000)
          : [];
        const missingPrereqIds = [
          ...new Set(depRows.map((d) => d.prerequisiteId).filter((id) => !seen.has(id))),
        ].slice(0, 200);
        const prereqRows = missingPrereqIds.length
          ? await db
              .select(boardTicketFields)
              .from(ticket)
              .leftJoin(authUser, eq(authUser.id, ticket.responsibleUserId))
              .where(and(eq(ticket.projectId, projectID), inArray(ticket.id, missingPrereqIds)))
              .limit(200)
          : [];
        return {
          activeTickets,
          historyTickets,
          prerequisiteTickets: prereqRows.map(mapTicket),
          epics: epicRows.map(withMs),
          dependencies: depRows.map((r) => ({ ...r, createdAt: r.createdAt.getTime() })),
        };
      });
    },

    listTrashTickets: (userID: string, projectID: string, limit = 51) =>
      withProjectRead(userID, projectID, async (db) => ({
        tickets: await db
          .select(boardTicketFields)
          .from(ticket)
          .leftJoin(authUser, eq(authUser.id, ticket.responsibleUserId))
          .where(and(eq(ticket.projectId, projectID), isNotNull(ticket.trashedAt)))
          .orderBy(desc(ticket.trashedAt))
          .limit(limit)
          .then((rows) => rows.map(mapTicket)),
      })),

    listKnowledgeOutline: (userID: string, projectID: string) =>
      withProjectRead(userID, projectID, async (db) => ({
        pages: (
          await db
            .select(knowledgeOutlineFields)
            .from(knowledgePage)
            .where(eq(knowledgePage.projectId, projectID))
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
      const row = await withProjectRead(
        userID,
        projectID,
        async (db) =>
          (
            await db
              .select({ ...knowledgeOutlineFields, body: knowledgePage.currentBody })
              .from(knowledgePage)
              .where(and(eq(knowledgePage.projectId, projectID), eq(knowledgePage.id, pageID)))
              .limit(1)
          )[0] ?? null,
      );
      return row ? withMs(row) : null;
    },

    setProjectBackground(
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

    createTicket(userID: string, args: z.input<typeof createTicketInput>): Promise<PlanningTicket> {
      return database.db.transaction(async (tx) => {
        try {
          await createPlanningTicketIn(tx, userID, args);
        } catch (cause) {
          if (cause instanceof CommandError || cause instanceof z.ZodError) throw cause;
          if (cause instanceof Error && cause.message === "Project not found")
            throw new CommandError("not-found", cause.message);
          if (cause instanceof Error && cause.message.includes("already created"))
            throw new CommandError("conflict", cause.message);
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

    moveTicket: async (
      userID: string,
      args: z.input<typeof moveTicketInput>,
      tx?: DbExecutor,
    ): Promise<PlanningTicket> => {
      const run = (dbTx: DbExecutor) =>
        updateTicketMeta(dbTx, { ...args, patch: { state: args.state }, targetState: args.state });
      const moved = await (tx
        ? projectAuthorityIn(tx, userID, args.projectId).then(() => run(tx))
        : withProjectTx(userID, args.projectId, run));
      // Caller-owned transactions only author planning data; never perform runtime I/O in them.
      if (!tx && moved.state === "cancelled")
        void options
          .onRetireTicketWorkspace?.(args.ticketId)
          .catch(reportFailure("Cancelled Ticket workspace retirement"));
      return moved;
    },

    assignTicketEpic: (
      userID: string,
      args: z.input<typeof assignTicketEpicInput>,
      tx?: DbExecutor,
    ): Promise<PlanningTicket> => {
      const run = async (dbTx: DbExecutor) => {
        if (
          args.epicId &&
          !(await dbTx.query.epic.findFirst({
            where: { id: args.epicId, projectId: args.projectId },
          }))
        )
          throw new CommandError("not-found", "Epic not found");
        return updateTicketMeta(dbTx, { ...args, patch: { epicId: args.epicId } });
      };
      return tx
        ? projectAuthorityIn(tx, userID, args.projectId).then(() => run(tx))
        : withProjectTx(userID, args.projectId, run);
    },

    createEpic: (userID: string, args: z.input<typeof createEpicInput>, tx?: DbExecutor) => {
      const run = async (dbTx: DbExecutor) => {
        const parentId = args.parentId ?? null;
        if (parentId) await assertValidEpicParent(dbTx, args.projectId, null, parentId);
        const [inserted] = await dbTx
          .insert(epic)
          .values({
            id: args.id,
            projectId: args.projectId,
            title: args.title.trim(),
            description: args.description ?? "",
            parentId,
            createdBy: userID,
          })
          .returning(epicFields);
        if (!inserted) throw new CommandError("conflict", "Epic creation failed");
        await notifyInvalidation(dbTx, { projectId: args.projectId, scope: "planning" });
        return withMs(inserted);
      };
      return tx
        ? projectAuthorityIn(tx, userID, args.projectId).then(() => run(tx))
        : withProjectTx(userID, args.projectId, run);
    },

    updateEpic: (userID: string, args: z.input<typeof updateEpicInput>) =>
      withProjectTx(
        userID,
        args.projectId,
        async (tx) => {
          const cur = await tx.query.epic.findFirst({
            where: { id: args.epicId, projectId: args.projectId },
          });
          if (!cur) throw new CommandError("not-found", "Epic not found");
          if (args.parentId) await assertValidEpicParent(tx, args.projectId, cur.id, args.parentId);
          const [updated] = await tx
            .update(epic)
            .set({
              ...(args.title !== undefined ? { title: args.title.trim() } : {}),
              ...(args.description !== undefined ? { description: args.description } : {}),
              ...(args.parentId !== undefined ? { parentId: args.parentId } : {}),
              updatedAt: new Date(),
            })
            .where(and(eq(epic.id, cur.id), eq(epic.projectId, args.projectId)))
            .returning(epicFields);
          if (!updated) throw new CommandError("not-found", "Epic not found");
          await notifyInvalidation(tx, { projectId: args.projectId, scope: "planning" });
          return withMs(updated);
        },
        false,
        args.parentId !== undefined,
      ),

    addTicketDependency: (
      userID: string,
      args: z.input<typeof ticketDependencyInput>,
      tx?: DbExecutor,
    ) => {
      const run = async (dbTx: DbExecutor) => {
        const [owner, target, deps] = await Promise.all([
          loadTicketMeta(dbTx, args.ticketId, args.projectId),
          loadTicketMeta(dbTx, args.prerequisiteId, args.projectId),
          dbTx
            .select({
              ticketId: ticketDependency.ticketId,
              prerequisiteId: ticketDependency.prerequisiteId,
            })
            .from(ticketDependency)
            .where(eq(ticketDependency.projectId, args.projectId)),
        ]);
        assertValidDependencyLink(owner, target, deps, args.ticketId, args.prerequisiteId);
        const [inserted] = await dbTx
          .insert(ticketDependency)
          .values({ ...args, createdBy: userID })
          .returning(dependencyFields);
        if (!inserted) throw new CommandError("conflict", "Dependency creation failed");
        await notifyTicketIn(dbTx, args.projectId, args.ticketId);
        return {
          dependency: { ...inserted, createdAt: inserted.createdAt.getTime() },
        };
      };
      return tx
        ? projectAuthorityIn(tx, userID, args.projectId).then(() => run(tx))
        : withProjectTx(userID, args.projectId, run, false, true);
    },

    removeTicketDependency: (
      userID: string,
      args: z.input<typeof ticketDependencyInput>,
      tx?: DbExecutor,
    ) => {
      const run = async (dbTx: DbExecutor) => {
        const owner = await loadTicketMeta(dbTx, args.ticketId, args.projectId);
        if (!owner) throw new CommandError("not-found", "Ticket not found");
        if (owner.trashedAt)
          throw new CommandError("conflict", "Restore the Ticket before editing");
        const removed = await dbTx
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
        await notifyTicketIn(dbTx, args.projectId, args.ticketId);
        return {
          ticketId: args.ticketId,
          prerequisiteId: args.prerequisiteId,
        };
      };
      return tx
        ? projectAuthorityIn(tx, userID, args.projectId).then(() => run(tx))
        : withProjectTx(userID, args.projectId, run);
    },

    moveKnowledgePage: (userID: string, rawInput: z.input<typeof moveKnowledgePageInput>) =>
      runSerializableTransaction(database.db, (tx) => moveKnowledgePage(tx, userID, rawInput)),
  };
}
