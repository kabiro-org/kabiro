import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { authUser, ticketRevision, ticket as ticketTable } from "#db/schema";
import { appendTicketAuthoringIn, insertInitialTicketIn } from "#db/ticket-authoring";
import type { implementationInput } from "#domain/change";
import { type SourceCitation, sourceCitationInput } from "#domain/conversation";
import {
  canonicalRequirementContent,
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
import { reportFailure } from "../../platform/server/failure-log";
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
  kind: "requirement" | "document" | "technical_design" | "authoring",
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
      .where(
        and(
          eq(ticketRevision.ticketId, ticketID),
          kind === "authoring"
            ? inArray(ticketRevision.kind, ["requirement", "document"])
            : eq(ticketRevision.kind, kind),
        ),
      )
      .orderBy(desc(ticketRevision.ordinal))
      .limit(1)
  )[0];
}

export async function requireDeliveredPrerequisites(
  db: DbExecutor,
  projectID: string,
  ticketID: string,
) {
  const blockers = await db.execute<{ title: string }>(sql`
    SELECT t.title FROM kabiro.ticket_dependency td
    JOIN kabiro.ticket t ON t.id = td.prerequisite_id AND t.project_id = td.project_id
    WHERE td.project_id = ${projectID} AND td.ticket_id = ${ticketID}
      AND NOT (t.state = 'done' AND t.delivery_state = 'delivered')
    ORDER BY t.title ASC, t.id ASC`);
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

type ContinuePlanningFn = (
  tx: DbExecutor,
  input: {
    commandID: string;
    projectID: string;
    ticketID: string;
    userID: string;
    sourceCommit: string;
    contextID?: string;
  },
) => Promise<unknown>;

async function verifyProposalEntryIn(
  tx: DbExecutor,
  ticketID: string,
  userID: string,
  ticket: LockedTicket,
  proposalEntryId: string,
  completeSuccess: boolean,
  hasContinuePlanning: boolean,
): Promise<{ fullPlanningSource?: string; planningContextID?: string }> {
  if (ticket.approvedRevisionID)
    throw new CommandError("conflict", "These requirements already have implementation scope");
  const [entry] = await tx.execute<{ payload: Record<string, unknown> }>(sql`
    SELECT e.payload FROM kabiro.conversation_entry e JOIN kabiro.ticket_conversation tc ON tc.id=e.conversation_id
    WHERE e.id=${proposalEntryId} AND tc.ticket_id=${ticketID} AND e.kind='requirement' AND e.actor='project-agent'
      AND NOT EXISTS (SELECT 1 FROM kabiro.conversation_entry n WHERE n.conversation_id=e.conversation_id AND n.kind='requirement' AND n.ordinal>e.ordinal)`);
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
  const planningContextID = fullPlanning
    ? z.uuid().optional().parse(payload["contextId"])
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
    ...(planningContextID ? { planningContextID } : {}),
  };
}

