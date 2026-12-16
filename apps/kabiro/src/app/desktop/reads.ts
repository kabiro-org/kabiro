import { untrack } from "solid-js";
import type { NonTicketConversationSpace } from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import { observeAgentStream } from "../../agents/agent/observe-stream";
import { observeConversationStream } from "../../agents/conversations/client";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { createWorkspaceState } from "../../coding/workspace/state";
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
import { type TranslationKey, t } from "../i18n/client";
import { unavailableLink } from "../navigation/desktop";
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

function createSyncedQuery<T, Scope = string>(
  setSyncError: (message: string) => void,
  errorKey: TranslationKey,
  options: Omit<LiveQueryOptions<T, Scope>, "fallbackError" | "onError">,
): LiveQuery<T, Scope> {
  return createLiveQuery<T, Scope>({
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
}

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
      staleCacheKey: (projectId) => `lifecycle:${projectId}`,
      readSource: (projectId) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
      fetch: (projectId, signal) => getProjectLifecycle(withSignal(signal, [projectId])),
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
        if (cur?.ticket.trashedAt && cur.ticket.id === input.selectedTicketID()) {
          void ticketDetailQuery.reload();
        }
      },
    },
  );

  const detailListeners = new Set<(body: TicketDetail) => void>();
  const onDetailLoaded = (listener: (body: TicketDetail) => void) => {
    detailListeners.add(listener);
    return () => {
      detailListeners.delete(listener);
    };
  };

  const ticketDetailQuery: LiveQuery<TicketDetail, { projectId: string; ticketId: string }> =
    createSyncedQuery<TicketDetail, { projectId: string; ticketId: string }>(
      input.setSyncError,
      "desktop.errTicketUpdatesUnavailable",
      {
        scope: () => {
          const projectId = input.selectedProjectID();
          const ticketId = input.selectedTicketID();
          return projectId && ticketId ? { projectId, ticketId } : undefined;
        },
        staleCacheKey: ({ projectId, ticketId }) => `ticket-detail:${projectId}:${ticketId}`,
        readSource: ({ projectId, ticketId }) => ({
          projectId,
          scope: "ticket",
          resourceId: ticketId,
        }),
        fetch: async ({ projectId, ticketId }, signal) => {
          const body = await getTicketDetail(withSignal(signal, [ticketId]));
          if (body.ticket.id !== ticketId || body.ticket.projectId !== projectId)
            throw new Error(unavailableLink);
          const existing = ticketDetailQuery.data();
          return existing?.ticket.id === ticketId && body.ticket.version < existing.ticket.version
            ? existing
            : body;
        },
        onSuccess: (body, { projectId, ticketId }) => {
          for (const tab of input.workspaces.tabs()) {
            if (
              tab.view === "ticket" &&
              tab.ticketID === ticketId &&
              tab.label !== body.ticket.title
            ) {
              input.workspaces.update({ ...tab, label: body.ticket.title }, projectId);
            }
          }
          for (const listener of detailListeners) listener(body);
        },
      },
    );

  const selectedChangeId = () => {
    const ticketId = input.selectedTicketID();
    const changes = lifecycleQuery.data()?.changes;
    if (!ticketId || !changes) return undefined;
    for (let i = changes.length - 1; i >= 0; i--) {
      if (changes[i]?.ticketId === ticketId) return changes[i]?.id;
    }
    return undefined;
  };

  const deliveryQuery = createSyncedQuery<
    DeliveryView | undefined,
    { projectId: string; changeId: string }
  >(input.setSyncError, "desktop.errSharedUpdatesCouldNotLoad", {
    scope: () => {
      const projectId = input.selectedProjectID();
      const changeId = selectedChangeId();
      return projectId && changeId ? { projectId, changeId } : undefined;
    },
    staleCacheKey: ({ projectId, changeId }) => `delivery:${projectId}:${changeId}`,
    readSource: ({ projectId }) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    fetch: ({ changeId }, signal) => getDelivery(withSignal(signal, [changeId])),
  });

  return { lifecycleQuery, ticketDetailQuery, deliveryQuery, onDetailLoaded };
}

