import { and, eq, inArray, isNotNull, isNull, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import {
  agentTurn,
  authUser,
  change,
  developmentWorkspace,
  project,
  runtimeAttempt,
} from "#db/schema";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import {
  lockChangeIn,
  workspaceAuthorityIn,
  workspaceWriteAuthorityIn,
} from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../runtime/api";
import { personalGitStatus } from "./personal-git";

const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
export const workspaceSubmissionInput = z.strictObject({
  requestID: z.uuid(),
  workspaceID: z.uuid(),
  expectedHead: sha,
  expectedRemoteHead: sha,
  message: z.string().trim().min(1).max(240),
});

type Saved = {
  workspaceID: string;
  changeID: string;
  attemptID: string;
  repositoryURL: string;
  nativeIntent: unknown;
  branch: string;
  authorName: string;
  authorEmail: string;
};

type RecordedSubmission = {
  id: string;
  workspaceID: string;
  changeID: string;
  attemptID: string;
  actorID: string;
  expectedHead: string;
  remoteHead: string;
  message: string;
  state: string;
  commitSHA: string | null;
};

const KNOWN_REJECTIONS = new Set([
  "workspace has no changes to commit",
  "workspace HEAD no longer matches the commit intent",
  "an ordinary commit cannot accept an unadmitted merge",
]);

export function createWorkspaceSubmission(
  database: ReturnType<typeof createDatabase>,
  hub: Pick<RuntimeHub, "parentOperation" | "connected">,
  forge: Pick<ReturnType<typeof createForgejoClient>, "getBranch">,
  credentials: { username: string; password: string },
  writing: {
    protect(changeID: string, writers: readonly string[]): Promise<void>;
  },
) {
  const pending = new Set<Promise<unknown>>();
  const queues = new Map<string, Promise<void>>();
  let closing = false;

  function enqueue<T>(changeID: string, run: () => Promise<T>): Promise<T> {
    const previous = queues.get(changeID) ?? Promise.resolve();
    const next = previous.then(run);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    queues.set(changeID, tail);
    void tail.finally(() => {
      if (queues.get(changeID) === tail) queues.delete(changeID);
    });
    return next;
  }

  async function scope(userID: string, workspaceID: string): Promise<Saved> {
    await database.client.begin((sql) => workspaceAuthorityIn(sql, workspaceID, userID));
    const [row] = await database.db
      .select({
        workspaceID: developmentWorkspace.id,
        changeID: change.id,
        attemptID: runtimeAttempt.id,
        repositoryURL: project.repositoryUrl,
        nativeIntent: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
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
          isNull(runtimeAttempt.stopIntendedAt),
          isNotNull(runtimeAttempt.atespace),
          isNull(runtimeAttempt.deleteIntendedAt),
          isNull(runtimeAttempt.deletedAt),
          eq(change.sessionStopPending, false),
        ),
      );
    if (!row || !hub.connected(row.attemptID))
      throw new CommandError(
        "conflict",
        "Start the selected Ticket Workspace before submitting saved source",
      );
    substrateRepositoryCloneURL(row.repositoryURL, row.nativeIntent);
    return row;
  }

  async function findSubmission(id: string): Promise<RecordedSubmission | null> {
    const [row] = await database.db
      .select({
        id: query<string>`${change.meta}->'submission'->>'id'`,
        workspaceID: query<string>`${change.meta}->'submission'->>'workspaceId'`,
        changeID: change.id,
        attemptID: query<string>`coalesce(${change.meta}->'submission'->>'attemptId', ${change.runtimeAttemptId}::text)`,
        actorID: query<string>`${change.meta}->'submission'->>'actorId'`,
        expectedHead: query<string>`coalesce(${change.meta}->'submission'->>'expectedHead', '')`,
        remoteHead: query<string>`coalesce(${change.meta}->'submission'->>'remoteHead', '')`,
        message: query<string>`coalesce(${change.meta}->'submission'->>'message', '')`,
        state: query<string>`coalesce(${change.meta}->'submission'->>'state', 'failed')`,
        commitSHA: query<string | null>`${change.meta}->'submission'->>'commitSha'`,
      })
      .from(change)
      .where(query`${change.meta}->'submission'->>'id' = ${id}::text`)
      .limit(1);
    return row ?? null;
  }

  const view = (record: RecordedSubmission) => ({
    requestID: record.id,
    workspaceID: record.workspaceID,
    changeID: record.changeID,
    attemptID: record.attemptID,
    state: record.state,
    commitSHA: record.commitSHA,
    submittedBy: record.actorID,
  });

  function sameInput(
    record: RecordedSubmission,
    userID: string,
    input: z.infer<typeof workspaceSubmissionInput>,
  ) {
    if (
      record.workspaceID !== input.workspaceID ||
      record.actorID !== userID ||
      record.expectedHead !== input.expectedHead ||
      record.remoteHead !== input.expectedRemoteHead ||
      record.message !== input.message
    )
      throw new CommandError("conflict", "Submission identity already records different input");
  }

  async function authorize(
    sql: Parameters<typeof lockChangeIn>[0],
    saved: Saved,
    userID: string,
    expectedCloneURL: string,
  ) {
    const locked = await lockChangeIn(sql, saved.changeID);
    await workspaceWriteAuthorityIn(sql, saved.workspaceID, userID);
    if (!locked.available)
      throw new CommandError("conflict", "Shared submission authority changed");
    const db = drizzleTransaction(sql);
    const attempt = alias(runtimeAttempt, "attempt");
    const destination = alias(project, "project");
    const [active] = await db
      .select({
        id: change.id,
        repositoryURL: destination.repositoryUrl,
        nativeIntent: query<unknown>`NULLIF(${attempt.meta}->'bindingIntent', 'null'::jsonb)`,
      })
      .from(change)
      .innerJoin(destination, eq(destination.id, change.projectId))
      .innerJoin(attempt, eq(attempt.id, change.runtimeAttemptId))
      .where(
        and(
          eq(change.id, saved.changeID),
          eq(attempt.id, saved.attemptID),
          eq(attempt.state, "ready"),
          isNull(attempt.stopIntendedAt),
          isNotNull(attempt.atespace),
          isNull(attempt.deleteIntendedAt),
          isNull(attempt.deletedAt),
          eq(change.sessionStopPending, false),
        ),
      )
      .for("share", { of: [attempt, destination] });
    if (!active)
      throw new CommandError("conflict", "Submission dispatch no longer matches its saved intent");
    if (substrateRepositoryCloneURL(active.repositoryURL, active.nativeIntent) !== expectedCloneURL)
      throw new CommandError("conflict", "Submission destination changed before dispatch");
  }

  async function assertCanSubmit(saved: Saved, userID: string) {
    await database.client.begin(async (sql) => {
      const locked = await lockChangeIn(sql, saved.changeID);
      await workspaceWriteAuthorityIn(sql, saved.workspaceID, userID);
      if (!locked.available)
        throw new CommandError("conflict", "Ticket execution is no longer active");
      const db = drizzleTransaction(sql);
      const [work] = await db
        .select({ id: agentTurn.id })
        .from(agentTurn)
        .where(
          and(
            eq(agentTurn.changeId, saved.changeID),
            inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
          ),
        )
        .limit(1);
      if (work)
        throw new CommandError(
          "conflict",
          "Wait for admitted work to settle before shared submission",
        );
    });
  }

  async function pushPreparedCommit(
    saved: Saved,
    userID: string,
    input: z.infer<typeof workspaceSubmissionInput>,
    cloneURL: string,
    commitSHA: string,
  ) {
    const repository = forgeRepositoryFromURL(cloneURL);
    let remote = await forge.getBranch(repository, saved.branch);
    if (remote?.headSha !== commitSHA) {
      if (remote?.headSha !== input.expectedRemoteHead)
        throw new CommandError(
          "conflict",
          "Ticket branch changed outside this submission. Nothing was force-pushed.",
        );
      await hub.parentOperation(
        saved.attemptID,
        {
          operationId: input.requestID,
          action: "git-push",
          expectedSha: input.expectedRemoteHead,
          commitSha: commitSHA,
          branch: saved.branch,
          repositoryURL: cloneURL,
          username: credentials.username,
          password: credentials.password,
          commitMessage: input.message,
          authorName: saved.authorName,
          authorEmail: saved.authorEmail,
        },
        async (send) => {
          await database.client.begin((sql) => authorize(sql, saved, userID, cloneURL));
          await writing.protect(saved.changeID, [credentials.username]);
          await database.client.begin(async (sql) => {
            await authorize(sql, saved, userID, cloneURL);
            send();
          });
        },
      );
      remote = await forge.getBranch(repository, saved.branch);
    }
    if (remote?.headSha !== commitSHA)
      throw new CommandError(
        "unavailable",
        "Exact submitted commit is not confirmed on the Ticket branch",
      );
  }

  async function recordSubmissionSuccess(
    saved: Saved,
    userID: string,
    input: z.infer<typeof workspaceSubmissionInput>,
    cloneURL: string,
    commitSHA: string,
  ) {
    await database.client.begin(async (sql) => {
      const locked = await lockChangeIn(sql, saved.changeID);
      const db = drizzleTransaction(sql);
      await db
        .update(change)
        .set({
          headSha: commitSHA,
          failure: null,
          meta: query`${change.meta} || jsonb_build_object(
            'committedAt', now()::text,
            'commitSource', 'workspace',
            'integrationConflictBaseSha', NULL::text,
            'submission', ${JSON.stringify({
              id: input.requestID,
              workspaceId: input.workspaceID,
              actorId: userID,
              attemptId: saved.attemptID,
              expectedHead: input.expectedHead,
              remoteHead: input.expectedRemoteHead,
              message: input.message,
              repositoryUrl: cloneURL,
              state: "succeeded",
              commitSha: commitSHA,
              error: null,
            })}::jsonb || jsonb_build_object('createdAt', now()::text, 'updatedAt', now()::text, 'completedAt', now()::text)
          )`,
        })
        .where(eq(change.id, saved.changeID));
      if (locked.available)
        await db
          .update(change)
          .set({ state: "active", failure: null, version: query`${change.version}+1` })
          .where(
            and(
              eq(change.id, saved.changeID),
              eq(change.runtimeAttemptId, saved.attemptID),
              inArray(change.state, ["starting", "failed"]),
            ),
          );
      await notifyChangeById(sql, saved.changeID);
    });
  }

  async function recordSubmissionRejection(
    saved: Saved,
    userID: string,
    input: z.infer<typeof workspaceSubmissionInput>,
    cloneURL: string,
    message: string,
  ) {
    const outcome = await database.client.begin(async (sql) => {
      await lockChangeIn(sql, saved.changeID);
      const db = drizzleTransaction(sql);
      const [current] = await db
        .select({
          headSha: change.headSha,
          baseSha: change.baseSha,
          submissionState: query<string | null>`${change.meta}->'submission'->>'state'`,
        })
        .from(change)
        .where(eq(change.id, saved.changeID));
      if (!current) return "head-changed" as const;
      if (current.headSha !== null || current.submissionState === "succeeded") {
        return "preserve" as const;
      }
      const rows = await db
        .update(change)
        .set({
          failure: message,
          meta: query`${change.meta} || jsonb_build_object(
            'submission', ${JSON.stringify({
              id: input.requestID,
              workspaceId: input.workspaceID,
              actorId: userID,
              attemptId: saved.attemptID,
              expectedHead: input.expectedHead,
              remoteHead: input.expectedRemoteHead,
              message: input.message,
              repositoryUrl: cloneURL,
              state: "failed",
              commitSha: null,
              error: message,
            })}::jsonb || jsonb_build_object('createdAt', now()::text, 'updatedAt', now()::text, 'completedAt', now()::text)
          )`,
        })
        .where(
          and(
            eq(change.id, saved.changeID),
            isNull(change.headSha),
            eq(change.baseSha, input.expectedHead),
          ),
        )
        .returning({ id: change.id });
      if (rows.length === 1) await notifyChangeById(sql, saved.changeID);
      return rows.length === 1 ? ("recorded" as const) : ("head-changed" as const);
    });
    if (outcome === "preserve") throw new CommandError("conflict", message);
    if (outcome !== "recorded") throw new CommandError("conflict", "Workspace head changed");
  }

  async function executeSubmission(
    saved: Saved,
    userID: string,
    input: z.infer<typeof workspaceSubmissionInput>,
    cloneURL: string,
  ) {
    const replayed = await findSubmission(input.requestID);
    if (replayed) {
      sameInput(replayed, userID, input);
      if (replayed.state === "succeeded" || replayed.state === "failed") return view(replayed);
    }
    await assertCanSubmit(saved, userID);
    try {
      const prepared = await hub.parentOperation(
        saved.attemptID,
        {
          operationId: input.requestID,
          action: "git-prepare-commit",
          expectedSha: input.expectedHead,
          commitMessage: input.message,
          authorName: saved.authorName,
          authorEmail: saved.authorEmail,
        },
        async (send) => {
          await database.client.begin(async (sql) => {
            await authorize(sql, saved, userID, cloneURL);
            send();
          });
        },
      );
      const commitSHA = sha.parse(prepared.commitSHA);
      await pushPreparedCommit(saved, userID, input, cloneURL, commitSHA);
      await recordSubmissionSuccess(saved, userID, input, cloneURL, commitSHA);
      return {
        requestID: input.requestID,
        workspaceID: input.workspaceID,
        changeID: saved.changeID,
        attemptID: saved.attemptID,
        state: "succeeded",
        commitSHA,
        submittedBy: userID,
      };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "";
      if (KNOWN_REJECTIONS.has(message)) {
        await recordSubmissionRejection(saved, userID, input, cloneURL, message);
      }
      throw cause;
    }
  }

  return {
    async inspect(userID: string, workspaceID: string) {
      const saved = await scope(userID, z.uuid().parse(workspaceID));
      const status = await hub.parentOperation(
        saved.attemptID,
        {
          operationId: crypto.randomUUID(),
          action: "workspace-git",
          data: JSON.stringify({ action: "status", branch: saved.branch }),
        },
        async (send) => {
          await database.client.begin(async (sql) => {
            await workspaceAuthorityIn(sql, workspaceID, userID, false);
            send();
          });
        },
      );
      const local = personalGitStatus.parse(JSON.parse(status.data ?? "null"));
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
        const existing = await findSubmission(input.requestID);
        if (existing) {
          await database.client.begin((sql) =>
            workspaceAuthorityIn(sql, input.workspaceID, userID, true),
          );
          sameInput(existing, userID, input);
          if (existing.state === "succeeded" || existing.state === "failed") return view(existing);
        }
        const saved = await scope(userID, input.workspaceID);
        const cloneURL = substrateRepositoryCloneURL(saved.repositoryURL, saved.nativeIntent);
        return enqueue(saved.changeID, () => executeSubmission(saved, userID, input, cloneURL));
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
      await database.client.begin((sql) => workspaceAuthorityIn(sql, record.workspaceID, userID));
      return view(record);
    },
    async close() {
      closing = true;
      await Promise.allSettled([...pending]);
    },
  };
}
