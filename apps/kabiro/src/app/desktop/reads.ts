import { createMemo, untrack } from "solid-js";
import { type AgentView, settledMessageCursor } from "../../agents/agent/contracts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import { rpc } from "../../platform/rpc/client";
import { t } from "../i18n/client";
import { unavailableLink } from "../navigation/params";
import { type AsyncRead, createAsyncRead } from "../realtime/reads";
import type { createAssistantPresentation } from "./assistant-presentation";
import { conversationScopePayload } from "./conversation-state";
import { type SessionSelection, selectedSessionId, type TicketDetail } from "./desktop-space-state";
import type { DesktopCore } from "./kabiro";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { ProjectPanes } from "./kabiro-window-state";

export const desktopQueryError = (queries: readonly Pick<AsyncRead<unknown>, "error">[]) =>
  queries.map((query) => query.error()).find(Boolean) ?? "";

export function createPrimaryDesktopQueries(input: {
  selectedProjectID: () => string | undefined;
  selectedTicketID: () => string | undefined;
  panes: ProjectPanes;
  recordRecentTicket: (projectID: string, ticketID: string, title: string) => void;
}) {
  const ticketDetailQuery: AsyncRead<TicketDetail> = createAsyncRead<
    TicketDetail,
    { projectId: string; ticketId: string }
  >({
    dedupeKey: ({ projectId, ticketId }) => `ticket-detail:${projectId}:${ticketId}`,
    fallbackError: t("desktop.errTicketUpdatesUnavailable"),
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

  const lifecycleQuery = createAsyncRead({
    dedupeKey: (pid) => `project-lifecycle:${pid}`,
    fallbackError: t("desktop.errKabiroUpdatesUnavailable"),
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
      if (tid && open?.ticket.trashedAt && open.ticket.id === tid) void ticketDetailQuery.reload();
    },
  });

  const deliveryQuery = createAsyncRead<
    DeliveryView | undefined,
    { projectId: string; changeId: string }
  >({
    fallbackError: t("desktop.errSharedUpdatesCouldNotLoad"),
    scope: () => {
      const [projectId, ticketId] = [input.selectedProjectID(), input.selectedTicketID()];
      const detail = ticketDetailQuery.data();
      const changeId = ticketId
        ? (lifecycleQuery.data()?.changes.findLast((c) => c.id === ticketId)?.id ??
          (detail?.ticket.id === ticketId && detail.ticket.hasChange ? ticketId : undefined))
        : undefined;
      return projectId && changeId ? { projectId, changeId } : undefined;
    },
    readSource: ({ projectId, changeId }) => ({ projectId, scope: "review", resourceId: changeId }),
    dedupeKey: ({ projectId, changeId }) => `delivery:${projectId}:${changeId}`,
    fetch: ({ changeId }, signal) => rpc.getDelivery(changeId, signal),
  });

  return { ticketDetailQuery, lifecycleQuery, deliveryQuery };
}

export function createConversationRead(input: {
  selectedProjectID: () => string | undefined;
  assistantTicketID: () => string | undefined;
  session: () => SessionSelection;
  conversationActive: () => boolean;
  onSuccess: (v: ConversationView | undefined) => void;
}) {
  let lastKey: string | undefined;
  let lastView: ConversationView | undefined;
  let beforeOrdinal: number | undefined;
  const query = createAsyncRead<
    ConversationView | undefined,
    { projectId: string; ticketId: string | undefined; conversationId: string | undefined }
  >({
    fallbackError: t("desktop.errConversationUpdatesUnavailable"),
    dedupeKey: ({ projectId, ticketId, conversationId }) =>
      `conversation:${projectId}:${ticketId ?? ""}:${conversationId ?? "latest"}`,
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
    fetch: async (scope, signal) => {
      const key = `conversation:${scope.projectId}:${scope.ticketId ?? ""}:${scope.conversationId ?? "latest"}`;
      const prev = lastKey === key ? (query.data() ?? lastView) : undefined;
      const before = beforeOrdinal;
      beforeOrdinal = undefined;
      const lastEntry = prev?.entries[prev.entries.length - 1];
      const afterOrdinal =
        !before && prev ? (prev.latestOrdinal ?? lastEntry?.ordinal ?? 0) : undefined;
      let next =
        (await rpc.getConversation(
          {
            projectId: scope.projectId,
            input: {
              ...conversationScopePayload(scope.ticketId, scope.conversationId),
              ...(afterOrdinal !== undefined ? { afterOrdinal } : {}),
              ...(before ? { beforeOrdinal: before } : {}),
            },
          },
          signal,
        )) ?? undefined;
      for (
        // The server cursor includes invisible entries; neither page size nor the last visible
        // entry can safely predict whether another catch-up request is necessary.
        let cursor = next?.nextAfterOrdinal;
        cursor !== undefined;
        cursor = next?.nextAfterOrdinal
      ) {
        const page = await rpc.getConversation(
          {
            projectId: scope.projectId,
            input: {
              ...conversationScopePayload(scope.ticketId, scope.conversationId),
              afterOrdinal: cursor,
            },
          },
          signal,
        );
        if (!page) break;
        next = { ...page, entries: [...(next?.entries ?? []), ...page.entries] };
      }
      if (!next) {
        lastKey = key;
        lastView = undefined;
        return undefined;
      }
      const merged = mergeConversationRead(query.data() ?? prev, next, before);
      lastKey = key;
      lastView = merged;
      return merged;
    },
    onSuccess: input.onSuccess,
  });
  return Object.assign(query, {
    async loadOlder() {
      const current = query.data();
      if (!current?.hasMore || query.loading()) return;
      beforeOrdinal = current.olderOrdinal ?? current.entries[0]?.ordinal;
      await query.reload();
      if (query.error()) throw new Error(query.error());
    },
  });
}

function mergeConversationRead(
  previous: ConversationView | undefined,
  next: ConversationView,
  before?: number,
): ConversationView {
  if (!previous || previous.id !== next.id) return { ...next, incremental: undefined };
  if (before !== undefined)
    return {
      ...previous,
      hasMore: next.hasMore,
      olderOrdinal: next.olderOrdinal,
      entries: [
        ...next.entries,
        ...previous.entries.filter((entry) => !next.entries.some((n) => n.id === entry.id)),
      ],
    };
  if (next.incremental)
    return {
      ...next,
      incremental: undefined,
      participants: next.participants ?? previous.participants,
      memberCount: next.memberCount ?? previous.memberCount,
      hasMore: previous.hasMore,
      olderOrdinal: previous.olderOrdinal,
      latestOrdinal: next.latestOrdinal ?? previous.latestOrdinal,
      entries: [
        ...previous.entries.filter((entry) => !next.entries.some((n) => n.id === entry.id)),
        ...next.entries,
      ],
    };
  const first = next.entries[0]?.ordinal;
  const prefix =
    first !== undefined ? previous.entries.filter((entry) => entry.ordinal < first) : [];
  return prefix.length
    ? {
        ...next,
        participants: next.participants ?? previous.participants,
        memberCount: next.memberCount ?? previous.memberCount,
        hasMore: previous.hasMore,
        olderOrdinal: previous.olderOrdinal,
        entries: [...prefix, ...next.entries],
      }
    : next;
}

export function createConversationListRead(scope: () => string | undefined) {
  let cursor: { beforeUpdatedAt: string; beforeId: string } | undefined;
  type Page = Awaited<ReturnType<typeof rpc.listConversations>>;
  const query = createAsyncRead<Page, string>({
    scope,
    readSource: (projectId) => ({ projectId, scope: "conversation", resourceId: projectId }),
    fetch: async (projectId, signal): Promise<Page> => {
      const older = cursor;
      cursor = undefined;
      const page = await rpc.listConversations({ projectId, ...older }, signal);
      const previous = query.data();
      if (!older && previous && previous.sessions.length > 40)
        return {
          ...page,
          hasMore: previous.hasMore,
          olderCursor: previous.olderCursor,
          sessions: [
            ...page.sessions,
            ...previous.sessions.filter((s) => !page.sessions.some((n) => n.id === s.id)),
          ],
        };
      return older && previous
        ? {
            ...page,
            sessions: [
              ...previous.sessions,
              ...page.sessions.filter((s) => !previous.sessions.some((p) => p.id === s.id)),
            ],
          }
        : page;
    },
    fallbackError: "",
  });
  return Object.assign(query, {
    async loadOlder() {
      const current = query.data();
      if (!current?.hasMore || !current.olderCursor || query.loading()) return;
      cursor = current.olderCursor;
      await query.reload();
      if (query.error()) throw new Error(query.error());
    },
  });
}

export function createDesktopReads(deps: {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
}) {
  const { core: c, agentState, presentation } = deps;
  const chatAgentChangeID = () =>
    c.assistantTicketID() ? presentation.threadChange()?.id : undefined;
  const historyVisible = () => c.windowState.agentOpen() || c.store.islandMode === "peek";
  const createAgentRead = (changeID: () => string | undefined, history: () => boolean) =>
    createAsyncRead<
      { view: AgentView; readSignal: AbortSignal },
      { projectId: string; agentId: string; history: boolean }
    >({
      fallbackError: t("desktop.errSharedUpdatesCouldNotLoad"),
      scope: () => {
        const projectId = c.selectedProjectID();
        const agentId = changeID();
        return projectId && agentId ? { projectId, agentId, history: history() } : undefined;
      },
      readSource: ({ projectId, agentId }) => ({ projectId, scope: "agent", resourceId: agentId }),
      noAbortOnInvalidate: true,
      fetch: async ({ agentId, history }, signal) => {
        const afterMessageId =
          history && agentState.agentViewLoaded(agentId)
            ? settledMessageCursor(agentState.agent(agentId).messages)
            : undefined;
        return {
          readSignal: agentState.currentReadSignal(agentId),
          view: await rpc.getAgentView(
            { changeId: agentId, history, ...(afterMessageId ? { afterMessageId } : {}) },
            signal,
          ),
        };
      },
      onSuccess: ({ view, readSignal }, { agentId, history }) =>
        agentState.publishAgentView(agentId, view, { readSignal, historyRequested: history }),
    });
  const agentSummaryQuery = createAgentRead(
    () => presentation.selectedChange()?.id,
    () =>
      c.windowState.desktopSpace() === "ticket" ||
      (historyVisible() && chatAgentChangeID() === presentation.selectedChange()?.id),
  );
  const chatAgentQuery = createAgentRead(
    () =>
      historyVisible() && chatAgentChangeID() !== presentation.selectedChange()?.id
        ? chatAgentChangeID()
        : undefined,
    () => true,
  );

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

  async function refreshLifecycleState() {
    // Existing scopes can refresh immediately. If lifecycle changes a scope, createAsyncRead
    // automatically fetches its new target rather than waiting for a second refresh wave.
    await Promise.all([
      c.lifecycleQuery.reload(),
      c.deliveryQuery.reload(),
      agentSummaryQuery.reload(),
      chatAgentQuery.reload(),
    ]);
    const err =
      c.lifecycleQuery.error() ||
      c.deliveryQuery.error() ||
      agentSummaryQuery.error() ||
      chatAgentQuery.error();
    if (err) throw new Error(err);
  }

  return {
    syncError: createMemo(() =>
      desktopQueryError([
        c.ticketDetailQuery,
        c.lifecycleQuery,
        c.deliveryQuery,
        c.conversationQuery,
        agentSummaryQuery,
        chatAgentQuery,
      ]),
    ),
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
