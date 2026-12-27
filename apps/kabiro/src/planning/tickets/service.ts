import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { ticketDependency, ticket as ticketTable } from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { attachmentIDs } from "#domain/conversation";
import type { CodingReasoning } from "#domain/models";
import {
  canonicalRequirementContent,
  isCompleteRequirement,
  requirementContentInput,
  requirementFormattingKey,
  type saveTechnicalDesignInput,
  type TicketDocumentInput,
  technicalDesignContentInput,
} from "#domain/requirement";
import type { createAgentController } from "../../agents/agent/api";
import type { createDeliveryController } from "../../coding/delivery/controller";
import {
  projectAccessIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
} from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { requirementContent } from "../projects/contracts";
import { saveTechnicalDesignIn, technicalPlanningOutstandingIn } from "../technical-design/api";
import type { TechnicalDesignView, TicketDetail, TicketDocumentSave } from "./contracts";
import type { createTicketTrashController } from "./trash";

const isoOpt = (v: Date | string | null | undefined): string | undefined =>
  v == null ? undefined : v instanceof Date ? v.toISOString() : v;

export const liveTicketIn = (projectId: string) =>
  and(
    eq(ticketTable.projectId, projectId),
    isNull(ticketTable.trashedAt),
    isNull(ticketTable.convertedToEpicId),
  );

export const liveTicketById = (ticketId: string) =>
  and(
    eq(ticketTable.id, ticketId),
    isNull(ticketTable.trashedAt),
    isNull(ticketTable.convertedToEpicId),
  );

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
          isNull(ticketTable.deliveryState),
          ne(ticketTable.deliveryState, "delivered"),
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

