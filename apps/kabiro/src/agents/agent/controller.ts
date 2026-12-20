import { and, eq, exists, inArray, isNotNull, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { agentTurn, change, project, runtimeAttempt, ticket } from "#db/schema";
import type { CodingReasoning } from "#domain/models";
import { RuntimeParentOperationError, substrateRepositoryCloneURL } from "#domain/runtime";
import {
  NO_CHANGES_TO_COMMIT,
  prepareAndPushChangeCommit,
  type RuntimeHub,
} from "../../coding/runtime/api";
import { reportFailure } from "../../platform/server/failure-log";
import { createRecordedOpenCodeUsage } from "../../platform/usage/api";
import {
  createDefaultModelConnections,
  type createModelConnections,
  createModelSettingsController,
} from "../models/api";
import { createAgentTurnStore, type TurnMcpBinding } from "../turn-authority/api";
import { earlierSubmissionUnchanged, noChangesToSubmit } from "./candidate";
import { createChangeAdmission } from "./change-admission";
import { createAgentDispatcher } from "./controller-dispatch";
import { createAgentMonitor } from "./controller-monitor";
import {
  type AgentActivity,
  type AgentBrowser,
  type AgentCandidates,
  bounded,
  type Database,
  type RuntimeController,
  readableError,
} from "./controller-types";
import { createAgentViews } from "./controller-views";
import { createAttemptOpenCodeClient, createOpenCodeEvents } from "./opencode-adapter";
import { createReviewAdmission } from "./review-admission";
import { createSessionArchives } from "./session-archive";
import { createChangeAgentStop } from "./stop";

type ActivityListener = { notify(): void; attemptID?: string; detach?: () => void };

function createAgentCandidates(
  database: Database,
  hub: RuntimeHub,
  isClosed: () => boolean,
): AgentCandidates {
  const committing = new Map<string, Promise<void>>();
  const turns = createAgentTurnStore(database);
  const waitingSession = (
    db: DbExecutor,
    target: { id: string; changeID: string; attemptID: string },
    requireCurrent = false,
  ) =>
    and(
      eq(change.id, target.changeID),
      eq(change.sessionState, "waiting"),
      eq(change.sessionActiveTurnId, target.id),
      eq(change.sessionRuntimeAttemptId, target.attemptID),
      requireCurrent ? eq(change.runtimeAttemptId, target.attemptID) : undefined,
      exists(
        db
          .select({ id: agentTurn.id })
          .from(agentTurn)
          .where(
            and(
              eq(agentTurn.id, target.id),
              isNotNull(agentTurn.codingPromptId),
              eq(agentTurn.codingRuntimeAttemptId, target.attemptID),
              eq(agentTurn.codingSessionId, change.opencodeSessionId),
            ),
          ),
      ),
    );

  const committedListeners = new Set<(changeID: string) => void>();

  async function performCommit(turnID: string) {
    if (isClosed()) return;
    const [row] = await database.db
      .select({
        id: agentTurn.id,
        changeID: change.id,
        attemptID: runtimeAttempt.id,
        branchName: change.branchName,
        baseSHA: change.baseSha,
        headSHA: change.headSha,
        mergeParentSHA: change.integrationConflictBaseSha,
        ticketTitle: ticket.title,
        repositoryURL: project.repositoryUrl,
        nativeIntent: runtimeAttempt.spec,
      })
      .from(agentTurn)
      .innerJoin(change, eq(change.id, agentTurn.changeId))
      .innerJoin(ticket, eq(ticket.id, change.ticketId))
      .innerJoin(project, eq(project.id, change.projectId))
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, change.runtimeAttemptId))
      .where(
        and(
          eq(agentTurn.id, turnID),
          eq(agentTurn.state, "completed"),
          eq(change.sessionActiveTurnId, turnID),
          eq(change.sessionState, "waiting"),
        ),
      );
    if (!row) return;
    const expectedParentSHA = row.headSHA ?? row.baseSHA;
    const mergeParentSha = row.mergeParentSHA ?? "";
    const target = { id: row.id, changeID: row.changeID, attemptID: row.attemptID };
    try {
      const commitSHA = await prepareAndPushChangeCommit(
        (attemptID, op) => hub.parentOperation(attemptID, op),
        {
          attemptID: row.attemptID,
          operationId: row.id,
          prepareAction: "git-prepare-commit",
          expectedPrepareSha: expectedParentSHA,
          mergeParentSha,
          commitMessage: row.ticketTitle,
          authorName: "Kabiro",
          authorEmail: "kabiro@localhost",
          branch: row.branchName,
          repositoryURL: substrateRepositoryCloneURL(row.repositoryURL, row.nativeIntent),
          username: process.env["KABIRO_FORGEJO_OWNER"] ?? "kabiro",
          password: process.env["KABIRO_FORGEJO_TOKEN"] ?? "",
        },
      );
      let didCommit = false;
      await turns.observeCommit(row.id, async (tx) => {
        await tx
          .update(agentTurn)
          .set({
            committedSha: commitSHA,
            committedAt: query`now()`,
          })
          .where(eq(agentTurn.id, row.id));
        const [committed] = await tx
          .update(change)
          .set({
            headSha: commitSHA,
            submittedCommitSha: commitSHA,
            failure: null,
            ...(mergeParentSha ? { integrationBaseSha: mergeParentSha } : {}),
            sessionState: "committed",
            committedAt: query`now()`,
            commitSource: "agent",
            integrationConflictBaseSha: null,
            sessionLastError: null,
            sessionUpdatedAt: query`now()`,
          })
          .where(
            and(
              waitingSession(tx, target, true),
              inArray(change.state, ["starting", "active"]),
              query`COALESCE(${change.headSha}, ${change.baseSha}) = ${expectedParentSHA}`,
            ),
          )
          .returning({ id: change.id });
        if (committed) {
          didCommit = true;
          await notifyChangeById(tx, row.changeID);
        }
      });
      if (didCommit) for (const listener of committedListeners) listener(row.changeID);
    } catch (cause) {
      if (
        cause instanceof RuntimeParentOperationError &&
        cause.action === "git-prepare-commit" &&
        cause.message === NO_CHANGES_TO_COMMIT
      ) {
        const diagnostic = noChangesToSubmit + (row.headSHA ? earlierSubmissionUnchanged : "");
        await turns.observeCommit(row.id, async (tx) => {
          await tx
            .update(agentTurn)
            .set({
              emptyCommitSummary: diagnostic,
            })
            .where(eq(agentTurn.id, row.id));
          const [waited] = await tx
            .update(change)
            .set({
              sessionState: "waiting",
              sessionLastError: diagnostic,
              sessionUpdatedAt: query`now()`,
            })
            .where(waitingSession(tx, target))
            .returning({ id: change.id });
          if (waited) await notifyChangeById(tx, row.changeID);
        });
        return;
      }
      const detail = bounded(readableError(cause), 2_000);
      await turns.observeCommit(row.id, async (tx) => {
        const [failed] = await tx
          .update(change)
          .set({
            failure: detail,
            sessionState: "failed",
            submittedCommitSha: null,
            sessionLastError: detail,
            sessionUpdatedAt: query`now()`,
          })
          .where(waitingSession(tx, target, true))
          .returning({ id: change.id });
        if (failed) await notifyChangeById(tx, row.changeID);
      });
    }
  }

  return {
    onCommitted(listener: (changeID: string) => void) {
      committedListeners.add(listener);
      return () => committedListeners.delete(listener);
    },
    async commitTurn(turnID: string) {
      if (isClosed()) return;
      const existing = committing.get(turnID);
      if (existing) return existing;
      const work = performCommit(turnID).finally(() => {
        if (committing.get(turnID) === work) committing.delete(turnID);
      });
      committing.set(turnID, work);
      await work;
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
    if (changeID) {
      for (const l of activityListeners.get(changeID) ?? []) l.notify();
      return;
    }
    for (const listeners of activityListeners.values()) for (const l of listeners) l.notify();
  };

  return {
    isClosed: () => closed,
    signal: observationController.signal,
    notifyActivity,
    bindActivity(changeID: string, attemptID?: string) {
      if (closed) return;
      for (const listener of activityListeners.get(changeID) ?? []) {
        if (listener.attemptID === attemptID) continue;
        let deltaTimer: ReturnType<typeof setTimeout> | undefined;
        const onEvent = (type: string) => {
          if (type.endsWith(".delta") || type === "session.tool.progress") {
            if (!deltaTimer) {
              deltaTimer = setTimeout(() => {
                deltaTimer = undefined;
                listener.notify();
              }, 350);
              deltaTimer.unref?.();
            }
            return;
          }
          if (deltaTimer) {
            clearTimeout(deltaTimer);
            deltaTimer = undefined;
          }
          listener.notify();
        };
        const rawDetach = attemptID ? nativeEvents.subscribe(attemptID, onEvent) : undefined;
        const detach = rawDetach
          ? () => {
              if (deltaTimer) {
                clearTimeout(deltaTimer);
                deltaTimer = undefined;
              }
              rawDetach();
            }
          : undefined;
        listener.detach?.();
        if (attemptID) listener.attemptID = attemptID;
        else delete listener.attemptID;
        if (detach) listener.detach = detach;
        else delete listener.detach;
      }
    },
    subscribeActivity(changeID: string, notify: () => void) {
      if (closed) return () => {};
      const listeners = activityListeners.get(changeID) ?? new Set<ActivityListener>();
      const listener: ActivityListener = { notify };
      listeners.add(listener);
      activityListeners.set(changeID, listeners);
      return () => {
        listener.detach?.();
        listeners.delete(listener);
        if (!listeners.size) activityListeners.delete(changeID);
      };
    },
    subscribeAttemptEvents: (attemptID, listener) => nativeEvents.subscribe(attemptID, listener),
    run(work: Promise<void>, changeID?: string) {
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
  const turns = createAgentTurnStore(database, mcpBinding);
  const usageJournal = createRecordedOpenCodeUsage(database);
  const archives = createSessionArchives(database, (id) => createAttemptOpenCodeClient(hub, id));
  const modelSettings = models?.settings ?? createModelSettingsController(database);
  const modelConnections =
    models?.connections ??
    createDefaultModelConnections(database, {
      ...(models?.allowedOrigins ? { allowedOrigins: models.allowedOrigins } : {}),
    });
  const admission = createChangeAdmission(
    database,
    (sql, context) => modelSettings.resolve("build", sql, context),
    (sql) => modelConnections.reference("build", sql),
    mcpBinding,
  );
  const stop = createChangeAgentStop(database, hub);
  const admitReview = createReviewAdmission(database, async (sql, context) => {
    const modelId = await modelSettings.resolve("build", sql, { ...context, personal: false });
    const modelConnection = await modelConnections.reference("build", sql);
    return { modelId, ...(modelConnection ? { modelConnection } : {}) };
  });
  const candidates = createAgentCandidates(database, hub, activity.isClosed);
  const shared = { database, hub, browser, turns, admission, usageJournal, activity };
  const monitoring = createAgentMonitor({ ...shared, archives, candidates, stop });
  const dispatcher = createAgentDispatcher({
    ...shared,
    runtime,
    candidates,
    observeTurn: monitoring.observeTurn,
    isMonitoring: monitoring.isMonitoring,
  });
  const views = createAgentViews({ database, hub, archives, activity });

  async function admitAndDispatch(
    changeID: string,
    admit: () => Promise<{ turn: { id: string }; replayed: boolean }>,
  ) {
    if (activity.isClosed()) throw new Error("Agent controller is closed");
    const accepted = await admit();
    if (!accepted.replayed) activity.run(dispatcher.execute(accepted.turn.id), changeID);
    return views.get(changeID, accepted.turn.id);
  }

  return {
    shutdown: activity.shutdown,
    subscribeActivity: activity.subscribeActivity,
    runtimeActivityChanged: (changeID?: string) => activity.notifyActivity(changeID),
    recover: async () => void (await dispatcher.dispatchPending({ recover: true })),
    dispatchPending: dispatcher.dispatchPending,
    start: (
      changeID: string,
      userID: string,
      commandId: string,
      codingReasoning?: CodingReasoning,
      contextID?: string,
    ) =>
      admitAndDispatch(changeID, () =>
        admission.admit(changeID, userID, {
          kind: "change-start",
          commandId,
          ...(codingReasoning ? { codingReasoning } : {}),
          ...(contextID ? { contextId: contextID } : {}),
        }),
      ),
    admitStartIn: (
      tx: DbExecutor,
      changeID: string,
      userID: string,
      commandId: string,
      codingReasoning?: CodingReasoning,
    ) =>
      admission.admitIn(tx, changeID, userID, {
        kind: "change-start",
        commandId,
        ...(codingReasoning ? { codingReasoning } : {}),
      }),
    prompt: (
      changeID: string,
      text: string,
      userID: string,
      commandId: string,
      repair = false,
      contextID?: string,
    ) =>
      admitAndDispatch(changeID, () =>
        admission.admit(changeID, userID, {
          kind: repair ? "change-repair" : "change-prompt",
          commandId,
          text,
          ...(contextID ? { contextId: contextID } : {}),
        }),
      ),
    async admitPromptIn(
      tx: DbExecutor,
      changeID: string,
      userID: string,
      text: string,
      commandId: string,
    ) {
      if (activity.isClosed()) throw new Error("Agent controller is closed");
      return (
        await admission.admitIn(tx, changeID, userID, { kind: "change-prompt", commandId, text })
      ).turn.id;
    },
    onCandidateCommitted: (listener: (changeID: string) => void) =>
      candidates.onCommitted(listener),
    review: (changeID: string, reviewID: string, userID: string) =>
      admitAndDispatch(changeID, () => admitReview(changeID, reviewID, userID)),
    async stop(changeID: string) {
      await stop.persist(changeID);
      activity.notifyActivity(changeID);
      await browser?.closeChange(changeID);
      await stop.confirm(changeID).catch(() => {});
      return views.get(changeID);
    },
    retainedMessages: views.retainedMessages,
    newConversation: views.newConversation,
    get: views.get,
  };
}
