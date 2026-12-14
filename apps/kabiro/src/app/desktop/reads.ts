import { createEffect, createMemo, onCleanup, untrack } from "solid-js";
import type { NonTicketConversationSpace } from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import { observeAgentStream } from "../../agents/agent/observe-stream";
import { observeConversationStream } from "../../agents/conversations/client";
import type { Change } from "../../coding/change/contracts";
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
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { unavailableLink } from "../navigation/desktop";
import { createInvalidatedRead } from "../realtime/invalidated-read";
import { createChangeEffect, observeKabiroRead } from "../realtime/reads";
import type { createAssistantPresentation } from "./assistant-presentation";
import { conversationScopePayload } from "./conversation-commands";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import { getCachedTicketContext, updateCachedTicketContext } from "./kabiro-workspace-actions";
import type { DesktopCore } from "./kabiro-workspace-state";

const withSignal = <T>(signal: AbortSignal, data: T) => ({ signal, data });

function observeVisibleStream(connect: (signal: AbortSignal) => (() => void) | undefined) {
  const controller = new AbortController();
  let detach: (() => void) | undefined;
  const synchronize = () => {
    detach?.();
    detach = undefined;
    if (!document.hidden && !controller.signal.aborted) detach = connect(controller.signal);
  };
  synchronize();
  document.addEventListener("visibilitychange", synchronize);
  return () => {
    controller.abort();
    detach?.();
    document.removeEventListener("visibilitychange", synchronize);
  };
}

interface DesktopReadsDependencies {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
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
  const ownedByPersonalCodingPanel = (
    ticketID: string | undefined,
    space: NonTicketConversationSpace,
  ) => !ticketID && space !== "project" && permissions.canDevelopProject();

  const ticketIDForChange = (changeID: string) =>
    presentation.selectedChange()?.id === changeID
      ? presentation.selectedChange()?.ticketId
      : presentation.threadChange()?.id === changeID
        ? presentation.threadChange()?.ticketId
        : undefined;

  const cacheAgentView = (projectID: string | undefined, changeID: string, view: AgentView) => {
    const ticketID = ticketIDForChange(changeID);
    if (projectID && ticketID) {
      updateCachedTicketContext(projectID, ticketID, { agent: { changeID, view } });
    }
  };

