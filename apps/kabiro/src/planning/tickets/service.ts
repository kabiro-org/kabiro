import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import {
  authUser,
  conversationEntry,
  ticketConversation,
  ticketDependency,
  ticketRevision,
  ticket as ticketTable,
} from "#db/schema";
import { appendTicketAuthoringIn, insertInitialTicketIn } from "#db/ticket-authoring";
import type { implementationInput } from "#domain/ticket";
import { attachmentIDs, type SourceCitation, sourceCitationInput } from "#domain/conversation";
import {
  canonicalRequirementContent,
  isCompleteRequirement,
  requirementContentInput,
  requirementFormattingKey,
  type saveTechnicalDesignInput,
  type TechnicalDesignContent,
  type TicketDocumentInput,
  type TicketFollowUpInput,
} from "#domain/requirement";
import type { createAgentController } from "../../agents/agent/api";
import type { createProjectAgentController } from "../../agents/orchestrator/api";
import type { createDeliveryController } from "../../coding/delivery/controller";
import {
  projectAccessIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
} from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { saveTechnicalDesignIn, technicalPlanningOutstandingIn } from "../technical-design/api";
import type { RequirementProposal, TechnicalDesignRevision, TicketDetail } from "./contracts";
import type { createTicketTrashController } from "./trash";

const isoOpt = (v: Date | string | null | undefined): string | undefined =>
  v == null ? undefined : v instanceof Date ? v.toISOString() : v;

const notifyTicketIn = (target: DbExecutor, projectId: string, ticketId: string) =>
  notifyInvalidation(
    target,
    ticketInvalidationEvents({ projectId, ticketId, planning: true, conversation: true }),
  );

export async function latestTicketRevisionIn(
  db: DbExecutor,
  ticketID: string,
  kind: "requirement" | "technical_design",
) {
  return (
    await db
      .select({
        id: ticketRevision.id,
        kind: ticketRevision.kind,
        ordinal: ticketRevision.ordinal,
        canonical: ticketRevision.canonicalContent,
        requirementRevisionId: ticketRevision.requirementRevisionId,
      })
      .from(ticketRevision)
      .where(and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, kind)))
      .orderBy(desc(ticketRevision.ordinal))
      .limit(1)
  )[0];
}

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

const proposedDocument = z.object({
  ticket: z.object({ title: z.string(), description: z.string() }),
  requirement: requirementContentInput,
  base: z.object({ id: z.uuid(), version: z.number() }),
});

type LockedTicket = {
  projectID: string;
  version: number;
  state: string;
  approvedRevisionID: string | null;
};

type ContinuePlanningFn = ReturnType<typeof createProjectAgentController>["admitTechnicalIn"];

async function verifyProposalEntryIn(
  tx: DbExecutor,
  ticketID: string,
  userID: string,
  ticket: LockedTicket,
  proposalEntryId: string,
  completeSuccess: boolean,
  hasContinuePlanning: boolean,
): Promise<{ fullPlanningSource?: string }> {
  if (ticket.approvedRevisionID)
    throw new CommandError("conflict", "These requirements already have implementation scope");
  const newerEntry = alias(conversationEntry, "newer_entry");
  const [entry] = await tx
    .select({ payload: conversationEntry.payload })
    .from(conversationEntry)
    .innerJoin(ticketConversation, eq(ticketConversation.id, conversationEntry.conversationId))
    .where(
      and(
        eq(conversationEntry.id, proposalEntryId),
        eq(ticketConversation.ticketId, ticketID),
        eq(conversationEntry.kind, "requirement"),
        eq(conversationEntry.actor, "project-agent"),
        not(
          exists(
            tx
              .select({ one: sql`1` })
              .from(newerEntry)
              .where(
                and(
                  eq(newerEntry.conversationId, conversationEntry.conversationId),
                  eq(newerEntry.kind, "requirement"),
                  gt(newerEntry.ordinal, conversationEntry.ordinal),
                ),
              ),
          ),
        ),
      ),
    );
  const payload = entry?.payload;
  if (payload?.["visibility"] === "developer")
    await projectDevelopmentAuthorityIn(tx, userID, ticket.projectID);
  const fullPlanning = payload?.["fullPlanning"] === true;
  const fullPlanningSource = fullPlanning
    ? z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .parse(payload["sourceCommit"])
    : undefined;
  if (fullPlanning && (!completeSuccess || !hasContinuePlanning))
    throw new CommandError(
      "conflict",
      "Complete the product specification before continuing Technical Planning.",
    );
  const proposal = proposedDocument.safeParse(payload);
  if (
    !proposal.success ||
    proposal.data.base.id !== ticketID ||
    proposal.data.base.version !== ticket.version
  )
    throw new CommandError(
      "conflict",
      "The Ticket changed. Elaborate the proposal against your current text.",
    );
  return {
    ...(fullPlanningSource ? { fullPlanningSource } : {}),
  };
}

