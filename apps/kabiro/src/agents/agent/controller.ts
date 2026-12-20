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
import { earlierSubmissionUnchanged, noChangesToSubmit } from "./candidate";
import { createAgentDispatcher } from "./controller-dispatch";
import { createAgentMonitor } from "./controller-monitor";
import {
  type AgentActivity,
  type AgentBrowser,
  type AgentCandidates,
  bounded,
  type Database,
  type PreparedRun,
  type PromptRecord,
  type RuntimeController,
  readableError,
  type TurnMcpBinding,
} from "./controller-types";
import { createAgentViews } from "./controller-views";
import { createAttemptOpenCodeClient, createOpenCodeEvents } from "./opencode-adapter";
import { prepareBuildRun, prepareBuildRunIn, prepareReviewRun } from "./prepare-run";
import { createSessionArchives } from "./session-archive";
import { createChangeAgentStop } from "./stop";

type ActivityListener = {
  notify(): void;
  attemptID?: string | undefined;
  detach?: (() => void) | undefined;
};

function createAgentCandidates(
  database: Database,
  hub: RuntimeHub,
  isClosed: () => boolean,
): AgentCandidates {
  const committedListeners = new Set<(changeID: string) => void>();

  async function handleCommitFailure(ticketID: string, headSHA: string | null, cause: unknown) {
    const noChanges =
      cause instanceof RuntimeParentOperationError &&
      cause.action === "git-prepare-commit" &&
      cause.message === NO_CHANGES_TO_COMMIT;
    const detail = noChanges
      ? noChangesToSubmit + (headSHA ? earlierSubmissionUnchanged : "")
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

  return {
    onCommitted(listener) {
      committedListeners.add(listener);
      return () => committedListeners.delete(listener);
    },
    async commitRun(run: ActiveRun, workspaceID: string) {
      if (isClosed() || !run.changeId) return { committed: false };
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
            username: process.env["KABIRO_FORGEJO_OWNER"] ?? "kabiro",
            password: process.env["KABIRO_FORGEJO_TOKEN"] ?? "",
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
        return handleCommitFailure(ticketID, row.headSHA, cause);
      }
    },
  };
}

