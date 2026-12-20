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

export interface ComposerRequest {
  readonly text?: string | undefined;
  readonly replace?: boolean | undefined;
  readonly focus: boolean;
}
export interface PendingInterviewAnswerState {
  key: string;
  questionID: string;
  text: string;
  selectedOptionIds?: readonly string[] | undefined;
}
export interface KabiroWorkspaceCommandsDependencies {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  controllers: DesktopControllers;
  personalDraftKey: () => string;
}

const cmd = <T extends object>(id: string, input: T) => ({
  data: { id, input: { commandId: crypto.randomUUID(), ...input } },
});
const ignoreStorageError = (fn: () => void) => {
  try {
    fn();
  } catch {
    /* Best-effort browser storage. */
  }
};

function createSpaceActions(
  dependencies: KabiroWorkspaceCommandsDependencies,
  runtimeNavigation: ReturnType<typeof createRuntimeNavigation>,
  requestComposerFocus: () => void,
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
  } = dependencies.core;
  const { agentState, presentation } = dependencies;
  const { workspaceActions, reads } = dependencies.controllers;

  const personalIDETarget = (): TypedRuntimeTarget | undefined => {
    const pid = store.selectedProjectID;
    return pid && permissions.canDevelopProject()
      ? (agentState.ideTargets().find((c) => c.kind === "personal") ??
          defaultPersonalTarget(pid, true))
      : undefined;
  };
  const mainPreviewTarget = (): TypedRuntimeTarget | undefined => {
    const pid = store.selectedProjectID;
    return pid
      ? (agentState.previewTargets().find((c) => c.kind === "staging") ??
          agentState.previewTargets()[0] ??
          defaultStagingTarget(pid, undefined, true))
      : undefined;
  };
  const openRuntimeTarget = (
    kind: "ide" | "preview",
    target: TypedRuntimeTarget,
    activate = true,
  ) =>
    kind === "ide"
      ? runtimeNavigation.openIDETarget(target, { activate })
      : runtimeNavigation.openPreviewTarget(target, { activate });
  const focusChatComposer = () => {
    if (
      typeof document === "undefined" ||
      !document.querySelector(":popover-open, [role='dialog'][data-open], [role='menu'][data-open]")
    )
      requestComposerFocus();
  };
  const ensureThreadSelection = (pid: string, ticketID: string | undefined) =>
    conversationSelection.setSelections((prev) => ({
      ...prev,
      [`${pid}:${ticketID ?? "none"}`]: prev[`${pid}:${ticketID ?? "none"}`] ?? "original",
    }));

  async function refreshConversationAndFocus(pid: string, exactTicket?: string | null) {
    if (store.selectedProjectID !== pid) return;
    const expected = exactTicket === null ? assistantTicketID() : exactTicket;
    if (exactTicket !== null && assistantTicketID() !== expected) return;
    const cur = conversationState.current();
    if (!cur || cur.projectId !== pid || (cur.ticketId ?? undefined) !== expected)
      await reads.refreshConversation(pid, expected);
    focusChatComposer();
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
      return openRuntimeTarget(kind, target, true);
    }
    if (companion === undefined || companion === "document") {
      await openRuntimeTarget(kind, bgTarget, false);
      return companion === "document"
        ? windowState.open(kind, { beside: "document", left: leftSlot })
        : windowState.openBeside(defaultStageSlot(windowState.desktopSpace()), kind);
    }
    await openRuntimeTarget(kind, target, true);
    windowState.open(kind, { beside: companion, left: leftSlot });
  }

  async function openTicketRuntimePane(
    kind: "ide" | "preview",
    target: TypedRuntimeTarget,
    beside: boolean,
  ) {
    if (beside && windowState.desktopSpace() === "ticket") windowState.openBeside("document", kind);
    else
      windowState.openSolo(kind, {
        narrowPane: windowState.narrowViewport() ? "primary" : undefined,
      });
    await openRuntimeTarget(kind, target, false);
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
    if (next.kind === "coding") return focusChatComposer();
    const ticketID = next.kind === "ticket" ? next.ticketID : undefined;
    ensureThreadSelection(projectID, ticketID);
    await refreshConversationAndFocus(projectID, ticketID).catch(() => undefined);
  }

  async function openWithCompanion(comp: SplitPaneSlot | null) {
    if (comp === null || comp === "chat") windowState.openSolo("chat");
    else if (comp === "board") {
      workspaceActions.openBoard();
      windowState.openBeside("chat", "board", { workspaceVisible: false });
    } else {
      const target =
        comp === "ide" ? personalIDETarget() : comp === "preview" ? mainPreviewTarget() : undefined;
      if (target && (comp === "ide" || comp === "preview"))
        await openRuntimeTarget(comp, target, true);
      windowState.openBeside("chat", comp);
    }
    focusChatComposer();
  }

  return {
    mainPreviewTarget,
    openHome: () => workspaceActions.openBoard(),
    async openPersonalIDE(
      beside = false,
      companion?: SplitPaneSlot | null,
      leftSlot?: SplitPaneSlot,
    ) {
      const target = personalIDETarget();
      if (!target) return;
      const changeID = presentation.selectedChange()?.id;
      const bgTarget =
        windowState.desktopSpace() === "ticket" && changeID
          ? (agentState.ideTargets().find((c) => c.changeId === changeID) ?? target)
          : target;
      await openRuntimeSpace("ide", target, bgTarget, beside, companion, leftSlot);
    },
    async openLiveApp(beside = false, companion?: SplitPaneSlot | null, leftSlot?: SplitPaneSlot) {
      const target = mainPreviewTarget();
      if (!target) return;
      const space = windowState.desktopSpace();
      const bgTarget =
        space === "ticket"
          ? (runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id) ?? target)
          : target;
      if (windowState.hasPane("ide") && !beside && companion !== null) {
        windowState.openBeside("ide", "preview");
        return openRuntimeTarget("preview", bgTarget, !(space === "ticket" || space === "my-ide"));
      }
      await openRuntimeSpace("preview", target, bgTarget, beside, companion, leftSlot);
    },
    async openTicketPreview(beside = false, options?: { solo?: boolean }) {
      const change = presentation.selectedChange();
      let target = runtimeNavigation.ticketPreviewTarget(change?.id);
      if (!target && change?.state === "active" && permissions.canDevelopProject()) {
        const attempt = await startTicketWorkspace({ data: change.id });
        await reads.refreshServerState();
        target = runtimeNavigation.ticketPreviewTarget(change.id) ?? {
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
        return openRuntimeTarget("preview", target, false);
      }
      await openTicketRuntimePane("preview", target, beside);
    },
    async openTicketIDE(beside = false, explicitChangeID?: string) {
      const changeID = explicitChangeID ?? presentation.selectedChange()?.id;
      const target = agentState.ideTargets().find((c) => c.changeId === changeID);
      if (target) await openTicketRuntimePane("ide", target, beside);
    },
    selectChatTarget,
    openTicketThread: async (ticketID: string, recordHistory = true) => {
      if (ticketID)
        await selectChatTarget({ kind: "ticket", ticketID }, { recordHistory, openDock: true });
    },
    async goBackChat() {
      const history = untrack(() => store.chatHistory);
      if (history.length > 0) {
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
      ensureThreadSelection(projectID, assistantTicketID());
      if (options?.full) {
        windowState.openSolo("chat");
        return refreshConversationAndFocus(projectID, null);
      }
      if (options?.companion !== undefined) return openWithCompanion(options.companion);
      if (options?.toggle && windowState.agentOpen()) return windowState.closeChat();
      if (windowState.chatExpanded()) {
        windowState.dockChat();
        return focusChatComposer();
      }
      if (beside === false) return;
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
      await refreshConversationAndFocus(projectID, null);
    },
  };
}

