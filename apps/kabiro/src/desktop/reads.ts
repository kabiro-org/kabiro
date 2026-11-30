import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, createMemo, onCleanup, untrack } from "solid-js";
import type { AgentView } from "../agent/contracts";
import { observeAgentActivity } from "../agent-activity-stream";
import type { Change, RequirementRevision, Ticket } from "../change/contracts";
import { plainErrorMessage } from "../command-error";
import type { DeliveryView } from "../delivery/contracts";
import { t } from "../i18n/client";
import type { createKnowledgeState } from "../knowledge/state";
import { unavailableLink } from "../navigation/desktop";
import type { ConversationView } from "../project-agent/contracts";
import type { AppPreview, RuntimeAttempt } from "../runtime/contracts";
import { getAgentView } from "../server-functions/agent";
import { getConversation } from "../server-functions/conversations";
import { getDelivery } from "../server-functions/delivery";
import { serverCall } from "../server-functions/result";
import { getChanges, getProjectPreviews, getRuntimeAttempts } from "../server-functions/runtime";
import { getTicketDetail } from "../server-functions/tickets";
import type { createWorkspaceState } from "../workspace/state";
import type { WorkspaceTab } from "../workspace-tabs";
import { createInvalidatedRead } from "../zero/invalidated-read";
import {
  useZeroConversation,
  useZeroProjectChanges,
  useZeroProjectRuntimes,
  useZeroTicketRequirement,
} from "../zero/offline-reads";
import { observeFactoryRead } from "../zero/reads";
import type { TicketDetail } from "./contracts";
import type { createConversationState } from "./conversation-state";

interface DesktopReadsDependencies {
  userID?: () => string | undefined;
  selectedProjectID: SourceAccessor<string | undefined>;
  ticketList?: Accessor<Ticket[]>;
  conversation?: Accessor<ConversationView | undefined>;
  changes?: Accessor<Change[]>;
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
  workspaceTabs: () => WorkspaceTab[];
  refreshKnowledge: ReturnType<typeof createKnowledgeState>["refresh"];
  agentActivityRevision: SourceAccessor<number>;
  setAgent: Setter<AgentView>;
  ticketReadGeneration: number;
  workspaceDisposed: boolean;
  setDetail: Setter<TicketDetail | undefined>;
  conversationReadFence: Pick<
    ReturnType<typeof createConversationState>,
    "beginRead" | "currentRead"
  >;
  selectedConversation: () => string | undefined;
  setConversation: (value: ConversationView | undefined) => void;
  acknowledgeConversation: (value: ConversationView) => void;
  setError: Setter<string>;
  publishConversation: (value: ConversationView | undefined) => void;
}

