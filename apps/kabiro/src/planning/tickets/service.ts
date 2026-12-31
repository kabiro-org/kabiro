import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import {
  ticketDependency,
  ticket as ticketTable,
  verification as verificationTable,
} from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { attachmentIDs } from "#domain/conversation";
import type { CodingReasoning } from "#domain/models";
import {
  canonicalRequirementContent,
  countAcceptanceCriteria,
  isCompleteRequirement,
  requirementContentInput,
  synthesizeRequirementFromTicket,
  type TicketDocumentInput,
} from "#domain/requirement";
import type { createAgentController } from "../../agents/agent/api";
import type { createDeliveryController } from "../../coding/delivery/controller";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { requirementContent } from "../projects/contracts";
import type { TicketDetail, TicketDocumentSave } from "./contracts";
import type { createTicketTrashController } from "./trash";

export const liveTicketIn = (projectId: string) =>
  and(eq(ticketTable.projectId, projectId), isNull(ticketTable.trashedAt));

export const liveTicketById = (ticketId: string) =>
  and(eq(ticketTable.id, ticketId), isNull(ticketTable.trashedAt));

export const notifyTicketIn = (
  target: DbExecutor,
  projectId: string,
  ticketId: string,
  opts: { planning?: boolean; conversation?: boolean; inbox?: boolean } = {
    planning: true,
    conversation: true,
  },
) => notifyInvalidation(target, ticketInvalidationEvents({ projectId, ticketId, ...opts }));

export async function requireDeliveredPrerequisites(
  db: DbExecutor,
  projectID: string,
  ticketID: string,
) {
  const blockers = await db
    .select({ title: ticketTable.title })
    .from(ticketDependency)
    .innerJoin(
      ticketTable,
      and(
        eq(ticketTable.id, ticketDependency.prerequisiteId),
        eq(ticketTable.projectId, ticketDependency.projectId),
      ),
    )
    .where(
      and(
        eq(ticketDependency.projectId, projectID),
        eq(ticketDependency.ticketId, ticketID),
        or(
          ne(ticketTable.state, "done"),
          isNull(ticketTable.mergeSha),
          isNull(ticketTable.deliveredAt),
        ),
      ),
    )
    .orderBy(asc(ticketTable.title), asc(ticketTable.id));
  if (blockers.length)
    throw new CommandError(
      "conflict",
      `Prerequisites must be delivered before implementation: ${blockers.map((b) => b.title).join(", ")}`,
    );
}

