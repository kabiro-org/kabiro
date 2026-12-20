import { and, eq, exists, gt, inArray, isNotNull, isNull, or, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import {
  change,
  runtimeAttempt,
  ticket,
  ticketConversation,
  ticketRevision,
  verification,
} from "#db/schema";
import {
  type AgentTurnAuthority,
  agentTurnAuthorityInput,
  buildBrowserInstructions,
} from "#domain/agent-execution";
import type { ModelConnectionReference } from "#domain/models";
import {
  candidateReviewInstructions,
  candidateReviewResultInput,
  correctionReviewInstructions,
} from "#domain/review";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { createAgentTurnStore } from "../turn-authority/api";
import {
  type AdmissionDatabase,
  admitBuildTurn,
  formatTechnicalDesign,
  readFirstTurnAuthorityIn,
} from "./change-admission";

type WorkspaceReviewResolver = (
  tx: DbExecutor,
  context: { projectID: string; userID: string },
) => Promise<{ modelId: string; modelConnection?: ModelConnectionReference }>;

async function resolveReviewAuthorityIn(
  db: DbExecutor,
  changeID: string,
  userID: string,
  row: { projectID: string; revisionID: string; commitSHA: string },
  workspaceReview: WorkspaceReviewResolver | undefined,
): Promise<Extract<AgentTurnAuthority, { mode: "build" }>> {
  const [firstAuthority, [submittedWorkspace]] = await Promise.all([
    readFirstTurnAuthorityIn(db, changeID, true),
    db
      .select({ id: change.id })
      .from(change)
      .where(
        and(
          eq(change.id, changeID),
          eq(change.headSha, row.commitSHA),
          eq(change.submissionState, "succeeded"),
          eq(change.submissionCommitSha, row.commitSHA),
        ),
      ),
  ]);
  if (!firstAuthority && (!submittedWorkspace || !workspaceReview))
    throw new CommandError("conflict", "Review needs the admitted Coding model");
  const authority: AgentTurnAuthority =
    firstAuthority ??
    agentTurnAuthorityInput.parse({
      mode: "build",
      requirementRevisionId: row.revisionID,
      ...(await workspaceReview?.(db, { projectID: row.projectID, userID })),
    });
  if (authority.mode !== "build") throw new Error("Missing Coding configuration");
  return authority;
}

export function createReviewAdmission(
  database: AdmissionDatabase,
  workspaceReview?: WorkspaceReviewResolver,
) {
  const turns = createAgentTurnStore(database);
  return (changeID: string, reviewID: string, userID: string) =>
    database.db.transaction(async (tx) => {
      const [scope] = await tx
        .select({ projectID: change.projectId, ticketID: change.ticketId })
        .from(change)
        .where(eq(change.id, changeID));
      if (!scope) throw new CommandError("not-found", "Change not found");
      await projectAuthorityIn(tx, userID, scope.projectID);

      return admitBuildTurn(tx, {
        turns,
        changeID,
        commandID: reviewID,
        requireAuthority: () => Promise.resolve(),
        replayExpectation: { projectId: scope.projectID, createdBy: userID },
        prepare: async (db) => {
          const [focus, techDesign] = [
            alias(verification, "focus"),
            alias(ticketRevision, "tech_design"),
          ];
          const [row] = await db
            .select({
              projectID: change.projectId,
              ticketID: change.ticketId,
              sessionState: change.sessionState,
              revisionID: ticketRevision.id,
              specification: ticketRevision.canonicalContent,
              title: ticket.title,
              techDesignContent: techDesign.canonicalContent,
              techDesignMeta: techDesign.meta,
              conversationID: ticketConversation.id,
              conversationVersion: ticketConversation.version,
              baseSHA: verification.reviewBaseSha,
              commitSHA: verification.commitSha,
              verificationID: verification.id,
              focusId: focus.reviewId,
              focusCommit: focus.commitSha,
              focusReport: focus.reviewResult,
            })
            .from(change)
            .innerJoin(
              ticket,
              and(
                eq(ticket.id, change.ticketId),
                eq(ticket.approvedRequirementRevisionId, change.approvedRequirementRevisionId),
              ),
            )
            .innerJoin(
              ticketRevision,
              and(
                eq(ticketRevision.id, ticket.approvedRequirementRevisionId),
                eq(ticketRevision.kind, "requirement"),
              ),
            )
            .innerJoin(
              verification,
              and(eq(verification.changeId, change.id), eq(verification.reviewId, reviewID)),
            )
            .leftJoin(
              techDesign,
              and(
                eq(techDesign.id, ticket.approvedTechnicalDesignRevisionId),
                eq(techDesign.kind, "technical_design"),
              ),
            )
            .leftJoin(
              focus,
              and(
                eq(focus.id, verification.reviewFocusId),
                eq(focus.changeId, change.id),
                inArray(focus.reviewState, ["passed", "changes-requested"]),
              ),
            )
            .leftJoin(ticketConversation, eq(ticketConversation.ticketId, ticket.id))
            .where(
              and(
                eq(change.id, changeID),
                query`COALESCE(${verification.reviewCreatedBy}, ${verification.createdBy}) = ${userID}::uuid`,
                or(
                  eq(change.state, "active"),
                  and(
                    inArray(change.state, ["starting", "failed"]),
                    gt(verification.reviewRetryCount, 0),
                    exists(
                      db
                        .select({ id: runtimeAttempt.id })
                        .from(runtimeAttempt)
                        .where(
                          and(
                            eq(runtimeAttempt.id, change.runtimeAttemptId),
                            inArray(runtimeAttempt.state, ["stopped", "failed"]),
                          ),
                        ),
                    ),
                  ),
                ),
                isNull(change.cancelRequestedAt),
                isNull(ticket.trashedAt),
                eq(verification.state, "succeeded"),
                isNull(verification.runnerId),
                or(isNull(verification.reviewFocusId), isNotNull(focus.id)),
                eq(
                  verification.reviewBaseSha,
                  query`COALESCE(${change.integrationBaseSha}, ${change.baseSha})`,
                ),
                eq(verification.commitSha, change.headSha),
                or(isNull(ticketConversation.id), eq(ticketConversation.mode, "build")),
              ),
            );
          if (!row?.baseSHA)
            throw new CommandError(
              "conflict",
              "Review needs the current verified candidate and confirmed Verification cleanup",
            );
          const resolvedRow = { ...row, baseSHA: row.baseSHA };
          if (row.sessionState && !["committed", "failed", "stopped"].includes(row.sessionState))
            throw new CommandError(
              "conflict",
              "Wait for the implementation and Stop to settle before review",
            );
          const authority = await resolveReviewAuthorityIn(
            db,
            changeID,
            userID,
            row,
            workspaceReview,
          );
          const technicalDesign = formatTechnicalDesign(
            row.techDesignContent
              ? { content: row.techDesignContent, meta: row.techDesignMeta }
              : undefined,
          );
          return {
            command: {
              kind: "change-review",
              commandId: reviewID,
              reviewId: reviewID,
              changeId: changeID,
              ticketId: row.ticketID,
              projectId: row.projectID,
              conversationId: row.conversationID,
              createdBy: userID,
            },
            authority: {
              ...authority,
              conversationVersion: row.conversationVersion,
              requirementRevisionId: row.revisionID,
              skillRevisionIds: [],
              requiredSkillRevisionIds: [],
              review: {
                reviewId: reviewID,
                verificationId: row.verificationID,
                commitSha: row.commitSHA,
                baseSha: row.baseSHA,
              },
            },
            buildIntent: async (_innerTx, record) => ({
              sessionID: `ses_kabiro_review_${reviewID.replaceAll("-", "")}`,
              promptText: [
                candidateReviewInstructions(resolvedRow),
                ...(row.focusId && row.focusCommit
                  ? [
                      correctionReviewInstructions({
                        reviewId: row.focusId,
                        commit: row.focusCommit,
                        report: candidateReviewResultInput.parse(row.focusReport),
                      }),
                    ]
                  : []),
                ...(technicalDesign
                  ? [
                      `Approved technical design. Check the implementation and evidence against these commitments as well:\n${technicalDesign}`,
                    ]
                  : []),
                buildBrowserInstructions(record.id),
              ].join("\n\n"),
              bootstrap: true,
              title: `Review: ${row.title}`.slice(0, 200),
            }),
            afterIntent: async (innerTx, turnID) => {
              await innerTx
                .update(verification)
                .set({ reviewTurnId: turnID })
                .where(
                  and(
                    eq(verification.reviewId, reviewID),
                    isNull(verification.reviewTurnId),
                    eq(verification.reviewState, "pending"),
                  ),
                );
              await notifyChangeById(innerTx, changeID);
            },
          };
        },
      });
    });
}
