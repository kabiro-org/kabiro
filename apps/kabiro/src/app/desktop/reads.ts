import { createEffect, createMemo, onCleanup, untrack } from "solid-js";
import type { NonTicketConversationSpace } from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import { observeAgentStream } from "../../agents/agent/observe-stream";
import { observeConversationStream } from "../../agents/conversations/client";
import type { Change } from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { AppPreview, RuntimeAttempt } from "../../coding/runtime/contracts";
import type { createKnowledgeState } from "../../planning/knowledge/state";
import { isActiveTurnState } from "../../planning/tickets/client";
import {
  getAgentActivity,
  getAgentView,
  getConversation,
  observeConversationTurn,
} from "../../platform/server-functions/agents";
import { getDelivery, getProjectLifecycle } from "../../platform/server-functions/coding";
import { getTicketDetail } from "../../platform/server-functions/planning";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { unavailableLink } from "../navigation/desktop";
import { createInvalidatedRead } from "../realtime/invalidated-read";
import { createChangeEffect, observeKabiroRead } from "../realtime/reads";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import { getCachedTicketContext, updateCachedTicketContext } from "./kabiro-workspace-actions";
import type { DesktopCore } from "./kabiro-workspace-state";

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
  core: Pick<
    DesktopCore,
    | "signals"
    | "workspaces"
    | "windowState"
    | "permissions"
    | "conversationSelection"
    | "conversationState"
    | "lifecycle"
    | "setError"
  >;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: Pick<
    ReturnType<typeof createAssistantPresentation>,
    "selectedChange" | "threadChange"
  >;
  refreshKnowledge: ReturnType<typeof createKnowledgeState>["refresh"];
}

