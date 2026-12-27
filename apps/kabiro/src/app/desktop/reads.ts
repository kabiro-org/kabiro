import { untrack } from "solid-js";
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
import { type SessionSelection, selectedSessionId, type TicketDetail } from "./desktop-space-state";
import type { DesktopCore } from "./kabiro";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { ProjectPanes } from "./kabiro-window-state";

function observeVisibleStream(connect: (signal: AbortSignal) => (() => void) | undefined) {
  const ac = new AbortController();
  let detach: (() => void) | undefined;
  const sync = () => {
    detach?.();
    detach = !document.hidden && !ac.signal.aborted ? connect(ac.signal) : undefined;
  };
  sync();
  document.addEventListener("visibilitychange", sync, { signal: ac.signal });
  return () => {
    ac.abort();
    detach?.();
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
    readSource: ({ projectId, ticketId }) => ({ projectId, scope: "ticket", resourceId: ticketId }),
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
        const [tid, open] = [input.selectedTicketID(), untrack(ticketDetailQuery.data)];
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
  session: () => SessionSelection;
  conversationActive: () => boolean;
  setSyncError: (message: string) => void;
  onSuccess: (v: ConversationView | undefined) => void;
}) {
  return createSyncedRead<
    ConversationView | undefined,
    { projectId: string; ticketId: string | undefined; conversationId: string | undefined }
  >(input.setSyncError, "desktop.errConversationUpdatesUnavailable", {
    scope: () => {
      const [projectId, ticketId, sel] = [
        input.selectedProjectID(),
        input.assistantTicketID(),
        input.session(),
      ];
      if (!projectId || !input.conversationActive() || (!ticketId && sel.kind === "draft"))
        return undefined;
      return { projectId, ticketId, conversationId: ticketId ? undefined : selectedSessionId(sel) };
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
          input: conversationScopePayload(scope.ticketId, scope.conversationId),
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
  const { core: c, agentState, presentation } = deps;
  const activeAgentChangeID = () =>
    (c.assistantTicketID() ? presentation.threadChange()?.id : undefined) ??
    presentation.selectedChange()?.id;

  const agentSummaryQuery = createSyncedRead<
    { view: AgentView; readSignal: AbortSignal },
    { projectId: string; agentId: string }
  >(c.setSyncError, "desktop.errSharedUpdatesCouldNotLoad", {
    scope: () => {
      const [projectId, agentId] = [
        c.selectedProjectID(),
        !c.windowState.agentOpen() ? presentation.selectedChange()?.id : undefined,
      ];
      return projectId && agentId ? { projectId, agentId } : undefined;
    },
    readSource: ({ projectId }) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    fetch: async ({ agentId }, signal) => ({
      readSignal: agentState.currentReadSignal(),
      view: await rpc.getAgentView({ changeId: agentId, history: false }, signal),
    }),
    onSuccess: ({ view, readSignal }, { agentId }) =>
      agentState.publishAgentView(agentId, view, { readSignal, historyRequested: false }),
  });

  async function refreshTicketDetail(ticketID = c.selectedTicketID()) {
    if (!c.selectedProjectID() || !ticketID || c.selectedTicketID() !== ticketID) return undefined;
    await c.ticketDetailQuery.reload();
    if (c.ticketDetailQuery.error()) throw new Error(c.ticketDetailQuery.error());
    const loaded = c.ticketDetailQuery.data();
    return loaded?.ticket.id === ticketID ? loaded : undefined;
  }

  async function refreshConversation(
    projectID = c.selectedProjectID(),
    ticketID = c.assistantTicketID(),
  ) {
    if (!projectID) return c.conversationState.replace(undefined);
    if (c.selectedProjectID() !== projectID || c.assistantTicketID() !== ticketID) return;
    if (!(c.windowState.agentOpen() || c.store.islandMode === "peek")) return;
    if (!c.conversationQuery.loading()) await c.conversationQuery.reload();
    if (c.conversationQuery.error()) throw new Error(c.conversationQuery.error());
  }

  createChangeEffect(
    () => {
      const changeID = activeAgentChangeID();
      return c.windowState.agentOpen() && changeID
        ? ([changeID, agentState.agentActivityRevision()] as const)
        : undefined;
    },
    (target) => {
      const changeID = target?.[0];
      if (!changeID) return;
      return observeVisibleStream((signal) => {
        const readSignal = agentState.currentReadSignal();
        return observeAgentStream(
          {
            signal: AbortSignal.any([signal, readSignal]),
            snapshot: (view) =>
              activeAgentChangeID() === changeID &&
              c.windowState.agentOpen() &&
              agentState.publishAgentView(changeID, view, { readSignal }),
            disconnected: () =>
              activeAgentChangeID() === changeID &&
              !readSignal.aborted &&
              agentState.setAgent((v) => ({ ...v, messagesAvailable: false })),
          },
          (s) => rpc.getAgentActivity(changeID, s),
        );
      });
    },
  );

  createChangeEffect(
    () => {
      if (!c.windowState.agentOpen() && c.store.islandMode !== "peek") return undefined;
      const [projectID, conv, ticketID] = [
        c.selectedProjectID(),
        c.conversationState.current(),
        c.assistantTicketID(),
      ];
      const turn = conv?.turn;
      return projectID &&
        conv &&
        conv.mode !== "build" &&
        turn &&
        isActiveTurnState(turn.state) &&
        !c.conversationState.isStreamingTurn(turn.id)
        ? { projectID, turnID: turn.id, ticketID, conversationID: ticketID ? undefined : conv.id }
        : undefined;
    },
    (target) => {
      if (!target || c.conversationState.isStreamingTurn(target.turnID)) return;
      const { projectID, turnID, ticketID, conversationID } = target;
      const scopeKey = untrack(c.conversationScopeKey);
      return observeVisibleStream((signal) =>
        c.conversationState.isStreamingTurn(turnID)
          ? undefined
          : observeConversationStream(
              {
                signal,
                onProgress: (id, p) =>
                  !signal.aborted && c.conversationState.publishProgress(scopeKey, id, p),
                onAnswer: (id, text) =>
                  !signal.aborted && c.conversationState.publishProvisional(scopeKey, id, text),
                onComplete: (view) => {
                  if (signal.aborted) return;
                  c.conversationState.clearProvisional(scopeKey, turnID);
                  if (
                    c.selectedProjectID() !== projectID ||
                    c.assistantTicketID() !== ticketID ||
                    c.conversationScopeKey() !== scopeKey
                  )
                    return;
                  c.conversationState.publish(view);
                  c.reloadSessions();
                  if (view.ticketId && view.ticketId === c.selectedTicketID())
                    void refreshTicketDetail(view.ticketId).catch(() => undefined);
                },
              },
              (s) =>
                rpc.observeConversationTurn(
                  {
                    id: projectID,
                    input: {
                      turnId: turnID,
                      ...conversationScopePayload(ticketID, conversationID),
                    },
                  },
                  s,
                ),
            ),
      );
    },
  );

  async function refreshLifecycleState() {
    await c.lifecycleQuery.reload();
    await Promise.all([c.deliveryQuery.reload(), agentSummaryQuery.reload()]);
    const err = c.lifecycleQuery.error() || c.deliveryQuery.error() || agentSummaryQuery.error();
    if (err) throw new Error(err);
  }

  return {
    refreshConversation,
    refreshTicketDetail,
    refreshLifecycleState,
    async refreshServerState() {
      const failed = (
        await Promise.allSettled([
          refreshLifecycleState(),
          refreshTicketDetail(),
          refreshConversation(),
        ])
      ).find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw failed.reason;
    },
  };
}

export type DesktopReads = ReturnType<typeof createDesktopReads>;
