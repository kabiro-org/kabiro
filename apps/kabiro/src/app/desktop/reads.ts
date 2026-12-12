import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, createMemo, onCleanup, untrack } from "solid-js";
import type { NonTicketConversationSpace } from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import { observeAgentStream } from "../../agents/agent/observe-stream";
import { observeConversationStream } from "../../agents/conversations/client";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { Change } from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { AppPreview, RuntimeAttempt } from "../../coding/runtime/contracts";
import type { createWorkspaceState } from "../../coding/workspace/state";
import type { createKnowledgeState } from "../../planning/knowledge/state";
import { isActiveTurnState } from "../../planning/tickets/client";
import { getAgentActivity, getAgentView } from "../../platform/server-functions/agent";
import {
  getConversation,
  observeConversationTurn,
} from "../../platform/server-functions/conversations";
import { getDelivery } from "../../platform/server-functions/delivery";
import { serverCall } from "../../platform/server-functions/result";
import {
  getChanges,
  getProjectPreviews,
  getRuntimeAttempts,
} from "../../platform/server-functions/runtime";
import { getTicketDetail } from "../../platform/server-functions/tickets";
import { plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import { unavailableLink } from "../navigation/desktop";
import { createInvalidatedRead } from "../realtime/invalidated-read";
import { createChangeEffect, observeKabiroRead } from "../realtime/reads";
import type { TicketDetail } from "./contracts";
import type { createConversationState } from "./conversation-state";
import { getCachedTicketContext, updateCachedTicketContext } from "./kabiro-workspace-actions";

const withSignal = <T>(signal: AbortSignal, data: T) => ({ ...{ signal }, data });

function observeVisibleStream(connect: (signal: AbortSignal) => (() => void) | undefined) {
  const controller = new AbortController();
  let detach: (() => void) | undefined;
  function synchronize() {
    detach?.();
    detach = undefined;
    if (document.hidden || controller.signal.aborted) return;
    detach = connect(controller.signal);
  }
  synchronize();
  document.addEventListener("visibilitychange", synchronize);
  return () => {
    controller.abort();
    detach?.();
    document.removeEventListener("visibilitychange", synchronize);
  };
}

function conversationScopeInput(
  ticketID: string | undefined,
  space: NonTicketConversationSpace,
  contextID: string | undefined,
) {
  return {
    ...(ticketID ? { ticketId: ticketID } : space !== "project" ? { space } : {}),
    ...(contextID ? { contextId: contextID } : {}),
  };
}

interface DesktopReadsDependencies {
  selectedProjectID: SourceAccessor<string | undefined>;
  conversation?: Accessor<ConversationView | undefined>;
  setChanges: Setter<Change[]>;
  setAttempts: Setter<RuntimeAttempt[]>;
  setAppPreviews: Setter<AppPreview[]>;
  workspaces: ReturnType<typeof createWorkspaceState>;
  setLifecycleProjectID: Setter<string | undefined>;
  detail: Accessor<TicketDetail | undefined>;
  selectedTicketID: SourceAccessor<string | undefined>;
  selectedChange: Accessor<Change | undefined>;
  threadChange?: Accessor<Change | undefined>;
  agentOpen: SourceAccessor<boolean>;
  agentReadFence: {
    beginRead: () => { revision: number; read: number };
    current: (token: { revision: number; read: number }) => boolean;
    commandPublished: () => void;
  };
  publishAgentView: (
    changeID: string,
    view: AgentView,
    read?: { revision: number; read: number },
    historyRequested?: boolean,
  ) => void;
  setDelivery: Setter<DeliveryView | undefined>;
  resetAgentView: () => void;
  setSyncError: Setter<string>;
  assistantTicketID: () => string | undefined;
  assistantSpace?: () => NonTicketConversationSpace;
  canDevelopProject?: () => boolean;
  workspaceTabs: () => WorkspaceTab[];
  refreshKnowledge: ReturnType<typeof createKnowledgeState>["refresh"];
  agentActivityRevision: SourceAccessor<number>;
  setAgent: Setter<AgentView>;
  ticketReadGeneration: number;
  workspaceDisposed: boolean;
  setDetail: Setter<TicketDetail | undefined>;
  conversationReadFence: Pick<
    ReturnType<typeof createConversationState>,
    | "beginRead"
    | "currentRead"
    | "publishProvisional"
    | "publishProgress"
    | "clearProvisional"
    | "isStreamingTurn"
  >;
  assistantKey?: () => string;
  selectedConversation: () => string | undefined;
  setConversation: (value: ConversationView | undefined) => void;
  acknowledgeConversation: (value: ConversationView) => void;
  setError: Setter<string>;
  publishConversation: (value: ConversationView | undefined) => void;
}

export function createDesktopReads(dependencies: DesktopReadsDependencies) {
  const reportSyncError = (fallback: () => string) => (cause: unknown) =>
    dependencies.setSyncError(
      cause instanceof Error ? plainErrorMessage(cause.message) : fallback(),
    );

  const activeAgentChangeID = () =>
    (dependencies.assistantTicketID() ? dependencies.threadChange?.()?.id : undefined) ??
    dependencies.selectedChange()?.id;

  const observedLifecycleChangeID = () =>
    (dependencies.agentOpen() ? activeAgentChangeID() : undefined) ??
    dependencies.selectedChange()?.id;

  const conversationSpace = (ticketID: string | undefined): NonTicketConversationSpace =>
    ticketID ? "project" : (dependencies.assistantSpace?.() ?? "project");

  // PersonalCodingPanel owns its own live query for developer studio/IDE spaces.
  const ownedByPersonalCodingPanel = (
    ticketID: string | undefined,
    space: NonTicketConversationSpace,
  ) => !ticketID && space !== "project" && Boolean(dependencies.canDevelopProject?.());

  function ticketIDForChange(changeID: string): string | undefined {
    const selected = dependencies.selectedChange();
    if (selected?.id === changeID) return selected.ticketId;
    const thread = dependencies.threadChange?.();
    return thread?.id === changeID ? thread.ticketId : undefined;
  }

  function cacheAgentView(projectID: string | undefined, changeID: string, view: AgentView) {
    const ticketID = ticketIDForChange(changeID);
    if (projectID && ticketID) {
      updateCachedTicketContext(projectID, ticketID, { agent: { changeID, view } });
    }
  }

  function applyCoreLifecycleResults(
    projectID: string,
    changeResult: PromiseSettledResult<{ changes: Change[] }>,
    attemptResult: PromiseSettledResult<{ attempts: RuntimeAttempt[] }>,
    previewResult: PromiseSettledResult<{ previews: AppPreview[] }>,
  ): unknown {
    let firstFailure: unknown;
    let anyFulfilled = false;
    const apply = <T>(result: PromiseSettledResult<T>, onFulfilled: (value: T) => void) => {
      if (result.status === "fulfilled") {
        anyFulfilled = true;
        onFulfilled(result.value);
      } else {
        firstFailure ??= result.reason;
      }
    };
    apply(changeResult, ({ changes }) => dependencies.setChanges(changes));
    apply(attemptResult, ({ attempts }) => {
      dependencies.setAttempts(attempts);
      const staging = attempts.find(
        (attempt) =>
          attempt.projectId === projectID &&
          attempt.runtimeKind === "staging" &&
          attempt.currentStaging &&
          attempt.state === "ready",
      );
      dependencies.workspaces.followStaging(projectID, staging?.id);
    });
    apply(previewResult, ({ previews }) => dependencies.setAppPreviews(previews));
    if (anyFulfilled) dependencies.setLifecycleProjectID(projectID);
    return firstFailure;
  }

  function applyLifecycleAgentResult(
    projectID: string | undefined,
    observedAgentChangeID: string | undefined,
    read: { revision: number; read: number } | undefined,
    agentResult: PromiseSettledResult<AgentView | undefined>,
  ): unknown {
    if (agentResult.status !== "fulfilled") return agentResult.reason;
    const agentView = agentResult.value;
    if (
      !agentView ||
      !observedAgentChangeID ||
      observedLifecycleChangeID() !== observedAgentChangeID ||
      !read ||
      !dependencies.agentReadFence.current(read)
    )
      return undefined;
    dependencies.publishAgentView(observedAgentChangeID, agentView, read, false);
    cacheAgentView(projectID, observedAgentChangeID, agentView);
    return undefined;
  }

  function applyLifecycleDeliveryResult(
    projectID: string | undefined,
    deliveryChangeID: string | undefined,
    deliveryResult: PromiseSettledResult<DeliveryView | undefined>,
  ): unknown {
    if (deliveryResult.status !== "fulfilled") return deliveryResult.reason;
    if (!deliveryChangeID) {
      dependencies.setDelivery(undefined);
      return undefined;
    }
    if (dependencies.selectedChange()?.id !== deliveryChangeID) return undefined;
    dependencies.setDelivery(deliveryResult.value);
    const ticketID = ticketIDForChange(deliveryChangeID) ?? dependencies.selectedTicketID();
    if (projectID && ticketID) {
      updateCachedTicketContext(projectID, ticketID, { delivery: deliveryResult.value });
    }
    return undefined;
  }

  async function readLifecycleAgentAndDelivery(
    signal: AbortSignal,
    override?: {
      deliveryChangeID?: string | undefined;
      observedAgentChangeID?: string | undefined;
    },
  ): Promise<unknown> {
    const projectID = dependencies.selectedProjectID();
    const deliveryChangeID =
      override !== undefined ? override.deliveryChangeID : dependencies.selectedChange()?.id;
    const observedAgentChangeID =
      override !== undefined ? override.observedAgentChangeID : observedLifecycleChangeID();
    if (!observedAgentChangeID && !deliveryChangeID) {
      dependencies.resetAgentView();
      dependencies.setDelivery(undefined);
      return undefined;
    }
    const observeStatus = Boolean(observedAgentChangeID) && !dependencies.agentOpen();
    const read = observeStatus ? dependencies.agentReadFence.beginRead() : undefined;
    const [agentResult, deliveryResult] = await Promise.allSettled([
      observeStatus && observedAgentChangeID
        ? serverCall(getAgentView(withSignal(signal, [observedAgentChangeID, false])))
        : Promise.resolve(undefined),
      deliveryChangeID
        ? serverCall(getDelivery(withSignal(signal, [deliveryChangeID])))
        : Promise.resolve(undefined),
    ]);
    if (dependencies.selectedProjectID() !== projectID) return undefined;
    return (
      applyLifecycleAgentResult(projectID, observedAgentChangeID, read, agentResult) ??
      applyLifecycleDeliveryResult(projectID, deliveryChangeID, deliveryResult)
    );
  }

  let lifecycleCoreUpdating = false;
  let lastAgentDeliveryKey = "";
  const agentDeliveryKey = () =>
    `${dependencies.selectedProjectID() ?? ""}:${dependencies.selectedChange()?.id ?? ""}`;

  async function readLifecycleState(signal: AbortSignal) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    const speculativeDeliveryChangeID = dependencies.selectedChange()?.id;
    const speculativeAgentChangeID = observedLifecycleChangeID();
    const hasSpeculativeChange = Boolean(speculativeDeliveryChangeID || speculativeAgentChangeID);

    // Overlap Stage 2 (agent + delivery) with Stage 1 when the active change ID is already known,
    // falling back to a Stage 2 read only if Stage 1 discovers a different active change ID.
    const speculativeAgentDelivery = hasSpeculativeChange
      ? readLifecycleAgentAndDelivery(signal, {
          deliveryChangeID: speculativeDeliveryChangeID,
          observedAgentChangeID: speculativeAgentChangeID,
        })
      : undefined;

    const [changeResult, attemptResult, previewResult] = await Promise.allSettled([
      serverCall(getChanges(withSignal(signal, [projectID]))),
      serverCall(getRuntimeAttempts(withSignal(signal, [projectID]))),
      serverCall(getProjectPreviews(withSignal(signal, [projectID]))),
    ]);
    if (dependencies.selectedProjectID() !== projectID) return;
    let firstFailure: unknown;
    lifecycleCoreUpdating = true;
    try {
      firstFailure = applyCoreLifecycleResults(
        projectID,
        changeResult,
        attemptResult,
        previewResult,
      );
      lastAgentDeliveryKey = agentDeliveryKey();
    } finally {
      lifecycleCoreUpdating = false;
    }
    if (
      dependencies.detail()?.ticket.trashedAt &&
      dependencies.detail()?.ticket.id === dependencies.selectedTicketID()
    ) {
      await refreshTicketDetail().catch((cause) => {
        firstFailure ??= cause;
      });
    }
    const speculativeMatched =
      hasSpeculativeChange &&
      dependencies.selectedChange()?.id === speculativeDeliveryChangeID &&
      observedLifecycleChangeID() === speculativeAgentChangeID;
    firstFailure ??=
      speculativeMatched && speculativeAgentDelivery
        ? await speculativeAgentDelivery
        : await readLifecycleAgentAndDelivery(signal);
    if (firstFailure !== undefined) throw firstFailure;
  }

  const createSyncedRead = (run: (signal: AbortSignal) => Promise<void>, fallback: () => string) =>
    createInvalidatedRead({
      read: async (signal) => {
        await run(signal);
        dependencies.setSyncError("");
      },
      visible: () => !document.hidden,
      onError: reportSyncError(fallback),
    });

  const lifecycleRead = createSyncedRead(readLifecycleState, () =>
    t("desktop.errKabiroUpdatesUnavailable"),
  );
  const agentDeliveryRead = createSyncedRead(
    async (signal) => {
      const failure = await readLifecycleAgentAndDelivery(signal);
      if (failure !== undefined) throw failure;
    },
    () => t("desktop.errSharedUpdatesCouldNotLoad"),
  );
  const refreshLifecycleState = lifecycleRead.refresh;

  onCleanup(() => {
    lifecycleRead.stop();
    agentDeliveryRead.stop();
  });

  const observeSyncRead = (
    target: Parameters<typeof observeKabiroRead>[0],
    run: (signal: AbortSignal) => Promise<unknown>,
    fallback: () => string,
  ) =>
    observeKabiroRead(
      target,
      async (signal) => {
        await run(signal);
        dependencies.setSyncError("");
      },
      reportSyncError(fallback),
    );

  const hasLifecycleObserver = observeKabiroRead(
    () => {
      const projectId = dependencies.selectedProjectID();
      return projectId ? { projectId, scope: "lifecycle", resourceId: projectId } : null;
    },
    () => refreshLifecycleState(),
  );

  const hasTicketObserver = observeSyncRead(
    () => {
      const projectId = dependencies.selectedProjectID();
      const resourceId = dependencies.selectedTicketID();
      return projectId && resourceId ? { projectId, scope: "ticket", resourceId } : null;
    },
    () => refreshTicketDetail(),
    () => t("desktop.errTicketUpdatesUnavailable"),
  );

  const hasConversationObserver = observeSyncRead(
    () => {
      const projectId = dependencies.selectedProjectID();
      const ticketId = dependencies.assistantTicketID();
      if (ownedByPersonalCodingPanel(ticketId, conversationSpace(ticketId))) return null;
      return projectId && dependencies.agentOpen()
        ? { projectId, scope: "conversation", resourceId: ticketId ?? projectId }
        : null;
    },
    () => refreshConversation(),
    () => t("desktop.errConversationUpdatesUnavailable"),
  );

  observeSyncRead(
    () => {
      const projectId = dependencies.selectedProjectID();
      return projectId && dependencies.workspaceTabs().some((tab) => tab.view === "knowledge")
        ? { projectId, scope: "knowledge", resourceId: projectId }
        : null;
    },
    (signal) => dependencies.refreshKnowledge(signal),
    () => t("desktop.errWikiUpdatesUnavailable"),
  );

  const agentActivityTarget = createMemo(() => {
    const changeID = activeAgentChangeID();
    return dependencies.agentOpen() && changeID
      ? `${changeID}:${dependencies.agentActivityRevision()}`
      : "";
  });

  createEffect(agentActivityTarget, (target) => {
    const changeID = target.split(":")[0];
    if (!changeID) return;
    return observeVisibleStream((signal) => {
      const read = dependencies.agentReadFence.beginRead();
      // Only the named read reconnects. No execution command enters this loop.
      return observeAgentStream(
        {
          signal,
          snapshot: (view) => {
            if (activeAgentChangeID() === changeID && dependencies.agentOpen()) {
              dependencies.publishAgentView(changeID, view, read);
              cacheAgentView(dependencies.selectedProjectID(), changeID, view);
            }
          },
          disconnected: () => {
            if (activeAgentChangeID() === changeID && dependencies.agentReadFence.current(read))
              dependencies.setAgent((view) => ({ ...view, messagesAvailable: false }));
          },
        },
        (streamSignal) => serverCall(getAgentActivity(withSignal(streamSignal, [changeID]))),
      );
    });
  });

  const activeProjectTurnTarget = createMemo(() => {
    if (!dependencies.agentOpen()) return "";
    const projectID = dependencies.selectedProjectID();
    const conv = dependencies.conversation?.();
    const turn = conv?.turn;
    if (
      !projectID ||
      !conv ||
      conv.mode === "build" ||
      !turn ||
      !isActiveTurnState(turn.state) ||
      dependencies.conversationReadFence.isStreamingTurn(turn.id)
    )
      return "";
    const space = dependencies.assistantSpace?.() ?? "project";
    return `${projectID}\0${turn.id}\0${dependencies.assistantTicketID() ?? ""}\0${dependencies.selectedConversation() ?? ""}\0${space}`;
  });

  createEffect(activeProjectTurnTarget, (target) => {
    if (!target) return;
    const [projectID, turnID, ticketPart, contextPart, spacePart] = target.split("\0");
    if (!projectID || !turnID || dependencies.conversationReadFence.isStreamingTurn(turnID)) return;
    const ticketID = ticketPart || undefined;
    const contextID = contextPart || undefined;
    const space = (spacePart || "project") as NonTicketConversationSpace;
    const scopeKey = dependencies.assistantKey?.() ?? "";
    return observeVisibleStream((signal) => {
      if (dependencies.conversationReadFence.isStreamingTurn(turnID)) return undefined;
      return observeConversationStream(
        {
          signal,
          onProgress: (id, progress) => {
            if (scopeKey && !signal.aborted)
              dependencies.conversationReadFence.publishProgress(scopeKey, id, progress);
          },
          onAnswer: (id, text) => {
            if (scopeKey && !signal.aborted)
              dependencies.conversationReadFence.publishProvisional(scopeKey, id, text);
          },
          onComplete: (view) => {
            if (signal.aborted) return;
            if (scopeKey) dependencies.conversationReadFence.clearProvisional(scopeKey, turnID);
            if (
              dependencies.selectedProjectID() !== projectID ||
              dependencies.assistantTicketID() !== ticketID ||
              dependencies.selectedConversation() !== contextID
            )
              return;
            try {
              dependencies.acknowledgeConversation(view);
            } catch {
              /* Publish the confirmed view regardless of local command-id state. */
            }
            dependencies.publishConversation(view);
            if (view.ticketId && view.ticketId === dependencies.selectedTicketID())
              void refreshTicketDetail(view.ticketId).catch(() => {});
          },
        },
        (streamSignal) =>
          serverCall(
            observeConversationTurn(
              withSignal(streamSignal, [
                projectID,
                { turnId: turnID, ...conversationScopeInput(ticketID, space, contextID) },
              ]),
            ),
          ),
      );
    });
  });

  async function refreshTicketDetail(ticketID = dependencies.selectedTicketID()) {
    const generation = ++dependencies.ticketReadGeneration;
    const projectID = dependencies.selectedProjectID();
    if (!ticketID) return;
    const body = await serverCall(getTicketDetail({ data: [ticketID] }));
    if (
      dependencies.workspaceDisposed ||
      dependencies.selectedProjectID() !== projectID ||
      dependencies.selectedTicketID() !== ticketID ||
      (dependencies.detail()?.ticket.id === ticketID &&
        body.ticket.version < (dependencies.detail()?.ticket.version ?? 0))
    )
      return;
    if (body.ticket.id !== ticketID || body.ticket.projectId !== projectID)
      throw new Error(unavailableLink);
    if (generation === dependencies.ticketReadGeneration) {
      dependencies.setDetail(body);
      // Labels follow the saved Ticket, never an editor draft or proposal.
      for (const tab of dependencies.workspaceTabs())
        if (tab.view === "ticket" && tab.ticketID === ticketID && tab.label !== body.ticket.title)
          dependencies.workspaces.update({ ...tab, label: body.ticket.title }, projectID);
    }
    return body;
  }

  let inFlightConversation: { key: string; promise: Promise<void> } | undefined;

  async function refreshConversation(
    projectID = dependencies.selectedProjectID(),
    ticketID = dependencies.assistantTicketID(),
  ) {
    const selection = dependencies.selectedConversation();
    const space = conversationSpace(ticketID);
    if (!projectID) {
      dependencies.setConversation(undefined);
      return;
    }
    if (ownedByPersonalCodingPanel(ticketID, space)) return;
    const requestKey = `${projectID}\0${ticketID ?? ""}\0${space}\0${selection ?? ""}`;
    if (inFlightConversation?.key === requestKey) return inFlightConversation.promise;
    const generation = dependencies.conversationReadFence.beginRead();
    const readInput = conversationScopeInput(ticketID, space, selection);
    const promise = (async () => {
      const value = await serverCall(getConversation({ data: [projectID, readInput] }));
      const stillActive =
        !dependencies.workspaceDisposed &&
        dependencies.conversationReadFence.currentRead(generation) &&
        dependencies.selectedProjectID() === projectID &&
        dependencies.assistantTicketID() === ticketID &&
        (Boolean(ticketID) || (dependencies.assistantSpace?.() ?? "project") === space) &&
        dependencies.selectedConversation() === selection;
      if (!stillActive) return;
      try {
        if (value) dependencies.acknowledgeConversation(value);
      } catch (cause) {
        dependencies.setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errBrowserRecoveryUnavailable"),
        );
      }
      dependencies.publishConversation(value ?? undefined);
    })().finally(() => {
      if (inFlightConversation?.promise === promise) inFlightConversation = undefined;
    });
    inFlightConversation = { key: requestKey, promise };
    return promise;
  }

  async function refreshServerState() {
    const results = await Promise.allSettled([
      refreshLifecycleState(),
      refreshTicketDetail(),
      refreshConversation(),
    ]);
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failed) throw failed.reason;
  }

  // Keep the per-ticket context LRU cache synchronized with fresh edits/updates.
  createEffect(dependencies.detail, (current) => {
    if (current)
      updateCachedTicketContext(current.ticket.projectId, current.ticket.id, { detail: current });
  });
  createEffect(
    () => dependencies.conversation?.(),
    (current) => {
      if (current?.ticketId)
        updateCachedTicketContext(current.projectId, current.ticketId, { conversation: current });
    },
  );

  // Decoupled read triggers: avoid re-running all 5 lifecycle RPCs when Stage 1 updates
  // selectedChange, when closing chat, or when switching conversation threads.
  createEffect(agentDeliveryKey, (key) => {
    if (lifecycleCoreUpdating || key === lastAgentDeliveryKey) return;
    lastAgentDeliveryKey = key;
    const projectID = untrack(dependencies.selectedProjectID);
    const ticketID = untrack(dependencies.selectedTicketID);
    const changeID = untrack(dependencies.selectedChange)?.id;
    const cached = projectID && ticketID ? getCachedTicketContext(projectID, ticketID) : undefined;
    if (cached?.agent && changeID && cached.agent.changeID === changeID) {
      const read = dependencies.agentReadFence.beginRead();
      dependencies.publishAgentView(changeID, cached.agent.view, read, false);
    } else {
      dependencies.resetAgentView();
    }
    if (cached?.delivery !== undefined && changeID) dependencies.setDelivery(cached.delivery);
    void agentDeliveryRead.refresh();
  });

  let lastConversationContext: string | undefined;
  createEffect(
    () =>
      dependencies.agentOpen()
        ? `${dependencies.selectedProjectID() ?? ""}\0${dependencies.assistantTicketID() ?? ""}\0${dependencies.assistantSpace?.() ?? "project"}\0${dependencies.selectedConversation() ?? ""}`
        : "",
    (key) => {
      if (!key) {
        lastConversationContext = undefined;
        return;
      }
      const previous = lastConversationContext;
      lastConversationContext = key;
      const prefix = (value: string) => value.split("\0", 2).join("\0");
      if (
        !hasConversationObserver ||
        (previous !== undefined && prefix(previous) === prefix(key))
      ) {
        void untrack(refreshConversation).catch(
          reportSyncError(() => t("desktop.errConversationUpdatesUnavailable")),
        );
      }
    },
  );

  if (!hasLifecycleObserver) {
    createEffect(dependencies.selectedProjectID, () => {
      void untrack(refreshLifecycleState).catch(
        reportSyncError(() => t("desktop.errSharedUpdatesCouldNotLoad")),
      );
    });
  }

  if (!hasTicketObserver) {
    createChangeEffect(
      () => [dependencies.selectedProjectID(), dependencies.selectedTicketID()] as const,
      () => {
        void untrack(refreshTicketDetail).catch(
          reportSyncError(() => t("desktop.errTicketUpdatesUnavailable")),
        );
      },
    );
  }

  return { refreshConversation, refreshTicketDetail, refreshServerState, refreshLifecycleState };
}
