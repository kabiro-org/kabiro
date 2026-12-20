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
import { getTicketDetail } from "../../platform/server-functions/planning";
import { shallowEqual } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { type TranslationKey, t } from "../i18n/client";
import { unavailableLink } from "../navigation/params";
import { queryKeys } from "../realtime/query-keys";
import {
  createChangeEffect,
  createLiveQuery,
  type LiveQuery,
  type LiveQueryOptions,
} from "../realtime/reads";
import type { createAssistantPresentation } from "./assistant-presentation";
import { conversationScopePayload } from "./conversation-commands";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopCore, TicketDetail } from "./kabiro-workspace-state";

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

const createSyncedQuery = <T, Scope = string>(
  setSyncError: (message: string) => void,
  errorKey: TranslationKey,
  options: Omit<LiveQueryOptions<T, Scope>, "fallbackError" | "onError">,
): LiveQuery<T, Scope> =>
  createLiveQuery<T, Scope>({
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
}) {
  const lifecycleQuery = createSyncedQuery(
    input.setSyncError,
    "desktop.errKabiroUpdatesUnavailable",
    {
      scope: () => input.selectedProjectID() || undefined,
      staleCacheKey: (projectId) => queryKeys.lifecycle(projectId),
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
        const cur = ticketDetailQuery.data();
        if (cur?.ticket.trashedAt && cur.ticket.id === input.selectedTicketID())
          void ticketDetailQuery.reload();
      },
    },
  );

  const ticketDetailQuery: LiveQuery<TicketDetail, { projectId: string; ticketId: string }> =
    createSyncedQuery(input.setSyncError, "desktop.errTicketUpdatesUnavailable", {
      scope: () => {
        const [projectId, ticketId] = [input.selectedProjectID(), input.selectedTicketID()];
        return projectId && ticketId ? { projectId, ticketId } : undefined;
      },
      staleCacheKey: ({ projectId, ticketId }) => queryKeys.ticketDetail(projectId, ticketId),
      readSource: ({ projectId, ticketId }) => ({
        projectId,
        scope: "ticket",
        resourceId: ticketId,
      }),
      fetch: async ({ projectId, ticketId }, signal) => {
        const body = await getTicketDetail(withSignal(signal, ticketId));
        if (body.ticket.id !== ticketId || body.ticket.projectId !== projectId)
          throw new Error(unavailableLink);
        const existing = ticketDetailQuery.data();
        return existing?.ticket.id === ticketId && body.ticket.version < existing.ticket.version
          ? existing
          : body;
      },
      onSuccess: (body, { projectId, ticketId }) => {
        for (const tab of input.workspaces.tabs())
          if (tab.view === "ticket" && tab.ticketID === ticketId && tab.label !== body.ticket.title)
            input.workspaces.update({ ...tab, label: body.ticket.title }, projectId);
      },
    });

  const deliveryQuery = createSyncedQuery<
    DeliveryView | undefined,
    { projectId: string; changeId: string }
  >(input.setSyncError, "desktop.errSharedUpdatesCouldNotLoad", {
    scope: () => {
      const [projectId, ticketId] = [input.selectedProjectID(), input.selectedTicketID()];
      const changeId = ticketId
        ? lifecycleQuery.data()?.changes.findLast((c) => c.ticketId === ticketId)?.id
        : undefined;
      return projectId && changeId ? { projectId, changeId } : undefined;
    },
    staleCacheKey: ({ projectId, changeId }) => queryKeys.delivery(projectId, changeId),
    readSource: ({ projectId }) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    fetch: ({ changeId }, signal) => getDelivery(withSignal(signal, changeId)),
  });

  return { lifecycleQuery, ticketDetailQuery, deliveryQuery };
}

type ConversationScope = {
  projectId: string;
  ticketId: string | undefined;
  space: NonTicketConversationSpace;
  selection: string | undefined;
};