export function createDesktopReads(dependencies: DesktopReadsDependencies) {
  // True 0ms offline-first Zero reads for Conversations, Ticket Specs, and live Change status.
  const zeroConversation = useZeroConversation(
    () => (dependencies.agentOpen() ? dependencies.selectedProjectID() : undefined),
    () => dependencies.assistantTicketID(),
    () => dependencies.userID?.(),
  );

  const zeroRequirement = useZeroTicketRequirement(() => dependencies.selectedTicketID());

  const zeroChanges = useZeroProjectChanges(() => dependencies.selectedProjectID());
  const zeroRuntimes = useZeroProjectRuntimes(() => dependencies.selectedProjectID());

  createEffect(
    () =>
      [
        zeroConversation.conversation(),
        zeroConversation.entries(),
        dependencies.selectedConversation(),
        dependencies.agentOpen(),
      ] as const,
    ([zeroConv, zeroEntries, selection, open]) => {
      if (!open || !zeroConv) return;
      if (selection && selection !== "original") return;
      const current = untrack(() => dependencies.conversation?.());
      const sameConv = current?.id === zeroConv.id;
      const citationsById = new Map(
        sameConv ? current.entries.map((entry) => [entry.id, entry.citations] as const) : [],
      );
      const mergedEntries = zeroEntries.map((entry) => {
        const existingCitations = citationsById.get(entry.id);
        return existingCitations && existingCitations.length > 0
          ? { ...entry, citations: existingCitations }
          : entry;
      });
      // Avoid regressing to an empty Zero snapshot while HTTP already holds entries for this conversation.
      if (sameConv && mergedEntries.length === 0 && current.entries.length > 0) return;
      // Avoid redundant publish when entry IDs & bodies are identical to what is already rendered.
      if (
        sameConv &&
        current.version >= zeroConv.version &&
        current.entries.length === mergedEntries.length &&
        current.entries.every(
          (existing, index) =>
            existing.id === mergedEntries[index]?.id &&
            existing.body === mergedEntries[index]?.body,
        )
      ) {
        return;
      }
      const next: ConversationView = {
        id: zeroConv.id,
        projectId: zeroConv.projectId,
        ...(zeroConv.ticketId ? { ticketId: zeroConv.ticketId } : {}),
        mode: zeroConv.mode,
        version: Math.max(zeroConv.version, sameConv ? current.version : 0),
        contextId: sameConv ? current.contextId : null,
        activeCodingContextId: zeroConv.activeCodingContextId,
        isActiveCoding: sameConv ? current.isActiveCoding : true,
        contexts: sameConv ? current.contexts : [],
        codingHistory: sameConv ? current.codingHistory : null,
        entries: mergedEntries,
        ...(sameConv && current.turn ? { turn: current.turn } : {}),
      };
      dependencies.publishConversation(next);
    },
  );

  createEffect(
    () => [dependencies.selectedTicketID(), zeroRequirement.revisions()] as const,
    ([ticketID, zeroRevisions]) => {
      if (!ticketID || zeroRevisions.length === 0) return;
      const existing = untrack(() => dependencies.detail());
      if (existing?.ticket.id === ticketID && existing.revisions.length > 0) return;
      const zeroTicket = untrack(() =>
        dependencies.ticketList?.().find((candidate) => candidate.id === ticketID),
      );
      if (!zeroTicket) return;
      const revisions: RequirementRevision[] = zeroRevisions.map((rev) => ({
        id: rev.id,
        ordinal: rev.ordinal,
        canonicalContent: rev.canonicalContent,
        contentDigest: rev.contentDigest,
        createdAt: rev.createdAt,
      }));
      dependencies.setDetail({
        ticket: zeroTicket,
        revisions,
        documentRevisions: [],
        origin: null,
        followUps: [],
      });
    },
  );

  createEffect(
    () => [dependencies.selectedProjectID(), zeroChanges.changes()] as const,
    ([projectID, syncedChanges]) => {
      if (!projectID || syncedChanges.length === 0) return;
      dependencies.setChanges((previous) => {
        const previousById = new Map(previous.map((item) => [item.id, item] as const));
        let changed = previous.length === 0;
        const merged: Change[] = syncedChanges.map((item) => {
          const existing = previousById.get(item.id);
          const failure = item.failure ?? undefined;
          if (existing) {
            const nextBranchName = item.branchName || existing.branchName;
            const nextBaseSha = item.baseSha || existing.baseSha;
            if (
              existing.state !== item.state ||
              existing.failure !== failure ||
              existing.branchName !== nextBranchName ||
              existing.baseSha !== nextBaseSha
            ) {
              changed = true;
              return {
                ...existing,
                branchName: nextBranchName,
                baseSha: nextBaseSha,
                state: item.state,
                version: Math.max(existing.version ?? 0, item.version),
                ...(failure ? { failure } : {}),
              };
            }
            return existing;
          }
          changed = true;
          return {
            id: item.id,
            projectId: item.projectId,
            ticketId: item.ticketId,
            branchName: item.branchName,
            baseSha: item.baseSha,
            state: item.state,
            branchState: "",
            version: item.version,
            ...(failure ? { failure } : {}),
          };
        });
        return changed ? merged : previous;
      });
    },
  );

  createEffect(
    () => [dependencies.selectedProjectID(), zeroRuntimes.runtimes()] as const,
    ([projectID, syncedRuntimes]) => {
      if (!projectID || syncedRuntimes.length === 0) return;
      dependencies.setAttempts((previous) => {
        if (previous.length === 0) return previous;
        const byId = new Map(syncedRuntimes.map((item) => [item.id, item] as const));
        let changed = false;
        const merged = previous.map((existing) => {
          const item = byId.get(existing.id);
          if (!item) return existing;
          const failure = item.failure ?? undefined;
          const readyAt = item.readyAt ?? undefined;
          if (
            existing.state === item.state &&
            existing.failure === failure &&
            existing.readyAt === readyAt &&
            existing.updatedAt === item.updatedAt
          )
            return existing;
          changed = true;
          return {
            ...existing,
            state: item.state,
            updatedAt: item.updatedAt,
            ...(failure ? { failure } : { failure: undefined }),
            ...(readyAt ? { readyAt } : {}),
            ...(Object.keys(item.appReadyAt).length > 0 ? { appReadyAt: item.appReadyAt } : {}),
          };
        });
        return changed ? merged : previous;
      });
    },
  );

  async function readLifecycleState(signal: AbortSignal) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    const [changeBody, attemptBody, previewBody] = await Promise.all([
      serverCall(getChanges({ ...{ signal }, data: [projectID] })),
      serverCall(getRuntimeAttempts({ ...{ signal }, data: [projectID] })),
      serverCall(getProjectPreviews({ ...{ signal }, data: [projectID] })),
    ]);
    if (dependencies.selectedProjectID() !== projectID) return;
    dependencies.setChanges(changeBody.changes);
    dependencies.setAttempts(attemptBody.attempts);
    dependencies.setAppPreviews(previewBody.previews);
    const staging = attemptBody.attempts.find(
      (attempt) =>
        attempt.projectId === projectID &&
        attempt.runtimeKind === "staging" &&
        attempt.currentStaging &&
        attempt.state === "ready",
    );
    dependencies.workspaces.followStaging(projectID, staging?.id);
    dependencies.setLifecycleProjectID(projectID);
    if (
      dependencies.detail()?.ticket.trashedAt &&
      dependencies.detail()?.ticket.id === dependencies.selectedTicketID()
    ) {
      await refreshTicketDetail();
    }
    const deliveryChangeID = dependencies.selectedChange()?.id;
    const observedAgentChangeID =
      (dependencies.agentOpen() && dependencies.assistantTicketID()
        ? dependencies.threadChange?.()?.id
        : undefined) ?? deliveryChangeID;
    if (observedAgentChangeID || deliveryChangeID) {
      const observeStatus = Boolean(observedAgentChangeID) && !dependencies.agentOpen();
      const read = observeStatus ? dependencies.agentReadFence.beginRead() : undefined;
      const [agentView, deliveryView] = await Promise.all([
        observeStatus && observedAgentChangeID
          ? serverCall(getAgentView({ ...{ signal }, data: [observedAgentChangeID, false] }))
          : Promise.resolve(undefined),
        deliveryChangeID
          ? serverCall(getDelivery({ ...{ signal }, data: [deliveryChangeID] }))
          : Promise.resolve(undefined),
      ]);
      const currentObservedChangeID =
        (dependencies.agentOpen() && dependencies.assistantTicketID()
          ? dependencies.threadChange?.()?.id
          : undefined) ?? dependencies.selectedChange()?.id;
      if (
        agentView &&
        observedAgentChangeID &&
        currentObservedChangeID === observedAgentChangeID &&
        read &&
        dependencies.agentReadFence.current(read)
      ) {
        dependencies.publishAgentView(observedAgentChangeID, agentView, read, false);
      }
      if (deliveryChangeID && dependencies.selectedChange()?.id === deliveryChangeID) {
        dependencies.setDelivery(deliveryView);
      } else if (!deliveryChangeID) {
        dependencies.setDelivery(undefined);
      }
    } else {
      dependencies.resetAgentView();
      dependencies.setDelivery(undefined);
    }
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
          : t("desktop.errFactoryUpdatesUnavailable"),
      ),
  });

  const refreshLifecycleState = lifecycleRead.refresh;

  onCleanup(lifecycleRead.stop);

  observeFactoryRead(
    () => {
      const projectId = dependencies.selectedProjectID();
      return projectId ? { projectId, scope: "lifecycle", resourceId: projectId } : null;
    },
    () => refreshLifecycleState(),
  );

  observeFactoryRead(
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

  observeFactoryRead(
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

  observeFactoryRead(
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
    if (!projectID) {
      dependencies.setConversation(undefined);
      return;
    }
    const value = await serverCall(
      getConversation({
        data: [
          projectID,
          {
            ...(ticketID ? { ticketId: ticketID } : {}),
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
    await Promise.all([refreshLifecycleState(), refreshTicketDetail(), refreshConversation()]);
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
