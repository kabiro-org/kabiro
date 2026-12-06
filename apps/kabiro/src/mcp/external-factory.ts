import { and, asc, desc, eq, ilike, isNull, ne, or, sql as query } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import {
  candidateReview,
  change,
  changeCommitOperation,
  deliveryApproval,
  developmentWorkspace,
  knowledgePage,
  operation,
  requirementApproval,
  requirementRevision,
  reviewFeedback,
  runtimeAttempt,
  technicalDesignRevision,
  ticket,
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
import { type ExternalToolContext, workspaceInput } from "./external-schemas";

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function buildSnippet(body: string, rawQuery: string): string {
  const normalized = body.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const terms = rawQuery
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);
  const lower = normalized.toLowerCase();
  let matchIndex = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (matchIndex === -1 || idx < matchIndex)) matchIndex = idx;
  }
  if (matchIndex === -1) return normalized.slice(0, 220);
  const start = Math.max(0, matchIndex - 60);
  const end = Math.min(normalized.length, start + 220);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  return `${prefix}${normalized.slice(start, end)}${suffix}`;
}

export function registerFactoryTools({ services, actor, tool }: ExternalToolContext) {
  const { database, kabiroOrigin } = services;
  const userID = actor.userID;

  tool(
    "listTickets",
    "List Tickets in a Project with their state and any active Change/Workspace identity. Reads saved decisions; starts neither compute nor inference.",
    z.strictObject({
      projectID: z.uuid(),
      state: z.enum(["inbox", "backlog", "ready", "in-progress", "cancelled", "done"]).optional(),
      includeTrashed: z.boolean().default(false),
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().positive().max(100).default(50),
    }),
    false,
    async (input) => {
      await database.client.begin((sql) => projectAuthorityIn(sql, userID, input.projectID));
      const db = drizzleTransaction(database.client);
      const rows = await db
        .select({
          ticketID: ticket.id,
          projectID: ticket.projectId,
          epicID: ticket.epicId,
          title: ticket.title,
          state: ticket.state,
          version: ticket.version,
          updatedAt: ticket.updatedAt,
          trashedAt: ticket.trashedAt,
          activeChangeID: change.id,
          activeChangeState: change.state,
          workspaceID: developmentWorkspace.id,
        })
        .from(ticket)
        .leftJoin(
          change,
          and(
            eq(change.ticketId, ticket.id),
            isNull(change.cancelledAt),
            ne(change.state, "cancelled"),
          ),
        )
        .leftJoin(developmentWorkspace, eq(developmentWorkspace.changeId, change.id))
        .where(
          and(
            eq(ticket.projectId, input.projectID),
            input.state ? eq(ticket.state, input.state) : undefined,
            input.includeTrashed ? undefined : isNull(ticket.trashedAt),
          ),
        )
        .orderBy(desc(ticket.updatedAt), desc(ticket.id))
        .offset(input.offset)
        .limit(input.limit + 1);
      return {
        tickets: rows.slice(0, input.limit).map((row) => ({
          ...row,
          updatedAt: iso(row.updatedAt),
          trashedAt: iso(row.trashedAt),
        })),
        nextOffset: rows.length > input.limit ? input.offset + input.limit : null,
      };
    },
  );

  tool(
    "getTicket",
    "Read a Ticket's saved details, latest and approved requirement revisions, latest technical design, and active Change/Workspace link. Starts neither compute nor inference.",
    z.strictObject({ ticketID: z.uuid() }),
    false,
    async ({ ticketID }) => {
      const db = drizzleTransaction(database.client);
      const [saved] = await db
        .select({
          id: ticket.id,
          projectId: ticket.projectId,
          epicId: ticket.epicId,
          title: ticket.title,
          description: ticket.description,
          state: ticket.state,
          version: ticket.version,
          createdAt: ticket.createdAt,
          updatedAt: ticket.updatedAt,
          trashedAt: ticket.trashedAt,
        })
        .from(ticket)
        .where(eq(ticket.id, ticketID));
      if (!saved) throw new CommandError("not-found", "Ticket not found");
      await database.client.begin((sql) => projectAuthorityIn(sql, userID, saved.projectId));

      const [latestReq] = await db
        .select({
          id: requirementRevision.id,
          ordinal: requirementRevision.ordinal,
          canonicalContent: requirementRevision.canonicalContent,
          contentDigest: requirementRevision.contentDigest,
          createdAt: requirementRevision.createdAt,
          approvalID: requirementApproval.id,
          approvedAt: requirementApproval.approvedAt,
        })
        .from(requirementRevision)
        .leftJoin(
          requirementApproval,
          eq(requirementApproval.requirementRevisionId, requirementRevision.id),
        )
        .where(eq(requirementRevision.ticketId, ticketID))
        .orderBy(desc(requirementRevision.ordinal))
        .limit(1);

      const [approvedReq] = await db
        .select({
          id: requirementRevision.id,
          ordinal: requirementRevision.ordinal,
          canonicalContent: requirementRevision.canonicalContent,
          contentDigest: requirementRevision.contentDigest,
          approvalID: requirementApproval.id,
          approvedAt: requirementApproval.approvedAt,
          technicalDesignRevisionID: requirementApproval.technicalDesignRevisionId,
        })
        .from(requirementApproval)
        .innerJoin(
          requirementRevision,
          eq(requirementRevision.id, requirementApproval.requirementRevisionId),
        )
        .where(eq(requirementApproval.ticketId, ticketID))
        .limit(1);

      const [latestDesign] = await db
        .select({
          id: technicalDesignRevision.id,
          ordinal: technicalDesignRevision.ordinal,
          requirementRevisionID: technicalDesignRevision.requirementRevisionId,
          sourceCommit: technicalDesignRevision.sourceCommit,
          canonicalContent: technicalDesignRevision.canonicalContent,
          contentDigest: technicalDesignRevision.contentDigest,
          citations: technicalDesignRevision.citations,
          authorKind: technicalDesignRevision.authorKind,
          createdAt: technicalDesignRevision.createdAt,
        })
        .from(technicalDesignRevision)
        .where(eq(technicalDesignRevision.ticketId, ticketID))
        .orderBy(desc(technicalDesignRevision.ordinal))
        .limit(1);

      const [activeChange] = await db
        .select({
          changeID: change.id,
          branchName: change.branchName,
          baseSha: change.baseSha,
          state: change.state,
          failure: change.failure,
          runtimeAttemptID: change.runtimeAttemptId,
          workspaceID: developmentWorkspace.id,
        })
        .from(change)
        .leftJoin(developmentWorkspace, eq(developmentWorkspace.changeId, change.id))
        .where(and(eq(change.ticketId, ticketID), isNull(change.cancelledAt)))
        .orderBy(desc(change.createdAt), desc(change.id))
        .limit(1);

      return {
        ticket: {
          ticketID: saved.id,
          projectID: saved.projectId,
          epicID: saved.epicId,
          title: saved.title,
          description: saved.description,
          state: saved.state,
          version: saved.version,
          createdAt: iso(saved.createdAt),
          updatedAt: iso(saved.updatedAt),
          trashedAt: iso(saved.trashedAt),
        },
        latestRequirement: latestReq
          ? {
              revisionID: latestReq.id,
              ordinal: latestReq.ordinal,
              canonicalContent: latestReq.canonicalContent,
              contentDigest: latestReq.contentDigest,
              approved: Boolean(latestReq.approvalID),
              approvalID: latestReq.approvalID,
              approvedAt: iso(latestReq.approvedAt),
              createdAt: iso(latestReq.createdAt),
            }
          : null,
        approvedRequirement: approvedReq
          ? {
              revisionID: approvedReq.id,
              ordinal: approvedReq.ordinal,
              canonicalContent: approvedReq.canonicalContent,
              contentDigest: approvedReq.contentDigest,
              approvalID: approvedReq.approvalID,
              approvedAt: iso(approvedReq.approvedAt),
              technicalDesignRevisionID: approvedReq.technicalDesignRevisionID,
            }
          : null,
        latestTechnicalDesign: latestDesign
          ? {
              revisionID: latestDesign.id,
              ordinal: latestDesign.ordinal,
              requirementRevisionID: latestDesign.requirementRevisionID,
              sourceCommit: latestDesign.sourceCommit,
              canonicalContent: latestDesign.canonicalContent,
              contentDigest: latestDesign.contentDigest,
              citations: latestDesign.citations,
              authorKind: latestDesign.authorKind,
              createdAt: iso(latestDesign.createdAt),
            }
          : null,
        activeChange: activeChange ?? null,
      };
    },
  );

  tool(
    "listWikiPages",
    "List active Project Wiki pages without starting compute or inference.",
    z.strictObject({
      projectID: z.uuid(),
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().positive().max(100).default(50),
    }),
    false,
    async (input) => {
      await database.client.begin((sql) => projectAuthorityIn(sql, userID, input.projectID));
      const db = drizzleTransaction(database.client);
      const rows = await db
        .select({
          pageID: knowledgePage.id,
          projectID: knowledgePage.projectId,
          slug: knowledgePage.slug,
          title: knowledgePage.title,
          parentID: knowledgePage.parentId,
          sortOrder: knowledgePage.sortOrder,
          version: knowledgePage.version,
          sourceCommitSha: knowledgePage.sourceCommitSha,
          updatedAt: knowledgePage.updatedAt,
        })
        .from(knowledgePage)
        .where(and(eq(knowledgePage.projectId, input.projectID), eq(knowledgePage.state, "active")))
        .orderBy(asc(knowledgePage.sortOrder), asc(knowledgePage.title), asc(knowledgePage.id))
        .offset(input.offset)
        .limit(input.limit + 1);
      return {
        pages: rows.slice(0, input.limit).map((row) => ({
          ...row,
          updatedAt: iso(row.updatedAt),
        })),
        nextOffset: rows.length > input.limit ? input.offset + input.limit : null,
      };
    },
  );

  tool(
    "readWikiPage",
    "Read a bounded slice of an active Project Wiki page's markdown content and source citations. Starts neither compute nor inference.",
    z.strictObject({
      pageID: z.uuid(),
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().positive().max(32768).default(16384),
    }),
    false,
    async (input) => {
      const db = drizzleTransaction(database.client);
      const [page] = await db
        .select({
          id: knowledgePage.id,
          projectId: knowledgePage.projectId,
          slug: knowledgePage.slug,
          title: knowledgePage.title,
          version: knowledgePage.version,
          currentBody: knowledgePage.currentBody,
          sourceCommitSha: knowledgePage.sourceCommitSha,
          citations: knowledgePage.citations,
          updatedAt: knowledgePage.updatedAt,
        })
        .from(knowledgePage)
        .where(and(eq(knowledgePage.id, input.pageID), eq(knowledgePage.state, "active")));
      if (!page) throw new CommandError("not-found", "Wiki page not found");
      await database.client.begin((sql) => projectAuthorityIn(sql, userID, page.projectId));
      const end = Math.min(page.currentBody.length, input.offset + input.limit);
      return {
        pageID: page.id,
        projectID: page.projectId,
        slug: page.slug,
        title: page.title,
        version: page.version,
        sourceCommitSha: page.sourceCommitSha,
        citations: page.citations,
        updatedAt: iso(page.updatedAt),
        content: page.currentBody.slice(input.offset, end),
        offset: input.offset,
        totalChars: page.currentBody.length,
        nextOffset: end < page.currentBody.length ? end : null,
      };
    },
  );

  tool(
    "searchWiki",
    "Search active Project Wiki pages by keyword without starting compute or inference.",
    z.strictObject({
      projectID: z.uuid(),
      query: z.string().trim().min(1).max(200),
      limit: z.number().int().positive().max(50).default(20),
    }),
    false,
    async (input) => {
      await database.client.begin((sql) => projectAuthorityIn(sql, userID, input.projectID));
      const db = drizzleTransaction(database.client);
      const likePattern = `%${input.query.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
      const rows = await db
        .select({
          pageID: knowledgePage.id,
          slug: knowledgePage.slug,
          title: knowledgePage.title,
          body: knowledgePage.currentBody,
          sourceCommitSha: knowledgePage.sourceCommitSha,
          updatedAt: knowledgePage.updatedAt,
        })
        .from(knowledgePage)
        .where(
          and(
            eq(knowledgePage.projectId, input.projectID),
            eq(knowledgePage.state, "active"),
            or(
              query<boolean>`to_tsvector('simple'::regconfig, (${knowledgePage.title} || ' '::text) || ${knowledgePage.currentBody}) @@ plainto_tsquery('simple'::regconfig, ${input.query})`,
              ilike(knowledgePage.title, likePattern),
              ilike(knowledgePage.slug, likePattern),
              ilike(knowledgePage.currentBody, likePattern),
            ),
          ),
        )
        .orderBy(desc(knowledgePage.updatedAt), asc(knowledgePage.id))
        .limit(input.limit);
      return {
        results: rows.map((row) => ({
          pageID: row.pageID,
          slug: row.slug,
          title: row.title,
          snippet: buildSnippet(row.body, input.query),
          sourceCommitSha: row.sourceCommitSha,
          updatedAt: iso(row.updatedAt),
        })),
      };
    },
  );

  tool(
    "getChangeDelivery",
    "Inspect exact-commit Verification results, independent Review findings, App QA evidence, pull request status, open feedback threads, and Delivery approval for a Change. Reads saved decisions; starts neither compute nor inference.",
    z.strictObject({ changeID: z.uuid() }),
    false,
    async ({ changeID }) => {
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
      await database.client.begin((sql) => projectAuthorityIn(sql, userID, row.projectId));

      const [latestCommit] = await db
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
        .limit(1);

      const [prOp] = await db
        .select({
          state: operation.state,
          result: operation.result,
        })
        .from(operation)
        .where(
          and(
            eq(operation.kind, "delivery.pull_request"),
            eq(operation.scopeType, "change"),
            eq(operation.scopeId, changeID),
          ),
        )
        .orderBy(desc(operation.updatedAt))
        .limit(1);
      const prResult =
        prOp?.result && typeof prOp.result === "object"
          ? (prOp.result as Record<string, unknown>)
          : undefined;

      const [latestVerification] = await db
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
        .limit(1);

      const [latestReview] = await db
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
        .limit(1);

      const threads = await db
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
        .limit(50);

      const [approval] = await db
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
        .limit(1);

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
    },
  );

  tool(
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
      if (!services.writers.release) {
        throw new CommandError("unavailable", "Ticket editing release is unavailable");
      }
      return services.writers.release(access.changeID, userID, input.requestID, input.epoch);
    },
  );

  tool(
    "getWorkspaceSsh",
    "Get native OpenSSH and local IDE connection details for an authorized Workspace without waking compute or copying source files locally.",
    workspaceInput,
    false,
    async ({ workspaceID }) => {
      const access = await database.client.begin((sql) =>
        workspaceAuthorityIn(sql, workspaceID, userID),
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
    },
  );
}
