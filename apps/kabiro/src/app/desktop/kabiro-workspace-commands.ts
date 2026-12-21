import { untrack } from "solid-js";
import type { EpicProposal } from "#domain/conversation";
import type { TechnicalDesignContent } from "#domain/requirement";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { Epic } from "../../planning/projects/contracts";
import {
  type PersonalTicketDraft,
  readPersonalTicketDraft,
  type Ticket,
  type TicketDraft,
} from "../../planning/tickets/contracts";
import type { EpicEdit } from "../../planning/tickets/epic-controls";
import { confirmEpicProposal } from "../../platform/server-functions/agents";
import {
  approveDelivery as requestDeliveryApproval,
  resumeVerification,
  retryCandidateReview,
  startTicketWorkspace,
} from "../../platform/server-functions/coding";
import {
  addPlanningTicketDependency,
  assignPlanningTicketEpic,
  createPlanningEpic,
  createPlanningTicket,
  createTicketFollowUp,
  getTicketDetail,
  removePlanningTicketDependency,
  implementTicket as requestImplementation,
  restoreTicket,
  saveTicketDocument as saveTicket,
  saveTicketTechnicalDesign,
  trashTicket,
  updatePlanningEpic,
} from "../../platform/server-functions/planning";
import { t } from "../i18n/client";
import { optimisticMoveTicket } from "../realtime/planning-queries";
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
} from "./desktop-space-state";
import {
  type createKabiroAgentState,
  defaultPersonalTarget,
  defaultStagingTarget,
  type TypedRuntimeTarget,
} from "./kabiro-agent-state";
import type { DesktopControllers, DesktopCore } from "./kabiro-workspace-state";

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
) {
  const {
    store,
    setStore,
    assistantTicketID,
    permissions,
    windowState,
    studio,
    conversationState,
    requestComposer,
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
      requestComposer({ focus: true });
  };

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
  ) {
    const ownSpace = kind === "ide" ? "my-ide" : "live-app";
    if (!beside || windowState.desktopSpace() === ownSpace) {
      windowState.clearStageSplit();
      return openTarget(kind, target, true);
    }
    await openTarget(kind, bgTarget, false);
    windowState.openBeside(defaultStageSlot(windowState.desktopSpace()), kind);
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
    await refreshAndFocus(projectID, next.kind === "ticket" ? next.ticketID : undefined).catch(
      () => undefined,
    );
  }

  return {
    mainPreviewTarget,
    async openPersonalIDE(beside = false) {
      const target = personalIDETarget();
      if (!target) return;
      const changeID = presentation.selectedChange()?.id;
      const bg =
        windowState.desktopSpace() === "ticket" && changeID
          ? (agentState.ideTargets().find((c) => c.changeId === changeID) ?? target)
          : target;
      await openRuntimeSpace("ide", target, bg, beside);
    },
    async openLiveApp(beside = false, options?: { solo?: boolean }) {
      const target = mainPreviewTarget();
      if (!target) return;
      const space = windowState.desktopSpace();
      const bg =
        space === "ticket"
          ? (runtimeNav.ticketPreviewTarget(presentation.selectedChange()?.id) ?? target)
          : target;
      if (windowState.hasPane("ide") && !beside && !options?.solo) {
        windowState.openBeside("ide", "preview");
        return openTarget("preview", bg, !(space === "ticket" || space === "my-ide"));
      }
      await openRuntimeSpace("preview", target, bg, beside);
    },
    async openTicketPreview(beside = false, options?: { solo?: boolean }) {
      const change = presentation.selectedChange();
      let target = runtimeNav.ticketPreviewTarget(change?.id);
      if (!target && change?.state === "active" && permissions.canDevelopProject()) {
        const attempt = await startTicketWorkspace({ data: change.id });
        await reads.refreshLifecycleState();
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
    async openOrchestrator(beside = true, options?: { toggle?: boolean; full?: boolean }) {
      const projectID = store.selectedProjectID;
      if (!projectID) return;
      if (options?.full) {
        windowState.openSolo("chat");
        return refreshAndFocus(projectID, null);
      }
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

  const runPlan = async (pid: string, key: string, work: () => Promise<unknown>) =>
    (await mutate(work, () => store.selectedProjectID === pid, `planning:${key}`)).ok;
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
      const ok = await runPlan(projectId, `epic:${id}`, async () => {
        if (current)
          await updatePlanningEpic({
            data: { projectId, epicId: id, expectedVersion: current.version, ...input },
          });
        else await createPlanningEpic({ data: { projectId, id, ...input } });
        await planning.boardQuery.reload();
        if (store.selectedProjectID === projectId) planning.setSelectedEpicID(id);
      });
      if (!ok) throw new Error(error() || t("desktop.errEpicSaveFailed"));
      return true;
    },
    async assignTicketEpic(epicId: string | null) {
      const cur = detail()?.ticket;
      if (!cur) return;
      await runPlan(cur.projectId, `assign-epic:${cur.id}`, async () => {
        await assignPlanningTicketEpic({
          data: {
            projectId: cur.projectId,
            ticketId: cur.id,
            expectedVersion: cur.version,
            epicId,
          },
        });
        await Promise.all([planning.boardQuery.reload(), reads.refreshTicketDetail(cur.id)]);
      });
    },
    editDependency: (kind: "add" | "remove", prerequisiteId: string) => {
      const cur = detail()?.ticket;
      if (!cur) return Promise.resolve(false);
      const data = {
        projectId: cur.projectId,
        ticketId: cur.id,
        prerequisiteId,
        expectedVersion: cur.version,
      };
      return runPlan(cur.projectId, `dependency:${cur.id}:${prerequisiteId}`, async () => {
        if (kind === "add") await addPlanningTicketDependency({ data });
        else await removePlanningTicketDependency({ data });
        await Promise.all([planning.boardQuery.reload(), reads.refreshTicketDetail(cur.id)]);
      });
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
          await createPlanningTicket({
            data: {
              id: draft.id,
              projectId: projectID,
              title: draft.title,
              description: draft.description,
              state,
            },
          });
          await planning.boardQuery.reload();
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
      runPlan(ticket.projectId, `move:${ticket.id}`, async () => {
        await optimisticMoveTicket(planning.boardQuery, {
          projectId: ticket.projectId,
          ticketId: ticket.id,
          expectedVersion: ticket.version,
          state,
        });
        await reads.refreshTicketDetail(ticket.id);
      }),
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
          await planning.boardQuery.reload();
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
    resumeChecks: async (id: string) => {
      const t0 = deliveryFor(id);
      const [verificationId, runtimeAttemptId] = [t0?.verificationId, t0?.checksRetryAttemptId];
      if (verificationId && runtimeAttemptId)
        await runDelivery(id, () =>
          resumeVerification(cmd(id, { verificationId, runtimeAttemptId })),
        );
    },
  };

  return { projectCommands, ticketCommands };
}

export function createKabiroWorkspaceCommands(deps: KabiroWorkspaceCommandsDependencies) {
  const { core, agentState, presentation, controllers } = deps;
  const { planning, windowState, setStore, permissions } = core;
  const { workspaceActions, knowledge, reads } = controllers;

  const runtimeNavigation = createRuntimeNavigation(deps);
  const spaceActions = createSpaceActions(deps, runtimeNavigation);
  const openWikiSpace = (beside = false) =>
    windowState.openDocumentPane(() => knowledge.open(), { beside, space: "wiki" });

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
    } else if (hint.target === "wiki") openWikiSpace(split);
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
    runtimeNavigation,
    spaceActions,
    openWikiSpace,
    projectCommands,
    ticketCommands,
    codingCommands,
    conversationCommands,
  };
}
