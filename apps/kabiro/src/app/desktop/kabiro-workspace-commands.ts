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
  selectedSessionId,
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

const tryStorage = (fn: () => void) => {
  try {
    fn();
  } catch {}
};

export function createKabiroWorkspaceCommands(deps: KabiroWorkspaceCommandsDependencies) {
  const { core: c, agentState, presentation, nav, reads, personalDraftKey } = deps;
  const runtime = createRuntimeNavigation(deps);

  const personalIDETarget = () => {
    const pid = c.selectedProjectID();
    return pid && c.permissions.canDevelopProject()
      ? (agentState.ideTargets().find((t0) => t0.kind === "personal") ??
          defaultPersonalTarget(pid, true))
      : undefined;
  };
  const mainPreviewTarget = () => {
    const pid = c.selectedProjectID();
    return pid
      ? (agentState.previewTargets().find((t0) => t0.kind === "staging") ??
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
      c.requestComposer({ focus: true });
  };
  const dockCodingIfWide = (beside: boolean) => {
    if (beside || c.windowState.narrowViewport()) return;
    c.setStore((s) => {
      s.chatTarget = { kind: "coding" };
      s.islandMode = "idle";
    });
    c.windowState.dockChat({ openOnlyIfClosed: true });
  };
  async function refreshAndFocus(pid: string, exactTicket?: string | null) {
    if (c.selectedProjectID() !== pid) return;
    const expected = exactTicket === null ? c.assistantTicketID() : exactTicket;
    if (exactTicket !== null && c.assistantTicketID() !== expected) return;
    const cur = c.conversationState.current();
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
    if (!beside || c.windowState.desktopSpace() === kind) {
      c.windowState.clearStageSplit();
      return openTarget(kind, target, true);
    }
    await openTarget(kind, bgTarget, false);
    c.windowState.openBeside(defaultStageSlot(c.windowState.desktopSpace()), kind);
  }
  async function openTicketPane(
    kind: "ide" | "preview",
    target: TypedRuntimeTarget,
    beside: boolean,
  ) {
    if (beside && c.windowState.desktopSpace() === "ticket")
      c.windowState.openBeside("document", kind);
    else
      c.windowState.openSolo(kind, {
        narrowPane: c.windowState.narrowViewport() ? "primary" : undefined,
      });
    await openTarget(kind, target, false);
  }
  async function selectChatTarget(
    next: ChatTarget,
    options?: { openDock?: boolean; projectID?: string; sessionID?: string | undefined },
  ) {
    const projectID = options?.projectID ?? c.selectedProjectID();
    c.setStore((s) => {
      s.chatTarget = next;
      if (next.kind === "orchestrator" && options && "sessionID" in options)
        s.session = options.sessionID
          ? { kind: "session", id: options.sessionID }
          : { kind: "latest" };
      else if (s.session.kind === "draft") s.session = { kind: "latest" };
    });
    if (options?.openDock) c.windowState.dockChat({ openOnlyIfClosed: true });
    c.windowState.persistDesktopState(next);
    if (!projectID || next.kind === "coding") return;
    await refreshAndFocus(projectID, next.kind === "ticket" ? next.ticketID : undefined).catch(
      () => undefined,
    );
  }

  const space = {
    mainPreviewTarget,
    selectChatTarget,
    async selectSession(sessionID: string, options?: { dock?: boolean }) {
      const projectID = c.selectedProjectID();
      c.setStore((s) => {
        s.chatTarget = { kind: "orchestrator" };
        s.session = { kind: "session", id: sessionID };
        if (options?.dock) s.islandMode = "idle";
        else if (!c.windowState.agentOpen()) s.islandMode = "peek";
      });
      if (options?.dock) c.windowState.dockChat({ openOnlyIfClosed: true });
      if (projectID) await refreshAndFocus(projectID, undefined).catch(() => undefined);
    },
    startNewSession(options?: { dock?: boolean }) {
      const draftId = crypto.randomUUID();
      c.setStore((s) => {
        s.chatTarget = { kind: "orchestrator" };
        s.session = { kind: "draft", id: draftId };
        if (options?.dock) s.islandMode = "idle";
        else if (!c.windowState.agentOpen()) s.islandMode = "peek";
      });
      c.conversationState.replace(undefined);
      if (options?.dock) c.windowState.dockChat({ openOnlyIfClosed: true });
      focusComposer();
    },
    async settleSession(sessionID: string, settled: boolean) {
      const projectID = c.selectedProjectID();
      if (!projectID) return;
      await rpc.settleConversation({
        id: projectID,
        input: { conversationId: sessionID, settled },
      });
      if (settled && selectedSessionId(c.store.session) === sessionID) {
        c.setStore((s) => {
          s.session = { kind: "latest" };
          if (s.islandMode === "peek") s.islandMode = "idle";
        });
        c.conversationState.replace(undefined);
      }
      c.reloadSessions();
    },
    async openPersonalIDE(beside = false) {
      const target = personalIDETarget();
      if (!target) return;
      const changeID = presentation.selectedChange()?.id;
      const bg =
        c.windowState.desktopSpace() === "ticket" && changeID
          ? (agentState.ideTargets().find((t0) => t0.changeId === changeID) ?? target)
          : target;
      await openRuntimeSpace("ide", target, bg, beside);
      dockCodingIfWide(beside);
    },
    async openLiveApp(beside = false, options?: { solo?: boolean }) {
      const target = mainPreviewTarget();
      if (!target) return;
      const sp = c.windowState.desktopSpace();
      const bg =
        sp === "ticket"
          ? (runtime.ticketPreviewTarget(presentation.selectedChange()?.id) ?? target)
          : target;
      if (c.windowState.hasPane("ide") && !beside && !options?.solo) {
        c.windowState.openBeside("ide", "preview");
        return openTarget("preview", bg, !(sp === "ticket" || sp === "ide"));
      }
      await openRuntimeSpace("preview", target, bg, beside);
    },
    async openTicketPreview(beside = false, options?: { solo?: boolean }) {
      const change = presentation.selectedChange();
      let target = runtime.ticketPreviewTarget(change?.id);
      if (!target && change?.state === "active" && c.permissions.canDevelopProject()) {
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
      if (c.windowState.hasPane("ide") && !beside && !options?.solo) {
        c.windowState.openBeside("ide", "preview", {
          narrowPane: c.windowState.narrowViewport() ? "secondary" : undefined,
        });
        return openTarget("preview", target, false);
      }
      await openTicketPane("preview", target, beside);
    },
    async openTicketIDE(beside = false, explicitChangeID?: string) {
      const target = agentState
        .ideTargets()
        .find((t0) => t0.changeId === (explicitChangeID ?? presentation.selectedChange()?.id));
      if (!target) return;
      await openTicketPane("ide", target, beside);
      dockCodingIfWide(beside);
    },
    async openOrchestrator(beside = true, options?: { toggle?: boolean; full?: boolean }) {
      const projectID = c.selectedProjectID();
      if (!projectID) return;
      if (options?.full) {
        c.windowState.openSolo("chat");
        return refreshAndFocus(projectID, null);
      }
      if (options?.toggle && c.windowState.agentOpen()) return c.windowState.closeChat();
      const wasPeeking =
        c.store.islandMode === "peek" && c.store.chatTarget.kind === "orchestrator";
      c.setStore((s) => {
        s.islandMode = "idle";
      });
      if (c.windowState.chatExpanded()) {
        c.windowState.dockChat();
        return focusComposer();
      }
      if (!beside) return;
      const follow = wasPeeking
        ? undefined
        : resolveSmartFollowTarget({
            splitChatOpen: true,
            space: c.windowState.desktopSpace(),
            selectedTicketID: c.selectedTicketID(),
            currentTarget: c.store.chatTarget,
            hasUnsentDraft: false,
            hasActiveReply: false,
            hasActiveStream: false,
          });
      c.windowState.dockChat();
      if (follow) return selectChatTarget(follow, { openDock: false });
      await refreshAndFocus(projectID, null);
    },
  };

  const runPlan = async (pid: string, key: string, work: () => Promise<unknown>) =>
    (await c.mutate(work, () => c.selectedProjectID() === pid, `planning:${key}`)).ok;
  const runDelivery = (id: string, exec: () => Promise<DeliveryView>, refreshLife = false) =>
    c.mutate(async () => {
      const value = await exec();
      if (presentation.selectedChange()?.id === id) c.setDelivery(value);
      if (refreshLife) await reads.refreshLifecycleState();
    });
  const deliveryFor = (id: string) =>
    presentation.selectedChange()?.id === id ? c.delivery() : undefined;

  const project = {
    async saveEpic(input: EpicEdit, current?: Epic) {
      const projectId = c.selectedProjectID();
      if (!projectId) return false;
      const id = current?.id ?? crypto.randomUUID();
      const ok = await runPlan(projectId, `epic:${id}`, async () => {
        if (current) await rpc.updatePlanningEpic({ projectId, epicId: id, ...input });
        else await rpc.createPlanningEpic({ projectId, id, ...input });
        await c.planning.boardQuery.reload();
        if (c.selectedProjectID() === projectId) c.planning.setSelectedEpicID(id);
      });
      if (!ok) throw new Error(c.error() || t("desktop.errEpicSaveFailed"));
      return true;
    },
    async assignTicketEpic(epicId: string | null) {
      const cur = c.detail()?.ticket;
      if (!cur) return;
      await runPlan(cur.projectId, `assign-epic:${cur.id}`, async () => {
        await rpc.assignPlanningTicketEpic({
          projectId: cur.projectId,
          ticketId: cur.id,
          epicId,
        });
        await Promise.all([c.planning.boardQuery.reload(), reads.refreshTicketDetail(cur.id)]);
      });
    },
    editDependency: (kind: "add" | "remove", prerequisiteId: string) => {
      const cur = c.detail()?.ticket;
      if (!cur) return Promise.resolve(false);
      const data = {
        projectId: cur.projectId,
        ticketId: cur.id,
        prerequisiteId,
      };
      return runPlan(cur.projectId, `dependency:${cur.id}:${prerequisiteId}`, async () => {
        await (kind === "add"
          ? rpc.addPlanningTicketDependency(data)
          : rpc.removePlanningTicketDependency(data));
        await Promise.all([c.planning.boardQuery.reload(), reads.refreshTicketDetail(cur.id)]);
      });
    },
    openTicketDraft(proposed?: PersonalTicketDraft, stage?: "inbox" | "ready") {
      const projectID = c.selectedProjectID();
      if (!projectID) return;
      const primaryTabID = `ticket-draft:${projectID}`;
      const retained =
        c.personalDrafts.get(primaryTabID) ?? readPersonalTicketDraft(personalDraftKey());
      const resolved = resolvePersonalDraftOpen({
        projectID,
        userID: c.userID,
        primaryStorageKey: personalDraftKey(),
        retained,
        proposed,
        stage,
      });
      if (resolved.keepPrimaryIntact) c.personalDrafts.set(primaryTabID, retained);
      c.personalDrafts.set(resolved.tabID, resolved.draft);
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
      if (!projectID || c.personalDrafts.get(draftTabID)?.id !== draft.id) return false;
      return (
        await c.mutate(async () => {
          await rpc.createPlanningTicket({
            id: draft.id,
            projectId: projectID,
            title: draft.title,
            description: draft.description,
            state,
            ...(draft.conversationId ? { conversationId: draft.conversationId } : {}),
          });
          if (draft.conversationId) {
            if (selectedSessionId(c.store.session) === draft.conversationId)
              c.setStore((s) => {
                s.session = { kind: "latest" };
              });
            c.reloadSessions();
          }
          await c.planning.boardQuery.reload();
          const active = c.panes.active();
          const activate =
            c.selectedProjectID() === projectID &&
            c.windowState.workspaceVisible() &&
            active?.view === "ticket-draft" &&
            active.id === draftTabID;
          c.personalDrafts.delete(draftTabID);
          tryStorage(() =>
            localStorage.removeItem(
              draftTabID.replace(/^ticket-draft:/, `ticket-draft:${c.userID}:`),
            ),
          );
          c.panes.closeDraft(draftTabID, projectID);
          if (activate) nav.selectTicket(draft.id);
        })
      ).ok;
    },
    moveTicket: (tk: Ticket, state: "inbox" | "ready") =>
      runPlan(tk.projectId, `move:${tk.id}`, async () => {
        await optimisticMoveTicket(c.planning.boardQuery, {
          projectId: tk.projectId,
          ticketId: tk.id,
          state,
        });
        await reads.refreshTicketDetail(tk.id);
      }),
  };

  const onOpenView = (hint: OrchestratorOpenViewHint) => {
    const split = Boolean(hint.split);
    if (hint.target === "board") nav.openBoard();
    else if (hint.target === "ticket" && hint.id) {
      nav.selectTicket(hint.id);
      if (split) c.windowState.dockChat();
    } else if (hint.target === "epic" && hint.id) {
      nav.openBoard();
      c.planning.setSelectedEpicID(hint.id);
    } else if (hint.target === "wiki") nav.openWikiSpace(split);
    else if (hint.target === "ide" && c.permissions.canDevelopProject())
      void space.openPersonalIDE(split);
    else if (hint.target === "preview") void space.openLiveApp(split);
    else if (hint.target === "settings") nav.openSettings();
  };

  const { conversation, coding } = createChatCommands({
    core: c,
    agentState,
    presentation,
    reads,
    moveTicket: project.moveTicket,
    onOpenView,
  });

  const ticket = {
    async saveTicketDocument(input: TicketDraft, ticketID: string) {
      const expectedVersion =
        input.expectedVersion ??
        (c.detail()?.ticket.id === ticketID ? c.detail()?.ticket.version : undefined);
      if (expectedVersion === undefined) return undefined;
      const res = await c.mutate(
        async () => {
          const saved = await rpc.saveTicketDocument({
            id: ticketID,
            input: {
              expectedVersion,
              title: input.title,
              description: input.description,
              requirement: input.requirement,
            },
          });
          if (c.selectedTicketID() === ticketID)
            void reads.refreshTicketDetail(ticketID).catch(() => undefined);
          return saved;
        },
        () => c.selectedTicketID() === ticketID,
        `autosave:${ticketID}`,
      );
      return res.ok ? res.value : undefined;
    },
    async saveTechnicalDesign(content: TechnicalDesignContent) {
      const current = c.detail();
      if (!current || !c.permissions.canDevelopProject()) return false;
      const res = await c.mutate(async () => {
        await rpc.saveTicketTechnicalDesign({ id: current.ticket.id, input: { content } });
        await reads.refreshTicketDetail(current.ticket.id);
      });
      if (!res.ok && c.error()) throw new Error(c.error());
      return res.ok;
    },
    async confirmEpicWork(entryID: string, proposal: EpicProposal) {
      const projectID = c.selectedProjectID();
      if (!projectID) return false;
      return (
        await c.mutate(async () => {
          const value = await rpc.confirmEpicProposal({
            projectId: projectID,
            id: entryID,
            input: { proposal },
          });
          if (c.selectedProjectID() !== projectID) return;
          c.planning.setSelectedEpicID(value.epicId);
          c.windowState.setAgentOpen(false);
          nav.closeEphemeral(`epic-proposal:${entryID}`, false);
          if (value.ticketIds[0]) nav.selectTicket(value.ticketIds[0], false, false);
          await c.planning.boardQuery.reload();
        })
      ).ok;
    },
    async createFollowUp() {
      const [current, pid] = [c.detail(), c.selectedProjectID()];
      if (!current) return;
      await c.mutate(async () => {
        const res = await rpc.createTicketFollowUp(current.ticket.id);
        if (c.selectedProjectID() === pid && c.selectedTicketID() === current.ticket.id)
          nav.selectTicket(res.ticketId);
      });
    },
    async ticketTrashCommand(ticketID: string, action: "trash" | "restore") {
      await c.mutate(async () => {
        await (action === "restore" ? rpc.restoreTicket(ticketID) : rpc.trashTicket(ticketID));
        await reads.refreshServerState();
      });
    },
    async implementTicket() {
      const [projectID, tk] = [c.selectedProjectID(), c.detail()?.ticket];
      if (!tk || !projectID) return;
      await c.mutate(async () => {
        await rpc.implementTicket({ id: tk.id });
        await Promise.all([
          reads.refreshLifecycleState(),
          reads.refreshTicketDetail(tk.id).catch(() => undefined),
        ]);
        if (c.selectedProjectID() === projectID && c.selectedTicketID() === tk.id)
          await selectChatTarget({ kind: "ticket", ticketID: tk.id }, { openDock: true });
      });
    },
    approveDelivery: (id: string) => void runDelivery(id, () => rpc.approveDelivery(id), true),
    retryReview: async (id: string) => {
      const reviewId = deliveryFor(id)?.reviewId;
      if (reviewId)
        await runDelivery(id, () => rpc.retryCandidateReview({ id, input: { reviewId } }));
    },
    resumeChecks: async (id: string) => {
      const { verificationId, checksRetryAttemptId } = deliveryFor(id) ?? {};
      if (verificationId && checksRetryAttemptId)
        await runDelivery(id, () =>
          rpc.resumeVerification({
            id,
            input: { verificationId, runtimeAttemptId: checksRetryAttemptId },
          }),
        );
    },
  };

  return { runtime, space, project, ticket, coding, conversation };
}
