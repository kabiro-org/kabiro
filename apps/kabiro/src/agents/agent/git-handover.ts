import { and, eq, isNull, ne, or, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { authUser, ticket } from "#db/schema";
import { nativeLifecycleWindowMS, substrateRepositoryCloneURL } from "#domain/runtime";
import { buildExecutionProvenanceIn } from "../../coding/delivery/provenance";
import {
  NO_CHANGES_TO_COMMIT,
  prepareAndPushChangeCommit,
  pushLocalChangeCommits,
  type RuntimeHub,
  RuntimeParentOperationError,
  readWorkspaceGitStatus,
} from "../../coding/runtime/api";
import { waitForRuntimeCondition } from "../../coding/runtime/demand";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import type { ActiveRun } from "../active-runs";
import type { Database, RuntimeController } from "./controller";
import { readTicketWorkspace, requireActiveTicketWorkspace, type TicketWorkspaceRow } from "./view";

export const personalExecutionReceipt = (runId: string, commitSha: string, userId: string) => ({
  runId,
  kind: "personal" as const,
  commitSha,
  userId,
  modelId: null,
  provider: null,
  connectionId: null,
  connectionLabel: null,
  skillRevisionIds: [],
  completedAt: new Date().toISOString(),
});
const noChangesSummary = (head: string | null) =>
  `This turn changed no files, so there is nothing new to submit.${head ? " The earlier submission is unchanged." : ""}`;

/** Git is already durable here. A failed CAS must never pretend the turn succeeded
 * or overwrite a newer head; the exact pushed commit stays available for reconciliation. */
export async function commitAndAdvanceTicketHead(
  tx: DbExecutor,
  input: {
    ticketID: string;
    expectedHead: string;
    commitSHA: string;
    receipt: typeof ticket.$inferInsert.lastExecutionReceipt;
    admissionID?: string;
    userID?: string;
    releaseHumanControl?: boolean;
    conflict?: string;
  },
) {
  const [updated] = await tx
    .update(ticket)
    .set({
      headSha: input.commitSHA,
      lastExecutionReceipt: input.receipt,
      codingStoppedAt: null,
      ...(input.releaseHumanControl && { humanControl: null }),
      deliveryError: null,
      updatedAt: query`now()`,
    })
    .where(
      and(
        eq(ticket.id, input.ticketID),
        query`COALESCE(${ticket.headSha}, ${ticket.baseSha}) = ${input.expectedHead}`,
        input.admissionID
          ? eq(query<string>`${ticket.codingAdmission}->>'id'`, input.admissionID)
          : isNull(ticket.codingAdmission),
        input.userID
          ? or(
              isNull(ticket.humanControl),
              eq(query<string>`${ticket.humanControl}->>'userId'`, input.userID),
            )
          : undefined,
        isNull(ticket.deliveryApproval),
        isNull(ticket.mergeSha),
        isNull(ticket.trashedAt),
        ne(ticket.state, "cancelled"),
      ),
    )
    .returning({ id: ticket.id });
  if (!updated)
    throw new CommandError(
      "conflict",
      input.conflict ??
        "The commit was pushed, but Ticket authority or its head changed. The newer head was preserved; reconcile the pushed commit before retrying.",
    );
  await notifyChangeById(tx, input.ticketID);
}

export async function readDeveloperAuthor(tx: DbExecutor, userID: string) {
  const [user] = await tx
    .select({ name: authUser.name, email: authUser.email })
    .from(authUser)
    .where(eq(authUser.id, userID))
    .limit(1);
  return {
    name: user?.name?.trim() || "Developer",
    email: user?.email?.trim() || "developer@localhost",
  };
}

/** The one dirty-source/local-commit handover. Native Git owns prepare/push CAS;
 * the caller supplies its already-authorized branch and remote reconciliation. */
export async function pushWorkspaceEdits(
  hub: Pick<RuntimeHub, "parentOperation">,
  input: Parameters<typeof prepareAndPushChangeCommit>[1],
  status: Awaited<ReturnType<typeof readWorkspaceGitStatus>>,
) {
  if (status.branch && status.branch !== input.branch)
    throw new CommandError(
      "conflict",
      `Switch the Ticket Workspace back to branch ${input.branch} before submitting.`,
    );
  const operate = (id: string, op: Parameters<RuntimeHub["parentOperation"]>[1]) =>
    hub.parentOperation(id, op);
  if (status.files.length) return prepareAndPushChangeCommit(operate, input);
  const expectedPushSha = input.expectedPushSha ?? input.expectedPrepareSha;
  if (!status.head || status.head === expectedPushSha)
    throw new CommandError("conflict", NO_CHANGES_TO_COMMIT);
  if (status.head !== input.expectedPrepareSha)
    throw new CommandError("conflict", "workspace HEAD no longer matches the commit intent");
  if (!input.beforePush || (await input.beforePush(status.head)) === "push")
    await pushLocalChangeCommits(operate, { ...input, expectedPushSha, commitSha: status.head });
  return status.head;
}

export function createGitHandover(
  database: Database,
  hub: RuntimeHub,
  runtime: RuntimeController,
  options: {
    signal: AbortSignal;
    authorized: () => boolean;
    committed: (ticketID: string) => void;
    onControlChanged?: (workspaceID: string, userID: string | null) => void;
  },
) {
  async function waitForReadyTicketWorkspace(
    ticketID: string,
    userID: string,
    signal = options.signal,
    initial?: TicketWorkspaceRow,
  ) {
    signal.throwIfAborted();
    let row = initial ?? (await requireActiveTicketWorkspace(database, ticketID));
    if (row.workspaceID && hub.connected(row.workspaceID))
      return { ...row, workspaceID: row.workspaceID };
    const started = await runtime.startPersisted(ticketID, userID);
    row = await requireActiveTicketWorkspace(database, ticketID, runtime, {
      includeRuntimeState: true,
    });
    if (!started && row.workspaceState === "unknown")
      throw new CommandError(
        "unavailable",
        "Wake the Ticket Workspace before handing back so human edits can be committed cleanly.",
      );
    const workspaceID = row.workspaceID;
    if (!workspaceID) throw new CommandError("unavailable", "Ticket Workspace was not created");
    const ready = await waitForRuntimeCondition({
      workspaceID,
      hub,
      signal,
      timeoutMS: nativeLifecycleWindowMS,
      initialDelayMS: 500,
      check: async () => {
        if (!options.authorized() || signal.aborted) return "stop";
        row = await requireActiveTicketWorkspace(database, ticketID, runtime, {
          includeRuntimeState: true,
        });
        if (row.workspaceID !== workspaceID)
          throw new CommandError("conflict", "The Ticket Workspace changed before dispatch");
        if (row.workspaceState === "failed" || row.workspaceState === "stopped")
          throw new CommandError(
            "unavailable",
            "Ticket Workspace ended before the coding agent became ready",
          );
        return row.workspaceState === "ready" && hub.connected(workspaceID) ? "done" : "wait";
      },
    });
    signal.throwIfAborted();
    if (!ready) throw new CommandError("unavailable", "Ticket Workspace startup was not confirmed");
    return { ...row, workspaceID };
  }

  const push = (
    row: TicketWorkspaceRow & { workspaceID: string },
    input: {
      operationId: string;
      expectedPrepareSha: string;
      expectedPushSha?: string;
      commitMessage: string;
      authorName: string;
      authorEmail: string;
    },
  ) =>
    prepareAndPushChangeCommit((id, op) => hub.parentOperation(id, op), {
      ...input,
      attemptID: row.workspaceID,
      prepareAction: "git-prepare-commit",
      mergeParentSha: "",
      branch: row.branchName as string,
      repositoryURL: substrateRepositoryCloneURL(row.repositoryURL, row.workspaceSpec),
      binding: row.workspaceSpec,
    });

  async function commitRun(
    run: ActiveRun,
    workspaceID: string,
  ): Promise<{ committed: boolean; summary?: string }> {
    if (!options.authorized() || !run.changeId || run.abort.signal.aborted)
      return { committed: false };
    const row = await readTicketWorkspace(database, run.changeId);
    if (!row || row.workspaceID !== workspaceID || !row.branchName || !row.baseSHA)
      return { committed: false };
    const expectedHead = row.headSHA ?? row.baseSHA;
    let commitSHA: string;
    try {
      commitSHA = await push(
        { ...row, workspaceID },
        {
          operationId: run.id,
          expectedPrepareSha: expectedHead,
          commitMessage: row.ticketTitle,
          authorName: "Kabiro",
          authorEmail: "kabiro@localhost",
        },
      );
    } catch (cause) {
      const noChanges =
        cause instanceof RuntimeParentOperationError &&
        cause.action === "git-prepare-commit" &&
        cause.message === NO_CHANGES_TO_COMMIT;
      if (!noChanges) throw cause;
      return { committed: false, summary: noChangesSummary(row.headSHA) };
    }
    const receipt = await buildExecutionProvenanceIn(database.db, {
      runId: run.id,
      kind: run.kind === "repair" ? "repair" : "build",
      commitSha: commitSHA,
      userId: run.userId,
      modelId: run.modelId,
      connectionId: run.modelConnection?.connectionID ?? null,
      skillRevisionIds: run.skillRevisionIds,
    }).catch((cause) => {
      reportFailure("Execution provenance capture failed", { ticketId: run.changeId })(cause);
      return null;
    });
    // Do not abort between push and CAS. Cancellation revokes durable admission, and
    // the CAS reports that conflict while preserving the current Ticket head.
    await commitAndAdvanceTicketHead(database.db, {
      ticketID: run.changeId,
      expectedHead,
      commitSHA,
      receipt,
      admissionID: run.id,
    });
    options.committed(run.changeId);
    return { committed: true };
  }

  async function syncHumanEditsBeforeAgentTurn(
    ticketID: string,
    userID: string,
    commitMessage?: string,
  ) {
    const initial = await requireActiveTicketWorkspace(database, ticketID);
    if (initial.humanControl && initial.humanControl.userId !== userID)
      throw new CommandError(
        "conflict",
        `${initial.humanControl.userName} currently has control of this Ticket Workspace.`,
      );
    if (!initial.workspaceID || !initial.branchName || !initial.baseSHA) return;
    const row = await waitForReadyTicketWorkspace(ticketID, userID, options.signal, initial);
    const branch = row.branchName as string;
    options.onControlChanged?.(row.workspaceID, null);
    const status = await readWorkspaceGitStatus(hub, row.workspaceID, branch);
    const expectedHead = row.headSHA ?? (row.baseSHA as string);
    if (!status.files.length && (!status.head || status.head === expectedHead)) return;
    const author = await readDeveloperAuthor(database.db, userID);
    const commitSHA = await pushWorkspaceEdits(
      hub,
      {
        attemptID: row.workspaceID,
        operationId: crypto.randomUUID(),
        prepareAction: "git-prepare-commit",
        expectedPrepareSha: status.head || expectedHead,
        expectedPushSha: expectedHead,
        commitMessage: commitMessage?.trim() || "Human edits before handback",
        authorName: author.name,
        authorEmail: author.email,
        branch,
        repositoryURL: substrateRepositoryCloneURL(row.repositoryURL, row.workspaceSpec),
        binding: row.workspaceSpec,
      },
      status,
    );
    await commitAndAdvanceTicketHead(database.db, {
      ticketID,
      expectedHead,
      commitSHA,
      userID,
      receipt: personalExecutionReceipt(`handover:${commitSHA.slice(0, 12)}`, commitSHA, userID),
    });
    const files = status.files
      .slice(0, 20)
      .map((file) => file.path)
      .join(", ");
    return `Human developer ${author.name} committed edits (${commitSHA.slice(0, 12)}) before handing back.${files ? `\nFiles: ${files}${status.files.length > 20 ? ", …" : ""}` : ""}\nInspect \`git show ${commitSHA.slice(0, 12)}\` if needed and build cleanly on top of these changes.`;
  }

  async function commitCheckpointRewind(
    ticketID: string,
    userID: string,
    row: TicketWorkspaceRow & { workspaceID: string; branchName: string; headSHA: string },
  ) {
    const status = await readWorkspaceGitStatus(hub, row.workspaceID, row.branchName);
    if (!status.files.length) return;
    const author = await readDeveloperAuthor(database.db, userID);
    const commitSHA = await push(row, {
      operationId: crypto.randomUUID(),
      expectedPrepareSha: status.head || row.headSHA,
      expectedPushSha: row.headSHA,
      commitMessage: "Rewind to checkpoint",
      authorName: author.name,
      authorEmail: author.email,
    });
    await commitAndAdvanceTicketHead(database.db, {
      ticketID,
      expectedHead: row.headSHA,
      commitSHA,
      userID,
      receipt: personalExecutionReceipt(`rewind:${commitSHA.slice(0, 12)}`, commitSHA, userID),
    });
    options.committed(ticketID);
  }
  return {
    commitRun,
    waitForReadyTicketWorkspace,
    syncHumanEditsBeforeAgentTurn,
    commitCheckpointRewind,
  };
}
