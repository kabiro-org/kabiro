import { untrack } from "solid-js";
import type { NonTicketConversationSpace } from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import { observeAgentStream } from "../../agents/agent/observe-stream";
import { observeConversationStream } from "../../agents/conversations/client";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { createWorkspaceState } from "../../coding/workspace/state";
import { isActiveTurnState } from "../../planning/tickets/client";
import {
  getAgentActivity,
  getAgentView,
  getConversation,
  observeConversationTurn,
} from "../../platform/server-functions/agents";
import { getDelivery, getProjectLifecycle } from "../../platform/server-functions/coding";
import { plainErrorMessage } from "../../shared/command-error";
import { type TranslationKey, t } from "../i18n/client";
import {
  type AsyncRead,
  type AsyncReadOptions,
  createAsyncRead,
  createChangeEffect,
} from "../realtime/reads";
import type { createAssistantPresentation } from "./assistant-presentation";
import { conversationScopePayload } from "./conversation-commands";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopCore } from "./kabiro-workspace-state";

const withSignal = <T>(signal: AbortSignal | undefined, data: T) =>
  signal ? { signal, data } : { data };

function observeVisibleStream(connect: (signal: AbortSignal) => (() => void) | undefined) {
  const controller = new AbortController();
  let detach: (() => void) | undefined;
  const sync = () => {
    detach?.();
    detach =
      !document.hidden && !controller.signal.aborted ? connect(controller.signal) : undefined;
  };
  sync();
  document.addEventListener("visibilitychange", sync);
  return () => {
    controller.abort();
    detach?.();
    document.removeEventListener("visibilitychange", sync);
  };
}

const createSyncedRead = <T, Scope = string>(
  setSyncError: (message: string) => void,
  errorKey: TranslationKey,
  options: Omit<AsyncReadOptions<T, Scope>, "fallbackError" | "onError">,
): AsyncRead<T> =>
  createAsyncRead<T, Scope>({
    ...options,
    fallbackError: t(errorKey),
    fetch: async (scope, signal) => {
      const result = await options.fetch(scope, signal);
      setSyncError("");
      return result;
    },
    onError: (cause) =>
      setSyncError(cause instanceof Error ? plainErrorMessage(cause.message) : t(errorKey)),
  });

export function createPrimaryDesktopQueries(input: {
  selectedProjectID: () => string | undefined;
  selectedTicketID: () => string | undefined;
  workspaces: ReturnType<typeof createWorkspaceState>;
  setSyncError: (message: string) => void;
  reloadTrashedTicketIfOpen: (ticketID: string) => void;
}) {
  const lifecycleQuery = createSyncedRead(
    input.setSyncError,
    "desktop.errKabiroUpdatesUnavailable",
    {
      scope: () => input.selectedProjectID() || undefined,
      readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
      fetch: (projectId, signal) => getProjectLifecycle(withSignal(signal, projectId)),
      onSuccess: (data, projectId) => {
        const staging = data.attempts.find(
          (a) =>
            a.projectId === projectId &&
            a.runtimeKind === "staging" &&
            a.currentStaging &&
            a.state === "ready",
        );
        input.workspaces.followStaging(projectId, staging?.id);
        const tid = input.selectedTicketID();
        if (tid) input.reloadTrashedTicketIfOpen(tid);
      },
    },
  );

  const deliveryQuery = createSyncedRead<
    DeliveryView | undefined,
    { projectId: string; changeId: string }
  >(input.setSyncError, "desktop.errSharedUpdatesCouldNotLoad", {
    scope: () => {
      const [projectId, ticketId] = [input.selectedProjectID(), input.selectedTicketID()];
      const changeId = ticketId
        ? lifecycleQuery.data()?.changes.findLast((c) => c.id === ticketId)?.id
        : undefined;
      return projectId && changeId ? { projectId, changeId } : undefined;
    },
    readSource: ({ projectId }) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    fetch: ({ changeId }, signal) => getDelivery(withSignal(signal, changeId)),
  });

  return { lifecycleQuery, deliveryQuery };
}

export function createConversationRead(input: {
  selectedProjectID: () => string | undefined;
  assistantTicketID: () => string | undefined;
  agentOpen: () => boolean;
  setSyncError: (message: string) => void;
  onSuccess: (v: ConversationView | undefined) => void;
}) {
  return createSyncedRead<
    ConversationView | undefined,
    { projectId: string; ticketId: string | undefined; space: NonTicketConversationSpace }
  >(input.setSyncError, "desktop.errConversationUpdatesUnavailable", {
    scope: () => {
      const projectId = input.selectedProjectID();
      return projectId && input.agentOpen()
        ? { projectId, ticketId: input.assistantTicketID(), space: "project" }
        : undefined;
    },
    readSource: ({ projectId, ticketId }) => ({
      projectId,
      scope: "conversation",
      resourceId: ticketId || projectId,
    }),
    fetch: async (scope, signal) =>
      (await getConversation(
        withSignal(signal, {
          projectId: scope.projectId,
          input: conversationScopePayload(scope.ticketId, scope.space, undefined),
        }),
      )) ?? undefined,
    onSuccess: input.onSuccess,
  });
}

