import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, createMemo, onCleanup, untrack } from "solid-js";
import type { NonTicketConversationSpace } from "#domain/conversation/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import { observeAgentActivity } from "./agent-activity-stream";
import type { Change } from "../../coding/change/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import { observeConversationStream } from "../../agents/conversations/client";
import type { DeliveryView } from "../../coding/delivery/contracts";
import { t } from "../i18n/client";
import type { createKnowledgeState } from "../../planning/knowledge/state";
import { unavailableLink } from "../navigation/desktop";
import type { ConversationView } from "../../agents/project-agent/contracts";
import type { AppPreview, RuntimeAttempt } from "../../coding/runtime/contracts";
import { getAgentView } from "../../platform/server-functions/agent";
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
import { isActiveTurnState } from "../../planning/tickets/client";
import type { createWorkspaceState } from "../../coding/workspace/state";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { createInvalidatedRead } from "../zero/invalidated-read";
import { observeKabiroRead } from "../zero/reads";
import type { TicketDetail } from "./contracts";
import type { createConversationState } from "./conversation-state";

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

  async function readLifecycleAgentAndDelivery(signal: AbortSignal): Promise<unknown> {
    const deliveryChangeID = dependencies.selectedChange()?.id;
    const observedAgentChangeID = observedLifecycleChangeID();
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
    let firstFailure: unknown;
    if (agentResult.status === "fulfilled") {
      const agentView = agentResult.value;
      if (
        agentView &&
        observedAgentChangeID &&
        observedLifecycleChangeID() === observedAgentChangeID &&
        read &&
        dependencies.agentReadFence.current(read)
      ) {
        dependencies.publishAgentView(observedAgentChangeID, agentView, read, false);
      }
    } else {
      firstFailure ??= agentResult.reason;
    }
    if (deliveryResult.status === "fulfilled") {
      if (deliveryChangeID && dependencies.selectedChange()?.id === deliveryChangeID) {
        dependencies.setDelivery(deliveryResult.value);
      } else if (!deliveryChangeID) {
        dependencies.setDelivery(undefined);
      }
    } else {
      firstFailure ??= deliveryResult.reason;
    }
    return firstFailure;
  }

  async function readLifecycleState(signal: AbortSignal) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    const [changeResult, attemptResult, previewResult] = await Promise.allSettled([
      serverCall(getChanges({ ...{ signal }, data: [projectID] })),
      serverCall(getRuntimeAttempts({ ...{ signal }, data: [projectID] })),
      serverCall(getProjectPreviews({ ...{ signal }, data: [projectID] })),
    ]);
    if (dependencies.selectedProjectID() !== projectID) return;
    let firstFailure = applyCoreLifecycleResults(
      projectID,
      changeResult,
      attemptResult,
      previewResult,
    );
    if (
      dependencies.detail()?.ticket.trashedAt &&
      dependencies.detail()?.ticket.id === dependencies.selectedTicketID()
    ) {
      await refreshTicketDetail().catch((cause) => {
        firstFailure ??= cause;
      });
    }
    const agentDeliveryFailure = await readLifecycleAgentAndDelivery(signal);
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

  const refreshLifecycleState = lifecycleRead.refresh;

  onCleanup(lifecycleRead.stop);

  observeKabiroRead(
    () => {
      const projectId = dependencies.selectedProjectID();
      return projectId ? { projectId, scope: "lifecycle", resourceId: projectId } : null;
    },
    () => refreshLifecycleState(),
  );

  observeKabiroRead(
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

  observeKabiroRead(
    () => {
      const projectId = dependencies.selectedProjectID();
      return projectId && dependencies.agentOpen()
        ? {
            projectId,
            scope: "conversation",
            resourceId: dependencies.assistantTicketID() ?? projectId,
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
            if (activeAgentChangeID() === changeID && dependencies.agentOpen())
              dependencies.publishAgentView(observedChangeID, view, read);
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

  async function refreshConversation(
    projectID = dependencies.selectedProjectID(),
    ticketID = dependencies.assistantTicketID(),
  ) {
    const generation = dependencies.conversationReadFence.beginRead();
    const selection = dependencies.selectedConversation();
    const space = ticketID ? "project" : (dependencies.assistantSpace?.() ?? "project");
    if (!projectID) {
      dependencies.setConversation(undefined);
      return;
    }
    const value = await serverCall(
      getConversation({
        data: [
          projectID,
          {
            ...(ticketID ? { ticketId: ticketID } : space !== "project" ? { space } : {}),
            ...(selection ? { contextId: selection } : {}),
          },
        ],
      }),
    );
    if (
      dependencies.workspaceDisposed ||
      !dependencies.conversationReadFence.currentRead(generation) ||
      dependencies.selectedProjectID() !== projectID ||
      dependencies.assistantTicketID() !== ticketID ||
      (!ticketID && (dependencies.assistantSpace?.() ?? "project") !== space) ||
      dependencies.selectedConversation() !== selection
    )
      return;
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

  const observedContext = createMemo(() =>
    JSON.stringify([
      dependencies.selectedProjectID(),
      dependencies.agentOpen(),
      dependencies.selectedChange()?.id,
      dependencies.selectedConversation(),
    ]),
  );

  createEffect(observedContext, () => {
    // observedContext defines the subscription; refresh is a scoped read action.
    void untrack(refreshServerState).catch((cause) =>
      dependencies.setSyncError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errSharedUpdatesCouldNotLoad"),
      ),
    );
  });

  return { refreshConversation, refreshTicketDetail, refreshServerState, refreshLifecycleState };
}
