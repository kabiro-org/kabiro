import { untrack } from "solid-js";
import type { EpicProposal } from "#domain/conversation";
import type { TechnicalDesignContent } from "#domain/requirement";
import {
  type PersonalTicketDraft,
  readPersonalTicketDraft,
  type Ticket,
  type TicketDraft,
} from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { Epic } from "../../planning/projects/contracts";
import type { EpicEdit } from "../../planning/tickets/epic-controls";
import { confirmEpicProposal } from "../../platform/server-functions/agents";
import {
  approveDelivery as requestDeliveryApproval,
  resumeVerification,
  retryCandidateReview,
  retryStagingPromotion,
  startTicketWorkspace,
  stopRuntimeAttempt,
} from "../../platform/server-functions/coding";
import {
  createTicketFollowUp,
  getTicketDetail,
  implementTicket as requestImplementation,
  restoreTicket,
  saveTicketDocument as saveTicket,
  saveTicketTechnicalDesign,
  trashTicket,
} from "../../platform/server-functions/planning";
import { t } from "../i18n/client";
import {
  assignBoardTicketEpic,
  createBoardTicket,
  mutateBoardDependency,
  optimisticMoveTicket,
  saveBoardEpic,
} from "../realtime/planning-queries";
import type { createAssistantPresentation } from "./assistant-presentation";
import {
  createCodingCommands,
  createConversationCommands,
  type OrchestratorOpenViewHint,
} from "./conversation-commands";
import { createRuntimeNavigation } from "./desktop-runtime-panes";
import {
  type ChatTarget,
  defaultStageSlot,
  popChatHistory,
  pushChatHistory,
  resolvePersonalDraftOpen,
  resolveSmartFollowTarget,
  type SplitPaneSlot,
} from "./desktop-space-state";
import {
  type createKabiroAgentState,
  defaultPersonalTarget,
  defaultStagingTarget,
  type TypedRuntimeTarget,
} from "./kabiro-agent-state";
import type { DesktopControllers, DesktopCore } from "./kabiro-workspace-state";

export type ComposerRequest = {
  readonly text?: string | undefined;
  readonly replace?: boolean | undefined;
  readonly focus: boolean;
};
export type PendingInterviewAnswerState = {
  key: string;
  questionID: string;
  text: string;
  selectedOptionIds?: readonly string[] | undefined;
};
export type KabiroWorkspaceCommandsDependencies = {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  controllers: DesktopControllers;
  personalDraftKey: () => string;
};

const cmd = <T extends object>(id: string, input: T) => ({
  data: { id, input: { commandId: crypto.randomUUID(), ...input } },
});
const tryStorage = (fn: () => void) => {
  try {
    fn();
  } catch {}
};

