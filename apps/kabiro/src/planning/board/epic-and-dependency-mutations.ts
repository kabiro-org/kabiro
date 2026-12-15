import { and, eq, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { epic, ticket, ticketDependency } from "#db/schema";
import { hasParentCycle } from "#domain/schema-primitives";
import { dependencyWouldCycle } from "#domain/ticket";
import { CommandError } from "../../shared/command-error";
import type {
  createEpicInput,
  PlanningDependency,
  PlanningEpic,
  ticketDependencyInput,
  updateEpicInput,
} from "./contracts";
import { type PlanningTransaction, requireProjectAccess } from "./knowledge-mutations";
import { dependencyFields, epicFields, mapDependency, mapEpic } from "./projections";

async function lockEpicHierarchy(tx: PlanningTransaction, projectId: string) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`epic-hierarchy:${projectId}`}, 0))`,
  );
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
  const [current] = await tx
    .select({ version: ticket.version })
    .from(ticket)
    .where(
      and(
        eq(ticket.id, ticketId),
        eq(ticket.projectId, projectId),
        isNull(ticket.trashedAt),
        isNull(ticket.convertedToEpicId),
      ),
    )
    .limit(1);
  if (current?.version !== expectedVersion) {
    throw new CommandError("conflict", "Ticket version conflict");
  }
}

async function bumpTicketVersionForDependency(
  tx: PlanningTransaction,
  projectId: string,
  ticketId: string,
  expectedVersion: number,
): Promise<number> {
  const nextVersion = expectedVersion + 1;
  const [bumped] = await tx
    .update(ticket)
    .set({ version: nextVersion, updatedAt: new Date() })
    .where(
      and(
        eq(ticket.id, ticketId),
        eq(ticket.projectId, projectId),
        isNull(ticket.trashedAt),
        isNull(ticket.convertedToEpicId),
        eq(ticket.version, expectedVersion),
      ),
    )
    .returning({ id: ticket.id });
  if (!bumped) throw new CommandError("conflict", "Ticket version conflict");
  return nextVersion;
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
  if (epicId && hasParentCycle(epics, epicId, parentId)) {
    throw new CommandError("conflict", "Epic hierarchy cannot contain a cycle");
  }
}

export async function createEpic(
  tx: PlanningTransaction,
  userID: string,
  args: z.output<typeof createEpicInput>,
): Promise<PlanningEpic> {
  await requireProjectAccess(tx, userID, args.projectId);
  if (args.parentId) {
    await lockEpicHierarchy(tx, args.projectId);
    await assertValidEpicParent(tx, args.projectId, null, args.parentId);
  }
  const [inserted] = await tx
    .insert(epic)
    .values({ ...args, createdBy: userID })
    .returning(epicFields);
  if (!inserted) throw new CommandError("conflict", "Epic creation failed");
  await notifyInvalidation(tx, { projectId: args.projectId, scope: "planning" });
  return mapEpic(inserted);
}

export async function updateEpic(
  tx: PlanningTransaction,
  userID: string,
  args: z.output<typeof updateEpicInput>,
): Promise<PlanningEpic> {
  await requireProjectAccess(tx, userID, args.projectId);
  if (args.parentId !== undefined) {
    await lockEpicHierarchy(tx, args.projectId);
  }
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
  await notifyInvalidation(tx, { projectId: args.projectId, scope: "planning" });
  return mapEpic(updated);
}

export async function addTicketDependency(
  tx: PlanningTransaction,
  userID: string,
  args: z.output<typeof ticketDependencyInput>,
): Promise<{ dependency: PlanningDependency; version: number }> {
  await requireProjectAccess(tx, userID, args.projectId);
  await lockTicketForDependency(tx, args.projectId, args.ticketId, args.expectedVersion);
  const [target] = await tx
    .select({ trashedAt: ticket.trashedAt, convertedToEpicId: ticket.convertedToEpicId })
    .from(ticket)
    .where(and(eq(ticket.id, args.prerequisiteId), eq(ticket.projectId, args.projectId)))
    .limit(1);
  if (!target) throw new CommandError("not-found", "Prerequisite Ticket not found");
  if (target.trashedAt) {
    throw new CommandError("conflict", "Restore the prerequisite Ticket before linking");
  }
  if (target.convertedToEpicId) {
    throw new CommandError("conflict", "Link an Epic member instead of the original intent");
  }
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
      (edge) => edge.ticketId === args.ticketId && edge.prerequisiteId === args.prerequisiteId,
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
      createdBy: userID,
    })
    .returning(dependencyFields);
  if (!inserted) throw new CommandError("conflict", "Dependency creation failed");
  const nextVersion = await bumpTicketVersionForDependency(
    tx,
    args.projectId,
    args.ticketId,
    args.expectedVersion,
  );
  await notifyInvalidation(
    tx,
    ticketInvalidationEvents({
      projectId: args.projectId,
      ticketId: args.ticketId,
      planning: true,
      conversation: true,
    }),
  );
  return { dependency: mapDependency(inserted), version: nextVersion };
}

export async function removeTicketDependency(
  tx: PlanningTransaction,
  userID: string,
  args: z.output<typeof ticketDependencyInput>,
): Promise<{ ticketId: string; prerequisiteId: string; version: number }> {
  await requireProjectAccess(tx, userID, args.projectId);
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
  if (removed.length !== 1) throw new CommandError("not-found", "Prerequisite Ticket not found");
  const nextVersion = await bumpTicketVersionForDependency(
    tx,
    args.projectId,
    args.ticketId,
    args.expectedVersion,
  );
  await notifyInvalidation(
    tx,
    ticketInvalidationEvents({
      projectId: args.projectId,
      ticketId: args.ticketId,
      planning: true,
      conversation: true,
    }),
  );
  return {
    ticketId: args.ticketId,
    prerequisiteId: args.prerequisiteId,
    version: nextVersion,
  };
}
