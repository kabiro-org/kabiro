import { and, asc, desc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import {
  candidateReview,
  change,
  changeCommitOperation,
  deliveryApproval,
  developmentWorkspace,
  operation,
  reviewFeedback,
  runtimeAttempt,
  verification,
} from "#db/schema";
import {
  DEFAULT_NATIVE_WORKSPACE_FOLDER,
  workspaceLocalIDEURL,
  workspaceSSHCommand,
  workspaceSSHConfigBlock,
  workspaceSSHHostAlias,
  workspaceSSHUsername,
} from "#domain/workspace/ssh";
import { projectAuthorityIn } from "../access/authority";
import { workspaceAuthorityIn } from "../access/workspace";
import { CommandError } from "../command-error";
import { resolvePublicSSHConfig } from "../workspace/api";
import { iso } from "./external-factory-tickets";
import { type ExternalToolContext, workspaceInput } from "./external-schemas";

async function loadChangeDeliveryRecords(
  db: ReturnType<typeof drizzleTransaction>,
  changeID: string,
) {
  const [[latestCommit], [prOp], [latestVerification], [latestReview], threads, [approval]] =
    await Promise.all([
      db
        .select({
          id: changeCommitOperation.id,
          sequence: changeCommitOperation.sequence,
          source: changeCommitOperation.source,
          state: changeCommitOperation.state,
          commitSha: changeCommitOperation.commitSha,
          observedRemoteSha: changeCommitOperation.observedRemoteSha,
          commitMessage: changeCommitOperation.commitMessage,
          lastError: changeCommitOperation.lastError,
          completedAt: changeCommitOperation.completedAt,
        })
        .from(changeCommitOperation)
        .where(eq(changeCommitOperation.changeId, changeID))
        .orderBy(desc(changeCommitOperation.sequence))
        .limit(1),
      db
        .select({ state: operation.state, result: operation.result })
        .from(operation)
        .where(
          and(
            eq(operation.kind, "delivery.pull_request"),
            eq(operation.scopeType, "change"),
            eq(operation.scopeId, changeID),
          ),
        )
        .orderBy(desc(operation.updatedAt))
        .limit(1),
      db
        .select({
          id: verification.id,
          commitSha: verification.commitSha,
          pullRequestNumber: verification.pullRequestNumber,
          state: verification.state,
          summary: verification.summary,
          diagnosis: verification.diagnosis,
          actionRunUrl: verification.actionRunUrl,
          createdAt: verification.createdAt,
          completedAt: verification.completedAt,
        })
        .from(verification)
        .where(eq(verification.changeId, changeID))
        .orderBy(desc(verification.createdAt), desc(verification.id))
        .limit(1),
      db
        .select({
          id: candidateReview.id,
          verificationID: candidateReview.verificationId,
          ordinal: candidateReview.ordinal,
          commitSha: candidateReview.commitSha,
          state: candidateReview.state,
          uiRequired: candidateReview.uiRequired,
          result: candidateReview.result,
          evidence: candidateReview.evidence,
          createdAt: candidateReview.createdAt,
          completedAt: candidateReview.completedAt,
        })
        .from(candidateReview)
        .where(eq(candidateReview.changeId, changeID))
        .orderBy(desc(candidateReview.createdAt), desc(candidateReview.ordinal))
        .limit(1),
      db
        .select({
          id: reviewFeedback.id,
          kind: reviewFeedback.kind,
          state: reviewFeedback.state,
          commitSha: reviewFeedback.commitSha,
          annotation: reviewFeedback.annotation,
          createdAt: reviewFeedback.createdAt,
        })
        .from(reviewFeedback)
        .where(
          and(
            eq(reviewFeedback.changeId, changeID),
            eq(reviewFeedback.kind, "thread"),
            ne(reviewFeedback.state, "resolved"),
          ),
        )
        .orderBy(asc(reviewFeedback.createdAt), asc(reviewFeedback.id))
        .limit(50),
      db
        .select({
          id: deliveryApproval.id,
          commitSha: deliveryApproval.commitSha,
          verificationID: deliveryApproval.verificationId,
          candidateReviewID: deliveryApproval.candidateReviewId,
          approvedAt: deliveryApproval.approvedAt,
        })
        .from(deliveryApproval)
        .where(eq(deliveryApproval.changeId, changeID))
        .orderBy(desc(deliveryApproval.approvedAt))
        .limit(1),
    ]);
  return { latestCommit, prOp, latestVerification, latestReview, threads, approval };
}

async function readChangeDelivery(ctx: ExternalToolContext, changeID: string) {
  const { database } = ctx.services;
  const db = drizzleTransaction(database.client);
  const [row] = await db
    .select({
      id: change.id,
      projectId: change.projectId,
      ticketId: change.ticketId,
      branchName: change.branchName,
      baseSha: change.baseSha,
      state: change.state,
      failure: change.failure,
      runtimeAttemptId: change.runtimeAttemptId,
      workspaceID: developmentWorkspace.id,
    })
    .from(change)
    .leftJoin(developmentWorkspace, eq(developmentWorkspace.changeId, change.id))
    .where(eq(change.id, changeID));
  if (!row) throw new CommandError("not-found", "Change not found");
  await database.client.begin((sql) => projectAuthorityIn(sql, ctx.actor.userID, row.projectId));

  const { latestCommit, prOp, latestVerification, latestReview, threads, approval } =
    await loadChangeDeliveryRecords(db, changeID);
  const prResult =
    prOp?.result && typeof prOp.result === "object"
      ? (prOp.result as Record<string, unknown>)
      : undefined;

  return {
    change: {
      changeID: row.id,
      ticketID: row.ticketId,
      projectID: row.projectId,
      branchName: row.branchName,
      baseSha: row.baseSha,
      state: row.state,
      failure: row.failure,
      runtimeAttemptID: row.runtimeAttemptId,
      workspaceID: row.workspaceID,
    },
    latestCommit: latestCommit
      ? { ...latestCommit, completedAt: iso(latestCommit.completedAt) }
      : null,
    pullRequest: prOp
      ? {
          state: prOp.state,
          number: typeof prResult?.["number"] === "number" ? prResult["number"] : null,
          url: typeof prResult?.["url"] === "string" ? prResult["url"] : null,
        }
      : null,
    verification: latestVerification
      ? {
          verificationID: latestVerification.id,
          commitSha: latestVerification.commitSha,
          pullRequestNumber: latestVerification.pullRequestNumber,
          state: latestVerification.state,
          summary: latestVerification.summary,
          diagnosis: latestVerification.diagnosis,
          actionRunUrl: latestVerification.actionRunUrl,
          createdAt: iso(latestVerification.createdAt),
          completedAt: iso(latestVerification.completedAt),
        }
      : null,
    review: latestReview
      ? {
          reviewID: latestReview.id,
          verificationID: latestReview.verificationID,
          ordinal: latestReview.ordinal,
          commitSha: latestReview.commitSha,
          state: latestReview.state,
          uiRequired: latestReview.uiRequired,
          result: latestReview.result,
          evidence: latestReview.evidence,
          createdAt: iso(latestReview.createdAt),
          completedAt: iso(latestReview.completedAt),
        }
      : null,
    openReviewThreads: threads.map((thread) => ({
      ...thread,
      createdAt: iso(thread.createdAt),
    })),
    deliveryApproval: approval
      ? {
          approvalID: approval.id,
          commitSha: approval.commitSha,
          verificationID: approval.verificationID,
          candidateReviewID: approval.candidateReviewID,
          approvedAt: iso(approval.approvedAt),
        }
      : null,
  };
}

async function readWorkspaceSsh(ctx: ExternalToolContext, workspaceID: string) {
  const { database, kabiroOrigin } = ctx.services;
  const access = await database.client.begin((sql) =>
    workspaceAuthorityIn(sql, workspaceID, ctx.actor.userID),
  );
  const db = drizzleTransaction(database.client);
  const [attempt] = await db
    .select({ bindingIntent: runtimeAttempt.bindingIntent })
    .from(runtimeAttempt)
    .where(eq(runtimeAttempt.workspaceId, workspaceID))
    .orderBy(desc(runtimeAttempt.generation))
    .limit(1);
  const intent =
    attempt?.bindingIntent && typeof attempt.bindingIntent === "object"
      ? (attempt.bindingIntent as Record<string, unknown>)
      : undefined;
  const remoteFolder =
    typeof intent?.["workspaceFolder"] === "string" && intent["workspaceFolder"].startsWith("/")
      ? intent["workspaceFolder"]
      : DEFAULT_NATIVE_WORKSPACE_FOLDER;
  const ssh = resolvePublicSSHConfig(kabiroOrigin);
  const sshHostAlias = workspaceSSHHostAlias(workspaceID);
  const sshUser = workspaceSSHUsername(workspaceID);
  return {
    workspaceID,
    kind: access.kind,
    canConnect: access.permission === "collaborate",
    sshEnabled: ssh.enabled,
    sshHost: ssh.host,
    sshPort: ssh.port,
    sshUser,
    workspaceFolder: remoteFolder,
    sshHostAlias,
    sshCommand: workspaceSSHCommand({ host: ssh.host, port: ssh.port, workspaceID }),
    sshConfigSnippet: workspaceSSHConfigBlock({ host: ssh.host, port: ssh.port, workspaceID }),
    ideUrls: {
      vscode: workspaceLocalIDEURL("vscode", {
        host: ssh.host,
        port: ssh.port,
        workspaceID,
        remoteFolder,
      }),
      cursor: workspaceLocalIDEURL("cursor", {
        host: ssh.host,
        port: ssh.port,
        workspaceID,
        remoteFolder,
      }),
      zed: workspaceLocalIDEURL("zed", {
        host: ssh.host,
        port: ssh.port,
        workspaceID,
        remoteFolder,
      }),
    },
  };
}

export function registerFactoryDeliveryTools(ctx: ExternalToolContext) {
  const { database } = ctx.services;
  const userID = ctx.actor.userID;

  ctx.tool(
    "getChangeDelivery",
    "Inspect exact-commit Verification results, independent Review findings, App QA evidence, pull request status, open feedback threads, and Delivery approval for a Change. Reads saved decisions; starts neither compute nor inference.",
    z.strictObject({ changeID: z.uuid() }),
    false,
    ({ changeID }) => readChangeDelivery(ctx, changeID),
  );

  ctx.tool(
    "releaseTicketEditing",
    "Explicitly release your active Ticket writer epoch back to Kabiro so its coding agent or another developer can continue. Never starts inference or grants approval.",
    workspaceInput.extend({
      requestID: z.uuid(),
      epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    }),
    true,
    async (input) => {
      const access = await database.client.begin((sql) =>
        workspaceAuthorityIn(sql, input.workspaceID, userID, true),
      );
      if (!access.changeID) {
        throw new CommandError(
          "invalid",
          "Personal Workspaces do not have a Ticket writer handoff",
        );
      }
      if (!ctx.services.writers.release) {
        throw new CommandError("unavailable", "Ticket editing release is unavailable");
      }
      return ctx.services.writers.release(access.changeID, userID, input.requestID, input.epoch);
    },
  );

  ctx.tool(
    "getWorkspaceSsh",
    "Get native OpenSSH and local IDE connection details for an authorized Workspace without waking compute or copying source files locally.",
    workspaceInput,
    false,
    ({ workspaceID }) => readWorkspaceSsh(ctx, workspaceID),
  );
}