function createSpaceActions(
  deps: KabiroWorkspaceCommandsDependencies,
  runtimeNav: ReturnType<typeof createRuntimeNavigation>,
  requestFocus: () => void,
) {
  const {
    store,
    setStore,
    assistantTicketID,
    permissions,
    windowState,
    studio,
    conversationSelection,
    conversationState,
  } = deps.core;
  const { agentState, presentation } = deps;
  const { workspaceActions, reads } = deps.controllers;

  const personalIDETarget = () => {
    const pid = store.selectedProjectID;
    return pid && permissions.canDevelopProject()
      ? (agentState.ideTargets().find((c) => c.kind === "personal") ??
          defaultPersonalTarget(pid, true))
      : undefined;
  };
  const mainPreviewTarget = () => {
    const pid = store.selectedProjectID;
    return pid
      ? (agentState.previewTargets().find((c) => c.kind === "staging") ??
          agentState.previewTargets()[0] ??
          defaultStagingTarget(pid, undefined, true))
      : undefined;
  };
  const openTarget = (kind: "ide" | "preview", target: TypedRuntimeTarget, activate = true) =>
    kind === "ide"
      ? runtimeNav.openIDETarget(target, { activate })
      : runtimeNav.openPreviewTarget(target, { activate });
  const focusComposer = () => {
    if (
      typeof document === "undefined" ||
      !document.querySelector(":popover-open, [role='dialog'][data-open], [role='menu'][data-open]")
    )
      requestFocus();
  };
  const ensureThread = (pid: string, tid: string | undefined) =>
    conversationSelection.setSelections((p) => ({
      ...p,
      [`${pid}:${tid ?? "none"}`]: p[`${pid}:${tid ?? "none"}`] ?? "original",
    }));

  async function refreshAndFocus(pid: string, exactTicket?: string | null) {
    if (store.selectedProjectID !== pid) return;
    const expected = exactTicket === null ? assistantTicketID() : exactTicket;
    if (exactTicket !== null && assistantTicketID() !== expected) return;
    const cur = conversationState.current();
    if (!cur || cur.projectId !== pid || (cur.ticketId ?? undefined) !== expected)
      await reads.refreshConversation(pid, expected);
    focusComposer();
  }

  async function openRuntimeSpace(
    kind: "ide" | "preview",
    target: TypedRuntimeTarget,
    bgTarget: TypedRuntimeTarget,
    beside: boolean,
    companion: SplitPaneSlot | null | undefined,
    leftSlot: SplitPaneSlot | undefined,
  ) {
    const ownSpace = kind === "ide" ? "my-ide" : "live-app";
    if (!beside || (companion === undefined && windowState.desktopSpace() === ownSpace)) {
      windowState.clearStageSplit();
      return openTarget(kind, target, true);
    }
    if (companion === undefined || companion === "document") {
      await openTarget(kind, bgTarget, false);
      return companion === "document"
        ? windowState.open(kind, { beside: "document", left: leftSlot })
        : windowState.openBeside(defaultStageSlot(windowState.desktopSpace()), kind);
    }
    await openTarget(kind, target, true);
    windowState.open(kind, { beside: companion, left: leftSlot });
  }

  async function openTicketPane(
    kind: "ide" | "preview",
    target: TypedRuntimeTarget,
    beside: boolean,
  ) {
    if (beside && windowState.desktopSpace() === "ticket") windowState.openBeside("document", kind);
    else
      windowState.openSolo(kind, {
        narrowPane: windowState.narrowViewport() ? "primary" : undefined,
      });
    await openTarget(kind, target, false);
  }

  async function selectChatTarget(
    next: ChatTarget,
    options?: { recordHistory?: boolean; openDock?: boolean; projectID?: string },
  ) {
    const projectID = options?.projectID ?? store.selectedProjectID;
    const from = untrack(() => store.chatTarget);
    setStore((s) => {
      if (next.kind === "orchestrator") s.chatHistory = [];
      else if (options?.recordHistory !== false)
        s.chatHistory = pushChatHistory(s.chatHistory, from, next);
      s.chatTarget = next;
    });
    if (next.kind === "orchestrator") studio.setActiveStudioFocus(undefined);
    if (options?.openDock) windowState.dockChat({ openOnlyIfClosed: true });
    windowState.persistDesktopState(next);
    if (!projectID) return;
    if (next.kind === "coding") return focusComposer();
    const tid = next.kind === "ticket" ? next.ticketID : undefined;
    ensureThread(projectID, tid);
    await refreshAndFocus(projectID, tid).catch(() => undefined);
  }

  async function openCompanion(comp: SplitPaneSlot | null) {
    if (comp === null || comp === "chat") windowState.openSolo("chat");
    else if (comp === "board") {
      workspaceActions.openBoard();
      windowState.openBeside("chat", "board", { workspaceVisible: false });
    } else {
      const target =
        comp === "ide" ? personalIDETarget() : comp === "preview" ? mainPreviewTarget() : undefined;
      if (target && (comp === "ide" || comp === "preview")) await openTarget(comp, target, true);
      windowState.openBeside("chat", comp);
    }
    focusComposer();
  }

  return {
    mainPreviewTarget,
    async openPersonalIDE(
      beside = false,
      companion?: SplitPaneSlot | null,
      leftSlot?: SplitPaneSlot,
    ) {
      const target = personalIDETarget();
      if (!target) return;
      const changeID = presentation.selectedChange()?.id;
      const bg =
        windowState.desktopSpace() === "ticket" && changeID
          ? (agentState.ideTargets().find((c) => c.changeId === changeID) ?? target)
          : target;
      await openRuntimeSpace("ide", target, bg, beside, companion, leftSlot);
    },
    async openLiveApp(beside = false, companion?: SplitPaneSlot | null, leftSlot?: SplitPaneSlot) {
      const target = mainPreviewTarget();
      if (!target) return;
      const space = windowState.desktopSpace();
      const bg =
        space === "ticket"
          ? (runtimeNav.ticketPreviewTarget(presentation.selectedChange()?.id) ?? target)
          : target;
      if (windowState.hasPane("ide") && !beside && companion !== null) {
        windowState.openBeside("ide", "preview");
        return openTarget("preview", bg, !(space === "ticket" || space === "my-ide"));
      }
      await openRuntimeSpace("preview", target, bg, beside, companion, leftSlot);
    },
    async openTicketPreview(beside = false, options?: { solo?: boolean }) {
      const change = presentation.selectedChange();
      let target = runtimeNav.ticketPreviewTarget(change?.id);
      if (!target && change?.state === "active" && permissions.canDevelopProject()) {
        const attempt = await startTicketWorkspace({ data: change.id });
        await reads.refreshServerState();
        target = runtimeNav.ticketPreviewTarget(change.id) ?? {
          kind: "development",
          id: `ticket:${change.id}:app`,
          tabID: `preview:ticket:${change.id}:app`,
          label: t("common.preview"),
          envTitle: t("common.preview"),
          detail: t("workspace.runtimeStartingShort"),
          attemptId: attempt.id,
          changeId: change.id,
          appChannel: "app" as const,
        };
      }
      if (!target) return;
      if (windowState.hasPane("ide") && !beside && !options?.solo) {
        windowState.openBeside("ide", "preview", {
          narrowPane: windowState.narrowViewport() ? "secondary" : undefined,
        });
        return openTarget("preview", target, false);
      }
      await openTicketPane("preview", target, beside);
    },
    async openTicketIDE(beside = false, explicitChangeID?: string) {
      const target = agentState
        .ideTargets()
        .find((c) => c.changeId === (explicitChangeID ?? presentation.selectedChange()?.id));
      if (target) await openTicketPane("ide", target, beside);
    },
    selectChatTarget,
    openTicketThread: (ticketID: string, recordHistory = true) =>
      ticketID
        ? selectChatTarget({ kind: "ticket", ticketID }, { recordHistory, openDock: true })
        : Promise.resolve(),
    async goBackChat() {
      const history = untrack(() => store.chatHistory);
      if (history.length) {
        const { target, rest } = popChatHistory(history);
        setStore((s) => {
          s.chatHistory = rest;
        });
        return selectChatTarget(target, { recordHistory: false });
      }
      const cross = untrack(() => store.crossProjectReturn);
      if (cross) {
        setStore((s) => {
          s.crossProjectReturn = undefined;
        });
        workspaceActions.selectProject(cross.projectID);
        return selectChatTarget(cross.target, {
          recordHistory: false,
          openDock: true,
          projectID: cross.projectID,
        });
      }
      await selectChatTarget({ kind: "orchestrator" }, { recordHistory: false });
    },
    chatBackTarget: (): ChatTarget | undefined =>
      store.chatHistory.at(-1) ??
      store.crossProjectReturn?.target ??
      (store.chatTarget.kind === "orchestrator" ? undefined : { kind: "orchestrator" }),
    async openOrchestrator(
      beside = true,
      options?: { toggle?: boolean; full?: boolean; companion?: SplitPaneSlot | null },
    ) {
      const projectID = store.selectedProjectID;
      if (!projectID) return;
      ensureThread(projectID, assistantTicketID());
      if (options?.full) {
        windowState.openSolo("chat");
        return refreshAndFocus(projectID, null);
      }
      if (options?.companion !== undefined) return openCompanion(options.companion);
      if (options?.toggle && windowState.agentOpen()) return windowState.closeChat();
      if (windowState.chatExpanded()) {
        windowState.dockChat();
        return focusComposer();
      }
      if (!beside) return;
      const tab = windowState.activeWorkspaceTab();
      const follow = resolveSmartFollowTarget({
        splitChatOpen: true,
        space: windowState.desktopSpace(),
        selectedTicketID: store.selectedTicketID,
        ideIsTicketWorkspace: Boolean(tab?.view === "ide" && (tab.changeID || tab.ticketID)),
        canDevelop: permissions.canDevelopProject(),
        currentTarget: store.chatTarget,
        hasUnsentDraft: false,
        hasActiveReply: false,
        hasActiveStream: false,
      });
      windowState.dockChat();
      if (follow) return selectChatTarget(follow, { recordHistory: false, openDock: false });
      await refreshAndFocus(projectID, null);
    },
  };
}

