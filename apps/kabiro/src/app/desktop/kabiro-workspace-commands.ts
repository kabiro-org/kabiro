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
import { rpc } from "../../platform/rpc/client";
import { t } from "../i18n/client";
import { optimisticMoveTicket } from "../realtime/planning-queries";
import type { createAssistantPresentation } from "./assistant-presentation";
import { createChatCommands, type OrchestratorOpenViewHint } from "./conversation-commands";
import { createRuntimeNavigation } from "./desktop-runtime-panes";
import {
  type ChatTarget,
  defaultStageSlot,
  resolvePersonalDraftOpen,
  resolveSmartFollowTarget,
} from "./desktop-space-state";
import type { DesktopCore } from "./kabiro";
import {
  type createKabiroAgentState,
  defaultPersonalTarget,
  defaultStagingTarget,
  type TypedRuntimeTarget,
} from "./kabiro-agent-state";
import type { KabiroNavigation } from "./kabiro-window-state";
import type { DesktopReads } from "./reads";

export type KabiroWorkspaceCommandsDependencies = {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  nav: KabiroNavigation;
  reads: DesktopReads;
  personalDraftKey: () => string;
};

const cmd = <T extends object>(id: string, input: T) => ({
  id,
  input: { commandId: crypto.randomUUID(), ...input },
});
const tryStorage = (fn: () => void) => {
  try {
    fn();
  } catch {}
};

