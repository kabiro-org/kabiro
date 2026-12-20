import { and, eq, isNotNull, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { authUser, project, ticket, workspace } from "#db/schema";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import { workspaceAuthorityIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import {
  NO_CHANGES_TO_COMMIT,
  prepareAndPushChangeCommit,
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
const MAX_SUBMISSION_RECEIPTS = 500;

type SubmissionReceipt = {
  requestID: string;
  workspaceID: string;
  changeID: string;
  attemptID: string;
  submittedBy: string;
  state: "succeeded";
  commitSHA: string;
};

export function createWorkspaceSubmission(
  database: ReturnType<typeof createDatabase>,
  hub: Pick<RuntimeHub, "parentOperation" | "connected">,
  forge: Pick<ReturnType<typeof createForgejoClient>, "getBranch">,
  credentials: { username: string; password: string },
  writing: { protect(changeID: string, writers: readonly string[]): Promise<void> },
) {
  const pending = new Set<Promise<unknown>>();
  const queue = createKeyedQueue();
  const committedListeners = new Set<(changeID: string) => void>();
  const completedSubmissions = new Map<string, SubmissionReceipt>();
  let closing = false;

  const rememberReceipt = (receipt: SubmissionReceipt) => {
    completedSubmissions.set(receipt.requestID, receipt);
    if (completedSubmissions.size > MAX_SUBMISSION_RECEIPTS) {
      const oldest = completedSubmissions.keys().next().value;
      if (oldest !== undefined) completedSubmissions.delete(oldest);
    }
  };

  async function loadAuthorizedScopeIn(
    tx: DbExecutor,
    userID: string,
    workspaceID: string,
    write: boolean,
  ) {
    await (write ? workspaceWriteAuthorityIn : workspaceAuthorityIn)(tx, workspaceID, userID);
    const [row] = await tx
      .select({
        workspaceID: workspace.id,
        ticketID: ticket.id,
        attemptID: workspace.id,
        repositoryURL: project.repositoryUrl,
        nativeIntent: workspace.spec,
        branch: ticket.branchName,
        deliveryState: ticket.deliveryState,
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
          eq(workspace.state, "ready"),
          isNull(ticket.trashedAt),
          isNotNull(ticket.branchName),
        ),
      );
    if (!row?.branch || !hub.connected(row.attemptID))
      throw new CommandError(
        "conflict",
        "Start the selected Ticket Workspace before submitting saved source",
      );
    if (write && (row.deliveryState === "delivered" || Boolean(activeRuns.byTicket(row.ticketID))))
      throw new CommandError("conflict", "Shared submission authority changed");
    return {
      ...row,
      branch: row.branch,
      changeID: row.ticketID,
      cloneURL: substrateRepositoryCloneURL(row.repositoryURL, row.nativeIntent),
    };
  }

  return {
    async inspect(userID: string, workspaceID: string) {
      const saved = await database.db.transaction((tx) =>
        loadAuthorizedScopeIn(tx, userID, z.uuid().parse(workspaceID), false),
      );
      const local = await readWorkspaceGitStatus(hub, saved.attemptID, saved.branch);
      if (local.branch !== saved.branch)
        throw new CommandError("conflict", "Checkout branch differs from the Ticket branch");
      const remote = await forge.getBranch(
        forgeRepositoryFromURL(saved.repositoryURL),
        saved.branch,
      );
      if (!remote) throw new CommandError("unavailable", "Ticket branch could not be observed");
      return {
        workspaceID,
        changeID: saved.changeID,
        head: local.head,
        remoteHead: remote.headSha,
        files: local.files,
      };
    },
    async submit(userID: string, raw: z.infer<typeof workspaceSubmissionInput>) {
      if (closing) throw new CommandError("unavailable", "Kabiro is stopping");
      const pushCandidate = async (
        saved: Awaited<ReturnType<typeof loadAuthorizedScopeIn>>,
        input: z.infer<typeof workspaceSubmissionInput>,
      ) => {
        const repository = forgeRepositoryFromURL(saved.cloneURL);
        try {
          return await prepareAndPushChangeCommit(
            (attemptID, op) => hub.parentOperation(attemptID, op),
            {
              attemptID: saved.attemptID,
              operationId: input.requestID,
              prepareAction: "git-prepare-commit",
              expectedPrepareSha: input.expectedHead,
              expectedPushSha: input.expectedRemoteHead,
              commitMessage: input.message,
              authorName: saved.authorName,
              authorEmail: saved.authorEmail,
              branch: saved.branch,
              repositoryURL: saved.cloneURL,
              username: credentials.username,
              password: credentials.password,
              beforePush: async (shaValue) => {
                const remoteHead = (await forge.getBranch(repository, saved.branch))?.headSha;
                if (remoteHead === shaValue) return "already-pushed";
                if (remoteHead !== input.expectedRemoteHead)
                  throw new CommandError(
                    "conflict",
                    "Ticket branch changed outside this submission. Nothing was force-pushed.",
                  );
                await writing.protect(saved.changeID, [credentials.username]);
                return "push";
              },
              confirmRemote: async (shaValue, remoteSHA) => {
                const remoteHead =
                  remoteSHA === shaValue
                    ? remoteSHA
                    : (await forge.getBranch(repository, saved.branch))?.headSha;
                if (remoteHead !== shaValue)
                  throw new CommandError(
                    "unavailable",
                    "Exact submitted commit is not confirmed on the Ticket branch",
                  );
                return true;
              },
            },
          );
        } catch (cause) {
          const msg = cause instanceof Error ? cause.message : "";
          if (KNOWN_REJECTIONS.has(msg)) throw new CommandError("conflict", msg);
          throw cause;
        }
      };
      const task = (async () => {
        const input = workspaceSubmissionInput.parse(raw);
        return queue.run(input.workspaceID, async () => {
          const existing = completedSubmissions.get(input.requestID);
          if (existing) {
            if (existing.workspaceID !== input.workspaceID || existing.submittedBy !== userID)
              throw new CommandError(
                "conflict",
                "Submission request ID belongs to a different workspace or user",
              );
            await database.db.transaction((tx) =>
              workspaceAuthorityIn(tx, existing.workspaceID, userID),
            );
            return existing;
          }
          const saved = await database.db.transaction((tx) =>
            loadAuthorizedScopeIn(tx, userID, input.workspaceID, true),
          );
          const commitSHA = await pushCandidate(saved, input);
          await database.db.transaction(async (tx) => {
            await tx
              .update(ticket)
              .set({
                headSha: commitSHA,
                deliveryState: "verifying",
                deliveryError: null,
                updatedAt: query`now()`,
              })
              .where(eq(ticket.id, saved.ticketID));
            await notifyChangeById(tx, saved.ticketID);
          });
          const receipt: SubmissionReceipt = {
            requestID: input.requestID,
            workspaceID: input.workspaceID,
            changeID: saved.changeID,
            attemptID: saved.attemptID,
            state: "succeeded",
            commitSHA,
            submittedBy: userID,
          };
          rememberReceipt(receipt);
          for (const l of committedListeners) l(saved.changeID);
          return receipt;
        });
      })();
      pending.add(task);
      try {
        return await task;
      } finally {
        pending.delete(task);
      }
    },
    async observe(userID: string, id: string) {
      const record = completedSubmissions.get(z.uuid().parse(id));
      if (!record) throw new CommandError("not-found", "Workspace submission not found");
      await workspaceAuthorityIn(database.db, record.workspaceID, userID);
      return record;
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