function createProjectAndTicketCommands(
  deps: KabiroWorkspaceCommandsDependencies,
  openTicketThread: (ticketID: string, recordHistory?: boolean) => Promise<void>,
  onAutoTechnicalPlanning: () => Promise<void>,
) {
  const { core, presentation, controllers, personalDraftKey } = deps;
  const {
    userID,
    planning,
    workspaces,
    windowState,
    store,
    setStore,
    detail,
    setDetail,
    delivery,
    setDelivery,
    personalDrafts,
    board,
    permissions,
    error,
    mutate,
  } = core;
  const { workspaceActions, reads } = controllers;

  const runPlan = async (
    pid: string,
    key: string,
    mutation: Promise<unknown>,
    onDone?: () => unknown,
  ) =>
    (
      await mutate(
        async () => {
          await mutation;
          await onDone?.();
        },
        () => store.selectedProjectID === pid,
        `planning:${key}`,
      )
    ).ok;
  const runTicket = (pid: string, tid: string, key: string, m: Promise<unknown>) =>
    runPlan(pid, key, m, () => reads.refreshTicketDetail(tid));
  const runDelivery = (id: string, exec: () => Promise<DeliveryView>, refreshLife = false) =>
    mutate(async () => {
      const value = await exec();
      if (presentation.selectedChange()?.id === id) setDelivery(value);
      if (refreshLife) await reads.refreshLifecycleState();
    });
  const deliveryFor = (id: string) =>
    presentation.selectedChange()?.id === id ? delivery() : undefined;

  const projectCommands = {
    async saveEpic(input: EpicEdit, current?: Epic) {
      const projectId = store.selectedProjectID;
      if (!projectId) return false;
      const id = current?.id ?? crypto.randomUUID();
      const ok = await runPlan(
        projectId,
        `epic:${id}`,
        current
          ? saveBoardEpic(planning.boardQuery, "update", {
              projectId,
              epicId: id,
              expectedVersion: current.version,
              ...input,
            })
          : saveBoardEpic(planning.boardQuery, "create", { projectId, id, ...input }),
        () => store.selectedProjectID === projectId && planning.setSelectedEpicID(id),
      );
      if (!ok) throw new Error(error() || t("desktop.errEpicSaveFailed"));
      return true;
    },
    async assignTicketEpic(epicId: string | null) {
      const cur = detail()?.ticket;
      if (cur)
        await runTicket(
          cur.projectId,
          cur.id,
          `assign-epic:${cur.id}`,
          assignBoardTicketEpic(planning.boardQuery, {
            projectId: cur.projectId,
            ticketId: cur.id,
            expectedVersion: cur.version,
            epicId,
          }),
        );
    },
    editDependency: (kind: "add" | "remove", prerequisiteId: string) => {
      const cur = detail()?.ticket;
      return cur
        ? runTicket(
            cur.projectId,
            cur.id,
            `dependency:${cur.id}:${prerequisiteId}`,
            mutateBoardDependency(planning.boardQuery, kind, {
              projectId: cur.projectId,
              ticketId: cur.id,
              prerequisiteId,
              expectedVersion: cur.version,
            }),
          )
        : Promise.resolve(false);
    },
    openTicketDraft(proposed?: PersonalTicketDraft, stage?: "inbox" | "ready") {
      const projectID = store.selectedProjectID;
      if (!projectID) return;
      const primaryTabID = `ticket-draft:${projectID}`;
      const retained =
        personalDrafts.get(primaryTabID) ?? readPersonalTicketDraft(personalDraftKey());
      const resolved = resolvePersonalDraftOpen({
        projectID,
        userID,
        primaryStorageKey: personalDraftKey(),
        retained,
        proposed,
        stage,
      });
      if (resolved.keepPrimaryIntact) personalDrafts.set(primaryTabID, retained);
      personalDrafts.set(resolved.tabID, resolved.draft);
      if (proposed || stage)
        tryStorage(() => localStorage.setItem(resolved.storageKey, JSON.stringify(resolved.draft)));
      setStore((s) => {
        s.selectedTicketID = undefined;
      });
      setDetail(undefined);
      workspaceActions.openWorkspaceTab({
        id: resolved.tabID,
        view: "ticket-draft",
        label: resolved.draft.title || t("common.newTicket"),
      });
    },
    async publishTicketDraft(
      draft: PersonalTicketDraft,
      state: "inbox" | "ready",
      projectID: string,
      draftTabID = `ticket-draft:${projectID}`,
    ) {
      if (!projectID || personalDrafts.get(draftTabID)?.id !== draft.id) return false;
      return (
        await mutate(async () => {
          await createBoardTicket(planning.boardQuery, {
            id: draft.id,
            projectId: projectID,
            title: draft.title,
            description: draft.description,
            state,
          });
          const activate =
            store.selectedProjectID === projectID &&
            windowState.workspaceVisible() &&
            workspaces.current()?.activeTabID === draftTabID;
          personalDrafts.delete(draftTabID);
          tryStorage(() =>
            localStorage.removeItem(
              draftTabID.replace(/^ticket-draft:/, `ticket-draft:${userID}:`),
            ),
          );
          workspaces.update(
            { id: draftTabID, view: "ticket", ticketID: draft.id, label: draft.title },
            projectID,
          );
          if (!activate) return;
          workspaces.close(draftTabID);
          workspaceActions.selectTicket(draft.id);
        })
      ).ok;
    },
    moveTicket: (ticket: Ticket, state: "inbox" | "ready") =>
      runTicket(
        ticket.projectId,
        ticket.id,
        `move:${ticket.id}`,
        optimisticMoveTicket(planning.boardQuery, {
          projectId: ticket.projectId,
          ticketId: ticket.id,
          expectedVersion: ticket.version,
          state,
        }),
      ),
  };

  const ticketCommands = {
    async saveTicketDocument(input: TicketDraft, ticketID: string) {
      const owned = detail()?.ticket.id === ticketID ? detail() : undefined;
      const expectedVersion = input.expectedVersion ?? owned?.ticket.version;
      if (
        expectedVersion === undefined ||
        (!owned &&
          (input.expectedDocumentId === undefined || input.requirementRevisionId === undefined))
      )
        return undefined;
      const res = await mutate(
        async () => {
          const saved = await saveTicket(
            cmd(ticketID, {
              expectedVersion,
              expectedDocumentId:
                input.expectedDocumentId === undefined
                  ? (owned?.documentRevisions[0]?.id ?? null)
                  : input.expectedDocumentId,
              requirementRevisionId:
                input.requirementRevisionId === undefined
                  ? (presentation.latestRevision()?.id ?? null)
                  : input.requirementRevisionId,
              title: input.title,
              description: input.description,
              requirement: input.requirement,
            }),
          );
          if (store.selectedTicketID === ticketID)
            await reads.refreshTicketDetail(ticketID).catch(() => undefined);
          return saved;
        },
        () => store.selectedTicketID === ticketID,
        `autosave:${ticketID}`,
      );
      return res.ok ? res.value : undefined;
    },
    async confirmRequirements(draft: TicketDraft, ticketID: string) {
      const [current, proposal] = [detail(), detail()?.proposal];
      if (current?.ticket.id !== ticketID || !proposal) return undefined;
      const res = await mutate(async () => {
        const saved = await saveTicket(
          cmd(current.ticket.id, {
            expectedVersion: proposal.base.version,
            expectedDocumentId: proposal.base.documentId,
            requirementRevisionId: proposal.base.revisionId,
            proposalEntryId: proposal.id,
            title: draft.title,
            description: draft.description,
            requirement: draft.requirement,
          }),
        );
        await reads.refreshTicketDetail(current.ticket.id).catch(() => undefined);
        if (proposal.fullPlanning) {
          windowState.setAgentOpen(true);
          await reads.refreshConversation();
        } else if (permissions.canDevelopProject() && !(current.technicalDesigns?.length ?? 0))
          void onAutoTechnicalPlanning().catch(() => undefined);
        return saved;
      });
      return res.ok ? res.value : undefined;
    },
    async saveTechnicalDesign(revisionID: string, content: TechnicalDesignContent) {
      const current = detail();
      if (!current || !permissions.canDevelopProject()) return false;
      const res = await mutate(async () => {
        await saveTicketTechnicalDesign(
          cmd(current.ticket.id, { expectedRevisionId: revisionID, content }),
        );
        await reads.refreshTicketDetail(current.ticket.id);
      });
      if (!res.ok && error()) throw new Error(error());
      return res.ok;
    },
    async confirmEpicWork(entryID: string, proposal: EpicProposal) {
      const projectID = store.selectedProjectID;
      if (!projectID) return false;
      return (
        await mutate(async () => {
          const value = await confirmEpicProposal({
            data: {
              projectId: projectID,
              id: entryID,
              input: { commandId: crypto.randomUUID(), proposal },
            },
          });
          if (store.selectedProjectID !== projectID) return;
          planning.setSelectedEpicID(value.epicId);
          windowState.setAgentOpen(false);
          workspaceActions.closeWorkspaceTab(`epic-proposal:${entryID}`);
          if (value.ticketIds[0]) workspaceActions.selectTicket(value.ticketIds[0], false, false);
          await reads.refreshServerState();
        })
      ).ok;
    },
    async createFollowUp() {
      const [current, revision, pid] = [
        detail(),
        presentation.latestRevision(),
        store.selectedProjectID,
      ];
      if (!current || !revision) return;
      const same = () =>
        store.selectedProjectID === pid && store.selectedTicketID === current.ticket.id;
      await mutate(async () => {
        const res = await createTicketFollowUp(
          cmd(current.ticket.id, {
            requirementRevisionId: revision.id,
            expectedDocumentId: current.documentRevisions[0]?.id ?? null,
          }),
        );
        if (!same()) return;
        const next = await getTicketDetail({ data: res.ticketId });
        if (!same()) return;
        setStore((s) => {
          s.selectedTicketID = res.ticketId;
        });
        setDetail(next);
        workspaceActions.openWorkspaceTab({
          id: `ticket:${res.ticketId}`,
          view: "ticket",
          label: next.ticket.title,
          ticketID: res.ticketId,
        });
      });
    },
    async ticketTrashCommand(ticketID: string, action: "trash" | "restore") {
      const ticket =
        detail()?.ticket.id === ticketID
          ? detail()?.ticket
          : board.ticketIndex().byID.get(ticketID);
      if (action === "restore" && !ticket) return;
      await mutate(async () => {
        if (action === "restore" && ticket)
          await restoreTicket({ data: { id: ticketID, input: ticket.version } });
        else await trashTicket({ data: ticketID });
        await reads.refreshServerState();
      });
    },
    async implementTicket(revisionID: string) {
      const [projectID, ticket] = [store.selectedProjectID, detail()?.ticket];
      if (!ticket || !projectID) return;
      await mutate(async () => {
        const techID = detail()?.technicalDesigns?.[0]?.id;
        await requestImplementation(
          cmd(ticket.id, {
            revisionId: revisionID,
            ...(techID ? { technicalDesignRevisionId: techID } : {}),
          }),
        );
        await Promise.all([
          reads.refreshLifecycleState(),
          reads.refreshTicketDetail(ticket.id).catch(() => undefined),
        ]);
        if (store.selectedProjectID === projectID && store.selectedTicketID === ticket.id)
          await openTicketThread(ticket.id);
      });
    },
    approveDelivery: (id: string) =>
      void runDelivery(id, () => requestDeliveryApproval({ data: id }), true),
    retryReview: async (id: string) => {
      const reviewId = deliveryFor(id)?.reviewId;
      if (reviewId) await runDelivery(id, () => retryCandidateReview(cmd(id, { reviewId })));
    },
    retryPromotion: async (id: string) => {
      const t0 = deliveryFor(id);
      if (!t0?.promotionId) return;
      const promotionId = t0.promotionId;
      await runDelivery(
        id,
        async () => {
          if (
            t0.mergeState === "succeeded" &&
            t0.promotionState === "failed" &&
            t0.replacementRuntimeAttemptId &&
            ["failed", "stopped"].includes(t0.replacementRuntimeState ?? "")
          )
            await stopRuntimeAttempt({ data: t0.replacementRuntimeAttemptId });
          return retryStagingPromotion(cmd(id, { promotionId }));
        },
        true,
      );
    },
    resumeChecks: async (id: string) => {
      const t0 = deliveryFor(id);
      if (!t0?.verificationId) return;
      const input = t0.checksStopId
        ? { verificationId: t0.verificationId, stopId: t0.checksStopId }
        : t0.checksRetryAttemptId
          ? { verificationId: t0.verificationId, runtimeAttemptId: t0.checksRetryAttemptId }
          : undefined;
      if (input) await runDelivery(id, () => resumeVerification(cmd(id, input)));
    },
  };

  return { projectCommands, ticketCommands };
}

