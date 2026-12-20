import { and, desc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbExecutor } from "#db/client";
import { ticket, ticketConversation, ticketRevision, verification } from "#db/schema";
import { buildBrowserInstructions } from "#domain/agent-execution";
import type { ModelConnectionReference } from "#domain/models";
import {
  candidateReviewInstructions,
  candidateReviewResultInput,
  correctionReviewInstructions,
} from "#domain/review";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { activeRuns } from "../active-runs";
import { type AdmissionDatabase, formatTechnicalDesign } from "./change-admission";
import type { PreparedRun } from "./controller-types";

type ReviewModelResolver = (
  tx: DbExecutor,
  context: { projectID: string; userID: string },
) => Promise<{ modelId: string; modelConnection?: ModelConnectionReference }>;

function buildReviewPrompt(params: {
  runID: string;
  commitSHA: string;
  baseSHA: string;
  verificationID: string;
  specification: string;
  technicalDesign: string | null;
  prev?: { reviewId: string | null; commitSha: string; reviewResult: unknown } | undefined;
}) {
  const parsedPrev = params.prev?.reviewResult
    ? candidateReviewResultInput.safeParse(params.prev.reviewResult)
    : null;
  return [
    candidateReviewInstructions({
      commitSHA: params.commitSHA,
      baseSHA: params.baseSHA,
      verificationID: params.verificationID,
      specification: params.specification,
    }),
    ...(params.prev?.reviewId && parsedPrev?.success
      ? [
          correctionReviewInstructions({
            reviewId: params.prev.reviewId,
            commit: params.prev.commitSha,
            report: parsedPrev.data,
          }),
        ]
      : []),
    ...(params.technicalDesign
      ? [
          `Approved technical design. Check the implementation and evidence against these commitments as well:\n${params.technicalDesign}`,
        ]
      : []),
    buildBrowserInstructions(params.runID),
  ].join("\n\n");
}

export function createReviewAdmission(
  database: AdmissionDatabase,
  resolveModel: ReviewModelResolver,
) {
  return (ticketID: string, reviewID: string, userID: string): Promise<PreparedRun> =>
    database.db.transaction(async (tx) => {
      if (activeRuns.hasActiveChange(ticketID))
        throw new CommandError(
          "conflict",
          "Wait for the implementation and Stop to settle before review",
        );

      const techDesign = alias(ticketRevision, "tech_design");
      const [row] = await tx
        .select({
          projectID: ticket.projectId,
          title: ticket.title,
          baseSHA: ticket.baseSha,
          deliveryState: ticket.deliveryState,
          specification: ticketRevision.canonicalContent,
          tdContent: techDesign.canonicalContent,
          tdMeta: techDesign.meta,
          conversationID: ticketConversation.id,
          commitSHA: verification.commitSha,
          verificationID: verification.id,
        })
        .from(ticket)
        .innerJoin(
          ticketRevision,
          and(
            eq(ticketRevision.id, ticket.approvedRequirementRevisionId),
            eq(ticketRevision.kind, "requirement"),
          ),
        )
        .innerJoin(
          verification,
          and(eq(verification.ticketId, ticket.id), eq(verification.reviewId, reviewID)),
        )
        .leftJoin(
          techDesign,
          and(
            eq(techDesign.id, ticket.approvedTechnicalDesignRevisionId),
            eq(techDesign.kind, "technical_design"),
          ),
        )
        .leftJoin(ticketConversation, eq(ticketConversation.ticketId, ticket.id))
        .where(
          and(
            eq(ticket.id, ticketID),
            isNull(ticket.trashedAt),
            eq(verification.state, "succeeded"),
            isNull(verification.runnerId),
            eq(verification.commitSha, ticket.headSha),
            or(isNull(ticketConversation.id), eq(ticketConversation.mode, "build")),
          ),
        )
        .limit(1);

      if (!row?.baseSHA)
        throw new CommandError(
          "conflict",
          "Review needs the current verified candidate and confirmed Verification cleanup",
        );
      await projectAuthorityIn(tx, userID, row.projectID);
      if (row.deliveryState === "building" || row.deliveryState === "reviewing")
        throw new CommandError(
          "conflict",
          "Wait for the implementation and Stop to settle before review",
        );

      const [prev] = await tx
        .select({
          reviewId: verification.reviewId,
          commitSha: verification.commitSha,
          reviewResult: verification.reviewResult,
        })
        .from(verification)
        .where(
          and(
            eq(verification.ticketId, ticketID),
            ne(verification.id, row.verificationID),
            inArray(verification.reviewState, ["passed", "changes-requested"]),
          ),
        )
        .orderBy(desc(verification.createdAt))
        .limit(1);

      const { modelId, modelConnection } = await resolveModel(tx, {
        projectID: row.projectID,
        userID,
      });
      const runID = crypto.randomUUID();
      const sessionID = `ses_kabiro_review_${reviewID.replaceAll("-", "")}`;
      const promptID = `msg_kabiro_${runID.replaceAll("-", "")}`;
      const promptText = buildReviewPrompt({
        runID,
        commitSHA: row.commitSHA,
        baseSHA: row.baseSHA,
        verificationID: row.verificationID,
        specification: row.specification,
        technicalDesign: formatTechnicalDesign(
          row.tdContent ? { content: row.tdContent, meta: row.tdMeta } : undefined,
        ),
        prev,
      });

      return {
        run: {
          id: runID,
          commandId: reviewID,
          kind: "review",
          projectId: row.projectID,
          ticketId: ticketID,
          conversationId: row.conversationID ?? null,
          changeId: ticketID,
          userId: userID,
          modelId,
          ...(modelConnection ? { modelConnection } : {}),
          skillRevisionIds: [],
          sessionId: sessionID,
          promptId: promptID,
          reviewId: reviewID,
          verificationId: row.verificationID,
          commitSha: row.commitSHA,
          baseSha: row.baseSHA,
          admittedMcp: {},
          abort: new AbortController(),
          startedAt: Date.now(),
        },
        intent: {
          turnID: runID,
          changeID: ticketID,
          sessionID,
          promptID,
          bootstrap: true,
          title: `Review: ${row.title}`.slice(0, 200),
          criteria: 0,
          text: promptText,
          userText: null,
          skillManifest: { digest: "", files: [] },
          skills: [],
          isReview: true,
        },
      };
    });
}
