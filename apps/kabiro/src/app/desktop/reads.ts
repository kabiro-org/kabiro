import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, createMemo, onCleanup, untrack } from "solid-js";
import type { NonTicketConversationSpace } from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import { type Observation, observeAgentStream } from "../../agents/agent/observe-stream";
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

function observeAgentActivity(options: Observation & { changeID: string }) {
  // Only the named read reconnects. No execution command enters this loop.
  return observeAgentStream(options, (signal) =>
    serverCall(getAgentActivity({ ...{ signal }, data: [options.changeID] })),
  );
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
  function observedLifecycleChangeID(): string | undefined {
    return (
      (dependencies.agentOpen() && dependencies.assistantTicketID()
        ? dependencies.threadChange?.()?.id
        : undefined) ?? dependencies.selectedChange()?.id
    );
  }

  function applyCoreLifecycleResults(
    projectID: string,
    changeResult: PromiseSettledResult<{ changes: Change[] }>,
    attemptResult: PromiseSettledResult<{ attempts: RuntimeAttempt[] }>,
    previewResult: PromiseSettledResult<{ previews: AppPreview[] }>,
  ): unknown {
    let firstFailure: unknown;
    if (changeResult.status === "fulfilled") {
      dependencies.setChanges(changeResult.value.changes);
    } else {
      firstFailure ??= changeResult.reason;
    }
    if (attemptResult.status === "fulfilled") {
      dependencies.setAttempts(attemptResult.value.attempts);
      const staging = attemptResult.value.attempts.find(
        (attempt) =>
          attempt.projectId === projectID &&
          attempt.runtimeKind === "staging" &&
          attempt.currentStaging &&
          attempt.state === "ready",
      );
      dependencies.workspaces.followStaging(projectID, staging?.id);
    } else {
      firstFailure ??= attemptResult.reason;
    }
    if (previewResult.status === "fulfilled") {
      dependencies.setAppPreviews(previewResult.value.previews);
    } else {
      firstFailure ??= previewResult.reason;
    }
    if (
      changeResult.status === "fulfilled" ||
      attemptResult.status === "fulfilled" ||
      previewResult.status === "fulfilled"
    ) {
      dependencies.setLifecycleProjectID(projectID);
    }
    return firstFailure;
  }

  function ticketIDForChange(changeID: string): string | undefined {
    const selected = dependencies.selectedChange();
    if (selected?.id === changeID) return selected.ticketId;
    const thread = dependencies.threadChange?.();
    if (thread?.id === changeID) return thread.ticketId;
    return undefined;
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
    const ticketID = ticketIDForChange(observedAgentChangeID);
    if (projectID && ticketID) {
      updateCachedTicketContext(projectID, ticketID, {
        agent: { changeID: observedAgentChangeID, view: agentView },
      });
    }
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
        ? serverCall(getAgentView({ ...{ signal }, data: [observedAgentChangeID, false] }))
        : Promise.resolve(undefined),
      deliveryChangeID
        ? serverCall(getDelivery({ ...{ signal }, data: [deliveryChangeID] }))
        : Promise.resolve(undefined),
    ]);
    if (dependencies.selectedProjectID() !== projectID) return undefined;
    const agentFailure = applyLifecycleAgentResult(
      projectID,
      observedAgentChangeID,
      read,
      agentResult,
    );
    const deliveryFailure = applyLifecycleDeliveryResult(
      projectID,
      deliveryChangeID,
      deliveryResult,
    );
    return agentFailure ?? deliveryFailure;
  }

  let lifecycleCoreUpdating = false;
  let lastAgentDeliveryKey = "";

  function agentDeliveryKey(): string {
    return `${dependencies.selectedProjectID() ?? ""}:${dependencies.selectedChange()?.id ?? ""}`;
  }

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
      serverCall(getChanges({ ...{ signal }, data: [projectID] })),
      serverCall(getRuntimeAttempts({ ...{ signal }, data: [projectID] })),
      serverCall(getProjectPreviews({ ...{ signal }, data: [projectID] })),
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
    const actualDeliveryChangeID = dependencies.selectedChange()?.id;
    const actualAgentChangeID = observedLifecycleChangeID();
    const speculativeMatched =
      hasSpeculativeChange &&
      actualDeliveryChangeID === speculativeDeliveryChangeID &&
      actualAgentChangeID === speculativeAgentChangeID;
    const agentDeliveryFailure =
      speculativeMatched && speculativeAgentDelivery
        ? await speculativeAgentDelivery
        : await readLifecycleAgentAndDelivery(signal);
    firstFailure ??= agentDeliveryFailure;
    if (firstFailure !== undefined) throw firstFailure;
  }

  const lifecycleRead = createInvalidatedRead({
    read: async (signal) => {
      await readLifecycleState(signal);
      dependencies.setSyncError("");
    },
    visible: () => !document.hidden,
    onError: (cause) =>
      dependencies.setSyncError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errKabiroUpdatesUnavailable"),
      ),
  });

  const agentDeliveryRead = createInvalidatedRead({
    read: async (signal) => {
      const failure = await readLifecycleAgentAndDelivery(signal);
      if (failure !== undefined) throw failure;
      dependencies.setSyncError("");
    },
    visible: () => !document.hidden,
    onError: (cause) =>
      dependencies.setSyncError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errSharedUpdatesCouldNotLoad"),
      ),
  });

  const refreshLifecycleState = lifecycleRead.refresh;

  onCleanup(() => {
    lifecycleRead.stop();
    agentDeliveryRead.stop();
  });

  const hasLifecycleObserver = observeKabiroRead(
    () => {
      const projectId = dependencies.selectedProjectID();
      return projectId ? { projectId, scope: "lifecycle", resourceId: projectId } : null;
    },
    () => refreshLifecycleState(),
  );

  const hasTicketObserver = observeKabiroRead(
    () => {
      const projectId = dependencies.selectedProjectID(),
        resourceId = dependencies.selectedTicketID();
      return projectId && resourceId ? { projectId, scope: "ticket", resourceId } : null;
    },
    async () => {
      await refreshTicketDetail();
      dependencies.setSyncError("");
    },
    (cause) =>
      dependencies.setSyncError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errTicketUpdatesUnavailable"),
      ),
  );

  const hasConversationObserver = observeKabiroRead(
    () => {
      const projectId = dependencies.selectedProjectID();
      const ticketId = dependencies.assistantTicketID();
      const space = ticketId ? "project" : (dependencies.assistantSpace?.() ?? "project");
      // PersonalCodingPanel owns its own live query for developer studio/IDE spaces.
      if (!ticketId && space !== "project" && dependencies.canDevelopProject?.()) return null;
      return projectId && dependencies.agentOpen()
        ? {
            projectId,
            scope: "conversation",
            resourceId: ticketId ?? projectId,
          }
        : null;
    },
    async () => {
      await refreshConversation();
      dependencies.setSyncError("");
    },
    (cause) =>
      dependencies.setSyncError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errConversationUpdatesUnavailable"),
      ),
  );

  observeKabiroRead(
    () => {
      const projectId = dependencies.selectedProjectID();
      return projectId && dependencies.workspaceTabs().some((tab) => tab.view === "knowledge")
        ? { projectId, scope: "knowledge", resourceId: projectId }
        : null;
    },
    async (signal) => {
      await dependencies.refreshKnowledge(signal);
      dependencies.setSyncError("");
    },
    (cause) =>
      dependencies.setSyncError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errWikiUpdatesUnavailable"),
      ),
  );

  const activeAgentChangeID = () =>
    (dependencies.assistantTicketID() ? dependencies.threadChange?.()?.id : undefined) ??
    dependencies.selectedChange()?.id;

  const agentActivityTarget = createMemo(() => {
    const changeID = activeAgentChangeID();
    return dependencies.agentOpen() && changeID
      ? `${changeID}:${dependencies.agentActivityRevision()}`
      : "";
  });

  createEffect(
    () => agentActivityTarget(),
    (target) => {
      const changeID = target.split(":")[0];
      if (!changeID) return;
      const observedChangeID = changeID;
      const controller = new AbortController();
      let detach: (() => void) | undefined;
      function synchronize() {
        detach?.();
        detach = undefined;
        if (document.hidden || controller.signal.aborted) return;
        const read = dependencies.agentReadFence.beginRead();
        detach = observeAgentActivity({
          changeID: observedChangeID,
          signal: controller.signal,
          snapshot: (view) => {
            if (activeAgentChangeID() === changeID && dependencies.agentOpen()) {
              dependencies.publishAgentView(observedChangeID, view, read);
              const projectID = dependencies.selectedProjectID();
              const ticketID = ticketIDForChange(observedChangeID);
              if (projectID && ticketID) {
                updateCachedTicketContext(projectID, ticketID, {
                  agent: { changeID: observedChangeID, view },
                });
              }
            }
          },
          disconnected: () => {
            if (activeAgentChangeID() === changeID && dependencies.agentReadFence.current(read))
              dependencies.setAgent((view) => ({ ...view, messagesAvailable: false }));
          },
        });
      }
      synchronize();
      document.addEventListener("visibilitychange", synchronize);
      return () => {
        controller.abort();
        detach?.();
        document.removeEventListener("visibilitychange", synchronize);
      };
    },
  );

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

  createEffect(
    () => activeProjectTurnTarget(),
    (target) => {
      if (!target) return;
      const [projectPart, turnPart, ticketPart, contextPart, spacePart] = target.split("\0");
      if (!projectPart || !turnPart) return;
      const projectID = projectPart;
      const turnID = turnPart;
      if (dependencies.conversationReadFence.isStreamingTurn(turnID)) return;
      const ticketID = ticketPart || undefined;
      const contextID = contextPart || undefined;
      const space = (spacePart || "project") as NonTicketConversationSpace;
      const scopeKey = dependencies.assistantKey?.() ?? "";
      const controller = new AbortController();
      let detach: (() => void) | undefined;
      function synchronize() {
        detach?.();
        detach = undefined;
        if (document.hidden || controller.signal.aborted) return;
        if (dependencies.conversationReadFence.isStreamingTurn(turnID)) return;
        detach = observeConversationStream(
          {
            signal: controller.signal,
            onProgress: (id, progress) => {
              if (!scopeKey || controller.signal.aborted) return;
              dependencies.conversationReadFence.publishProgress(scopeKey, id, progress);
            },
            onAnswer: (id, text) => {
              if (!scopeKey || controller.signal.aborted) return;
              dependencies.conversationReadFence.publishProvisional(scopeKey, id, text);
            },
            onComplete: (view) => {
              if (controller.signal.aborted) return;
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
          (signal) =>
            serverCall(
              observeConversationTurn({
                ...{ signal },
                data: [
                  projectID,
                  {
                    turnId: turnID,
                    ...(ticketID ? { ticketId: ticketID } : space !== "project" ? { space } : {}),
                    ...(contextID ? { contextId: contextID } : {}),
                  },
                ],
              }),
            ),
        );
      }
      synchronize();
      document.addEventListener("visibilitychange", synchronize);
      return () => {
        controller.abort();
        detach?.();
        document.removeEventListener("visibilitychange", synchronize);
      };
    },
  );

  async function refreshTicketDetail(ticketID = dependencies.selectedTicketID()) {
    const generation = ++dependencies.ticketReadGeneration;
    const projectID = dependencies.selectedProjectID();
    if (ticketID) {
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
  }

  let inFlightConversation: { key: string; promise: Promise<void> } | undefined;

  function isActiveConversationTarget(
    generation: number,
    projectID: string,
    ticketID: string | undefined,
    space: NonTicketConversationSpace,
    selection: string | undefined,
  ): boolean {
    return (
      !dependencies.workspaceDisposed &&
      dependencies.conversationReadFence.currentRead(generation) &&
      dependencies.selectedProjectID() === projectID &&
      dependencies.assistantTicketID() === ticketID &&
      (Boolean(ticketID) || (dependencies.assistantSpace?.() ?? "project") === space) &&
      dependencies.selectedConversation() === selection
    );
  }

  async function refreshConversation(
    projectID = dependencies.selectedProjectID(),
    ticketID = dependencies.assistantTicketID(),
  ) {
    const selection = dependencies.selectedConversation();
    const space = ticketID ? "project" : (dependencies.assistantSpace?.() ?? "project");
    if (!projectID) {
      dependencies.setConversation(undefined);
      return;
    }
    if (!ticketID && space !== "project" && dependencies.canDevelopProject?.()) {
      return;
    }
    const requestKey = `${projectID}\0${ticketID ?? ""}\0${space}\0${selection ?? ""}`;
    if (inFlightConversation?.key === requestKey) {
      return inFlightConversation.promise;
    }
    const generation = dependencies.conversationReadFence.beginRead();
    const readInput = {
      ...(ticketID ? { ticketId: ticketID } : space !== "project" ? { space } : {}),
      ...(selection ? { contextId: selection } : {}),
    };
    const promise = (async () => {
      const value = await serverCall(getConversation({ data: [projectID, readInput] }));
      if (!isActiveConversationTarget(generation, projectID, ticketID, space, selection)) return;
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
      if (inFlightConversation?.promise === promise) {
        inFlightConversation = undefined;
      }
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
  createEffect(
    () => dependencies.detail(),
    (current) => {
      if (!current) return;
      updateCachedTicketContext(current.ticket.projectId, current.ticket.id, { detail: current });
    },
  );
  createEffect(
    () => dependencies.conversation?.(),
    (current) => {
      if (!current?.ticketId) return;
      updateCachedTicketContext(current.projectId, current.ticketId, { conversation: current });
    },
  );

  // Decoupled read triggers: avoid re-running all 5 lifecycle RPCs when Stage 1 updates
  // selectedChange, when closing chat, or when switching conversation threads.
  createEffect(
    () => agentDeliveryKey(),
    (key) => {
      if (lifecycleCoreUpdating || key === lastAgentDeliveryKey) return;
      lastAgentDeliveryKey = key;
      const projectID = untrack(dependencies.selectedProjectID);
      const ticketID = untrack(dependencies.selectedTicketID);
      const changeID = untrack(dependencies.selectedChange)?.id;
      const cached =
        projectID && ticketID ? getCachedTicketContext(projectID, ticketID) : undefined;
      if (cached?.agent && changeID && cached.agent.changeID === changeID) {
        const read = dependencies.agentReadFence.beginRead();
        dependencies.publishAgentView(changeID, cached.agent.view, read, false);
      } else {
        dependencies.resetAgentView();
      }
      if (cached?.delivery !== undefined && changeID) {
        dependencies.setDelivery(cached.delivery);
      }
      void agentDeliveryRead.refresh();
    },
  );

  let lastConversationContext: string | undefined;
  createEffect(
    () => {
      if (!dependencies.agentOpen()) return "";
      return `${dependencies.selectedProjectID() ?? ""}\0${dependencies.assistantTicketID() ?? ""}\0${dependencies.assistantSpace?.() ?? "project"}\0${dependencies.selectedConversation() ?? ""}`;
    },
    (key) => {
      if (!key) {
        lastConversationContext = undefined;
        return;
      }
      const previous = lastConversationContext;
      lastConversationContext = key;
      const prevPrefix = previous?.split("\0").slice(0, 2).join("\0");
      const nextPrefix = key.split("\0").slice(0, 2).join("\0");
      if (!hasConversationObserver || (previous !== undefined && prevPrefix === nextPrefix)) {
        void untrack(refreshConversation).catch((cause) =>
          dependencies.setSyncError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("desktop.errConversationUpdatesUnavailable"),
          ),
        );
      }
    },
  );

  if (!hasLifecycleObserver) {
    createEffect(
      () => dependencies.selectedProjectID(),
      () => {
        void untrack(refreshLifecycleState).catch((cause) =>
          dependencies.setSyncError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("desktop.errSharedUpdatesCouldNotLoad"),
          ),
        );
      },
    );
  }

  if (!hasTicketObserver) {
    createChangeEffect(
      () => [dependencies.selectedProjectID(), dependencies.selectedTicketID()] as const,
      () => {
        void untrack(refreshTicketDetail).catch((cause) =>
          dependencies.setSyncError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("desktop.errTicketUpdatesUnavailable"),
          ),
        );
      },
    );
  }

  return { refreshConversation, refreshTicketDetail, refreshServerState, refreshLifecycleState };
}