function createProjectAndTicketCommands(
  dependencies: KabiroWorkspaceCommandsDependencies,
  openTicketThread: (ticketID: string, recordHistory?: boolean) => Promise<void>,
  onAutoTechnicalPlanning: () => Promise<void>,
) {
  const { core, presentation, controllers, personalDraftKey } = dependencies;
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
    ticketDrafts,
    board,
    permissions,
    error,
    mutate,
  } = core;
  const { workspaceActions, reads } = controllers;

  const runPlanning = async (
    projectId: string,
    key: string,
    mutation: Promise<unknown>,
    onConfirmed?: () => unknown,
  ) =>
    (
      await mutate(
        async () => {
          await mutation;
          await onConfirmed?.();
        },
        () => store.selectedProjectID === projectId,
        `planning:${key}`,
      )
    ).ok;
  const runTicketPlanning = (
    projectId: string,
    ticketId: string,
    key: string,
    mutation: Promise<unknown>,
  ) => runPlanning(projectId, key, mutation, () => reads.refreshTicketDetail(ticketId));
  const runDeliveryMutation = (
    changeID: string,
    execute: () => Promise<DeliveryView>,
    refreshLifecycle = false,
  ) =>
    mutate(async () => {
      const value = await execute();
      if (presentation.selectedChange()?.id === changeID) setDelivery(value);
      if (refreshLifecycle) await reads.refreshLifecycleState();
    });
  const deliveryFor = (changeID: string) =>
    presentation.selectedChange()?.id === changeID ? delivery() : undefined;
  const primaryDraftTabID = (pid: string) => `ticket-draft:${pid}`;

  const projectCommands = {
    async saveEpic(input: EpicEdit, current?: Epic) {
      const projectId = store.selectedProjectID;
      if (!projectId) return false;
      const id = current?.id ?? crypto.randomUUID();
      const ok = await runPlanning(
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
        await runTicketPlanning(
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
        ? runTicketPlanning(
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
      const primaryTabID = primaryDraftTabID(projectID);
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
        ignoreStorageError(() =>
          localStorage.setItem(resolved.storageKey, JSON.stringify(resolved.draft)),
        );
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
      draftTabID = primaryDraftTabID(projectID),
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
          const retained = personalDrafts.get(draftTabID);
          if (!retained || retained.id !== draft.id) return;
          if (
            (retained.title.trim() !== draft.title || retained.description !== draft.description) &&
            !ticketDrafts.has(draft.id)
          ) {
            const editing: TicketDraft = {
              title: retained.title,
              description: retained.description,
              requirement: { summary: retained.description, acceptanceCriteria: [], nonGoals: [] },
              expectedVersion: 1,
              expectedDocumentId: null,
              requirementRevisionId: null,
            };
            ticketDrafts.set(draft.id, editing);
            ignoreStorageError(() =>
              localStorage.setItem(`ticket-edit:${userID}:${draft.id}`, JSON.stringify(editing)),
            );
          }
          const activate =
            store.selectedProjectID === projectID &&
            windowState.workspaceVisible() &&
            workspaces.current()?.activeTabID === draftTabID;
          personalDrafts.delete(draftTabID);
          ignoreStorageError(() =>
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
      runTicketPlanning(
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
      const result = await mutate(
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
      return result.ok ? result.value : undefined;
    },
    async confirmRequirements(draft: TicketDraft, ticketID: string) {
      const [current, proposal] = [detail(), detail()?.proposal];
      if (current?.ticket.id !== ticketID || !proposal) return undefined;
      const result = await mutate(async () => {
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
      return result.ok ? result.value : undefined;
    },
    async saveTechnicalDesign(revisionID: string, content: TechnicalDesignContent) {
      const current = detail();
      if (!current || !permissions.canDevelopProject()) return false;
      let failure: string | undefined;
      const result = await mutate(async () => {
        try {
          await saveTicketTechnicalDesign(
            cmd(current.ticket.id, { expectedRevisionId: revisionID, content }),
          );
        } catch (cause) {
          if (cause instanceof Error) failure = cause.message;
          throw cause;
        }
        await reads.refreshTicketDetail(current.ticket.id);
      });
      if (!result.ok && failure) throw new Error(failure);
      return result.ok;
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
      const [current, revision] = [detail(), presentation.latestRevision()];
      if (!current || !revision) return;
      const pid = store.selectedProjectID;
      const stillSelected = () =>
        store.selectedProjectID === pid && store.selectedTicketID === current.ticket.id;
      await mutate(async () => {
        const res = await createTicketFollowUp(
          cmd(current.ticket.id, {
            requirementRevisionId: revision.id,
            expectedDocumentId: current.documentRevisions[0]?.id ?? null,
          }),
        );
        if (!stillSelected()) return;
        const next = await getTicketDetail({ data: res.ticketId });
        if (!stillSelected()) return;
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
        const technicalID = detail()?.technicalDesigns?.[0]?.id;
        await requestImplementation(
          cmd(ticket.id, {
            revisionId: revisionID,
            ...(technicalID ? { technicalDesignRevisionId: technicalID } : {}),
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
    approveDelivery: (changeID: string) =>
      void runDeliveryMutation(changeID, () => requestDeliveryApproval({ data: changeID }), true),
    async retryReview(changeID: string) {
      const reviewId = deliveryFor(changeID)?.reviewId;
      if (reviewId)
        await runDeliveryMutation(changeID, () =>
          retryCandidateReview(cmd(changeID, { reviewId })),
        );
    },
    async retryPromotion(changeID: string) {
      const target = deliveryFor(changeID);
      if (!target?.promotionId) return;
      const promotionId = target.promotionId;
      await runDeliveryMutation(
        changeID,
        async () => {
          if (
            target.mergeState === "succeeded" &&
            target.promotionState === "failed" &&
            target.replacementRuntimeAttemptId &&
            ["failed", "stopped"].includes(target.replacementRuntimeState ?? "")
          )
            await stopRuntimeAttempt({ data: target.replacementRuntimeAttemptId });
          return retryStagingPromotion(cmd(changeID, { promotionId }));
        },
        true,
      );
    },
    async resumeChecks(changeID: string) {
      const target = deliveryFor(changeID);
      if (!target?.verificationId) return;
      const input = target.checksStopId
        ? { verificationId: target.verificationId, stopId: target.checksStopId }
        : target.checksRetryAttemptId
          ? { verificationId: target.verificationId, runtimeAttemptId: target.checksRetryAttemptId }
          : undefined;
      if (input)
        await runDeliveryMutation(changeID, () => resumeVerification(cmd(changeID, input)));
    },
  };

  return { projectCommands, ticketCommands };
}

export function createKabiroWorkspaceCommands(dependencies: KabiroWorkspaceCommandsDependencies) {
  const { core, agentState, presentation, controllers } = dependencies;
  const { planning, windowState, setStore, permissions } = core;
  const { workspaceActions, knowledge, reads } = controllers;

  let pendingReq: ComposerRequest | undefined;
  let handler: ((request: ComposerRequest) => boolean) | undefined;
  const flush = () => {
    if (pendingReq && handler?.(pendingReq)) pendingReq = undefined;
  };
  const composerRequests = {
    requestComposer: (input: { text?: string; replace?: boolean; focus?: boolean }) => {
      pendingReq = { ...input, focus: input.focus ?? true };
      flush();
    },
    registerHandler: (next: (request: ComposerRequest) => boolean) => {
      handler = next;
      flush();
      return () => {
        if (handler === next) handler = undefined;
      };
    },
    flush,
  };

  const runtimeNavigation = createRuntimeNavigation(dependencies);
  const spaceActions = createSpaceActions(dependencies, runtimeNavigation, () =>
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
    if (hint.target === "board") spaceActions.openHome();
    else if (hint.target === "ticket" && hint.id) {
      setStore((s) => {
        s.selectedTicketID = hint.id;
      });
      if (split) windowState.dockChat();
    } else if (hint.target === "epic" && hint.id) {
      spaceActions.openHome();
      planning.setSelectedEpicID(hint.id);
    } else if (hint.target === "wiki") void openWikiSpace(split);
    else if (hint.target === "ide" && permissions.canDevelopProject())
      void spaceActions.openPersonalIDE(split);
    else if (hint.target === "preview") void spaceActions.openLiveApp(split);
    else if (hint.target === "settings") workspaceActions.openSettings();
  };

  const codingCommands = createCodingCommands({ core, agentState, presentation, reads });
  const { projectCommands, ticketCommands } = createProjectAndTicketCommands(
    dependencies,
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
