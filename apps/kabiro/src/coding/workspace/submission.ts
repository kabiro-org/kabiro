import { and, eq, isNotNull, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { authUser, project, ticket, workspace } from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import { workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import { NO_CHANGES_TO_COMMIT, prepareAndPushChangeCommit, type RuntimeHub } from "../runtime/api";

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
  const queue = createKeyedQueue();
  const committedListeners = new Set<(changeID: string) => void>();
  let closing = false;

  return {
    async submit(userID: string, raw: z.infer<typeof workspaceSubmissionInput>) {
      if (closing) throw new CommandError("unavailable", "Kabiro is stopping");
      const task = (async () => {
        const input = workspaceSubmissionInput.parse(raw);
        return queue.run(input.workspaceID, async () => {
          const saved = await database.db.transaction(async (tx) => {
            await workspaceWriteAuthorityIn(tx, input.workspaceID, userID);
            const [row] = await tx
              .select({
                workspaceID: workspace.id,
                ticketID: ticket.id,
                repositoryURL: project.repositoryUrl,
                nativeIntent: workspace.spec,
                branch: ticket.branchName,
                mergeSha: ticket.mergeSha,
                deliveryApproval: ticket.deliveryApproval,
                admission: ticket.codingAdmission,
                authorName: authUser.name,
                authorEmail: authUser.email,
              })
              .from(workspace)
              .innerJoin(ticket, eq(ticket.id, workspace.ticketId))
              .innerJoin(project, eq(project.id, workspace.projectId))
              .innerJoin(authUser, eq(authUser.id, userID))
              .where(
                and(
                  eq(workspace.id, input.workspaceID),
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

          const repository = forgeRepositoryFromURL(saved.repositoryURL);
          let commitSHA: string;
          try {
            commitSHA = await prepareAndPushChangeCommit(
              (attemptID, op) => hub.parentOperation(attemptID, op),
              {
                attemptID: saved.workspaceID,
                operationId: input.requestID,
                prepareAction: "git-prepare-commit",
                expectedPrepareSha: input.expectedHead,
                expectedPushSha: input.expectedRemoteHead,
                commitMessage: input.message,
                authorName: saved.authorName,
                authorEmail: saved.authorEmail,
                branch: saved.branch,
                repositoryURL: saved.repositoryURL,
                binding: saved.nativeIntent,
                unconfirmedPushError:
                  "Exact submitted commit is not confirmed on the Ticket branch",
                beforePush: async (shaValue) => {
                  const remoteHead = (await forge.getBranch(repository, saved.branch))?.headSha;
                  if (remoteHead === shaValue) return "already-pushed";
                  if (remoteHead !== input.expectedRemoteHead)
                    throw new CommandError(
                      "conflict",
                      "Ticket branch changed outside this submission. Nothing was force-pushed.",
                    );
                  await writing.protect(saved.ticketID, [credentials.username]);
                  return "push";
                },
              },
            );
          } catch (cause) {
            const msg = cause instanceof Error ? cause.message : "";
            if (KNOWN_REJECTIONS.has(msg)) throw new CommandError("conflict", msg);
            throw cause;
          }

          await database.db.transaction(async (tx) => {
            await tx
              .update(ticket)
              .set({
                headSha: commitSHA,
                codingStoppedAt: null,
                deliveryError: null,
                updatedAt: query`now()`,
              })
              .where(eq(ticket.id, saved.ticketID));
            await notifyChangeById(tx, saved.ticketID);
          });
          for (const l of committedListeners) l(saved.ticketID);
          return {
            requestID: input.requestID,
            workspaceID: input.workspaceID,
            changeID: saved.ticketID,
            attemptID: saved.workspaceID,
            state: "succeeded" as const,
            commitSHA,
            submittedBy: userID,
          };
        });
      })();
      pending.add(task);
      try {
        return await task;
      } finally {
        pending.delete(task);
      }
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