function parseTechnicalDesign(
  raw: string | null,
  sourceCommit: string | null,
): TechnicalDesignView | null {
  if (!raw) return null;
  try {
    const parsed = technicalDesignContentInput.safeParse(JSON.parse(raw));
    return parsed.success ? { content: parsed.data, sourceCommit } : null;
  } catch {
    return null;
  }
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
      requirementApprovedAt: ticketTable.requirementApprovedAt,
    })
    .from(ticketTable)
    .where(liveTicketById(ticketID));
  if (!ticket) throw new CommandError("not-found", "Ticket not found");
  await projectAuthorityIn(tx, userID, ticket.projectID);
  if (ticket.version !== input.expectedVersion)
    throw new CommandError("conflict", "The document changed elsewhere. Your draft is retained.");
  if (ticket.state === "cancelled")
    throw new CommandError("conflict", "Restore the Ticket before editing");
  const contentChanged =
    canonical !== null &&
    (ticket.currentContent == null ||
      requirementFormattingKey(ticket.currentContent) !== requirementFormattingKey(canonical));
  if (ticket.requirementApprovedAt != null && contentChanged)
    throw new CommandError("conflict", "Requirements are locked after implementation starts.");
  const referenced = `${input.description}\n${canonical ?? ""}`;
  if (attachmentIDs(referenced).length)
    await bindAttachmentReferencesIn(tx, {
      projectId: ticket.projectID,
      actorId: userID,
      content: referenced,
      shared: true,
    });
  const unlocked = ticket.requirementApprovedAt == null;
  const [updated] = await tx
    .update(ticketTable)
    .set({
      title: input.title,
      description: input.description,
      ...(canonical !== null && unlocked ? { currentContent: canonical } : {}),
      ...(unlocked && contentChanged ? { technicalDesign: null, technicalDesignCommit: null } : {}),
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
          convertedToEpicId: ticketTable.convertedToEpicId,
          title: ticketTable.title,
          description: ticketTable.description,
          currentContent: ticketTable.currentContent,
          technicalDesign: ticketTable.technicalDesign,
          technicalDesignCommit: ticketTable.technicalDesignCommit,
          state: ticketTable.state,
          version: ticketTable.version,
          updatedAt: ticketTable.updatedAt,
          trashedAt: ticketTable.trashedAt,
          requirementApprovedAt: ticketTable.requirementApprovedAt,
        })
        .from(ticketTable)
        .where(eq(ticketTable.id, ticketID));
      if (!saved) throw new CommandError("not-found", "Ticket not found");

      const developer = (await projectAccessIn(db, userID, saved.projectId)).develop;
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

      const technicalDesign = developer
        ? parseTechnicalDesign(saved.technicalDesign, saved.technicalDesignCommit)
        : null;
      return {
        ticket: {
          id: saved.id,
          projectId: saved.projectId,
          epicId: saved.epicId ?? null,
          convertedToEpicId: saved.convertedToEpicId ?? null,
          title: saved.title,
          description: saved.description,
          currentContent: saved.currentContent,
          state: saved.state,
          version: Number(saved.version),
          updatedAt: isoOpt(saved.updatedAt),
          trashedAt: isoOpt(saved.trashedAt),
          requirementApprovedAt: isoOpt(saved.requirementApprovedAt),
        },
        requirement: requirementContent(saved.currentContent) ?? null,
        technicalDesign,
        technicalDesignPresent: Boolean(saved.technicalDesign),
        technicalPlanningRunning: technicalPlanningOutstandingIn(ticketID),
        origin: origin ?? null,
        followUps,
      };
    },

    saveTechnicalDesign: (
      userID: string,
      ticketID: string,
      input: z.output<typeof saveTechnicalDesignInput>,
    ) =>
      db.transaction((tx) =>
        saveTechnicalDesignIn(tx, { ticketID, userID, content: input.content }),
      ),

    async save(
      userID: string,
      ticketID: string,
      input: TicketDocumentInput,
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
        return await db.transaction((tx) =>
          persistTicketDocumentIn(tx, ticketID, userID, input, canonical, complete.success),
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
            deliveryState: ticketTable.deliveryState,
          })
          .from(ticketTable)
          .where(and(eq(ticketTable.id, ticketID), isNull(ticketTable.trashedAt)));
        if (!ticket) throw new CommandError("not-found", "Ticket not found");
        await projectAuthorityIn(tx, userID, ticket.projectID);
        if (ticket.deliveryState !== "delivered")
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

    trash: (userID: string, ticketID: string) => {
      if (!options.trash) throw new CommandError("unavailable", "Ticket trash is unavailable");
      return options.trash.trash(ticketID, userID);
    },
    restore: (userID: string, ticketID: string) => {
      if (!options.trash) throw new CommandError("unavailable", "Ticket trash is unavailable");
      return options.trash.restore(ticketID, userID);
    },

    async implement(
      userID: string,
      ticketID: string,
      input?: { codingReasoning?: CodingReasoning | undefined; text?: string | undefined },
    ) {
      if (!options.delivery || !options.agent)
        throw new CommandError("unavailable", "Implementation is unavailable");
      const [saved] = await db
        .select({
          projectID: ticketTable.projectId,
          currentContent: ticketTable.currentContent,
          requirementApprovedAt: ticketTable.requirementApprovedAt,
          deliveryState: ticketTable.deliveryState,
        })
        .from(ticketTable)
        .where(liveTicketById(ticketID));
      if (!saved) throw new CommandError("not-found", "Ticket not found");
      if (input?.codingReasoning) await projectDevelopmentAuthorityIn(db, userID, saved.projectID);
      if (!saved.currentContent || !isCompleteRequirement(saved.currentContent))
        throw new CommandError("conflict", "Finish the current specification before implementing.");
      if (saved.requirementApprovedAt != null || saved.deliveryState != null)
        throw new CommandError("conflict", "Implementation has already started for this Ticket.");
      const agent = options.agent;
      const summary = await options.delivery.start(ticketID, userID, {
        ...(input?.codingReasoning ? { codingReasoning: input.codingReasoning } : {}),
        admitBuild: (tx, changeID) =>
          agent.admitStartIn(tx, changeID, userID, input?.codingReasoning),
      });
      return { id: summary?.id ?? ticketID };
    },
  };
}