type ConversationScope = {
  projectId: string;
  ticketId: string | undefined;
  space: NonTicketConversationSpace;
  selection: string | undefined;
};

const sameConversationScope = (
  a: ConversationScope | undefined,
  b: ConversationScope | undefined,
) =>
  Boolean(
    a &&
      b &&
      a.projectId === b.projectId &&
      a.ticketId === b.ticketId &&
      a.space === b.space &&
      a.selection === b.selection,
  );

export function createDesktopReads(dependencies: {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  refreshKnowledge: ReturnType<typeof createKnowledgeState>["refresh"];
}) {
  const {
    signals,
    windowState,
    permissions,
    conversationSelection,
    conversationState,
    lifecycle,
    lifecycleQuery,
    ticketDetailQuery,
    deliveryQuery,
    setError,
  } = dependencies.core;
  const { agentState, presentation } = dependencies;

  const liveQuery = <T, Scope = string>(
    errorKey: TranslationKey,
    options: Omit<LiveQueryOptions<T, Scope>, "fallbackError" | "onError">,
  ) => createSyncedQuery(signals.setSyncError, errorKey, options);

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
  const conversationScope = (
    projectId = signals.selectedProjectID(),
    ticketId = signals.assistantTicketID(),
  ): ConversationScope | undefined => {
    const space = conversationSpace(ticketId);
    if (!projectId || ownedByPersonalCodingPanel(ticketId, space)) return undefined;
    return { projectId, ticketId, space, selection: conversationSelection.selected() };
  };

  function publishConversation(value: ConversationView | undefined, ignoreAckError = false) {
    try {
      if (value) agentState.acknowledgeConversation(value);
    } catch (cause) {
      if (!ignoreAckError) {
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errBrowserRecoveryUnavailable"),
        );
      }
    }
    conversationState.publish(value);
  }

  async function refreshTicketDetail(ticketID = signals.selectedTicketID()) {
    const projectID = signals.selectedProjectID();
    if (!projectID || !ticketID) return undefined;
    await ticketDetailQuery.reload({ projectId: projectID, ticketId: ticketID });
    const err = ticketDetailQuery.error();
    if (err) throw new Error(err);
    const loaded = ticketDetailQuery.data();
    return loaded?.ticket.id === ticketID ? loaded : undefined;
  }

  const agentSummaryQuery = liveQuery<
    { view: AgentView; read: ReturnType<typeof agentState.agentReadFence.beginRead> },
    { projectId: string; agentId: string }
  >("desktop.errSharedUpdatesCouldNotLoad", {
    scope: () => {
      const projectId = signals.selectedProjectID();
      const agentId = !windowState.agentOpen() ? observedLifecycleChangeID() : undefined;
      return projectId && agentId ? { projectId, agentId } : undefined;
    },
    staleCacheKey: () => undefined,
    readSource: ({ projectId }) => ({ projectId, scope: "lifecycle", resourceId: projectId }),
    fetch: async ({ agentId }, signal) => {
      const read = agentState.agentReadFence.beginRead();
      return { view: await getAgentView(withSignal(signal, [agentId, false])), read };
    },
    onSuccess: ({ view, read }, { agentId }) =>
      agentState.publishAgentView(agentId, view, read, false),
  });

  const loadConversation = async (scope: ConversationScope, signal?: AbortSignal) => {
    const before = untrack(conversationState.current);
    const value = await getConversation(
      withSignal(signal, [
        scope.projectId,
        conversationScopePayload(scope.ticketId, scope.space, scope.selection),
      ]),
    );
    const latest = untrack(conversationState.current);
    return latest !== before ? latest : (value ?? undefined);
  };

  const conversationQuery = liveQuery<ConversationView | undefined, ConversationScope>(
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
      onSuccess: (value) => {
        if (!value || value !== untrack(conversationState.current)) publishConversation(value);
      },
    },
  );

  async function refreshConversation(
    projectID = signals.selectedProjectID(),
    ticketID = signals.assistantTicketID(),
  ) {
    if (!projectID) return conversationState.replace(undefined);
    const scope = conversationScope(projectID, ticketID);
    const active = conversationScope();
    if (!scope || !active || !sameConversationScope(active, scope)) return;
    if (windowState.agentOpen()) {
      await conversationQuery.reload(active);
      const err = conversationQuery.error();
      if (err) throw new Error(err);
      return;
    }
    const value = await loadConversation(scope);
    if (!lifecycle.disposed && sameConversationScope(conversationScope(), scope)) {
      if (!value || value !== untrack(conversationState.current)) publishConversation(value);
    }
  }

  liveQuery("desktop.errWikiUpdatesUnavailable", {
    scope: () => {
      const projectId = signals.selectedProjectID();
      return projectId &&
        windowState.workspaceView() === "knowledge" &&
        windowState.hasPane("document")
        ? projectId
        : undefined;
    },
    staleCacheKey: () => undefined,
    readSource: (projectId) => ({ projectId, scope: "knowledge", resourceId: projectId }),
    fetch: (_projectId, signal) => dependencies.refreshKnowledge(signal),
  });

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
            snapshot: (view) => {
              if (activeAgentChangeID() === changeID && windowState.agentOpen())
                agentState.publishAgentView(changeID, view, read);
            },
            disconnected: () => {
              if (activeAgentChangeID() === changeID && agentState.agentReadFence.current(read))
                agentState.setAgent((view) => ({ ...view, messagesAvailable: false }));
            },
          },
          (s) => getAgentActivity(withSignal(s, [changeID])),
        );
      });
    },
  );

  createChangeEffect(
    () => {
      if (!windowState.agentOpen()) return undefined;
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
        return undefined;
      return {
        projectID,
        turnID: turn.id,
        ticketID: signals.assistantTicketID(),
        contextID: conversationSelection.selected(),
        space: signals.assistantSpace(),
      };
    },
    (target) => {
      if (!target || conversationState.isStreamingTurn(target.turnID)) return;
      const { projectID, turnID, ticketID, contextID, space } = target;
      const scopeKey = conversationSelection.key();
      return observeVisibleStream((signal) => {
        if (conversationState.isStreamingTurn(turnID)) return undefined;
        return observeConversationStream(
          {
            signal,
            onProgress: (id, progress) =>
              scopeKey &&
              !signal.aborted &&
              conversationState.publishProgress(scopeKey, id, progress),
            onAnswer: (id, text) =>
              scopeKey &&
              !signal.aborted &&
              conversationState.publishProvisional(scopeKey, id, text),
            onComplete: (view) => {
              if (signal.aborted) return;
              if (scopeKey) conversationState.clearProvisional(scopeKey, turnID);
              if (
                signals.selectedProjectID() !== projectID ||
                signals.assistantTicketID() !== ticketID ||
                conversationSelection.selected() !== contextID
              )
                return;
              conversationQuery.mutate(view);
              publishConversation(view, true);
              if (view.ticketId && view.ticketId === signals.selectedTicketID())
                void refreshTicketDetail(view.ticketId).catch(() => undefined);
            },
          },
          (s) =>
            observeConversationTurn(
              withSignal(s, [
                projectID,
                { turnId: turnID, ...conversationScopePayload(ticketID, space, contextID) },
              ]),
            ),
        );
      });
    },
  );

  async function refreshLifecycleState() {
    await lifecycleQuery.reload();
    await Promise.all([deliveryQuery.reload(), agentSummaryQuery.reload()]);
    const err = lifecycleQuery.error() || deliveryQuery.error() || agentSummaryQuery.error();
    if (err) throw new Error(err);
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

  return { refreshConversation, refreshTicketDetail, refreshServerState, refreshLifecycleState };
}