export function createDesktopReads(deps: {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
}) {
  const {
    selectedProjectID,
    selectedTicketID,
    setSyncError,
    assistantTicketID,
    windowState,
    conversationQuery,
    conversationScopeKey,
    conversationState,
    lifecycleQuery,
    ticketDetailHandle,
    deliveryQuery,
  } = deps.core;
  const { agentState, presentation } = deps;
  const activeAgentChangeID = () =>
    (assistantTicketID() ? presentation.threadChange()?.id : undefined) ??
    presentation.selectedChange()?.id;

  const agentSummaryQuery = createSyncedRead<
    { view: AgentView; read: ReturnType<typeof agentState.agentReadFence.beginRead> },
    { projectId: string; agentId: string }
  >(setSyncError, "desktop.errSharedUpdatesCouldNotLoad", {
    scope: () => {
      const [projectId, agentId] = [
        selectedProjectID(),
        !windowState.agentOpen() ? presentation.selectedChange()?.id : undefined,
      ];
      return projectId && agentId ? { projectId, agentId } : undefined;
    },
    readSource: ({ projectId }) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    fetch: async ({ agentId }, signal) => ({
      read: agentState.agentReadFence.beginRead(),
      view: await getAgentView(withSignal(signal, { changeId: agentId, history: false })),
    }),
    onSuccess: ({ view, read }, { agentId }) =>
      agentState.publishAgentView(agentId, view, read, false),
  });

  async function refreshTicketDetail(ticketID = selectedTicketID()) {
    const handle = ticketDetailHandle();
    if (!selectedProjectID() || !ticketID || selectedTicketID() !== ticketID || !handle)
      return undefined;
    await handle.reload();
    if (handle.error()) throw new Error(handle.error());
    const loaded = handle.data();
    return loaded?.ticket.id === ticketID ? loaded : undefined;
  }

  async function refreshConversation(
    projectID = selectedProjectID(),
    ticketID = assistantTicketID(),
  ) {
    if (!projectID) return conversationState.replace(undefined);
    if (selectedProjectID() !== projectID || assistantTicketID() !== ticketID) return;
    if (windowState.agentOpen()) {
      await conversationQuery.reload();
      if (conversationQuery.error()) throw new Error(conversationQuery.error());
      return;
    }
    const value = await getConversation({
      data: {
        projectId: projectID,
        input: conversationScopePayload(ticketID, "project", undefined),
      },
    });
    if (
      !deps.core.isDisposed() &&
      selectedProjectID() === projectID &&
      assistantTicketID() === ticketID
    )
      conversationState.publish(value ?? undefined);
  }

  createChangeEffect(
    () => {
      const changeID = activeAgentChangeID();
      return windowState.agentOpen() && changeID
        ? ([changeID, agentState.agentActivityRevision()] as const)
        : undefined;
    },
    (target) => {
      const changeID = target?.[0];
      if (!changeID) return;
      return observeVisibleStream((signal) => {
        const read = agentState.agentReadFence.beginRead();
        return observeAgentStream(
          {
            signal,
            snapshot: (view) =>
              activeAgentChangeID() === changeID &&
              windowState.agentOpen() &&
              agentState.publishAgentView(changeID, view, read),
            disconnected: () =>
              activeAgentChangeID() === changeID &&
              agentState.agentReadFence.current(read) &&
              agentState.setAgent((v) => ({ ...v, messagesAvailable: false })),
          },
          (s) => getAgentActivity(withSignal(s, changeID)),
        );
      });
    },
  );

  createChangeEffect(
    () => {
      if (!windowState.agentOpen()) return undefined;
      const [projectID, conv] = [selectedProjectID(), conversationState.current()];
      const turn = conv?.turn;
      return projectID &&
        conv &&
        conv.mode !== "build" &&
        turn &&
        isActiveTurnState(turn.state) &&
        !conversationState.isStreamingTurn(turn.id)
        ? { projectID, turnID: turn.id, ticketID: assistantTicketID() }
        : undefined;
    },
    (target) => {
      if (!target || conversationState.isStreamingTurn(target.turnID)) return;
      const { projectID, turnID, ticketID } = target;
      const scopeKey = untrack(conversationScopeKey);
      return observeVisibleStream((signal) =>
        conversationState.isStreamingTurn(turnID)
          ? undefined
          : observeConversationStream(
              {
                signal,
                onProgress: (id, p) =>
                  !signal.aborted && conversationState.publishProgress(scopeKey, id, p),
                onAnswer: (id, text) =>
                  !signal.aborted && conversationState.publishProvisional(scopeKey, id, text),
                onComplete: (view) => {
                  if (signal.aborted) return;
                  conversationState.clearProvisional(scopeKey, turnID);
                  if (selectedProjectID() !== projectID || assistantTicketID() !== ticketID) return;
                  conversationState.publish(view);
                  if (view.ticketId && view.ticketId === selectedTicketID())
                    void refreshTicketDetail(view.ticketId).catch(() => undefined);
                },
              },
              (s) =>
                observeConversationTurn(
                  withSignal(s, {
                    id: projectID,
                    input: {
                      turnId: turnID,
                      ...conversationScopePayload(ticketID, "project", undefined),
                    },
                  }),
                ),
            ),
      );
    },
  );

  async function refreshLifecycleState() {
    await lifecycleQuery.reload();
    await Promise.all([deliveryQuery.reload(), agentSummaryQuery.reload()]);
    const err = lifecycleQuery.error() || deliveryQuery.error() || agentSummaryQuery.error();
    if (err) throw new Error(err);
  }

  return {
    refreshConversation,
    refreshTicketDetail,
    refreshLifecycleState,
    async refreshServerState() {
      const results = await Promise.allSettled([
        refreshLifecycleState(),
        refreshTicketDetail(),
        refreshConversation(),
      ]);
      const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw failed.reason;
    },
  };
}
