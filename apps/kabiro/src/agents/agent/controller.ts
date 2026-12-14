import { and, eq, inArray } from "drizzle-orm";
import type { DatabaseTransaction } from "#db/client";
import { agentTurn, change as changeTable } from "#db/schema";
import type { CodingReasoning } from "#domain/models";
import type { RuntimeHub } from "../../coding/runtime/api";
import { reportFailure } from "../../platform/server/failure-log";
import { createRecordedOpenCodeUsage } from "../../platform/usage/record-opencode";
import {
  createDefaultModelConnections,
  type createModelConnections,
  createModelSettingsController,
} from "../models/api";
import { createAgentTurnStore, type TurnMcpBinding } from "../turn-authority/api";
import { createAgentCandidates } from "./candidate-agent";
import { createChangeAdmission, createReviewAdmission } from "./change-admission";
import { createAgentDispatcher } from "./controller-dispatch";
import { createAgentMonitor } from "./controller-monitor";
import { createAgentRecovery, createStopReconciler } from "./controller-recovery";
import {
  type AgentActivity,
  type AgentBrowser,
  type Database,
  opencode,
  type RenewExecution,
  type RuntimeController,
} from "./controller-types";
import { createAgentViews } from "./controller-views";
import { createOpenCodeEvents } from "./opencode-events";
import { createSessionArchives } from "./session-archive";
import { createChangeAgentStop } from "./stop";

type ActivityListener = { notify(): void; attemptID?: string; detach?: () => void };

function createAgentActivity(
  hub: RuntimeHub,
  browser: AgentBrowser | undefined,
): AgentActivity & { run(work: Promise<void>, changeID?: string): void } {
  const observationController = new AbortController();
  const nativeEvents = createOpenCodeEvents((attemptID) => opencode(hub, attemptID));
  const activityListeners = new Map<string, Set<ActivityListener>>();
  const background = new Set<Promise<void>>();
  let closed = false;

  const notifyActivity = (changeID?: string) => {
    if (changeID) {
      for (const listener of activityListeners.get(changeID) ?? []) listener.notify();
      return;
    }
    for (const listeners of activityListeners.values())
      for (const listener of listeners) listener.notify();
  };

  return {
    isClosed: () => closed,
    signal: observationController.signal,
    notifyActivity,
    bindActivity(changeID: string, attemptID?: string) {
      if (closed) return;
      for (const listener of activityListeners.get(changeID) ?? []) {
        if (listener.attemptID === attemptID) continue;
        const detach = attemptID ? nativeEvents.subscribe(attemptID, listener.notify) : undefined;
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
    // Stop observing and join owned work before its database/transport is
    // disposed. Durable intent remains recoverable; this does not issue Stop.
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
  const archives = createSessionArchives(database, (attemptID) => opencode(hub, attemptID));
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
  const renewExecution: RenewExecution = async (turnID, ownerToken) => {
    const renewed = await turns.renew(turnID, ownerToken);
    // Browser renewal coalesces per turn and can await slow owned cleanup.
    // Join it as background work without occupying the owner keepalive.
    if (renewed && !activity.isClosed() && browser)
      activity.run(browser.renewTurn(turnID, ownerToken));
    return renewed;
  };
  const reconcileStop = createStopReconciler({ database, stop, activity });
  const shared = {
    database,
    hub,
    browser,
    turns,
    admission,
    usageJournal,
    activity,
    renewExecution,
  };
  const monitoring = createAgentMonitor({
    ...shared,
    archives,
    candidates,
    stop,
    reconcileStop,
  });
  const dispatcher = createAgentDispatcher({
    ...shared,
    runtime,
    monitor: monitoring.monitor,
  });
  const recovery = createAgentRecovery({
    ...shared,
    runtime,
    archives,
    reconcileStop,
    monitor: monitoring.monitor,
    execute: dispatcher.execute,
    isMonitoring: monitoring.isMonitoring,
    isStarting: dispatcher.isStarting,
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
    recover: recovery.recover,
    recoverRuntimeWork: recovery.recoverRuntimeWork,
    dispatchRuntimePending: recovery.dispatchRuntimePending,
    recoverRetainedStops: recovery.recoverRetainedStops,
    dispatchReadyPending: recovery.dispatchReadyPending,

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
      sql: DatabaseTransaction,
      changeID: string,
      userID: string,
      commandId: string,
      codingReasoning?: CodingReasoning,
    ) =>
      admission.admitIn(sql, changeID, userID, {
        kind: "change-start",
        commandId,
        ...(codingReasoning ? { codingReasoning } : {}),
      }),

    async dispatchPending(changeID: string) {
      const pending = await database.db
        .select({ id: agentTurn.id })
        .from(agentTurn)
        .innerJoin(changeTable, eq(changeTable.id, agentTurn.changeId))
        .where(
          and(
            eq(changeTable.id, changeID),
            inArray(changeTable.state, ["starting", "active"]),
            eq(agentTurn.state, "pending"),
          ),
        );
      for (const turn of pending) activity.run(dispatcher.execute(turn.id), changeID);
    },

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
      sql: DatabaseTransaction,
      changeID: string,
      userID: string,
      text: string,
      commandId: string,
    ) {
      if (activity.isClosed()) throw new Error("Agent controller is closed");
      const accepted = await admission.admitIn(sql, changeID, userID, {
        kind: "change-prompt",
        commandId,
        text,
      });
      return accepted.turn.id;
    },

    review: (changeID: string, reviewID: string, userID: string) =>
      admitAndDispatch(changeID, () => admitReview(changeID, reviewID, userID)),

    async stop(changeID: string) {
      await stop.persist(changeID);
      activity.notifyActivity(changeID);
      await browser?.closeChange(changeID);
      try {
        if (!(await stop.confirm(changeID))) activity.run(reconcileStop(changeID), changeID);
      } catch {
        activity.run(reconcileStop(changeID), changeID);
      }
      return views.get(changeID);
    },

    retainedMessages: views.retainedMessages,
    newConversation: views.newConversation,
    get: views.get,
  };
}
