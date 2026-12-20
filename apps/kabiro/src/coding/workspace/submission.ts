import { and, eq, inArray, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { authUser, change, developmentWorkspace, project, runtimeAttempt } from "#db/schema";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import {
  readChangeScopeIn,
  workspaceAuthorityIn,
  workspaceWriteAuthorityIn,
} from "../../platform/access/workspace";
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
  const notifyCommitted = (changeID: string) => {
    for (const listener of committedListeners) listener(changeID);
  };

  const findSubmission = async (id: string) =>
    (
      await database.db
        .select({
          requestID: query<string>`${change.submissionId}::text`,
          workspaceID: query<string>`${change.submissionWorkspaceId}::text`,
          changeID: change.id,
          attemptID: query<string>`coalesce(${change.submissionAttemptId}, ${change.runtimeAttemptId})::text`,
          submittedBy: query<string>`${change.submissionActorId}::text`,
          state: query<string>`coalesce(${change.submissionState}, 'failed')`,
          commitSHA: change.submissionCommitSha,
        })
        .from(change)
        .where(eq(change.submissionId, id))
        .limit(1)
    )[0] ?? null;

  async function loadAuthorizedScopeIn(
    tx: DbExecutor,
    userID: string,
    workspaceID: string,
    write: boolean,
  ) {
    await (write ? workspaceWriteAuthorityIn : workspaceAuthorityIn)(tx, workspaceID, userID);
    const [row] = await tx
      .select({
        workspaceID: developmentWorkspace.id,
        changeID: change.id,
        attemptID: runtimeAttempt.id,
        repositoryURL: project.repositoryUrl,
        nativeIntent: runtimeAttempt.spec,
        branch: change.branchName,
        authorName: authUser.name,
        authorEmail: authUser.email,
      })
      .from(developmentWorkspace)
      .innerJoin(change, eq(change.id, developmentWorkspace.changeId))
      .innerJoin(
        runtimeAttempt,
        and(
          eq(runtimeAttempt.id, change.runtimeAttemptId),
          eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
        ),
      )
      .innerJoin(project, eq(project.id, developmentWorkspace.projectId))
      .innerJoin(authUser, eq(authUser.id, userID))
      .where(
        and(
          eq(developmentWorkspace.id, workspaceID),
          eq(developmentWorkspace.kind, "ticket"),
          inArray(change.state, ["active", "starting", "failed"]),
          isNull(change.cancelRequestedAt),
          eq(runtimeAttempt.state, "ready"),
        ),
      );
    if (!row || !hub.connected(row.attemptID))
      throw new CommandError(
        "conflict",
        "Start the selected Ticket Workspace before submitting saved source",
      );
    if (write && !(await readChangeScopeIn(tx, row.changeID)).available)
      throw new CommandError("conflict", "Shared submission authority changed");
    return { ...row, cloneURL: substrateRepositoryCloneURL(row.repositoryURL, row.nativeIntent) };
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
      const task = (async () => {
        const input = workspaceSubmissionInput.parse(raw);
        return queue.run(input.workspaceID, async () => {
          const existing = await findSubmission(input.requestID);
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
          const repository = forgeRepositoryFromURL(saved.cloneURL);
          let commitSHA: string;
          try {
            commitSHA = await prepareAndPushChangeCommit(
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
          await database.db.transaction(async (tx) => {
            const locked = await readChangeScopeIn(tx, saved.changeID);
            await tx
              .update(change)
              .set({
                headSha: commitSHA,
                submittedCommitSha: commitSHA,
                failure: null,
                sessionState: query`CASE WHEN ${change.sessionState} IS NULL THEN NULL ELSE 'committed' END`,
                sessionUpdatedAt: query`CASE WHEN ${change.sessionState} IS NULL THEN ${change.sessionUpdatedAt} ELSE now() END`,
                committedAt: query`now()`,
                commitSource: "workspace",
                integrationConflictBaseSha: null,
                submissionId: input.requestID,
                submissionWorkspaceId: input.workspaceID,
                submissionActorId: userID,
                submissionAttemptId: saved.attemptID,
                submissionState: "succeeded",
                submissionCommitSha: commitSHA,
                submissionCreatedAt: query`now()`,
              })
              .where(eq(change.id, saved.changeID));
            if (locked.available)
              await tx
                .update(change)
                .set({ state: "active", failure: null, version: query`${change.version}+1` })
                .where(
                  and(
                    eq(change.id, saved.changeID),
                    eq(change.runtimeAttemptId, saved.attemptID),
                    inArray(change.state, ["starting", "failed"]),
                  ),
                );
            await notifyChangeById(tx, saved.changeID);
          });
          notifyCommitted(saved.changeID);
          return {
            requestID: input.requestID,
            workspaceID: input.workspaceID,
            changeID: saved.changeID,
            attemptID: saved.attemptID,
            state: "succeeded",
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
    async observe(userID: string, id: string) {
      const record = await findSubmission(z.uuid().parse(id));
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