  function applyDeliveryRead(
    projectID: string | undefined,
    deliveryChangeID: string | undefined,
    deliveryResult: PromiseSettledResult<Awaited<ReturnType<typeof getDelivery>> | undefined>,
  ): unknown {
    if (deliveryResult.status === "rejected") return deliveryResult.reason;
    if (!deliveryChangeID) {
      signals.setDelivery(undefined);
    } else if (presentation.selectedChange()?.id === deliveryChangeID) {
      signals.setDelivery(deliveryResult.value);
      const ticketID = ticketIDForChange(deliveryChangeID) ?? signals.selectedTicketID();
      if (projectID && ticketID) {
        updateCachedTicketContext(projectID, ticketID, { delivery: deliveryResult.value });
      }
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
        ? getAgentView(withSignal(signal, [observedAgentChangeID, false]))
        : Promise.resolve(undefined),
      deliveryChangeID
        ? getDelivery(withSignal(signal, [deliveryChangeID]))
        : Promise.resolve(undefined),
    ]);
    if (signals.selectedProjectID() !== projectID) return undefined;
    let firstFailure: unknown;
    if (agentResult.status === "rejected") {
      firstFailure = agentResult.reason;
    } else if (
      agentResult.value &&
      observedAgentChangeID &&
      observedLifecycleChangeID() === observedAgentChangeID &&
      read &&
      agentState.agentReadFence.current(read)
    ) {
      agentState.publishAgentView(observedAgentChangeID, agentResult.value, read, false);
      cacheAgentView(projectID, observedAgentChangeID, agentResult.value);
    }
    return firstFailure ?? applyDeliveryRead(projectID, deliveryChangeID, deliveryResult);
  }

  let lifecycleCoreUpdating = false;
  let lastAgentDeliveryKey = "";
  const agentDeliveryKey = () =>
    `${signals.selectedProjectID() ?? ""}:${presentation.selectedChange()?.id ?? ""}`;

  async function readLifecycleState(signal: AbortSignal) {
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    const specDeliveryID = presentation.selectedChange()?.id;
    const specAgentID = observedLifecycleChangeID();
    const hasSpec = Boolean(specDeliveryID || specAgentID);
    const specPromise = hasSpec
      ? readLifecycleAgentAndDelivery(signal, {
          deliveryChangeID: specDeliveryID,
          observedAgentChangeID: specAgentID,
        })
      : undefined;

    let firstFailure: unknown;
    let projectLifecycle:
      | { changes: Change[]; attempts: RuntimeAttempt[]; previews: AppPreview[] }
      | undefined;
    try {
      projectLifecycle = await getProjectLifecycle(withSignal(signal, [projectID]));
    } catch (cause) {
      firstFailure = cause;
    }
    if (signals.selectedProjectID() !== projectID) return;
    if (projectLifecycle) {
      lifecycleCoreUpdating = true;
      try {
        signals.setChanges(projectLifecycle.changes);
        signals.setAttempts(projectLifecycle.attempts);
        const staging = projectLifecycle.attempts.find(
          (a) =>
            a.projectId === projectID &&
            a.runtimeKind === "staging" &&
            a.currentStaging &&
            a.state === "ready",
        );
        workspaces.followStaging(projectID, staging?.id);
        signals.setAppPreviews(projectLifecycle.previews);
        signals.setLifecycleProjectID(projectID);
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
    const specMatched =
      hasSpec &&
      presentation.selectedChange()?.id === specDeliveryID &&
      observedLifecycleChangeID() === specAgentID;
    firstFailure ??=
      specMatched && specPromise ? await specPromise : await readLifecycleAgentAndDelivery(signal);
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
    fallback?: () => string,
  ) =>
    observeKabiroRead(
      target,
      async (signal) => {
        await run(signal);
        if (fallback) signals.setSyncError("");
      },
      fallback ? reportSyncError(fallback) : undefined,
    );

  observeSyncRead(
    () => {
      const projectId = signals.selectedProjectID();
      return projectId ? { projectId, scope: "lifecycle", resourceId: projectId } : null;
    },
    () => refreshLifecycleState(),
  );
  observeSyncRead(
    () => {
      const projectId = signals.selectedProjectID();
      const resourceId = signals.selectedTicketID();
      return projectId && resourceId ? { projectId, scope: "ticket", resourceId } : null;
    },
    () => refreshTicketDetail(),
    () => t("desktop.errTicketUpdatesUnavailable"),
  );
  observeSyncRead(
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
            if (activeAgentChangeID() === changeID && agentState.agentReadFence.current(read)) {
              agentState.setAgent((view) => ({ ...view, messagesAvailable: false }));
            }
          },
        },
        (streamSignal) => getAgentActivity(withSignal(streamSignal, [changeID])),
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
    return `${projectID}\0${turn.id}\0${signals.assistantTicketID() ?? ""}\0${conversationSelection.selected() ?? ""}\0${signals.assistantSpace()}`;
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
            if (view.ticketId && view.ticketId === signals.selectedTicketID()) {
              void refreshTicketDetail(view.ticketId).catch(() => undefined);
            }
          },
        },
        (streamSignal) =>
          observeConversationTurn(
            withSignal(streamSignal, [
              projectID,
              { turnId: turnID, ...conversationScopePayload(ticketID, space, contextID) },
            ]),
          ),
      );
    });
  });

  async function refreshTicketDetail(ticketID = signals.selectedTicketID()) {
    const generation = lifecycle.bumpTicketReadGeneration();
    const projectID = signals.selectedProjectID();
    if (!ticketID) return;
    const body = await getTicketDetail({ data: [ticketID] });
    if (
      lifecycle.disposed ||
      signals.selectedProjectID() !== projectID ||
      signals.selectedTicketID() !== ticketID ||
      (signals.detail()?.ticket.id === ticketID &&
        body.ticket.version < (signals.detail()?.ticket.version ?? 0))
    )
      return;
    if (body.ticket.id !== ticketID || body.ticket.projectId !== projectID) {
      throw new Error(unavailableLink);
    }
    if (generation === lifecycle.ticketReadGeneration) {
      signals.setDetail(body);
      for (const tab of workspaces.tabs()) {
        if (tab.view === "ticket" && tab.ticketID === ticketID && tab.label !== body.ticket.title) {
          workspaces.update({ ...tab, label: body.ticket.title }, projectID);
        }
      }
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
    const readInput = conversationScopePayload(ticketID, space, selection);
    const promise = (async () => {
      const value = await getConversation({ data: [projectID, readInput] });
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
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
  }

  createEffect(signals.detail, (current) => {
    if (current) {
      updateCachedTicketContext(current.ticket.projectId, current.ticket.id, { detail: current });
    }
  });

  createChangeEffect(agentDeliveryKey, (key) => {
    if (lifecycleCoreUpdating || key === lastAgentDeliveryKey) return;
    lastAgentDeliveryKey = key;
    const projectID = untrack(signals.selectedProjectID);
    const ticketID = untrack(signals.selectedTicketID);
    const changeID = untrack(presentation.selectedChange)?.id;
    const cached = projectID && ticketID ? getCachedTicketContext(projectID, ticketID) : undefined;
    if (cached?.agent && changeID && cached.agent.changeID === changeID) {
      agentState.publishAgentView(
        changeID,
        cached.agent.view,
        agentState.agentReadFence.beginRead(),
        false,
      );
    } else {
      agentState.resetAgentView();
    }
    if (cached?.delivery !== undefined && changeID) signals.setDelivery(cached.delivery);
    void agentDeliveryRead.refresh();
  });

  createChangeEffect(
    () =>
      windowState.agentOpen()
        ? `${signals.selectedProjectID() ?? ""}\0${signals.assistantTicketID() ?? ""}\0${signals.assistantSpace()}\0${conversationSelection.selected() ?? ""}`
        : "",
    (key, previous) => {
      if (!key || !previous) return;
      const prefix = (v: string) => v.split("\0", 2).join("\0");
      if (prefix(previous) === prefix(key)) {
        void untrack(refreshConversation).catch(
          reportSyncError(() => t("desktop.errConversationUpdatesUnavailable")),
        );
      }
    },
  );

  return { refreshConversation, refreshTicketDetail, refreshServerState, refreshLifecycleState };
}