async function syncTicketAttachmentsIn(
  db: DbExecutor,
  projectId: string,
  actorId: string,
  content: string,
) {
  if (attachmentIDs(content).length)
    await bindAttachmentReferencesIn(db, { projectId, actorId, content, shared: true });
}

async function resolveFollowUpCanonicalIn(
  tx: DbExecutor,
  ticketID: string,
  revisionID: string,
  currentContent: string | null,
) {
  if (currentContent) return currentContent;
  const [row] = await tx
    .select({ canonical: ticketRevision.canonicalContent })
    .from(ticketRevision)
    .where(
      and(
        eq(ticketRevision.id, revisionID),
        eq(ticketRevision.ticketId, ticketID),
        eq(ticketRevision.kind, "requirement"),
      ),
    );
  return row?.canonical;
}

async function writeDocumentSaveIn(
  db: DbExecutor,
  ticketID: string,
  userID: string,
  ticket: LockedTicket,
  input: TicketDocumentInput,
  canonical: string | null,
  completeSuccess: boolean,
) {
  const latest = await latestTicketRevisionIn(db, ticketID, "requirement");
  const expectedRevisionID = ticket.approvedRevisionID ?? latest?.id ?? null;
  if (expectedRevisionID !== input.requirementRevisionId)
    throw new CommandError("conflict", "The document changed elsewhere. Your draft is retained.");
  const changed =
    canonical !== null &&
    (!latest || requirementFormattingKey(latest.canonical) !== requirementFormattingKey(canonical));
  const isNewReq =
    !ticket.approvedRevisionID &&
    canonical !== null &&
    completeSuccess &&
    (changed || Boolean(input.proposalEntryId));
  let revisionID = ticket.approvedRevisionID;
  if (isNewReq && canonical !== null) {
    revisionID = input.commandId;
    await appendTicketAuthoringIn(db, {
      projectId: ticket.projectID,
      ticketId: ticketID,
      createdBy: userID,
      title: input.title,
      description: input.description,
      canonicalContent: canonical,
      revision: {
        id: input.commandId,
        kind: "requirement",
        ordinal: (latest?.ordinal ?? 0) + 1,
        authorKind: input.proposalEntryId ? "ai" : "human",
        ...(input.proposalEntryId ? { proposalEntryId: input.proposalEntryId } : {}),
      },
      notify: false,
    });
  } else {
    if (!ticket.approvedRevisionID && completeSuccess && latest) {
      revisionID = latest.id;
      await db
        .update(ticketRevision)
        .set({
          meta: sql`coalesce(${ticketRevision.meta}, '{}'::jsonb) || ${JSON.stringify({ title: input.title, description: input.description })}::jsonb`,
        })
        .where(eq(ticketRevision.id, latest.id));
    } else if (!ticket.approvedRevisionID && canonical === null) {
      revisionID = latest?.id ?? null;
    }
    await syncTicketAttachmentsIn(
      db,
      ticket.projectID,
      userID,
      `${input.description}\n${canonical ?? ""}`,
    );
  }
  const [updated] = await db
    .update(ticketTable)
    .set({
      title: input.title,
      description: input.description,
      ...(canonical !== null ? { currentContent: canonical } : {}),
      state: completeSuccess
        ? sql`CASE WHEN ${inArray(ticketTable.state, ["inbox", "backlog"])} THEN 'ready'::text ELSE ${ticketTable.state} END`
        : ticketTable.state,
      version: sql`${ticketTable.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(and(eq(ticketTable.id, ticketID), eq(ticketTable.version, input.expectedVersion)))
    .returning({ projectId: ticketTable.projectId });
  if (!updated)
    throw new CommandError("conflict", "The document changed elsewhere. Your draft is retained.");
  await notifyTicketIn(db, updated.projectId, ticketID);
  return revisionID;
}

async function checkFollowUpReplayIn(
  tx: DbExecutor,
  ticketID: string,
  userID: string,
  input: TicketFollowUpInput,
) {
  const [existing] = await tx
    .select({
      sourceID: ticketTable.sourceTicketId,
      followUpSource: ticketTable.followUpSource,
      userID: ticketTable.createdBy,
    })
    .from(ticketTable)
    .where(and(eq(ticketTable.id, input.commandId), isNotNull(ticketTable.followUpSource)));
  if (!existing?.followUpSource) return null;
  if (
    existing.sourceID !== ticketID ||
    existing.followUpSource.revisionId !== input.requirementRevisionId ||
    existing.userID !== userID
  )
    throw new CommandError("conflict", "This follow-up command belongs to different work");
  return { ticketId: input.commandId };
}

export function createTicketService(options: {
  database: ReturnType<typeof createDatabase>;
  trash?: Pick<ReturnType<typeof createTicketTrashController>, "trash" | "restore">;
  delivery?: Pick<ReturnType<typeof createDeliveryController>, "start">;
  agent?: Pick<ReturnType<typeof createAgentController>, "admitStartIn">;
  continuePlanning?: ContinuePlanningFn;
  planning?: Pick<ReturnType<typeof createProjectAgentController>, "dispatchTurn">;
}) {
  const db = options.database.db;
  const requireTicketDevelopment = async (userID: string, ticketID: string) => {
    const [saved] = await db
      .select({ projectID: ticketTable.projectId })
      .from(ticketTable)
      .where(eq(ticketTable.id, ticketID));
    if (!saved) throw new CommandError("not-found", "Ticket not found");
    await projectDevelopmentAuthorityIn(db, userID, saved.projectID);
  };

  return {
    async detail(userID: string, ticketID: string): Promise<TicketDetail> {
      const [savedTicket] = await db
        .select({
          id: ticketTable.id,
          projectId: ticketTable.projectId,
          epicId: ticketTable.epicId,
          sourceTicketId: ticketTable.sourceTicketId,
          convertedToEpicId: ticketTable.convertedToEpicId,
          title: ticketTable.title,
          description: ticketTable.description,
          currentContent: ticketTable.currentContent,
          state: ticketTable.state,
          version: ticketTable.version,
          updatedAt: ticketTable.updatedAt,
          trashedAt: ticketTable.trashedAt,
          approvedRequirementRevisionId: ticketTable.approvedRequirementRevisionId,
          approvedTechnicalDesignRevisionId: ticketTable.approvedTechnicalDesignRevisionId,
          requirementApprovedAt: ticketTable.requirementApprovedAt,
        })
        .from(ticketTable)
        .where(eq(ticketTable.id, ticketID));
      if (!savedTicket) throw new CommandError("not-found", "Ticket not found");

      const developer = (await projectAccessIn(db, userID, savedTicket.projectId)).develop;
      const techWhere = and(
        eq(ticketRevision.ticketId, ticketID),
        eq(ticketRevision.kind, "technical_design"),
      );

      const [
        { documentRevisions, technicalPlanningPending },
        [origin],
        followUps,
        [proposal],
        technicalResult,
      ] = await Promise.all([
        db
          .select({
            id: ticketRevision.id,
            ordinal: ticketRevision.ordinal,
            title: sql<string>`coalesce(${ticketRevision.meta}->>'title', '')`,
            description: sql<string>`coalesce(${ticketRevision.meta}->>'description', '')`,
            canonicalContent: ticketRevision.canonicalContent,
            contentDigest: ticketRevision.contentDigest,
            createdAt: ticketRevision.createdAt,
            author: authUser.name,
            authorKind: ticketRevision.authorKind,
            proposalEntryId: ticketRevision.proposalEntryId,
          })
          .from(ticketRevision)
          .leftJoin(authUser, eq(authUser.id, ticketRevision.createdBy))
          .where(and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, "requirement")))
          .orderBy(desc(ticketRevision.ordinal))
          .limit(20)
          .then(async (rows) => ({
            documentRevisions: rows,
            technicalPlanningPending: await technicalPlanningOutstandingIn(
              db,
              ticketID,
              rows[0]?.id ?? null,
            ),
          })),
        savedTicket.sourceTicketId
          ? db
              .select({ id: ticketTable.id, title: ticketTable.title })
              .from(ticketTable)
              .where(eq(ticketTable.id, savedTicket.sourceTicketId))
          : Promise.resolve([]),
        db
          .select({ id: ticketTable.id, title: ticketTable.title })
          .from(ticketTable)
          .where(eq(ticketTable.sourceTicketId, ticketID)),
        (() => {
          const newerEntry = alias(conversationEntry, "newer_entry");
          return db
            .select({ id: conversationEntry.id, payload: conversationEntry.payload })
            .from(conversationEntry)
            .innerJoin(
              ticketConversation,
              eq(ticketConversation.id, conversationEntry.conversationId),
            )
            .where(
              and(
                eq(ticketConversation.ticketId, ticketID),
                eq(conversationEntry.kind, "requirement"),
                not(
                  exists(
                    db
                      .select({ one: sql`1` })
                      .from(ticketRevision)
                      .where(
                        and(
                          eq(ticketRevision.kind, "requirement"),
                          eq(ticketRevision.proposalEntryId, conversationEntry.id),
                        ),
                      ),
                  ),
                ),
                not(
                  exists(
                    db
                      .select({ one: sql`1` })
                      .from(newerEntry)
                      .where(
                        and(
                          eq(newerEntry.conversationId, conversationEntry.conversationId),
                          eq(newerEntry.kind, "requirement"),
                          gt(newerEntry.ordinal, conversationEntry.ordinal),
                        ),
                      ),
                  ),
                ),
              ),
            )
            .orderBy(desc(conversationEntry.ordinal))
            .limit(1);
        })(),
        developer
          ? db
              .select({
                id: ticketRevision.id,
                ordinal: ticketRevision.ordinal,
                requirementRevisionId: ticketRevision.requirementRevisionId,
                sourceCommit: sql<string>`${ticketRevision.meta}->>'sourceCommit'`,
                canonicalContent: ticketRevision.canonicalContent,
                citations: sql<unknown>`coalesce(${ticketRevision.meta}->'citations', '[]'::jsonb)`,
                authorKind: ticketRevision.authorKind,
                createdAt: ticketRevision.createdAt,
              })
              .from(ticketRevision)
              .where(techWhere)
              .orderBy(desc(ticketRevision.ordinal))
              .limit(1)
              .then((rows) => ({
                present: rows.length > 0,
                designs: rows.map(
                  (d): TechnicalDesignRevision => ({
                    id: d.id,
                    ordinal: Number(d.ordinal),
                    requirementRevisionId: d.requirementRevisionId ?? "",
                    sourceCommit: d.sourceCommit,
                    content: JSON.parse(d.canonicalContent) as TechnicalDesignContent,
                    citations: Array.isArray(d.citations) ? (d.citations as SourceCitation[]) : [],
                    authorKind: d.authorKind,
                    createdAt: isoOpt(d.createdAt) ?? "",
                    approved: d.id === savedTicket.approvedTechnicalDesignRevisionId,
                  }),
                ),
              }))
          : db
              .select({ id: ticketRevision.id })
              .from(ticketRevision)
              .where(techWhere)
              .limit(1)
              .then((rows) => ({ present: rows.length > 0, designs: [] })),
      ]);

      const visibleProposal = proposal?.payload["visibility"] !== "developer" || developer;
      const {
        sourceTicketId: _src,
        approvedRequirementRevisionId: approvedReqID,
        approvedTechnicalDesignRevisionId: _approvedTechID,
        requirementApprovedAt,
        ...ticketFields
      } = savedTicket;
      return {
        ticket: {
          ...ticketFields,
          epicId: savedTicket.epicId ?? null,
          convertedToEpicId: savedTicket.convertedToEpicId ?? null,
          version: Number(savedTicket.version),
          updatedAt: isoOpt(savedTicket.updatedAt),
          trashedAt: isoOpt(savedTicket.trashedAt),
        },
        documentRevisions: documentRevisions.map((r) => ({
          ...r,
          kind: "requirement" as const,
          ordinal: Number(r.ordinal),
          requirementRevisionId: r.id,
          createdAt: isoOpt(r.createdAt),
          approvedAt: r.id === approvedReqID ? isoOpt(requirementApprovedAt) : undefined,
          author: r.author ?? undefined,
        })),
        proposal:
          visibleProposal && proposal?.payload["base"] && proposal.payload["requirement"]
            ? ({ ...proposal.payload, id: proposal.id } as unknown as RequirementProposal)
            : null,
        origin: origin ?? null,
        followUps,
        technicalDesignPresent: technicalResult.present,
        technicalPlanningPending,
        technicalDesigns: technicalResult.designs,
      };
    },

    async saveTechnicalDesign(
      userID: string,
      ticketID: string,
      input: z.output<typeof saveTechnicalDesignInput>,
    ) {
      await requireTicketDevelopment(userID, ticketID);
      const [[previous], latestRequirement] = await Promise.all([
        db
          .select({
            requirementRevisionId: ticketRevision.requirementRevisionId,
            sourceCommit: sql<string>`${ticketRevision.meta}->>'sourceCommit'`,
            citations: sql<unknown>`coalesce(${ticketRevision.meta}->'citations', '[]'::jsonb)`,
          })
          .from(ticketRevision)
          .where(
            and(
              eq(ticketRevision.id, input.expectedRevisionId),
              eq(ticketRevision.ticketId, ticketID),
              eq(ticketRevision.kind, "technical_design"),
            ),
          ),
        latestTicketRevisionIn(db, ticketID, "requirement"),
      ]);
      const requirementRevisionId = latestRequirement?.id ?? previous?.requirementRevisionId;
      if (!previous || !requirementRevisionId)
        throw new CommandError("conflict", "The technical design is unavailable.");
      await db.transaction((tx) =>
        saveTechnicalDesignIn(tx, {
          id: input.commandId,
          ticketID,
          userID,
          content: input.content,
          citations: z.array(sourceCitationInput).parse(previous.citations),
          base: {
            requirementRevisionId,
            sourceCommit: previous.sourceCommit,
            previousDesignId: input.expectedRevisionId,
          },
        }),
      );
      return { id: input.commandId };
    },

    async save(userID: string, ticketID: string, input: TicketDocumentInput) {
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
      let saved: { id: string; ticketVersion: number; requirementRevisionId: string | null };
      let admittedTurn: Awaited<ReturnType<ContinuePlanningFn>> | undefined;
      try {
        saved = await db.transaction(async (tx) => {
          const [ticket] = await tx
            .select({
              projectID: ticketTable.projectId,
              version: ticketTable.version,
              state: ticketTable.state,
              approvedRevisionID: ticketTable.approvedRequirementRevisionId,
            })
            .from(ticketTable)
            .where(
              and(
                eq(ticketTable.id, ticketID),
                isNull(ticketTable.trashedAt),
                isNull(ticketTable.convertedToEpicId),
              ),
            );
          if (!ticket) throw new CommandError("not-found", "Ticket not found");
          await projectAuthorityIn(tx, userID, ticket.projectID);
          if (ticket.version !== input.expectedVersion)
            throw new CommandError(
              "conflict",
              "The document changed elsewhere. Your draft is retained.",
            );
          if (ticket.state === "cancelled")
            throw new CommandError("conflict", "Restore the Ticket before editing");
          const planning = input.proposalEntryId
            ? await verifyProposalEntryIn(
                tx,
                ticketID,
                userID,
                ticket,
                input.proposalEntryId,
                complete.success,
                Boolean(options.continuePlanning),
              )
            : {};
          const revisionID = await writeDocumentSaveIn(
            tx,
            ticketID,
            userID,
            ticket,
            input,
            canonical,
            complete.success,
          );
          if (planning.fullPlanningSource && revisionID && options.continuePlanning)
            admittedTurn = await options.continuePlanning(tx, {
              commandID: input.commandId,
              projectID: ticket.projectID,
              ticketID,
              userID,
              sourceCommit: planning.fullPlanningSource,
            });
          return {
            id: input.commandId,
            ticketVersion: ticket.version + 1,
            requirementRevisionId: revisionID ?? input.requirementRevisionId,
          };
        });
      } catch (cause) {
        if (isUniqueViolation(cause))
          throw new CommandError("conflict", "This save command belongs to another document");
        throw cause;
      }
      if (admittedTurn && !admittedTurn.replayed) options.planning?.dispatchTurn(admittedTurn.turn);
      return saved;
    },

    followUp: (userID: string, ticketID: string, input: TicketFollowUpInput) =>
      db.transaction(async (tx) => {
        const [ticket] = await tx
          .select({
            projectID: ticketTable.projectId,
            title: ticketTable.title,
            description: ticketTable.description,
            currentContent: ticketTable.currentContent,
            epicID: ticketTable.epicId,
            deliveryState: ticketTable.deliveryState,
            approvedRequirementRevisionId: ticketTable.approvedRequirementRevisionId,
          })
          .from(ticketTable)
          .where(and(eq(ticketTable.id, ticketID), isNull(ticketTable.trashedAt)));
        if (!ticket) throw new CommandError("not-found", "Ticket not found");
        await projectAuthorityIn(tx, userID, ticket.projectID);
        const replay = await checkFollowUpReplayIn(tx, ticketID, userID, input);
        if (replay) return replay;
        if (input.commandId === ticketID)
          throw new CommandError("conflict", "This follow-up command belongs to different work");
        if (
          ticket.deliveryState !== "delivered" ||
          ticket.approvedRequirementRevisionId !== input.requirementRevisionId
        )
          throw new CommandError("conflict", "Follow-up work requires a delivered Ticket");
        const canonical = await resolveFollowUpCanonicalIn(
          tx,
          ticketID,
          input.requirementRevisionId,
          ticket.currentContent,
        );
        if (!canonical) throw new CommandError("conflict", "Requirements are unavailable");
        const hasComplete = isCompleteRequirement(canonical);
        await insertInitialTicketIn(tx, {
          id: input.commandId,
          projectId: ticket.projectID,
          epicId: ticket.epicID,
          sourceTicketId: ticketID,
          followUpSource: {
            revisionId: input.requirementRevisionId,
          },
          title: `Follow-up: ${ticket.title}`.slice(0, 200),
          description: ticket.description,
          state: hasComplete ? "ready" : "inbox",
          createdBy: userID,
          ...(hasComplete
            ? { authoring: { id: crypto.randomUUID(), canonicalContent: canonical } }
            : {}),
        });
        if (!hasComplete)
          await tx
            .update(ticketTable)
            .set({ currentContent: canonical })
            .where(eq(ticketTable.id, input.commandId));
        return { ticketId: input.commandId };
      }),

    trash: (userID: string, ticketID: string) => {
      if (!options.trash) throw new CommandError("unavailable", "Ticket trash is unavailable");
      return options.trash.trash(ticketID, userID);
    },
    restore: (userID: string, ticketID: string, expectedVersion: number) => {
      if (!options.trash) throw new CommandError("unavailable", "Ticket trash is unavailable");
      return options.trash.restore(ticketID, userID, expectedVersion);
    },
    async implement(userID: string, ticketID: string, input: z.output<typeof implementationInput>) {
      if (!options.delivery || !options.agent)
        throw new CommandError("unavailable", "Implementation is unavailable");
      if (input.codingReasoning) await requireTicketDevelopment(userID, ticketID);
      const agent = options.agent;
      const summary = await options.delivery.start(ticketID, userID, {
        commandID: input.commandId,
        revisionID: input.revisionId,
        ...(input.technicalDesignRevisionId
          ? { technicalDesignRevisionID: input.technicalDesignRevisionId }
          : {}),
        ...(input.codingReasoning ? { codingReasoning: input.codingReasoning } : {}),
        admitBuild: (tx, changeID) =>
          agent.admitStartIn(tx, changeID, userID, input.commandId, input.codingReasoning),
      });
      return { id: summary?.id ?? input.commandId };
    },
  };
}