async function writeDocumentSaveIn(
  db: DbExecutor,
  ticketID: string,
  userID: string,
  ticket: LockedTicket,
  input: TicketDocumentInput,
  canonical: string,
  completeSuccess: boolean,
) {
  const [latest, current] = await Promise.all([
    latestTicketRevisionIn(db, ticketID, "requirement"),
    latestTicketRevisionIn(db, ticketID, "authoring"),
  ]);
  const expectedRevisionID = ticket.approvedRevisionID ?? latest?.id ?? null;
  if (
    (current?.id ?? null) !== input.expectedDocumentId ||
    expectedRevisionID !== input.requirementRevisionId
  )
    throw new CommandError("conflict", "The document changed elsewhere. Your draft is retained.");
  const changed =
    !latest || requirementFormattingKey(latest.canonical) !== requirementFormattingKey(canonical);
  const isNewReq = !ticket.approvedRevisionID && completeSuccess && changed;
  const revisionID =
    ticket.approvedRevisionID ??
    (completeSuccess ? (isNewReq ? input.commandId : (latest?.id ?? null)) : null);
  await appendTicketAuthoringIn(db, {
    ticketId: ticketID,
    createdBy: userID,
    title: input.title,
    description: input.description,
    canonicalContent: canonical,
    revision: {
      id: input.commandId,
      kind: isNewReq ? "requirement" : "document",
      ordinal: Math.max(current?.ordinal ?? 0, latest?.ordinal ?? 0) + 1,
      requirementRevisionId: isNewReq ? null : revisionID,
      authorKind: input.proposalEntryId ? "ai" : "human",
      ...(input.proposalEntryId ? { proposalEntryId: input.proposalEntryId } : {}),
    },
  });
  const [updated] = await db
    .update(ticketTable)
    .set({
      title: input.title,
      description: input.description,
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
    existing.followUpSource.documentId !== input.expectedDocumentId ||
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
  planning?: Pick<ReturnType<typeof createProjectAgentController>, "recover">;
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
          state: ticketTable.state,
          version: ticketTable.version,
          trashedAt: ticketTable.trashedAt,
          approvedRequirementRevisionId: ticketTable.approvedRequirementRevisionId,
        })
        .from(ticketTable)
        .where(eq(ticketTable.id, ticketID));
      if (!savedTicket) throw new CommandError("not-found", "Ticket not found");

      const developer = (await projectAccessIn(db, userID, savedTicket.projectId)).develop;
      const reqRevIdExpr = sql<
        string | null
      >`CASE WHEN ${ticketRevision.kind} = 'requirement' THEN ${ticketRevision.id} ELSE ${ticketRevision.requirementRevisionId} END`;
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
            kind: ticketRevision.kind,
            ordinal: ticketRevision.ordinal,
            title: sql<string>`coalesce(${ticketRevision.meta}->>'title', '')`,
            description: sql<string>`coalesce(${ticketRevision.meta}->>'description', '')`,
            canonicalContent: ticketRevision.canonicalContent,
            contentDigest: ticketRevision.contentDigest,
            requirementRevisionId: reqRevIdExpr,
            createdAt: ticketRevision.createdAt,
            author: authUser.name,
            authorKind: ticketRevision.authorKind,
            proposalEntryId: ticketRevision.proposalEntryId,
            approvedAt: ticketTable.requirementApprovedAt,
          })
          .from(ticketRevision)
          .leftJoin(authUser, eq(authUser.id, ticketRevision.createdBy))
          .leftJoin(
            ticketTable,
            sql`${ticketTable.approvedRequirementRevisionId} = ${reqRevIdExpr}
            AND EXISTS (SELECT 1 FROM kabiro.ticket_revision rr WHERE rr.id = ${reqRevIdExpr}
              AND rr.kind = 'requirement' AND rr.canonical_content = ${ticketRevision.canonicalContent})`,
          )
          .where(
            and(
              eq(ticketRevision.ticketId, ticketID),
              inArray(ticketRevision.kind, ["requirement", "document"]),
              sql`(${ticketRevision.id} IN (SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${ticketID} AND kind IN ('requirement','document') ORDER BY ordinal DESC LIMIT 20)
              OR ${ticketRevision.id} = (SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${ticketID} AND kind='requirement' ORDER BY ordinal DESC LIMIT 1)
              OR (${savedTicket.approvedRequirementRevisionId}::uuid IS NOT NULL AND ${ticketRevision.id} = ${savedTicket.approvedRequirementRevisionId}::uuid))`,
            ),
          )
          .orderBy(desc(ticketRevision.ordinal))
          .then(async (rows) => ({
            documentRevisions: rows,
            technicalPlanningPending: await technicalPlanningOutstandingIn(
              db,
              ticketID,
              rows.find((r) => r.kind === "requirement")?.id ?? null,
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
        db.execute<{ id: string; payload: Record<string, unknown> }>(sql`
          SELECT e.id, e.payload FROM kabiro.conversation_entry e JOIN kabiro.ticket_conversation tc ON tc.id=e.conversation_id
          WHERE tc.ticket_id=${ticketID} AND e.kind='requirement'
            AND NOT EXISTS (SELECT 1 FROM kabiro.ticket_revision tr WHERE tr.kind IN ('requirement','document') AND tr.proposal_entry_id=e.id)
            AND NOT EXISTS (SELECT 1 FROM kabiro.conversation_entry n WHERE n.conversation_id=e.conversation_id AND n.kind='requirement' AND n.ordinal>e.ordinal)
          ORDER BY e.ordinal DESC LIMIT 1`),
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
                approved: sql<boolean>`EXISTS (SELECT 1 FROM kabiro.ticket t WHERE t.id=${ticketID} AND t.approved_technical_design_revision_id=${ticketRevision.id})`,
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
                    approved: Boolean(d.approved),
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
      const { sourceTicketId: _src, ...ticketFields } = savedTicket;
      return {
        ticket: {
          ...ticketFields,
          epicId: savedTicket.epicId ?? null,
          convertedToEpicId: savedTicket.convertedToEpicId ?? null,
          version: Number(savedTicket.version),
          trashedAt: isoOpt(savedTicket.trashedAt),
        },
        documentRevisions: documentRevisions.map((r) => ({
          ...r,
          ordinal: Number(r.ordinal),
          createdAt: isoOpt(r.createdAt),
          approvedAt: isoOpt(r.approvedAt),
          author: r.author ?? undefined,
          kind: r.kind === "requirement" ? ("requirement" as const) : ("document" as const),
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
      const [[previous], latestRequirement, document] = await Promise.all([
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
        latestTicketRevisionIn(db, ticketID, "authoring"),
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
            documentId: document?.id ?? null,
          },
        }),
      );
      return { id: input.commandId };
    },

    async save(userID: string, ticketID: string, input: TicketDocumentInput) {
      const complete = requirementContentInput.safeParse(input.requirement);
      const canonical = complete.success
        ? canonicalRequirementContent(complete.data)
        : JSON.stringify(input.requirement);
      let saved: { id: string; ticketVersion: number; requirementRevisionId: string | null };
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
          if (planning.fullPlanningSource && revisionID)
            await options.continuePlanning?.(tx, {
              commandID: input.commandId,
              projectID: ticket.projectID,
              ticketID,
              userID,
              sourceCommit: planning.fullPlanningSource,
              ...(planning.planningContextID ? { contextID: planning.planningContextID } : {}),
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
      if (input.proposalEntryId)
        void options.planning?.recover().catch(reportFailure("Planning recovery"));
      return saved;
    },

    followUp: (userID: string, ticketID: string, input: TicketFollowUpInput) =>
      db.transaction(async (tx) => {
        const [ticket] = await tx
          .select({
            projectID: ticketTable.projectId,
            title: ticketTable.title,
            description: ticketTable.description,
            epicID: ticketTable.epicId,
          })
          .from(ticketTable)
          .where(and(eq(ticketTable.id, ticketID), isNull(ticketTable.trashedAt)));
        if (!ticket) throw new CommandError("not-found", "Ticket not found");
        await projectAuthorityIn(tx, userID, ticket.projectID);
        const replay = await checkFollowUpReplayIn(tx, ticketID, userID, input);
        if (replay) return replay;
        if (input.commandId === ticketID)
          throw new CommandError("conflict", "This follow-up command belongs to different work");
        const [[delivered], document, [revision]] = await Promise.all([
          tx
            .select({ id: ticketTable.id })
            .from(ticketTable)
            .where(
              and(
                eq(ticketTable.id, ticketID),
                eq(ticketTable.deliveryState, "delivered"),
                eq(ticketTable.approvedRequirementRevisionId, input.requirementRevisionId),
              ),
            ),
          latestTicketRevisionIn(tx, ticketID, "authoring"),
          tx
            .select({ canonical: ticketRevision.canonicalContent })
            .from(ticketRevision)
            .where(
              and(
                eq(ticketRevision.id, input.requirementRevisionId),
                eq(ticketRevision.ticketId, ticketID),
                eq(ticketRevision.kind, "requirement"),
              ),
            ),
        ]);
        if (!delivered)
          throw new CommandError("conflict", "Follow-up work requires a delivered Ticket");
        if ((document?.id ?? null) !== input.expectedDocumentId)
          throw new CommandError(
            "conflict",
            "The document changed. Review it before creating follow-up work.",
          );
        const canonical = document?.canonical ?? revision?.canonical;
        if (!canonical) throw new CommandError("conflict", "Requirements are unavailable");
        await insertInitialTicketIn(tx, {
          id: input.commandId,
          projectId: ticket.projectID,
          epicId: ticket.epicID,
          sourceTicketId: ticketID,
          followUpSource: {
            documentId: document?.id ?? null,
            revisionId: input.requirementRevisionId,
          },
          title: `Follow-up: ${ticket.title}`.slice(0, 200),
          description: ticket.description,
          state: "ready",
          createdBy: userID,
          authoring: { id: crypto.randomUUID(), canonicalContent: canonical },
        });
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