async function persistTicketDocumentIn(
  tx: DbExecutor,
  ticketID: string,
  userID: string,
  input: TicketDocumentInput,
  canonical: string | null,
  complete: boolean,
): Promise<TicketDocumentSave> {
  const [ticket] = await tx
    .select({
      projectID: ticketTable.projectId,
      version: ticketTable.version,
      title: ticketTable.title,
      description: ticketTable.description,
      currentContent: ticketTable.currentContent,
      state: ticketTable.state,
      headSha: ticketTable.headSha,
      requirementApprovedAt: ticketTable.requirementApprovedAt,
      deliveryApproval: ticketTable.deliveryApproval,
    })
    .from(ticketTable)
    .where(liveTicketById(ticketID));
  if (!ticket) throw new CommandError("not-found", "Ticket not found");
  await projectAuthorityIn(tx, userID, ticket.projectID);
  if (ticket.version !== input.expectedVersion)
    throw new CommandError("conflict", "The document changed elsewhere. Your draft is retained.");
  if (ticket.state === "cancelled")
    throw new CommandError("conflict", "Restore the Ticket before editing");
  if (ticket.state === "done")
    throw new CommandError("conflict", "Completed Tickets are read-only.");
  if (ticket.deliveryApproval != null)
    throw new CommandError("conflict", "Tickets in the publish queue are read-only.");
  if (ticket.headSha) {
    const [ver] = await tx
      .select({
        completedAt: verificationTable.completedAt,
        executionError: verificationTable.executionError,
        reviewId: verificationTable.reviewId,
      })
      .from(verificationTable)
      .where(
        and(
          eq(verificationTable.ticketId, ticketID),
          eq(verificationTable.commitSha, ticket.headSha),
          isNull(verificationTable.cancelledAt),
        ),
      )
      .limit(1);
    if (ver && ((ver.completedAt != null && ver.executionError == null) || ver.reviewId != null))
      throw new CommandError(
        "conflict",
        "Tickets in review are read-only. Submit review feedback to request changes.",
      );
  }
  const referenced = `${input.description}\n${canonical ?? ""}`;
  if (attachmentIDs(referenced).length)
    await bindAttachmentReferencesIn(tx, {
      projectId: ticket.projectID,
      actorId: userID,
      content: referenced,
      shared: true,
    });
  const [updated] = await tx
    .update(ticketTable)
    .set({
      title: input.title,
      description: input.description,
      ...(canonical !== null
        ? { currentContent: canonical, criteriaCount: countAcceptanceCriteria(canonical) }
        : {}),
      ...(ticket.requirementApprovedAt != null && canonical !== null
        ? { requirementDigest: createHash("sha256").update(canonical).digest("hex") }
        : {}),
      state: complete
        ? sql`CASE WHEN ${inArray(ticketTable.state, ["inbox", "backlog"])} THEN 'ready'::text ELSE ${ticketTable.state} END`
        : ticketTable.state,
      version: sql`${ticketTable.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(and(eq(ticketTable.id, ticketID), eq(ticketTable.version, input.expectedVersion)))
    .returning({ projectId: ticketTable.projectId });
  if (!updated)
    throw new CommandError("conflict", "The document changed elsewhere. Your draft is retained.");
  const promoted = complete && (ticket.state === "inbox" || ticket.state === "backlog");
  await notifyTicketIn(tx, updated.projectId, ticketID, {
    planning: ticket.title !== input.title || ticket.description !== input.description || promoted,
  });
  return { id: ticketID, ticketVersion: ticket.version + 1 };
}

export function createTicketService(options: {
  database: ReturnType<typeof createDatabase>;
  trash?: Pick<ReturnType<typeof createTicketTrashController>, "trash" | "restore">;
  delivery?: Pick<ReturnType<typeof createDeliveryController>, "start">;
  agent?: Pick<ReturnType<typeof createAgentController>, "admitStartIn">;
  onRetireTicketWorkspace?: (ticketID: string) => Promise<void>;
}) {
  const db = options.database.db;

  return {
    async detail(userID: string, ticketID: string): Promise<TicketDetail> {
      const [saved] = await db
        .select({
          id: ticketTable.id,
          projectId: ticketTable.projectId,
          epicId: ticketTable.epicId,
          sourceTicketId: ticketTable.sourceTicketId,
          title: ticketTable.title,
          description: ticketTable.description,
          currentContent: ticketTable.currentContent,
          state: ticketTable.state,
          version: ticketTable.version,
          updatedAt: ticketTable.updatedAt,
          trashedAt: ticketTable.trashedAt,
          requirementApprovedAt: ticketTable.requirementApprovedAt,
          branchName: ticketTable.branchName,
        })
        .from(ticketTable)
        .where(eq(ticketTable.id, ticketID));
      if (!saved) throw new CommandError("not-found", "Ticket not found");

      await projectAuthorityIn(db, userID, saved.projectId);
      const [[origin], followUps] = await Promise.all([
        saved.sourceTicketId
          ? db
              .select({ id: ticketTable.id, title: ticketTable.title })
              .from(ticketTable)
              .where(eq(ticketTable.id, saved.sourceTicketId))
          : Promise.resolve([]),
        db
          .select({ id: ticketTable.id, title: ticketTable.title })
          .from(ticketTable)
          .where(eq(ticketTable.sourceTicketId, ticketID)),
      ]);

      const parsedRequirement = requirementContent(saved.currentContent) ?? null;
      return {
        ticket: {
          id: saved.id,
          projectId: saved.projectId,
          epicId: saved.epicId ?? null,
          title: saved.title,
          description: saved.description,
          currentContent: parsedRequirement ? null : saved.currentContent,
          state: saved.state,
          version: Number(saved.version),
          updatedAt: saved.updatedAt.getTime(),
          trashedAt: saved.trashedAt?.getTime() ?? null,
          requirementApprovedAt: saved.requirementApprovedAt?.getTime() ?? null,
          ...{ hasChange: Boolean(saved.branchName) },
        },
        requirement: parsedRequirement,
        origin: origin ?? null,
        followUps,
      };
    },

    async save(
      userID: string,
      ticketID: string,
      input: TicketDocumentInput,
      tx?: DbExecutor,
    ): Promise<TicketDocumentSave> {
      const complete =
        input.requirement === null
          ? ({ success: false } as const)
          : requirementContentInput.safeParse(input.requirement);
      const canonical =
        input.requirement === null
          ? null
          : complete.success
            ? canonicalRequirementContent(complete.data)
            : JSON.stringify(input.requirement);
      try {
        return tx
          ? await persistTicketDocumentIn(tx, ticketID, userID, input, canonical, complete.success)
          : await db.transaction((dbTx) =>
              persistTicketDocumentIn(dbTx, ticketID, userID, input, canonical, complete.success),
            );
      } catch (cause) {
        if (isUniqueViolation(cause))
          throw new CommandError(
            "conflict",
            "The document changed elsewhere. Your draft is retained.",
          );
        throw cause;
      }
    },

    followUp: (userID: string, ticketID: string) =>
      db.transaction(async (tx) => {
        const [ticket] = await tx
          .select({
            projectID: ticketTable.projectId,
            title: ticketTable.title,
            description: ticketTable.description,
            currentContent: ticketTable.currentContent,
            epicID: ticketTable.epicId,
            mergeSha: ticketTable.mergeSha,
            deliveredAt: ticketTable.deliveredAt,
          })
          .from(ticketTable)
          .where(and(eq(ticketTable.id, ticketID), isNull(ticketTable.trashedAt)));
        if (!ticket) throw new CommandError("not-found", "Ticket not found");
        await projectAuthorityIn(tx, userID, ticket.projectID);
        if (!ticket.mergeSha || !ticket.deliveredAt)
          throw new CommandError("conflict", "Follow-up work requires a delivered Ticket");
        const canonical = ticket.currentContent;
        if (!canonical) throw new CommandError("conflict", "Requirements are unavailable");
        const followUpID = crypto.randomUUID();
        await insertInitialTicketIn(tx, {
          id: followUpID,
          projectId: ticket.projectID,
          epicId: ticket.epicID,
          sourceTicketId: ticketID,
          title: `Follow-up: ${ticket.title}`.slice(0, 200),
          description: ticket.description,
          currentContent: canonical,
          state: isCompleteRequirement(canonical) ? "ready" : "inbox",
          createdBy: userID,
        });
        return { ticketId: followUpID };
      }),

    trash: async (userID: string, ticketID: string) => {
      if (!options.trash) throw new CommandError("unavailable", "Ticket trash is unavailable");
      // Trash invokes retirement after commit, in its logged cleanup task. Restore waits
      // for that task, so it cannot race retirement and lose a newly started Actor.
      await options.trash.trash(ticketID, userID, options.onRetireTicketWorkspace);
    },
    restore: (userID: string, ticketID: string) => {
      if (!options.trash) throw new CommandError("unavailable", "Ticket trash is unavailable");
      return options.trash.restore(ticketID, userID);
    },

    async implement(
      userID: string,
      ticketID: string,
      input?: {
        codingReasoning?: CodingReasoning | undefined;
        text?: string | undefined;
        personal?: boolean | undefined;
      },
    ) {
      if (!options.delivery || !options.agent)
        throw new CommandError("unavailable", "Implementation is unavailable");
      await db.transaction(async (tx) => {
        const [saved] = await tx
          .select({
            projectID: ticketTable.projectId,
            title: ticketTable.title,
            description: ticketTable.description,
            version: ticketTable.version,
            currentContent: ticketTable.currentContent,
            requirementApprovedAt: ticketTable.requirementApprovedAt,
            branchName: ticketTable.branchName,
          })
          .from(ticketTable)
          .where(liveTicketById(ticketID));
        if (!saved) throw new CommandError("not-found", "Ticket not found");
        // Always authorize before any state inspection or write (never mutate unauthorized tickets).
        if (input?.codingReasoning)
          await projectDevelopmentAuthorityIn(tx, userID, saved.projectID);
        else await projectAuthorityIn(tx, userID, saved.projectID);
        if (saved.requirementApprovedAt != null || saved.branchName != null)
          throw new CommandError("conflict", "Implementation has already started for this Ticket.");
        if (!saved.currentContent) {
          const synthesized = synthesizeRequirementFromTicket(saved.title, saved.description);
          if (!synthesized)
            throw new CommandError(
              "conflict",
              "Finish the current specification before implementing.",
            );
          const [updated] = await tx
            .update(ticketTable)
            .set({
              currentContent: synthesized.canonicalContent,
              criteriaCount: countAcceptanceCriteria(synthesized.canonicalContent),
              state: sql`CASE WHEN ${inArray(ticketTable.state, ["inbox", "backlog"])} THEN 'ready'::text ELSE ${ticketTable.state} END`,
              version: sql`${ticketTable.version} + 1`,
              updatedAt: sql`now()`,
            })
            .where(
              and(
                eq(ticketTable.id, ticketID),
                eq(ticketTable.version, saved.version),
                isNull(ticketTable.currentContent),
                isNull(ticketTable.requirementApprovedAt),
              ),
            )
            .returning({ id: ticketTable.id });
          if (!updated)
            throw new CommandError(
              "conflict",
              "The document changed elsewhere. Review the current specification before implementing.",
            );
        } else if (!isCompleteRequirement(saved.currentContent)) {
          // Never overwrite a partially authored human specification.
          throw new CommandError(
            "conflict",
            "Finish the current specification before implementing.",
          );
        }
      });
      const agent = options.agent;
      const summary = await options.delivery.start(ticketID, userID, {
        ...(input?.codingReasoning ? { codingReasoning: input.codingReasoning } : {}),
        admitBuild: (tx, changeID) =>
          agent.admitStartIn(
            tx,
            changeID,
            userID,
            input?.codingReasoning,
            input?.text,
            input?.personal ?? true,
          ),
      });
      return { id: summary?.id ?? ticketID };
    },
  };
}