export function createKabiroWorkspaceCommands(deps: KabiroWorkspaceCommandsDependencies) {
  const { core, agentState, presentation, controllers } = deps;
  const { planning, windowState, setStore, permissions } = core;
  const { workspaceActions, knowledge, reads } = controllers;

  let [pendingReq, handler] = [
    undefined as ComposerRequest | undefined,
    undefined as ((r: ComposerRequest) => boolean) | undefined,
  ];
  const flush = () => {
    if (pendingReq && handler?.(pendingReq)) pendingReq = undefined;
  };
  const composerRequests = {
    requestComposer: (input: { text?: string; replace?: boolean; focus?: boolean }) => {
      pendingReq = { ...input, focus: input.focus ?? true };
      flush();
    },
    registerHandler: (next: (r: ComposerRequest) => boolean) => {
      handler = next;
      flush();
      return () => {
        if (handler === next) handler = undefined;
      };
    },
    flush,
  };

  const runtimeNavigation = createRuntimeNavigation(deps);
  const spaceActions = createSpaceActions(deps, runtimeNavigation, () =>
    composerRequests.requestComposer({ focus: true }),
  );
  const openWikiSpace = (
    beside = false,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) =>
    windowState.openDocumentPane(() => knowledge.open(), {
      beside,
      space: "wiki",
      companion,
      leftSlot,
    });

  const onOpenView = (hint: OrchestratorOpenViewHint) => {
    const split = Boolean(hint.split);
    if (hint.target === "board") workspaceActions.openBoard();
    else if (hint.target === "ticket" && hint.id) {
      setStore((s) => {
        s.selectedTicketID = hint.id;
      });
      if (split) windowState.dockChat();
    } else if (hint.target === "epic" && hint.id) {
      workspaceActions.openBoard();
      planning.setSelectedEpicID(hint.id);
    } else if (hint.target === "wiki") void openWikiSpace(split);
    else if (hint.target === "ide" && permissions.canDevelopProject())
      void spaceActions.openPersonalIDE(split);
    else if (hint.target === "preview") void spaceActions.openLiveApp(split);
    else if (hint.target === "settings") workspaceActions.openSettings();
  };

  const codingCommands = createCodingCommands({ core, agentState, presentation, reads });
  const { projectCommands, ticketCommands } = createProjectAndTicketCommands(
    deps,
    spaceActions.openTicketThread,
    () => conversationCommands.beginRequirementsInterview("technical-planning"),
  );
  const conversationCommands = createConversationCommands({
    core,
    agentState,
    presentation,
    reads,
    moveTicket: projectCommands.moveTicket,
    onOpenView,
  });

  return {
    composerRequests,
    runtimeNavigation,
    spaceActions,
    openWikiSpace,
    projectCommands,
    ticketCommands,
    codingCommands,
    conversationCommands,
  };
}
