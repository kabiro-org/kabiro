import { untrack } from "solid-js";
import type { NonTicketConversationSpace } from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import { observeAgentStream } from "../../agents/agent/observe-stream";
import { observeConversationStream } from "../../agents/conversations/client";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import { isActiveTurnState } from "../../planning/tickets/client";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { type TranslationKey, t } from "../i18n/client";
import { unavailableLink } from "../navigation/params";
import { type AsyncRead, type AsyncReadOptions, createAsyncRead } from "../realtime/reads";
import type { createAssistantPresentation } from "./assistant-presentation";
import { conversationScopePayload } from "./conversation-commands";
import type { TicketDetail } from "./desktop-space-state";
import type { DesktopCore } from "./kabiro";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { ProjectPanes } from "./kabiro-window-state";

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
  panes: ProjectPanes;
  setSyncError: (message: string) => void;
  recordRecentTicket: (projectID: string, ticketID: string, title: string) => void;
}) {
  const ticketDetailQuery: AsyncRead<TicketDetail> = createSyncedRead<
    TicketDetail,
    { projectId: string; ticketId: string }
  >(input.setSyncError, "desktop.errTicketUpdatesUnavailable", {
    scope: () => {
      const [projectId, ticketId] = [input.selectedProjectID(), input.selectedTicketID()];
      return projectId && ticketId ? { projectId, ticketId } : undefined;
    },
    readSource: ({ projectId, ticketId }) => ({
      projectId,
      scope: "ticket",
      resourceId: ticketId,
    }),
    fetch: async ({ projectId, ticketId }, signal) => {
      const body = await rpc.getTicketDetail(ticketId, signal);
      if (body.ticket.id !== ticketId || body.ticket.projectId !== projectId)
        throw new Error(unavailableLink);
      const existing = ticketDetailQuery.data();
      return existing?.ticket.id === ticketId && body.ticket.version < existing.ticket.version
        ? existing
        : body;
    },
    onSuccess: (body, { projectId, ticketId }) =>
      input.recordRecentTicket(projectId, ticketId, body.ticket.title),
  });

  const lifecycleQuery = createSyncedRead(
    input.setSyncError,
    "desktop.errKabiroUpdatesUnavailable",
    {
      scope: () => input.selectedProjectID() || undefined,
      readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
      fetch: (projectId, signal) => rpc.getProjectLifecycle(projectId, signal),
      onSuccess: (data, projectId) => {
        const staging = data.attempts.find(
          (a) =>
            a.projectId === projectId &&
            a.runtimeKind === "staging" &&
            a.currentStaging &&
            a.state === "ready",
        );
        input.panes.followStaging(projectId, staging?.id);
        const tid = input.selectedTicketID();
        const open = untrack(ticketDetailQuery.data);
        if (tid && open?.ticket.trashedAt && open.ticket.id === tid)
          void ticketDetailQuery.reload();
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
    fetch: ({ changeId }, signal) => rpc.getDelivery(changeId, signal),
  });

  return { ticketDetailQuery, lifecycleQuery, deliveryQuery };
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
      (await rpc.getConversation(
        {
          projectId: scope.projectId,
          input: conversationScopePayload(scope.ticketId, scope.space),
        },
        signal,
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
    ticketDetailQuery,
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
      view: await rpc.getAgentView({ changeId: agentId, history: false }, signal),
    }),
    onSuccess: ({ view, read }, { agentId }) =>
      agentState.publishAgentView(agentId, view, read, false),
  });

  async function refreshTicketDetail(ticketID = selectedTicketID()) {
    if (!selectedProjectID() || !ticketID || selectedTicketID() !== ticketID) return undefined;
    await ticketDetailQuery.reload();
    if (ticketDetailQuery.error()) throw new Error(ticketDetailQuery.error());
    const loaded = ticketDetailQuery.data();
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
    const value = await rpc.getConversation({
      projectId: projectID,
      input: conversationScopePayload(ticketID, "project"),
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
          (s) => rpc.getAgentActivity(changeID, s),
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
                rpc.observeConversationTurn(
                  {
                    id: projectID,
                    input: {
                      turnId: turnID,
                      ...conversationScopePayload(ticketID, "project"),
                    },
                  },
                  s,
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

export type DesktopReads = ReturnType<typeof createDesktopReads>;