export function createDesktopReads(dependencies: {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
}) {
  const {
    store,
    setStore,
    assistantTicketID,
    windowState,
    conversationSelection,
    conversationState,
    lifecycle,
    lifecycleQuery,
    ticketDetailQuery,
    deliveryQuery,
  } = dependencies.core;
  const { agentState, presentation } = dependencies;
  const setSyncError = (msg: string) =>
    setStore((s) => {
      s.syncError = msg;
    });

  const activeAgentChangeID = () =>
    (assistantTicketID() ? presentation.threadChange()?.id : undefined) ??
    presentation.selectedChange()?.id;
  const conversationScope = (
    projectId = store.selectedProjectID,
    ticketId = assistantTicketID(),
  ): ConversationScope | undefined =>
    projectId
      ? { projectId, ticketId, space: "project", selection: conversationSelection.selected() }
      : undefined;

  async function refreshTicketDetail(ticketID = store.selectedTicketID, followInFlight = false) {
    const projectID = store.selectedProjectID;
    if (!projectID || !ticketID || store.selectedTicketID !== ticketID) return undefined;
    const fetched = await ticketDetailQuery.fetchLatest(
      { projectId: projectID, ticketId: ticketID },
      { followInFlight },
    );
    if (ticketDetailQuery.error()) throw new Error(ticketDetailQuery.error());
    const loaded = fetched ?? ticketDetailQuery.data();
    return loaded?.ticket.id === ticketID ? loaded : undefined;
  }

  const agentSummaryQuery = createSyncedQuery<
    { view: AgentView; read: ReturnType<typeof agentState.agentReadFence.beginRead> },
    { projectId: string; agentId: string }
  >(setSyncError, "desktop.errSharedUpdatesCouldNotLoad", {
    scope: () => {
      const [projectId, agentId] = [
        store.selectedProjectID,
        !windowState.agentOpen() ? presentation.selectedChange()?.id : undefined,
      ];
      return projectId && agentId ? { projectId, agentId } : undefined;
    },
    staleCacheKey: () => undefined,
    readSource: ({ projectId }) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    fetch: async ({ agentId }, signal) => ({
      read: agentState.agentReadFence.beginRead(),
      view: await getAgentView(withSignal(signal, { changeId: agentId, history: false })),
    }),
    onSuccess: ({ view, read }, { agentId }) =>
      agentState.publishAgentView(agentId, view, read, false),
  });

  const loadConversation = async (scope: ConversationScope, signal?: AbortSignal) => {
    const before = untrack(conversationState.current);
    const value = await getConversation(
      withSignal(signal, {
        projectId: scope.projectId,
        input: conversationScopePayload(scope.ticketId, scope.space, scope.selection),
      }),
    );
    const latest = untrack(conversationState.current);
    return latest !== before ? latest : (value ?? undefined);
  };

  const conversationQuery = createSyncedQuery<ConversationView | undefined, ConversationScope>(
    setSyncError,
    "desktop.errConversationUpdatesUnavailable",
    {
      scope: () => (windowState.agentOpen() ? conversationScope() : undefined),
      staleCacheKey: () => undefined,
      readSource: ({ projectId, ticketId }) => ({
        projectId,
        scope: "conversation",
        resourceId: ticketId || projectId,
      }),
      fetch: loadConversation,
      onSuccess: (v) =>
        (!v || v !== untrack(conversationState.current)) && conversationState.publish(v),
    },
  );

  async function refreshConversation(
    projectID = store.selectedProjectID,
    ticketID = assistantTicketID(),
  ) {
    if (!projectID) return conversationState.replace(undefined);
    const [scope, active] = [conversationScope(projectID, ticketID), conversationScope()];
    if (!scope || !active || !shallowEqual(active, scope)) return;
    if (windowState.agentOpen()) {
      await conversationQuery.reload(active);
      if (conversationQuery.error()) throw new Error(conversationQuery.error());
      return;
    }
    const value = await loadConversation(scope);
    if (!lifecycle.disposed && shallowEqual(conversationScope(), scope))
      if (!value || value !== untrack(conversationState.current)) conversationState.publish(value);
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
      const [projectID, conv] = [store.selectedProjectID, conversationState.current()];
      const turn = conv?.turn;
      if (
        !projectID ||
        !conv ||
        conv.mode === "build" ||
        !turn ||
        !isActiveTurnState(turn.state) ||
        conversationState.isStreamingTurn(turn.id)
      )
        return undefined;
      return {
        projectID,
        turnID: turn.id,
        ticketID: assistantTicketID(),
        contextID: conversationSelection.selected(),
        space: "project" as NonTicketConversationSpace,
      };
    },
    (target) => {
      if (!target || conversationState.isStreamingTurn(target.turnID)) return;
      const { projectID, turnID, ticketID, contextID, space } = target;
      const scopeKey = conversationSelection.key();
      return observeVisibleStream((signal) =>
        conversationState.isStreamingTurn(turnID)
          ? undefined
          : observeConversationStream(
              {
                signal,
                onProgress: (id, p) =>
                  scopeKey && !signal.aborted && conversationState.publishProgress(scopeKey, id, p),
                onAnswer: (id, text) =>
                  scopeKey &&
                  !signal.aborted &&
                  conversationState.publishProvisional(scopeKey, id, text),
                onComplete: (view) => {
                  if (signal.aborted) return;
                  if (scopeKey) conversationState.clearProvisional(scopeKey, turnID);
                  if (
                    store.selectedProjectID !== projectID ||
                    assistantTicketID() !== ticketID ||
                    conversationSelection.selected() !== contextID
                  )
                    return;
                  conversationQuery.mutate(view);
                  conversationState.publish(view);
                  if (view.ticketId && view.ticketId === store.selectedTicketID)
                    void refreshTicketDetail(view.ticketId).catch(() => undefined);
                },
              },
              (s) =>
                observeConversationTurn(
                  withSignal(s, {
                    id: projectID,
                    input: {
                      turnId: turnID,
                      ...conversationScopePayload(ticketID, space, contextID),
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