export function createDesktopReads(dependencies: DesktopReadsDependencies) {
  const {
    signals,
    workspaces,
    windowState,
    permissions,
    conversationSelection,
    conversationState,
    lifecycle,
    setError,
  } = dependencies.core;
  const { agentState, presentation } = dependencies;
  const reportSyncError = (fallback: () => string) => (cause: unknown) =>
    signals.setSyncError(cause instanceof Error ? plainErrorMessage(cause.message) : fallback());

  const activeAgentChangeID = () =>
    (signals.assistantTicketID() ? presentation.threadChange()?.id : undefined) ??
    presentation.selectedChange()?.id;

  const observedLifecycleChangeID = () =>
    (windowState.agentOpen() ? activeAgentChangeID() : undefined) ??
    presentation.selectedChange()?.id;

  const conversationSpace = (ticketID: string | undefined): NonTicketConversationSpace =>
    ticketID ? "project" : signals.assistantSpace();

  // PersonalCodingPanel owns its own live query for developer studio/IDE spaces.
  const ownedByPersonalCodingPanel = (
    ticketID: string | undefined,
    space: NonTicketConversationSpace,
  ) => !ticketID && space !== "project" && permissions.canDevelopProject();

  function ticketIDForChange(changeID: string): string | undefined {
    const selected = presentation.selectedChange();
    if (selected?.id === changeID) return selected.ticketId;
    const thread = presentation.threadChange();
    return thread?.id === changeID ? thread.ticketId : undefined;
  }

  function cacheAgentView(projectID: string | undefined, changeID: string, view: AgentView) {
    const ticketID = ticketIDForChange(changeID);
    if (projectID && ticketID) {
      updateCachedTicketContext(projectID, ticketID, { agent: { changeID, view } });
    }
  }

  function applyCoreLifecycle(
    projectID: string,
    next: {
      changes: Change[];
      attempts: RuntimeAttempt[];
      previews: AppPreview[];
    },
  ) {
    signals.setChanges(next.changes);
    signals.setAttempts(next.attempts);
    const staging = next.attempts.find(
      (attempt) =>
        attempt.projectId === projectID &&
        attempt.runtimeKind === "staging" &&
        attempt.currentStaging &&
        attempt.state === "ready",
    );
    workspaces.followStaging(projectID, staging?.id);
    signals.setAppPreviews(next.previews);
    signals.setLifecycleProjectID(projectID);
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
      !agentState.agentReadFence.current(read)
    )
      return undefined;
    agentState.publishAgentView(observedAgentChangeID, agentView, read, false);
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
      signals.setDelivery(undefined);
      return undefined;
    }
    if (presentation.selectedChange()?.id !== deliveryChangeID) return undefined;
    signals.setDelivery(deliveryResult.value);
    const ticketID = ticketIDForChange(deliveryChangeID) ?? signals.selectedTicketID();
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
    const projectID = signals.selectedProjectID();
    const deliveryChangeID =
      override !== undefined ? override.deliveryChangeID : presentation.selectedChange()?.id;
    const observedAgentChangeID =
      override !== undefined ? override.observedAgentChangeID : observedLifecycleChangeID();
    if (!observedAgentChangeID && !deliveryChangeID) {
      agentState.resetAgentView();
      signals.setDelivery(undefined);
      return undefined;
    }
    const observeStatus = Boolean(observedAgentChangeID) && !windowState.agentOpen();
    const read = observeStatus ? agentState.agentReadFence.beginRead() : undefined;
    const [agentResult, deliveryResult] = await Promise.allSettled([
      observeStatus && observedAgentChangeID
        ? serverCall(getAgentView(withSignal(signal, [observedAgentChangeID, false])))
        : Promise.resolve(undefined),
      deliveryChangeID
        ? serverCall(getDelivery(withSignal(signal, [deliveryChangeID])))
        : Promise.resolve(undefined),
    ]);
    if (signals.selectedProjectID() !== projectID) return undefined;
    return (
      applyLifecycleAgentResult(projectID, observedAgentChangeID, read, agentResult) ??
      applyLifecycleDeliveryResult(projectID, deliveryChangeID, deliveryResult)
    );
  }

  let lifecycleCoreUpdating = false;
  let lastAgentDeliveryKey = "";
  const agentDeliveryKey = () =>
    `${signals.selectedProjectID() ?? ""}:${presentation.selectedChange()?.id ?? ""}`;

  async function readLifecycleState(signal: AbortSignal) {
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    const speculativeDeliveryChangeID = presentation.selectedChange()?.id;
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

    let firstFailure: unknown;
    let projectLifecycle:
      | { changes: Change[]; attempts: RuntimeAttempt[]; previews: AppPreview[] }
      | undefined;
    try {
      projectLifecycle = await serverCall(getProjectLifecycle(withSignal(signal, [projectID])));
    } catch (cause) {
      firstFailure = cause;
    }
    if (signals.selectedProjectID() !== projectID) return;
    if (projectLifecycle) {
      lifecycleCoreUpdating = true;
      try {
        applyCoreLifecycle(projectID, projectLifecycle);
        lastAgentDeliveryKey = agentDeliveryKey();
      } finally {
        lifecycleCoreUpdating = false;
      }
    }
    if (
      signals.detail()?.ticket.trashedAt &&
      signals.detail()?.ticket.id === signals.selectedTicketID()
    ) {
      await refreshTicketDetail().catch((cause) => {
        firstFailure ??= cause;
      });
    }
    const speculativeMatched =
      hasSpeculativeChange &&
      presentation.selectedChange()?.id === speculativeDeliveryChangeID &&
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
        signals.setSyncError("");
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
        signals.setSyncError("");
      },
      reportSyncError(fallback),
    );

  const hasLifecycleObserver = observeKabiroRead(
    () => {
      const projectId = signals.selectedProjectID();
      return projectId ? { projectId, scope: "lifecycle", resourceId: projectId } : null;
    },
    () => refreshLifecycleState(),
  );

  const hasTicketObserver = observeSyncRead(
    () => {
      const projectId = signals.selectedProjectID();
      const resourceId = signals.selectedTicketID();
      return projectId && resourceId ? { projectId, scope: "ticket", resourceId } : null;
    },
    () => refreshTicketDetail(),
    () => t("desktop.errTicketUpdatesUnavailable"),
  );

  const hasConversationObserver = observeSyncRead(
    () => {
      const projectId = signals.selectedProjectID();
      const ticketId = signals.assistantTicketID();
      if (ownedByPersonalCodingPanel(ticketId, conversationSpace(ticketId))) return null;
      return projectId && windowState.agentOpen()
        ? { projectId, scope: "conversation", resourceId: ticketId ?? projectId }
        : null;
    },
    () => refreshConversation(),
    () => t("desktop.errConversationUpdatesUnavailable"),
  );

  observeSyncRead(
    () => {
      const projectId = signals.selectedProjectID();
      return projectId && workspaces.tabs().some((tab) => tab.view === "knowledge")
        ? { projectId, scope: "knowledge", resourceId: projectId }
        : null;
    },
    (signal) => dependencies.refreshKnowledge(signal),
    () => t("desktop.errWikiUpdatesUnavailable"),
  );

  const agentActivityTarget = createMemo(() => {
    const changeID = activeAgentChangeID();
    return windowState.agentOpen() && changeID
      ? `${changeID}:${agentState.agentActivityRevision()}`
      : "";
  });

  createEffect(agentActivityTarget, (target) => {
    const changeID = target.split(":")[0];
    if (!changeID) return;
    return observeVisibleStream((signal) => {
      const read = agentState.agentReadFence.beginRead();
      // Only the named read reconnects. No execution command enters this loop.
      return observeAgentStream(
        {
          signal,
          snapshot: (view) => {
            if (activeAgentChangeID() === changeID && windowState.agentOpen()) {
              agentState.publishAgentView(changeID, view, read);
              cacheAgentView(signals.selectedProjectID(), changeID, view);
            }
          },
          disconnected: () => {
            if (activeAgentChangeID() === changeID && agentState.agentReadFence.current(read))
              agentState.setAgent((view) => ({ ...view, messagesAvailable: false }));
          },
        },
        (streamSignal) => serverCall(getAgentActivity(withSignal(streamSignal, [changeID]))),
      );
    });
  });

  const activeProjectTurnTarget = createMemo(() => {
    if (!windowState.agentOpen()) return "";
    const projectID = signals.selectedProjectID();
    const conv = conversationState.current();
    const turn = conv?.turn;
    if (
      !projectID ||
      !conv ||
      conv.mode === "build" ||
      !turn ||
      !isActiveTurnState(turn.state) ||
      conversationState.isStreamingTurn(turn.id)
    )
      return "";
    const space = signals.assistantSpace();
    return `${projectID}\0${turn.id}\0${signals.assistantTicketID() ?? ""}\0${conversationSelection.selected() ?? ""}\0${space}`;
  });

  createEffect(activeProjectTurnTarget, (target) => {
    if (!target) return;
    const [projectID, turnID, ticketPart, contextPart, spacePart] = target.split("\0");
    if (!projectID || !turnID || conversationState.isStreamingTurn(turnID)) return;
    const ticketID = ticketPart || undefined;
    const contextID = contextPart || undefined;
    const space = (spacePart || "project") as NonTicketConversationSpace;
    const scopeKey = conversationSelection.key();
    return observeVisibleStream((signal) => {
      if (conversationState.isStreamingTurn(turnID)) return undefined;
      return observeConversationStream(
        {
          signal,
          onProgress: (id, progress) => {
            if (scopeKey && !signal.aborted)
              conversationState.publishProgress(scopeKey, id, progress);
          },
          onAnswer: (id, text) => {
            if (scopeKey && !signal.aborted)
              conversationState.publishProvisional(scopeKey, id, text);
          },
          onComplete: (view) => {
            if (signal.aborted) return;
            if (scopeKey) conversationState.clearProvisional(scopeKey, turnID);
            if (
              signals.selectedProjectID() !== projectID ||
              signals.assistantTicketID() !== ticketID ||
              conversationSelection.selected() !== contextID
            )
              return;
            try {
              agentState.acknowledgeConversation(view);
            } catch {
              /* Publish the confirmed view regardless of local command-id state. */
            }
            conversationState.publish(view);
            if (view.ticketId && view.ticketId === signals.selectedTicketID())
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

  async function refreshTicketDetail(ticketID = signals.selectedTicketID()) {
    const generation = lifecycle.bumpTicketReadGeneration();
    const projectID = signals.selectedProjectID();
    if (!ticketID) return;
    const body = await serverCall(getTicketDetail({ data: [ticketID] }));
    if (
      lifecycle.disposed ||
      signals.selectedProjectID() !== projectID ||
      signals.selectedTicketID() !== ticketID ||
      (signals.detail()?.ticket.id === ticketID &&
        body.ticket.version < (signals.detail()?.ticket.version ?? 0))
    )
      return;
    if (body.ticket.id !== ticketID || body.ticket.projectId !== projectID)
      throw new Error(unavailableLink);
    if (generation === lifecycle.ticketReadGeneration) {
      signals.setDetail(body);
      // Labels follow the saved Ticket, never an editor draft or proposal.
      for (const tab of workspaces.tabs())
        if (tab.view === "ticket" && tab.ticketID === ticketID && tab.label !== body.ticket.title)
          workspaces.update({ ...tab, label: body.ticket.title }, projectID);
    }
    return body;
  }

  let inFlightConversation: { key: string; promise: Promise<void> } | undefined;

  async function refreshConversation(
    projectID = signals.selectedProjectID(),
    ticketID = signals.assistantTicketID(),
  ) {
    const selection = conversationSelection.selected();
    const space = conversationSpace(ticketID);
    if (!projectID) {
      conversationState.replace(undefined);
      return;
    }
    if (ownedByPersonalCodingPanel(ticketID, space)) return;
    const requestKey = `${projectID}\0${ticketID ?? ""}\0${space}\0${selection ?? ""}`;
    if (inFlightConversation?.key === requestKey) return inFlightConversation.promise;
    const generation = conversationState.beginRead();
    const readInput = conversationScopeInput(ticketID, space, selection);
    const promise = (async () => {
      const value = await serverCall(getConversation({ data: [projectID, readInput] }));
      const stillActive =
        !lifecycle.disposed &&
        conversationState.currentRead(generation) &&
        signals.selectedProjectID() === projectID &&
        signals.assistantTicketID() === ticketID &&
        (Boolean(ticketID) || signals.assistantSpace() === space) &&
        conversationSelection.selected() === selection;
      if (!stillActive) return;
      try {
        if (value) agentState.acknowledgeConversation(value);
      } catch (cause) {
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errBrowserRecoveryUnavailable"),
        );
      }
      conversationState.publish(value ?? undefined);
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
  createEffect(signals.detail, (current) => {
    if (current)
      updateCachedTicketContext(current.ticket.projectId, current.ticket.id, { detail: current });
  });
  createEffect(
    () => conversationState.current(),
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
    const projectID = untrack(signals.selectedProjectID);
    const ticketID = untrack(signals.selectedTicketID);
    const changeID = untrack(presentation.selectedChange)?.id;
    const cached = projectID && ticketID ? getCachedTicketContext(projectID, ticketID) : undefined;
    if (cached?.agent && changeID && cached.agent.changeID === changeID) {
      const read = agentState.agentReadFence.beginRead();
      agentState.publishAgentView(changeID, cached.agent.view, read, false);
    } else {
      agentState.resetAgentView();
    }
    if (cached?.delivery !== undefined && changeID) signals.setDelivery(cached.delivery);
    void agentDeliveryRead.refresh();
  });

  let lastConversationContext: string | undefined;
  createEffect(
    () =>
      windowState.agentOpen()
        ? `${signals.selectedProjectID() ?? ""}\0${signals.assistantTicketID() ?? ""}\0${signals.assistantSpace()}\0${conversationSelection.selected() ?? ""}`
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
    createEffect(signals.selectedProjectID, () => {
      void untrack(refreshLifecycleState).catch(
        reportSyncError(() => t("desktop.errSharedUpdatesCouldNotLoad")),
      );
    });
  }

  if (!hasTicketObserver) {
    createChangeEffect(
      () => [signals.selectedProjectID(), signals.selectedTicketID()] as const,
      () => {
        void untrack(refreshTicketDetail).catch(
          reportSyncError(() => t("desktop.errTicketUpdatesUnavailable")),
        );
      },
    );
  }

  return { refreshConversation, refreshTicketDetail, refreshServerState, refreshLifecycleState };
}
