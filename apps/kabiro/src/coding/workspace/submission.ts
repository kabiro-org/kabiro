import { and, eq, isNotNull, isNull, ne, or, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { authUser, project, ticket, workspace } from "#db/schema";
import { ticketWorkspaceSubmitInput } from "#domain/agent-execution";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns, ticketOperationQueue } from "../../agents/active-runs";
import { workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import {
  NO_CHANGES_TO_COMMIT,
  prepareAndPushChangeCommit,
  pushLocalChangeCommits,
  type RuntimeHub,
  readWorkspaceGitStatus,
} from "../runtime/api";

const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
export const workspaceSubmissionInput = z.strictObject({
  requestID: z.uuid(),
  workspaceID: z.uuid(),
  expectedHead: sha,
  expectedRemoteHead: sha,
  message: z.string().trim().min(1).max(240),
});
const KNOWN_REJECTIONS = new Set([
  NO_CHANGES_TO_COMMIT,
  "workspace HEAD no longer matches the commit intent",
  "an ordinary commit cannot accept an unadmitted merge",
]);

export function createWorkspaceSubmission(
  database: ReturnType<typeof createDatabase>,
  hub: Pick<RuntimeHub, "parentOperation" | "connected">,
  forge: Pick<ReturnType<typeof createForgejoClient>, "getBranch">,
  credentials: { username: string; password: string },
  writing: { protect(changeID: string, writers: readonly string[]): Promise<void> },
) {
  const pending = new Set<Promise<unknown>>();
  const committedListeners = new Set<(changeID: string) => void>();
  let closing = false;

  const track = <T>(work: Promise<T>): Promise<T> => {
    pending.add(work);
    return work.finally(() => {
      pending.delete(work);
    });
  };

  async function loadSubmissionTarget(workspaceID: string, userID: string) {
    return database.db.transaction(async (tx) => {
      await workspaceWriteAuthorityIn(tx, workspaceID, userID);
      const [row] = await tx
        .select({
          workspaceID: workspace.id,
          ticketID: ticket.id,
          repositoryURL: project.repositoryUrl,
          nativeIntent: workspace.spec,
          branch: ticket.branchName,
          baseSha: ticket.baseSha,
          headSha: ticket.headSha,
          mergeSha: ticket.mergeSha,
          deliveryApproval: ticket.deliveryApproval,
          admission: ticket.codingAdmission,
          humanControl: ticket.humanControl,
          authorName: authUser.name,
          authorEmail: authUser.email,
        })
        .from(workspace)
        .innerJoin(ticket, eq(ticket.id, workspace.ticketId))
        .innerJoin(project, eq(project.id, workspace.projectId))
        .innerJoin(authUser, eq(authUser.id, userID))
        .where(
          and(
            eq(workspace.id, workspaceID),
            eq(workspace.kind, "ticket"),
            isNull(ticket.trashedAt),
            isNotNull(ticket.branchName),
          ),
        );
      if (!row?.branch || !hub.connected(row.workspaceID))
        throw new CommandError(
          "conflict",
          "Start the selected Ticket Workspace before submitting saved source",
        );
      if (
        row.mergeSha ||
        row.deliveryApproval ||
        row.admission ||
        activeRuns.byTicket(row.ticketID)
      )
        throw new CommandError("conflict", "Shared submission authority changed");
      return { ...row, branch: row.branch };
    });
  }

  async function ensureSubmissionRemoteReady(
    saved: Awaited<ReturnType<typeof loadSubmissionTarget>>,
    expectedRemoteHead: string,
    shaValue: string,
  ): Promise<"push" | "already-pushed"> {
    const repository = forgeRepositoryFromURL(saved.repositoryURL);
    const remoteHead = (await forge.getBranch(repository, saved.branch))?.headSha;
    if (remoteHead === shaValue) return "already-pushed";
    if (remoteHead !== expectedRemoteHead)
      throw new CommandError(
        "conflict",
        "Ticket branch changed outside this submission. Nothing was force-pushed.",
      );
    await writing.protect(saved.ticketID, [credentials.username]);
    return "push";
  }

  async function resolveSubmittedCommit(
    saved: Awaited<ReturnType<typeof loadSubmissionTarget>>,
    status: Awaited<ReturnType<typeof readWorkspaceGitStatus>>,
    params: { requestID: string; message: string },
    expectedHead: string,
    expectedRemoteHead: string,
  ): Promise<string> {
    const beforePush = (shaValue: string) =>
      ensureSubmissionRemoteReady(saved, expectedRemoteHead, shaValue);
    if (status.files.length > 0)
      return prepareAndPushChangeCommit((attemptID, op) => hub.parentOperation(attemptID, op), {
        attemptID: saved.workspaceID,
        operationId: params.requestID,
        prepareAction: "git-prepare-commit",
        expectedPrepareSha: expectedHead,
        expectedPushSha: expectedRemoteHead,
        commitMessage: params.message,
        authorName: saved.authorName,
        authorEmail: saved.authorEmail,
        branch: saved.branch,
        repositoryURL: saved.repositoryURL,
        binding: saved.nativeIntent,
        unconfirmedPushError: "Exact submitted commit is not confirmed on the Ticket branch",
        beforePush,
      });
    if (status.head && status.head !== expectedRemoteHead) {
      if (status.head !== expectedHead)
        throw new CommandError("conflict", "workspace HEAD no longer matches the commit intent");
      if ((await beforePush(status.head)) === "push")
        await pushLocalChangeCommits((attemptID, op) => hub.parentOperation(attemptID, op), {
          attemptID: saved.workspaceID,
          operationId: params.requestID,
          expectedPushSha: expectedRemoteHead,
          commitSha: status.head,
          branch: saved.branch,
          repositoryURL: saved.repositoryURL,
          binding: saved.nativeIntent,
          unconfirmedPushError: "Exact submitted commit is not confirmed on the Ticket branch",
        });
      return status.head;
    }
    if (saved.humanControl && saved.headSha) return saved.headSha;
    throw new CommandError("conflict", NO_CHANGES_TO_COMMIT);
  }

  async function pushSubmittedWorkspace(
    saved: Awaited<ReturnType<typeof loadSubmissionTarget>>,
    params: {
      requestID: string;
      expectedHead?: string;
      expectedRemoteHead?: string;
      message: string;
    },
  ) {
    const status = await readWorkspaceGitStatus(hub, saved.workspaceID, saved.branch);
    if (status.branch && status.branch !== saved.branch)
      throw new CommandError(
        "conflict",
        `Switch the Ticket Workspace back to branch ${saved.branch} before submitting.`,
      );
    const expectedRemoteHead = params.expectedRemoteHead ?? saved.headSha ?? saved.baseSha ?? "";
    const expectedHead = params.expectedHead ?? status.head ?? expectedRemoteHead;
    if (!expectedHead || !expectedRemoteHead)
      throw new CommandError("conflict", "Ticket branch base is unavailable for submission.");
    try {
      const commitSHA = await resolveSubmittedCommit(
        saved,
        status,
        params,
        expectedHead,
        expectedRemoteHead,
      );
      return { commitSHA, expectedRemoteHead };
    } catch (cause) {
      if (cause instanceof CommandError) throw cause;
      const msg = cause instanceof Error ? cause.message : "";
      if (KNOWN_REJECTIONS.has(msg)) throw new CommandError("conflict", msg);
      throw cause;
    }
  }

  async function executeSubmission(
    userID: string,
    params: {
      requestID: string;
      workspaceID: string;
      expectedHead?: string;
      expectedRemoteHead?: string;
      message: string;
    },
  ) {
    const [binding] = await database.db
      .select({ ticketID: workspace.ticketId })
      .from(workspace)
      .where(and(eq(workspace.id, params.workspaceID), eq(workspace.kind, "ticket")))
      .limit(1);
    const lockKey = binding?.ticketID ?? params.workspaceID;
    return ticketOperationQueue.run(lockKey, async () => {
      const saved = await loadSubmissionTarget(params.workspaceID, userID);
      const { commitSHA, expectedRemoteHead } = await pushSubmittedWorkspace(saved, params);
      await database.db.transaction(async (tx) => {
        const updated = await tx
          .update(ticket)
          .set({
            headSha: commitSHA,
            codingStoppedAt: null,
            humanControl: null,
            lastExecutionReceipt: {
              runId: params.requestID,
              kind: "personal",
              commitSha: commitSHA,
              userId: userID,
              modelId: null,
              provider: null,
              connectionId: null,
              connectionLabel: null,
              skillRevisionIds: [],
              completedAt: new Date().toISOString(),
            },
            deliveryError: null,
            updatedAt: query`now()`,
          })
          .where(
            and(
              eq(ticket.id, saved.ticketID),
              isNull(ticket.codingAdmission),
              isNull(ticket.deliveryApproval),
              isNull(ticket.mergeSha),
              isNull(ticket.trashedAt),
              ne(ticket.state, "cancelled"),
              or(
                isNull(ticket.humanControl),
                eq(query<string>`${ticket.humanControl}->>'userId'`, userID),
              ),
              query`COALESCE(${ticket.headSha}, ${ticket.baseSha}) = ${expectedRemoteHead}`,
            ),
          )
          .returning({ id: ticket.id });
        if (!updated.length)
          throw new CommandError("conflict", "Shared submission authority changed");
        await notifyChangeById(tx, saved.ticketID);
      });
      for (const l of committedListeners) l(saved.ticketID);
      return {
        requestID: params.requestID,
        workspaceID: params.workspaceID,
        changeID: saved.ticketID,
        attemptID: saved.workspaceID,
        state: "succeeded" as const,
        commitSHA,
        submittedBy: userID,
      };
    });
  }

  return {
    async submit(userID: string, raw: z.infer<typeof workspaceSubmissionInput>) {
      if (closing) throw new CommandError("unavailable", "Kabiro is stopping");
      const input = workspaceSubmissionInput.parse(raw);
      return track(executeSubmission(userID, input));
    },
    async submitTicket(
      userID: string,
      changeID: string,
      raw: z.infer<typeof ticketWorkspaceSubmitInput> = {},
    ) {
      if (closing) throw new CommandError("unavailable", "Kabiro is stopping");
      const input = ticketWorkspaceSubmitInput.parse(raw);
      const [ws] = await database.db
        .select({ id: workspace.id, title: ticket.title })
        .from(workspace)
        .innerJoin(ticket, eq(ticket.id, workspace.ticketId))
        .where(and(eq(workspace.ticketId, changeID), eq(workspace.kind, "ticket")))
        .limit(1);
      if (!ws)
        throw new CommandError(
          "conflict",
          "Start the Ticket Workspace before submitting saved source",
        );
      return track(
        executeSubmission(userID, {
          requestID: crypto.randomUUID(),
          workspaceID: ws.id,
          message: input.message?.trim() || ws.title,
        }),
      );
    },
    onCommitted(listener: (changeID: string) => void) {
      committedListeners.add(listener);
      return () => committedListeners.delete(listener);
    },
    async close() {
      closing = true;
      await Promise.allSettled([...pending]);
    },
  };
}