export function createKabiroWorkspaceCommands(deps: KabiroWorkspaceCommandsDependencies) {
  const { core, agentState, presentation, nav, reads, personalDraftKey } = deps;
  const {
    userID,
    store,
    setStore,
    planning,
    panes,
    windowState,
    selectedProjectID,
    selectedTicketID,
    assistantTicketID,
    detail,
    delivery,
    setDelivery,
    personalDrafts,
    board,
    permissions,
    studio,
    conversationState,
    requestComposer,
    error,
    mutate,
  } = core;

  const runtime = createRuntimeNavigation(deps);

  const personalIDETarget = () => {
    const pid = selectedProjectID();
    return pid && permissions.canDevelopProject()
      ? (agentState.ideTargets().find((c) => c.kind === "personal") ??
          defaultPersonalTarget(pid, true))
      : undefined;
  };
  const mainPreviewTarget = () => {
    const pid = selectedProjectID();
    return pid
      ? (agentState.previewTargets().find((c) => c.kind === "staging") ??
          agentState.previewTargets()[0] ??
          defaultStagingTarget(pid, undefined, true))
      : undefined;
  };
  const openTarget = (kind: "ide" | "preview", target: TypedRuntimeTarget, activate = true) =>
    kind === "ide"
      ? runtime.openIDETarget(target, { activate })
      : runtime.openPreviewTarget(target, { activate });
  const focusComposer = () => {
    if (
      !document.querySelector(":popover-open, [role='dialog'][data-open], [role='menu'][data-open]")
    )
      requestComposer({ focus: true });
  };
  async function refreshAndFocus(pid: string, exactTicket?: string | null) {
    if (selectedProjectID() !== pid) return;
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
    if (!beside || windowState.desktopSpace() === (kind === "ide" ? "my-ide" : "live-app")) {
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
    options?: { openDock?: boolean; projectID?: string },
  ) {
    const projectID = options?.projectID ?? selectedProjectID();
    setStore((s) => {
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

  const space = {
    mainPreviewTarget,
    selectChatTarget,
    openTicketThread: (ticketID: string) =>
      ticketID
        ? selectChatTarget({ kind: "ticket", ticketID }, { openDock: true })
        : Promise.resolve(),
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
      const sp = windowState.desktopSpace();
      const bg =
        sp === "ticket"
          ? (runtime.ticketPreviewTarget(presentation.selectedChange()?.id) ?? target)
          : target;
      if (windowState.hasPane("ide") && !beside && !options?.solo) {
        windowState.openBeside("ide", "preview");
        return openTarget("preview", bg, !(sp === "ticket" || sp === "my-ide"));
      }
      await openRuntimeSpace("preview", target, bg, beside);
    },
    async openTicketPreview(beside = false, options?: { solo?: boolean }) {
      const change = presentation.selectedChange();
      let target = runtime.ticketPreviewTarget(change?.id);
      if (!target && change?.state === "active" && permissions.canDevelopProject()) {
        const attempt = await rpc.startTicketWorkspace(change.id);
        await reads.refreshLifecycleState();
        target = runtime.ticketPreviewTarget(change.id) ?? {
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
    async goBackChat() {
      const cross = untrack(() => store.crossProjectReturn);
      if (cross) {
        setStore((s) => {
          s.crossProjectReturn = undefined;
        });
        nav.selectProject(cross.projectID);
        return selectChatTarget(cross.target, { openDock: true, projectID: cross.projectID });
      }
      await selectChatTarget({ kind: "orchestrator" });
    },
    async openOrchestrator(beside = true, options?: { toggle?: boolean; full?: boolean }) {
      const projectID = selectedProjectID();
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
      const ide = panes.ide();
      const follow = resolveSmartFollowTarget({
        splitChatOpen: true,
        space: windowState.desktopSpace(),
        selectedTicketID: selectedTicketID(),
        ideIsTicketWorkspace: Boolean(
          windowState.workspaceView() === "ide" && (ide?.changeID || ide?.ticketID),
        ),
        canDevelop: permissions.canDevelopProject(),
        currentTarget: store.chatTarget,
        hasUnsentDraft: false,
        hasActiveReply: false,
        hasActiveStream: false,
      });
      windowState.dockChat();
      if (follow) return selectChatTarget(follow, { openDock: false });
      await refreshAndFocus(projectID, null);
    },
  };

  const runPlan = async (pid: string, key: string, work: () => Promise<unknown>) =>
    (await mutate(work, () => selectedProjectID() === pid, `planning:${key}`)).ok;
  const runDelivery = (id: string, exec: () => Promise<DeliveryView>, refreshLife = false) =>
    mutate(async () => {
      const value = await exec();
      if (presentation.selectedChange()?.id === id) setDelivery(value);
      if (refreshLife) await reads.refreshLifecycleState();
    });
  const deliveryFor = (id: string) =>
    presentation.selectedChange()?.id === id ? delivery() : undefined;

  const project = {
    async saveEpic(input: EpicEdit, current?: Epic) {
      const projectId = selectedProjectID();
      if (!projectId) return false;
      const id = current?.id ?? crypto.randomUUID();
      const ok = await runPlan(projectId, `epic:${id}`, async () => {
        if (current)
          await rpc.updatePlanningEpic({
            projectId,
            epicId: id,
            expectedVersion: current.version,
            ...input,
          });
        else await rpc.createPlanningEpic({ projectId, id, ...input });
        await planning.boardQuery.reload();
        if (selectedProjectID() === projectId) planning.setSelectedEpicID(id);
      });
      if (!ok) throw new Error(error() || t("desktop.errEpicSaveFailed"));
      return true;
    },
    async assignTicketEpic(epicId: string | null) {
      const cur = detail()?.ticket;
      if (!cur) return;
      await runPlan(cur.projectId, `assign-epic:${cur.id}`, async () => {
        await rpc.assignPlanningTicketEpic({
          projectId: cur.projectId,
          ticketId: cur.id,
          expectedVersion: cur.version,
          epicId,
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
        if (kind === "add") await rpc.addPlanningTicketDependency(data);
        else await rpc.removePlanningTicketDependency(data);
        await Promise.all([planning.boardQuery.reload(), reads.refreshTicketDetail(cur.id)]);
      });
    },
    openTicketDraft(proposed?: PersonalTicketDraft, stage?: "inbox" | "ready") {
      const projectID = selectedProjectID();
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
      nav.openEphemeral({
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
          await rpc.createPlanningTicket({
            id: draft.id,
            projectId: projectID,
            title: draft.title,
            description: draft.description,
            state,
          });
          await planning.boardQuery.reload();
          const active = panes.active();
          const activate =
            selectedProjectID() === projectID &&
            windowState.workspaceVisible() &&
            active?.view === "ticket-draft" &&
            active.id === draftTabID;
          personalDrafts.delete(draftTabID);
          tryStorage(() =>
            localStorage.removeItem(
              draftTabID.replace(/^ticket-draft:/, `ticket-draft:${userID}:`),
            ),
          );
          panes.closeDraft(draftTabID, projectID);
          if (activate) nav.selectTicket(draft.id);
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

  const onOpenView = (hint: OrchestratorOpenViewHint) => {
    const split = Boolean(hint.split);
    if (hint.target === "board") nav.openBoard();
    else if (hint.target === "ticket" && hint.id) {
      nav.selectTicket(hint.id);
      if (split) windowState.dockChat();
    } else if (hint.target === "epic" && hint.id) {
      nav.openBoard();
      planning.setSelectedEpicID(hint.id);
    } else if (hint.target === "wiki") nav.openWikiSpace(split);
    else if (hint.target === "ide" && permissions.canDevelopProject())
      void space.openPersonalIDE(split);
    else if (hint.target === "preview") void space.openLiveApp(split);
    else if (hint.target === "settings") nav.openSettings();
  };

  const { conversation, coding } = createChatCommands({
    core,
    agentState,
    presentation,
    reads,
    moveTicket: project.moveTicket,
    onOpenView,
  });

  const ticket = {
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
          const saved = await rpc.saveTicketDocument(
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
          if (selectedTicketID() === ticketID)
            void reads.refreshTicketDetail(ticketID).catch(() => undefined);
          return saved;
        },
        () => selectedTicketID() === ticketID,
        `autosave:${ticketID}`,
      );
      return res.ok ? res.value : undefined;
    },
    async confirmRequirements(draft: TicketDraft, ticketID: string) {
      const [current, proposal] = [detail(), detail()?.proposal];
      if (current?.ticket.id !== ticketID || !proposal) return undefined;
      const res = await mutate(async () => {
        const saved = await rpc.saveTicketDocument(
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
          void conversation.beginRequirementsInterview("technical-planning").catch(() => undefined);
        return saved;
      });
      return res.ok ? res.value : undefined;
    },
    async saveTechnicalDesign(revisionID: string, content: TechnicalDesignContent) {
      const current = detail();
      if (!current || !permissions.canDevelopProject()) return false;
      const res = await mutate(async () => {
        await rpc.saveTicketTechnicalDesign(
          cmd(current.ticket.id, { expectedRevisionId: revisionID, content }),
        );
        await reads.refreshTicketDetail(current.ticket.id);
      });
      if (!res.ok && error()) throw new Error(error());
      return res.ok;
    },
    async confirmEpicWork(entryID: string, proposal: EpicProposal) {
      const projectID = selectedProjectID();
      if (!projectID) return false;
      return (
        await mutate(async () => {
          const value = await rpc.confirmEpicProposal({
            projectId: projectID,
            id: entryID,
            input: { commandId: crypto.randomUUID(), proposal },
          });
          if (selectedProjectID() !== projectID) return;
          planning.setSelectedEpicID(value.epicId);
          windowState.setAgentOpen(false);
          nav.closeEphemeral(`epic-proposal:${entryID}`, false);
          if (value.ticketIds[0]) nav.selectTicket(value.ticketIds[0], false, false);
          await planning.boardQuery.reload();
        })
      ).ok;
    },
    async createFollowUp() {
      const [current, revision, pid] = [
        detail(),
        presentation.latestRevision(),
        selectedProjectID(),
      ];
      if (!current || !revision) return;
      const same = () => selectedProjectID() === pid && selectedTicketID() === current.ticket.id;
      await mutate(async () => {
        const res = await rpc.createTicketFollowUp(
          cmd(current.ticket.id, {
            requirementRevisionId: revision.id,
            expectedDocumentId: current.documentRevisions[0]?.id ?? null,
          }),
        );
        if (same()) nav.selectTicket(res.ticketId);
      });
    },
    async ticketTrashCommand(ticketID: string, action: "trash" | "restore") {
      const tk =
        detail()?.ticket.id === ticketID
          ? detail()?.ticket
          : board.ticketIndex().byID.get(ticketID);
      if (action === "restore" && !tk) return;
      await mutate(async () => {
        if (action === "restore" && tk)
          await rpc.restoreTicket({ id: ticketID, input: tk.version });
        else await rpc.trashTicket(ticketID);
        await reads.refreshServerState();
      });
    },
    async implementTicket(revisionID: string) {
      const [projectID, tk] = [selectedProjectID(), detail()?.ticket];
      if (!tk || !projectID) return;
      await mutate(async () => {
        const techID = detail()?.technicalDesigns?.[0]?.id;
        await rpc.implementTicket(
          cmd(tk.id, {
            revisionId: revisionID,
            ...(techID ? { technicalDesignRevisionId: techID } : {}),
          }),
        );
        await Promise.all([
          reads.refreshLifecycleState(),
          reads.refreshTicketDetail(tk.id).catch(() => undefined),
        ]);
        if (selectedProjectID() === projectID && selectedTicketID() === tk.id)
          await space.openTicketThread(tk.id);
      });
    },
    approveDelivery: (id: string) => void runDelivery(id, () => rpc.approveDelivery(id), true),
    retryReview: async (id: string) => {
      const reviewId = deliveryFor(id)?.reviewId;
      if (reviewId) await runDelivery(id, () => rpc.retryCandidateReview(cmd(id, { reviewId })));
    },
    resumeChecks: async (id: string) => {
      const t0 = deliveryFor(id);
      const [verificationId, runtimeAttemptId] = [t0?.verificationId, t0?.checksRetryAttemptId];
      if (verificationId && runtimeAttemptId)
        await runDelivery(id, () =>
          rpc.resumeVerification(cmd(id, { verificationId, runtimeAttemptId })),
        );
    },
  };

  return { runtime, space, project, ticket, coding, conversation };
}
