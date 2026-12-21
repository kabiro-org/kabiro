import { and, eq, inArray, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { project, ticket, verification, workspace } from "#db/schema";
import type { CodingReasoning } from "#domain/models";
import { RuntimeParentOperationError, substrateRepositoryCloneURL } from "#domain/runtime";
import {
  NO_CHANGES_TO_COMMIT,
  prepareAndPushChangeCommit,
  type RuntimeHub,
} from "../../coding/runtime/api";
import { reportFailure } from "../../platform/server/failure-log";
import { createRecordedOpenCodeUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { type ActiveRun, activeRuns } from "../active-runs";
import {
  createDefaultModelConnections,
  type createModelConnections,
  createModelSettingsController,
} from "../models/api";
import type { createBuildBrowserController } from "./browser-controller";
import { createAgentDispatcher } from "./controller-dispatch";
import {
  type AgentActivity,
  bounded,
  type Database,
  type PreparedRun,
  type RuntimeController,
  readableError,
} from "./controller-types";
import { createAgentViews } from "./controller-views";
import { createAttemptOpenCodeClient, createOpenCodeEvents } from "./opencode-adapter";
import {
  type BuildRunInput,
  prepareBuildRun,
  prepareBuildRunIn,
  prepareReviewRun,
} from "./prepare-run";
import { createSessionArchives } from "./session-archive";
import { createChangeAgentStop } from "./stop";

function createAgentActivity(
  hub: RuntimeHub,
  browser: ReturnType<typeof createBuildBrowserController> | undefined,
): AgentActivity {
  const observation = new AbortController();
  const nativeEvents = createOpenCodeEvents((id) => createAttemptOpenCodeClient(hub, id));
  const listeners = new Map<string, Set<() => void>>();
  const bindings = new Map<string, { attemptID: string; detach: () => void }>();
  const background = new Set<Promise<void>>();
  let closed = false;

  const notifyActivity = (changeID?: string) => {
    for (const set of changeID ? [listeners.get(changeID)] : listeners.values())
      for (const fn of set ?? []) fn();
  };
  const unbind = (changeID: string) => {
    bindings.get(changeID)?.detach();
    bindings.delete(changeID);
  };

  return {
    isClosed: () => closed,
    signal: observation.signal,
    notifyActivity,
    bindActivity(changeID, attemptID) {
      if (closed || !listeners.get(changeID)?.size) return;
      if (bindings.get(changeID)?.attemptID === attemptID) return;
      unbind(changeID);
      if (!attemptID) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clear = () => {
        clearTimeout(timer);
        timer = undefined;
      };
      const raw = nativeEvents.subscribe(attemptID, (type) => {
        if (type.endsWith(".delta") || type === "session.tool.progress") {
          if (!timer) {
            timer = setTimeout(() => {
              timer = undefined;
              notifyActivity(changeID);
            }, 350);
            timer.unref?.();
          }
          return;
        }
        clear();
        notifyActivity(changeID);
      });
      bindings.set(changeID, {
        attemptID,
        detach: () => {
          clear();
          raw();
        },
      });
    },
    subscribeActivity(changeID, notify) {
      if (closed) return () => {};
      const set = listeners.get(changeID) ?? new Set<() => void>();
      set.add(notify);
      listeners.set(changeID, set);
      return () => {
        set.delete(notify);
        if (!set.size) {
          listeners.delete(changeID);
          unbind(changeID);
        }
      };
    },
    subscribeAttemptEvents: (attemptID, listener) => nativeEvents.subscribe(attemptID, listener),
    run(work, changeID) {
      background.add(work);
      void work.catch(reportFailure("Background agent work")).finally(() => {
        background.delete(work);
        if (changeID) notifyActivity(changeID);
      });
    },
    async shutdown() {
      closed = true;
      observation.abort();
      for (const id of [...bindings.keys()]) unbind(id);
      await nativeEvents.shutdown();
      while (background.size) await Promise.allSettled([...background]);
      await browser?.recover();
    },
  };
}

export function createAgentController(
  database: Database,
  hub: RuntimeHub,
  runtime: RuntimeController,
  browser?: ReturnType<typeof createBuildBrowserController>,
  models?: {
    settings?: ReturnType<typeof createModelSettingsController>;
    connections?: ReturnType<typeof createModelConnections>;
    allowedOrigins?: readonly string[];
  },
) {
  const activity = createAgentActivity(hub, browser);
  const usageJournal = createRecordedOpenCodeUsage(database);
  const archives = createSessionArchives(database, (id) => createAttemptOpenCodeClient(hub, id));
  const modelSettings = models?.settings ?? createModelSettingsController(database);
  const modelConnections =
    models?.connections ??
    createDefaultModelConnections(database, {
      ...(models?.allowedOrigins && { allowedOrigins: models.allowedOrigins }),
    });
  const buildOpts = {
    model: (sql: DbExecutor, context: { projectID: string; userID: string; personal?: boolean }) =>
      modelSettings.resolve("build", sql, context),
    resolveConnection: (sql: DbExecutor) => modelConnections.reference("build", sql),
  };
  const stop = createChangeAgentStop(database, hub);
  const committedListeners = new Set<(changeID: string) => void>();
  const onCommitted = (listener: (changeID: string) => void) => {
    committedListeners.add(listener);
    return () => committedListeners.delete(listener);
  };

  async function failCommit(ticketID: string, headSHA: string | null, cause: unknown) {
    const noChanges =
      cause instanceof RuntimeParentOperationError &&
      cause.action === "git-prepare-commit" &&
      cause.message === NO_CHANGES_TO_COMMIT;
    const detail = noChanges
      ? `This turn changed no files, so there is nothing new to submit.${headSHA ? " The earlier submission is unchanged." : ""}`
      : bounded(readableError(cause), 2_000);
    await database.db
      .update(ticket)
      .set({
        deliveryState: noChanges ? (headSHA ? "verifying" : null) : "failed",
        deliveryError: detail,
        updatedAt: query`now()`,
      })
      .where(eq(ticket.id, ticketID));
    await notifyChangeById(database.db, ticketID);
    if (!noChanges) throw cause;
    return { committed: false, summary: detail };
  }

  async function commitRun(run: ActiveRun, workspaceID: string) {
    if (activity.isClosed() || !run.changeId) return { committed: false };
    const ticketID = run.changeId;
    const [row] = await database.db
      .select({
        branchName: ticket.branchName,
        baseSHA: ticket.baseSha,
        headSHA: ticket.headSha,
        ticketTitle: ticket.title,
        repositoryURL: project.repositoryUrl,
        workspaceSpec: workspace.spec,
      })
      .from(ticket)
      .innerJoin(project, eq(project.id, ticket.projectId))
      .innerJoin(workspace, and(eq(workspace.id, workspaceID), eq(workspace.ticketId, ticket.id)))
      .where(eq(ticket.id, ticketID))
      .limit(1);
    if (!row?.branchName || !row.baseSHA) return { committed: false };
    const expectedParentSHA = row.headSHA ?? row.baseSHA;
    try {
      const commitSHA = await prepareAndPushChangeCommit(
        (attemptID, op) => hub.parentOperation(attemptID, op),
        {
          attemptID: workspaceID,
          operationId: run.id,
          prepareAction: "git-prepare-commit",
          expectedPrepareSha: expectedParentSHA,
          mergeParentSha: "",
          commitMessage: row.ticketTitle,
          authorName: "Kabiro",
          authorEmail: "kabiro@localhost",
          branch: row.branchName,
          repositoryURL: substrateRepositoryCloneURL(row.repositoryURL, row.workspaceSpec),
          binding: row.workspaceSpec,
        },
      );
      const [committed] = await database.db
        .update(ticket)
        .set({
          headSha: commitSHA,
          deliveryState: "verifying",
          deliveryError: null,
          updatedAt: query`now()`,
        })
        .where(
          and(
            eq(ticket.id, ticketID),
            query`COALESCE(${ticket.headSha}, ${ticket.baseSha}) = ${expectedParentSHA}`,
          ),
        )
        .returning({ id: ticket.id });
      if (!committed) return { committed: false };
      await notifyChangeById(database.db, ticketID);
      for (const listener of committedListeners) listener(ticketID);
      return { committed: true };
    } catch (cause) {
      return failCommit(ticketID, row.headSHA, cause);
    }
  }

  const staged = new Map<string, PreparedRun>();
  const dispatcher = createAgentDispatcher({
    database,
    hub,
    runtime,
    browser,
    usageJournal,
    archives,
    commitRun,
    activity,
  });
  const views = createAgentViews({ database, hub, archives, activity });

  function launchPrepared(prepared: PreparedRun) {
    if (activity.isClosed()) throw new Error("Agent controller is closed");
    if (!activeRuns.start(prepared.run))
      throw new CommandError("conflict", "The Change Agent already owns active Build work");
    const work = dispatcher.execute(prepared.run, prepared.intent);
    prepared.run.done = work;
    activity.run(work, prepared.run.changeId ?? undefined);
    return prepared.run.id;
  }

  const runDirect = async (changeID: string, prepare: () => Promise<PreparedRun>) => {
    if (activity.isClosed()) throw new Error("Agent controller is closed");
    return views.get(changeID, launchPrepared(await prepare()));
  };
  const stageBuildIn = async (
    tx: DbExecutor,
    changeID: string,
    userID: string,
    input: BuildRunInput,
  ) => {
    if (activity.isClosed()) throw new Error("Agent controller is closed");
    const prepared = await prepareBuildRunIn(database, tx, changeID, userID, input, buildOpts);
    await tx
      .update(ticket)
      .set({ deliveryState: "building", deliveryError: null, updatedAt: query`now()` })
      .where(eq(ticket.id, changeID));
    staged.set(changeID, prepared);
    return prepared.run.id;
  };

  return {
    shutdown: activity.shutdown,
    subscribeActivity: activity.subscribeActivity,
    runtimeActivityChanged: (changeID?: string) => activity.notifyActivity(changeID),
    async recover() {
      const stuck = await database.db
        .update(ticket)
        .set({
          deliveryState: "failed",
          deliveryError:
            "Execution was interrupted by a server restart. Send a message to continue.",
          updatedAt: query`now()`,
        })
        .where(inArray(ticket.deliveryState, ["building", "reviewing"]))
        .returning({ id: ticket.id });
      await database.db
        .update(verification)
        .set({ reviewState: "incomplete", updatedAt: query`now()` })
        .where(eq(verification.reviewState, "running"));
      for (const row of stuck) await notifyChangeById(database.db, row.id).catch(() => {});
    },
    async dispatchPending(options?: { changeID?: string; attemptID?: string }): Promise<boolean> {
      if (activity.isClosed()) return false;
      if (options?.changeID) {
        const pending = staged.get(options.changeID);
        if (!pending) return false;
        staged.delete(options.changeID);
        launchPrepared(pending);
        return true;
      }
      if (!staged.size) return false;
      const entries = [...staged.values()];
      staged.clear();
      for (const pending of entries) launchPrepared(pending);
      return true;
    },
    start: (
      changeID: string,
      userID: string,
      commandId: string,
      codingReasoning?: CodingReasoning,
    ) =>
      runDirect(changeID, () =>
        prepareBuildRun(
          database,
          changeID,
          userID,
          { kind: "change-start", commandId, ...(codingReasoning && { codingReasoning }) },
          buildOpts,
        ),
      ),
    admitStartIn: async (
      tx: DbExecutor,
      changeID: string,
      userID: string,
      commandId: string,
      codingReasoning?: CodingReasoning,
    ) => ({
      turn: {
        id: await stageBuildIn(tx, changeID, userID, {
          kind: "change-start",
          commandId,
          ...(codingReasoning && { codingReasoning }),
        }),
      },
      replayed: false,
    }),
    prompt: (changeID: string, text: string, userID: string, commandId: string, repair = false) =>
      runDirect(changeID, () =>
        prepareBuildRun(
          database,
          changeID,
          userID,
          { kind: repair ? "change-repair" : "change-prompt", commandId, text },
          buildOpts,
        ),
      ),
    admitPromptIn: (
      tx: DbExecutor,
      changeID: string,
      userID: string,
      text: string,
      commandId: string,
    ) => stageBuildIn(tx, changeID, userID, { kind: "change-prompt", commandId, text }),
    onCandidateCommitted: onCommitted,
    review: (changeID: string, reviewID: string, userID: string) =>
      runDirect(changeID, () =>
        prepareReviewRun(database, changeID, reviewID, userID, async (sql, context) => {
          const [modelId, modelConnection] = await Promise.all([
            modelSettings.resolve("build", sql, { ...context, personal: false }),
            modelConnections.reference("build", sql),
          ]);
          return { modelId, ...(modelConnection && { modelConnection }) };
        }),
      ),
    async stop(changeID: string) {
      staged.delete(changeID);
      const stoppedRun = await stop.persist(changeID);
      activity.notifyActivity(changeID);
      await browser?.closeChange(changeID);
      await stop.confirm(changeID, stoppedRun).catch(() => {});
      return views.get(changeID);
    },
    get: views.get,
  };
}