function createAgentActivity(hub: RuntimeHub, browser: AgentBrowser | undefined): AgentActivity {
  const observationController = new AbortController();
  const nativeEvents = createOpenCodeEvents((id) => createAttemptOpenCodeClient(hub, id));
  const activityListeners = new Map<string, Set<ActivityListener>>();
  const background = new Set<Promise<void>>();
  let closed = false;

  const notifyActivity = (changeID?: string) => {
    const groups = changeID ? [activityListeners.get(changeID)] : activityListeners.values();
    for (const set of groups) for (const l of set ?? []) l.notify();
  };

  return {
    isClosed: () => closed,
    signal: observationController.signal,
    notifyActivity,
    bindActivity(changeID, attemptID) {
      if (closed) return;
      for (const listener of activityListeners.get(changeID) ?? []) {
        if (listener.attemptID === attemptID) continue;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const clear = () => {
          if (timer) clearTimeout(timer);
          timer = undefined;
        };
        const rawDetach = attemptID
          ? nativeEvents.subscribe(attemptID, (type) => {
              if (type.endsWith(".delta") || type === "session.tool.progress") {
                if (!timer) {
                  timer = setTimeout(() => {
                    timer = undefined;
                    listener.notify();
                  }, 350);
                  timer.unref?.();
                }
                return;
              }
              clear();
              listener.notify();
            })
          : undefined;
        listener.detach?.();
        listener.attemptID = attemptID;
        listener.detach = rawDetach
          ? () => {
              clear();
              rawDetach();
            }
          : undefined;
      }
    },
    subscribeActivity(changeID, notify) {
      if (closed) return () => {};
      const set = activityListeners.get(changeID) ?? new Set<ActivityListener>();
      const listener: ActivityListener = { notify };
      set.add(listener);
      activityListeners.set(changeID, set);
      return () => {
        listener.detach?.();
        set.delete(listener);
        if (!set.size) activityListeners.delete(changeID);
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
      observationController.abort();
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
  browser?: AgentBrowser,
  models?: {
    settings?: ReturnType<typeof createModelSettingsController>;
    connections?: ReturnType<typeof createModelConnections>;
    allowedOrigins?: readonly string[];
  },
  mcpBinding?: TurnMcpBinding,
) {
  const activity = createAgentActivity(hub, browser);
  const usageJournal = createRecordedOpenCodeUsage(database);
  const archives = createSessionArchives(database, (id) => createAttemptOpenCodeClient(hub, id));
  const modelSettings = models?.settings ?? createModelSettingsController(database);
  const modelConnections =
    models?.connections ??
    createDefaultModelConnections(database, {
      ...(models?.allowedOrigins ? { allowedOrigins: models.allowedOrigins } : {}),
    });
  const buildRunOptions = {
    model: (sql: DbExecutor, context: { projectID: string; userID: string; personal?: boolean }) =>
      modelSettings.resolve("build", sql, context),
    resolveConnection: (sql: DbExecutor) => modelConnections.reference("build", sql),
    ...(mcpBinding ? { mcpBinding } : {}),
  };
  const stop = createChangeAgentStop(database, hub);
  const resolveReviewModel = async (
    sql: DbExecutor,
    context: { projectID: string; userID: string },
  ) => {
    const modelId = await modelSettings.resolve("build", sql, { ...context, personal: false });
    const modelConnection = await modelConnections.reference("build", sql);
    return { modelId, ...(modelConnection ? { modelConnection } : {}) };
  };
  const candidates = createAgentCandidates(database, hub, activity.isClosed);

  const promptHistory = new Map<string, PromptRecord[]>();
  const staged = new Map<string, PreparedRun>();
  const promptsFor = (changeID: string): readonly PromptRecord[] =>
    promptHistory.get(changeID) ?? [];
  const promptInputsFor = (changeID: string, sessionID: string) =>
    new Map(
      promptsFor(changeID)
        .filter((p) => p.sessionID === sessionID)
        .map((p) => [p.promptID, p.bootstrap ? null : p.text]),
    );

  const monitor = createAgentMonitor({ database, hub, usageJournal, activity });
  const dispatcher = createAgentDispatcher({
    database,
    hub,
    runtime,
    browser,
    usageJournal,
    archives,
    candidates,
    activity,
    promptInputsFor,
    observeRun: monitor.observeRun,
  });
  const views = createAgentViews({ database, hub, archives, activity, promptsFor });

  function launchPrepared(prepared: PreparedRun) {
    if (activity.isClosed()) throw new Error("Agent controller is closed");
    if (!activeRuns.start(prepared.run))
      throw new CommandError("conflict", "The Change Agent already owns active Build work");
    const list = promptHistory.get(prepared.intent.changeID) ?? [];
    list.push({
      commandID: prepared.run.commandId,
      sessionID: prepared.intent.sessionID,
      promptID: prepared.intent.promptID,
      bootstrap: prepared.intent.bootstrap,
      text: prepared.intent.userText,
      at: prepared.run.startedAt,
    });
    if (list.length > 100) list.splice(0, list.length - 100);
    promptHistory.set(prepared.intent.changeID, list);
    const work = dispatcher.execute(prepared.run, prepared.intent);
    prepared.run.done = work;
    activity.run(work, prepared.intent.changeID);
    return prepared.run.id;
  }

  const runDirect = async (changeID: string, prepare: () => Promise<PreparedRun>) => {
    if (activity.isClosed()) throw new Error("Agent controller is closed");
    return views.get(changeID, launchPrepared(await prepare()));
  };

  async function stageIn(tx: DbExecutor, changeID: string, prepare: () => Promise<PreparedRun>) {
    if (activity.isClosed()) throw new Error("Agent controller is closed");
    const prepared = await prepare();
    await tx
      .update(ticket)
      .set({ deliveryState: "building", deliveryError: null, updatedAt: query`now()` })
      .where(eq(ticket.id, changeID));
    staged.set(changeID, prepared);
    return prepared;
  }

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
      contextID?: string,
    ) =>
      runDirect(changeID, () =>
        prepareBuildRun(
          database,
          changeID,
          userID,
          {
            kind: "change-start",
            commandId,
            ...(codingReasoning ? { codingReasoning } : {}),
            ...(contextID ? { contextId: contextID } : {}),
          },
          buildRunOptions,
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
        id: (
          await stageIn(tx, changeID, () =>
            prepareBuildRunIn(
              database,
              tx,
              changeID,
              userID,
              { kind: "change-start", commandId, ...(codingReasoning ? { codingReasoning } : {}) },
              buildRunOptions,
            ),
          )
        ).run.id,
      },
      replayed: false,
    }),
    prompt: (
      changeID: string,
      text: string,
      userID: string,
      commandId: string,
      repair = false,
      contextID?: string,
    ) =>
      runDirect(changeID, () =>
        prepareBuildRun(
          database,
          changeID,
          userID,
          {
            kind: repair ? "change-repair" : "change-prompt",
            commandId,
            text,
            ...(contextID ? { contextId: contextID } : {}),
          },
          buildRunOptions,
        ),
      ),
    admitPromptIn: async (
      tx: DbExecutor,
      changeID: string,
      userID: string,
      text: string,
      commandId: string,
    ) =>
      (
        await stageIn(tx, changeID, () =>
          prepareBuildRunIn(
            database,
            tx,
            changeID,
            userID,
            { kind: "change-prompt", commandId, text },
            buildRunOptions,
          ),
        )
      ).run.id,
    onCandidateCommitted: candidates.onCommitted,
    onCommitted: candidates.onCommitted,
    review: (changeID: string, reviewID: string, userID: string) =>
      runDirect(changeID, () =>
        prepareReviewRun(database, changeID, reviewID, userID, resolveReviewModel),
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
