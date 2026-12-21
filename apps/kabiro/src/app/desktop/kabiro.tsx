import { useRouter } from "@tanstack/solid-router";
import { createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import { epicProposalInput, type StudioFocus } from "#domain/conversation";
import { createWorkspaceState } from "../../coding/workspace/state";
import type { InboxItem } from "../../planning/inbox/contracts";
import { repositoryBrowserURL } from "../../planning/knowledge/source-link";
import { createProjectPlanning } from "../../planning/projects/planning";
import { isActiveTurnState } from "../../planning/tickets/client";
import type { PersonalTicketDraft, TicketDraft } from "../../planning/tickets/contracts";
import type { Session } from "../../platform/access/contracts";
import type { UserProfileSnapshot } from "../../platform/access/profile-settings";
import type { ProjectSetupFields, ProjectSetupView } from "#domain/project";
import { startPersonalWorkspace } from "../../platform/server-functions/coding";
import { getPlanningTrash } from "../../platform/server-functions/planning";
import { createSetupProject, getModelAvailability } from "../../platform/server-functions/platform";
import { plainErrorFor } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import type { Bootstrap, BootstrapAttachmentLimits } from "../bootstrap/contracts";
import { t } from "../i18n/client";
import { optimisticSetProjectBackground } from "../realtime/planning-queries";
import { KabiroReadProvider } from "../realtime/read-provider";
import { createAsyncRead } from "../realtime/reads";
import { notify } from "../ui/toast";
import { createAssistantPresentation } from "./assistant-presentation";
import { createBoardProjection } from "./board-projection";
import { conversationScopeKey, createConversationState } from "./conversation-state";
import {
  type ComposerRequest,
  createDesktopWorkspaceStore,
  DesktopShellContext,
  isRunningProjectChange,
  selectOpenTicketPills,
} from "./desktop-space-state";
import { createKabiroAgentState } from "./kabiro-agent-state";
import { KabiroDesktopShell } from "./kabiro-desktop-shell";
import {
  createDesktopCommandState,
  createKabiroWindowState,
  readStoredDesktopState,
  writeStoredDesktopState,
} from "./kabiro-window-state";
import { createKabiroWorkspaceCommands } from "./kabiro-workspace-commands";
import {
  createKabiroProjectPermissions,
  createKabiroWorkspaceControllers,
  type KabiroDesktopProps,
  useDesktopRouter,
} from "./kabiro-workspace-state";
import { createConversationRead, createPrimaryDesktopQueries } from "./reads";
import type { OpenTicketPill } from "./top-dock";

function createDesktopCore(props: KabiroDesktopProps, router: ReturnType<typeof useDesktopRouter>) {
  const initialSession = untrack(() => props.session);
  const userID = initialSession.user.id;
  const [store, setStore] = createDesktopWorkspaceStore(
    untrack(() => ({ projectID: router?.projectID(), ticketID: router?.ticketID() })),
  );
  const selectedProjectID = () => store.selectedProjectID;
  const assistantTicketID = () =>
    store.chatTarget.kind === "ticket" ? store.chatTarget.ticketID : undefined;
  const setSyncError = (msg: string) =>
    setStore((s) => {
      s.syncError = msg;
    });
  const planning = createProjectPlanning(
    selectedProjectID,
    untrack(() => ({ projects: props.initialProjects, board: props.initialBoard })),
  );
  const workspaces = createWorkspaceState(selectedProjectID);
  const primaryQueries = createPrimaryDesktopQueries({
    selectedProjectID,
    selectedTicketID: () => store.selectedTicketID,
    workspaces,
    setSyncError,
  });
  const contextKey = () =>
    `${store.selectedProjectID ?? "none"}:${store.selectedTicketID ?? "none"}`;
  const { error, setError, pendingContexts, mutate } = createDesktopCommandState(
    contextKey,
    (cleaned, onDismiss) =>
      !cleaned
        ? notify.dismiss("kabiro:desktop-error")
        : notify.error(cleaned, {
            id: "kabiro:desktop-error",
            duration: 7_500,
            dismissible: true,
            onDismiss,
            meta: { role: "alert", className: "error-toast" },
          }),
  );
  const permissions = createKabiroProjectPermissions(
    () => props.session.systemManager,
    planning.memberships,
    selectedProjectID,
  );

  let [disposed, hydratedPID, hydrating] = [false, undefined as string | undefined, false];
  onCleanup(() => {
    disposed = true;
  });

  const windowState = createKabiroWindowState({
    currentWorkspaceState: workspaces.current,
    selectedProjectID,
    selectedProject: () => planning.projects()?.find((p) => p.id === store.selectedProjectID),
    chatTarget: () => store.chatTarget,
    canManageProject: permissions.canManageProject,
    saveDesktopBackground: (projectId, desktopBackgroundKey) =>
      optimisticSetProjectBackground(planning.projectsQuery, { projectId, desktopBackgroundKey }),
    setError,
    onPersistDesktopState(pid, chatOpen, activeThreadTicketId) {
      if (!disposed && !hydrating && hydratedPID === pid)
        writeStoredDesktopState(userID, pid, { chatOpen, activeThreadTicketId });
    },
  });

  const hydrateProjectState = (pid: string | undefined) => {
    if (disposed) return;
    if (!pid) {
      hydratedPID = undefined;
      return void setStore((s) => {
        s.chatTarget = { kind: "orchestrator" };
      });
    }
    if (hydratedPID === pid) return;
    hydrating = true;
    try {
      const saved = readStoredDesktopState(userID, pid);
      setStore((s) => {
        s.chatTarget = saved.activeThreadTicketId
          ? { kind: "ticket", ticketID: saved.activeThreadTicketId }
          : { kind: "orchestrator" };
      });
      if (saved.chatOpen && !untrack(windowState.narrowViewport)) windowState.dockChat();
      else if (!saved.chatOpen) windowState.closeChat();
      windowState.syncBackground(untrack(() => planning.projects()?.find((p) => p.id === pid)));
      hydratedPID = pid;
    } finally {
      hydrating = false;
    }
  };
  const setSelectedProjectID = (pid: string | undefined) => {
    const prev = untrack(() => store.selectedProjectID);
    setStore((s) => {
      s.selectedProjectID = pid;
    });
    if (!Object.is(prev, pid)) hydrateProjectState(pid);
  };

  const trashQuery = createAsyncRead({
    scope: () => {
      const projectId = store.selectedProjectID;
      return projectId && windowState.workspaceView() === "trash" && windowState.hasPane("document")
        ? { projectId, limit: planning.trashLimit() + 1 }
        : undefined;
    },
    readSource: (tr) => ({ projectId: tr.projectId, scope: "planning", resourceId: tr.projectId }),
    fetch: (tr, signal) => getPlanningTrash({ ...(signal ? { signal } : {}), data: tr }),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });

  const detail = () => primaryQueries.ticketDetailQuery.data();
  const changes = () => primaryQueries.lifecycleQuery.data()?.changes ?? [];
  const attempts = () => primaryQueries.lifecycleQuery.data()?.attempts ?? [];
  const appPreviews = () => primaryQueries.lifecycleQuery.data()?.previews ?? [];

  const board = createBoardProjection({
    changes,
    attempts,
    selectedProjectID,
    planning,
    trashTickets: () => trashQuery.data()?.tickets,
    detail,
    boardHistoryOpen: () => store.boardHistoryOpen,
  });

  const [activeStudioFocus, setActiveStudioFocus] = createSignal<StudioFocus | undefined>(() => {
    selectedProjectID();
    return undefined;
  });
  let [wakeRetries, wakeTimer] = [0, undefined as ReturnType<typeof setTimeout> | undefined];
  const clearWakeTimer = () => {
    clearTimeout(wakeTimer);
    wakeTimer = undefined;
  };
  onCleanup(clearWakeTimer);
  const studioWsQuery = createAsyncRead<string | undefined, string>({
    scope: () => {
      const pid = selectedProjectID();
      if (!pid || !permissions.canDevelopProject()) return undefined;
      const view = windowState.workspaceVisible() ? windowState.workspaceView() : undefined;
      return view === "ide" || (windowState.agentOpen() && store.chatTarget.kind === "coding")
        ? pid
        : undefined;
    },
    fallbackError: "",
    fetch: async (pid, signal) => {
      clearWakeTimer();
      return (
        (await startPersonalWorkspace({ data: pid, ...(signal ? { signal } : {}) })).workspaceId ??
        undefined
      );
    },
    onSuccess: () => {
      wakeRetries = 0;
      clearWakeTimer();
    },
    onError: () => {
      if (wakeRetries >= 2) return;
      wakeRetries += 1;
      clearWakeTimer();
      wakeTimer = setTimeout(() => {
        wakeTimer = undefined;
        void studioWsQuery.reload();
      }, 2_600);
    },
  });

  const scopeKey = () => conversationScopeKey(selectedProjectID(), assistantTicketID());
  const conversationQuery = createConversationRead({
    selectedProjectID,
    assistantTicketID,
    agentOpen: windowState.agentOpen,
    setSyncError,
    onSuccess: (v) => conversationState.onPublished(v),
  });
  const conversationState = createConversationState({
    scopeKey,
    current: conversationQuery.data,
    setCurrent: conversationQuery.mutate,
    onEntry(entry) {
      const parsed = epicProposalInput.safeParse(entry.payload["epicProposal"]);
      if (parsed.success && !store.epicProposals[entry.id])
        setStore((s) => {
          s.epicProposals = { ...s.epicProposals, [entry.id]: parsed.data };
        });
    },
  });

  const [composerRequest, setComposerRequest] = createSignal<ComposerRequest | undefined>();
  const requestComposer = (input: { text?: string; replace?: boolean; focus?: boolean }) =>
    setComposerRequest((prev) => ({
      ...input,
      focus: input.focus ?? true,
      seq: (prev?.seq ?? 0) + 1,
    }));
  const consumeComposerRequest = (seq: number) =>
    setComposerRequest((cur) => (cur?.seq === seq ? undefined : cur));

  const projectSetup = initialSession.systemManager
    ? (() => {
        const [visible, setVisible] = createSignal(false);
        const [created, setCreated] = createSignal<ProjectSetupView | undefined>(undefined);
        const mutation = createSettingsAction({
          fallbackError: t("settingsCore.setupUnavailable"),
        });
        return {
          created,
          visible,
          pending: mutation.busy,
          error: mutation.error,
          setError: mutation.setError,
          show: setVisible,
          open: () => {
            setVisible(true);
            if (!mutation.busy()) mutation.clearError();
          },
          clear: () => {
            setCreated(undefined);
            mutation.clearError();
          },
          async create(fields: ProjectSetupFields, token: string | undefined, commandID: string) {
            const result = await mutation.run(async () => {
              const next = await createSetupProject({
                data: {
                  commandID,
                  name: fields.name,
                  slug: fields.slug,
                  kind: fields.kind,
                  ...(fields.kind === "import" ? { sourceURL: fields.sourceURL } : {}),
                  ...(fields.kind === "import" && token ? { importToken: token } : {}),
                },
              });
              if (!mutation.disposed()) setCreated(next);
            });
            return result.ok;
          },
        };
      })()
    : undefined;

  return {
    userID,
    systemManager: initialSession.systemManager,
    planning,
    workspaces,
    store,
    setStore,
    setSelectedProjectID,
    hydrateProjectState,
    assistantTicketID,
    detail,
    setDetail: (next: ReturnType<typeof detail>) => primaryQueries.ticketDetailQuery.mutate(next),
    changes,
    attempts,
    appPreviews,
    lifecycleProjectID: () =>
      primaryQueries.lifecycleQuery.data() ? store.selectedProjectID : undefined,
    delivery: () => primaryQueries.deliveryQuery.data(),
    setDelivery: (next: ReturnType<typeof primaryQueries.deliveryQuery.data>) =>
      primaryQueries.deliveryQuery.mutate(next),
    clarificationOrigins: new Map<string, string | undefined>(),
    ticketDrafts: new Map<string, TicketDraft>(),
    personalDrafts: new Map<string, PersonalTicketDraft>(),
    ...primaryQueries,
    trashQuery,
    permissions,
    board,
    windowState,
    studio: {
      activeStudioFocus,
      setActiveStudioFocus,
      studioWorkspaceID: studioWsQuery.data,
      wakePersonalWorkspace: () => void studioWsQuery.reload(),
    },
    conversationScopeKey: scopeKey,
    conversationQuery,
    conversationState,
    composerRequest,
    requestComposer,
    consumeComposerRequest,
    projectSetup,
    setupVisible: () => projectSetup?.visible() === true,
    isDisposed: () => disposed,
    error,
    setError,
    pending: () => (pendingContexts()[contextKey()] ?? 0) > 0,
    mutate,
    assistantContextLoading: () =>
      Boolean(store.selectedProjectID && windowState.agentOpen() && conversationQuery.loading()),
    assistantPending: () =>
      (pendingContexts()[scopeKey()] ?? 0) > 0 ||
      isActiveTurnState(conversationState.current()?.turn?.state),
    routeProjectID: () => router?.projectID(),
    routeView: () => router?.view(),
  };
}

export type DesktopCore = ReturnType<typeof createDesktopCore>;

function buildDesktopContext(
  props: KabiroDesktopProps & { attachmentLimits?: BootstrapAttachmentLimits | undefined },
) {
  const router = useDesktopRouter();
  const [modelRelayConfigured, setModelRelayConfigured] = createSignal(
    () => props.modelRelayConfigured,
  );
  const [userProfile, setUserProfile] = createSignal<UserProfileSnapshot>(() => ({
    id: props.session.user.id,
    name: props.session.user.name,
    email: props.session.user.email,
    image: props.session.user.image ?? null,
  }));
  let modelGen = 0;

  const core = createDesktopCore(props, router);
  const agentState = createKabiroAgentState({ core, sessionUserID: () => props.session.user.id });
  const presentation = createAssistantPresentation({ core, agentState });
  const controllers = createKabiroWorkspaceControllers(core, agentState, presentation, router);
  const commands = createKabiroWorkspaceCommands({
    core,
    agentState,
    presentation,
    controllers,
    personalDraftKey: () => `ticket-draft:${props.session.user.id}:${core.store.selectedProjectID}`,
  });
  onSettled(() => core.hydrateProjectState(untrack(() => core.store.selectedProjectID)));

  const { store, setStore, workspaces, windowState, changes, permissions, studio, board } = core;
  const { workspaceActions, inboxState, navigateTo } = controllers;
  const allNeedsYouItems = createMemo<InboxItem[]>(() =>
    (inboxState.inbox.view()?.items ?? []).filter((i) => i.needsAction && i.target !== "inputs"),
  );
  const openTicketBeside = (ticketID: string) =>
    windowState.openDocumentPane(() => workspaceActions.selectTicket(ticketID), { beside: true });
  async function openInboxEntry(item: InboxItem, beside: boolean) {
    await inboxState.startInboxItem(item);
    if (beside && item.ticketId) windowState.openBeside("chat", "document");
  }

  return {
    ...core,
    ...controllers,
    agentState,
    presentation,
    bootstrap: props,
    userProfile,
    onProfileSaved: setUserProfile,
    modelRelayConfigured,
    refreshModelAvailability: async () => {
      const gen = ++modelGen;
      const value = await getModelAvailability();
      if (!core.isDisposed() && gen === modelGen)
        setModelRelayConfigured(value.modelRelayConfigured);
    },
    browserRepository: () =>
      repositoryBrowserURL(board.selectedProject()?.repositoryUrl ?? "", props.forgeOrigins),
    commands,
    allNeedsYouItems,
    needsYouItems: createMemo<InboxItem[]>(() => {
      const pid = store.selectedProjectID;
      return allNeedsYouItems().filter((i) => !pid || i.projectId === pid);
    }),
    otherProjectsNeedsYouItems: createMemo<InboxItem[]>(() =>
      store.selectedProjectID
        ? allNeedsYouItems().filter((i) => i.projectId !== store.selectedProjectID)
        : [],
    ),
    runningBuildCount: createMemo(() =>
      store.selectedProjectID
        ? changes().filter((c) => isRunningProjectChange(c, store.selectedProjectID)).length
        : 0,
    ),
    settingsAlertCount: createMemo(
      () =>
        (inboxState.inbox.view()?.items ?? []).filter(
          (i) => i.target === "inputs" && (i.needsAction || (i.unread && !i.archived)),
        ).length,
    ),
    openTicketPills: createMemo<OpenTicketPill[]>(() =>
      selectOpenTicketPills({
        tabs: workspaces.tabs(),
        desktopSpace: windowState.desktopSpace(),
        activeTab: windowState.activeWorkspaceTab(),
        selectedTicketID: store.selectedTicketID,
      }),
    ),
    personalWorkspaceID: createMemo(() =>
      !store.selectedProjectID || !permissions.canDevelopProject()
        ? undefined
        : (workspaces.tabs().find((c) => c.view === "ide" && !c.changeID && c.workspaceID)
            ?.workspaceID ?? studio.studioWorkspaceID()),
    ),
    openSystemSpace(beside = false, initialTab?: "topology" | "releases" | "signals") {
      const pid = store.selectedProjectID;
      if (!pid) return;
      windowState.openDocumentPane(
        () => {
          workspaceActions.openWorkspaceTab(
            { id: `system:${pid}`, view: "system", label: t("common.system") },
            false,
          );
          navigateTo({
            view: "system",
            projectID: pid,
            ...(initialTab ? { tab: initialTab } : {}),
          });
        },
        { beside, space: "system" },
      );
    },
    openTicketBeside,
    openTicketPill(ticketID: string, beside = false) {
      const draft = workspaces.tabs().find((c) => c.view === "ticket-draft" && c.id === ticketID);
      if (draft)
        windowState.openDocumentPane(() => workspaceActions.activateWorkspaceTab(draft), {
          beside,
        });
      else if (beside) openTicketBeside(ticketID);
      else workspaceActions.selectTicket(ticketID);
    },
    closeTicketPill(ticketID: string) {
      const tab = workspaces
        .tabs()
        .find(
          (c) =>
            (c.view === "ticket" && c.ticketID === ticketID) ||
            (c.view === "ticket-draft" && c.id === ticketID),
        );
      if (tab) workspaceActions.closeWorkspaceTab(tab.id);
    },
    async openStudioOrchestrator(req: {
      focus: StudioFocus;
      message?: string | undefined;
      autoSend?: boolean | undefined;
    }) {
      if (!store.selectedProjectID) return;
      const trimmed = req.message?.trim();
      await commands.spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
      studio.setActiveStudioFocus(req.focus);
      if (req.autoSend && trimmed && modelRelayConfigured()) {
        await commands.conversationCommands.sendProjectMessage(trimmed, undefined, req.focus);
        return void studio.setActiveStudioFocus(undefined);
      }
      core.requestComposer({ ...(trimmed ? { text: trimmed } : {}), focus: true });
    },
    async openStudioCoding(prompt: string) {
      if (!store.selectedProjectID || !permissions.canDevelopProject()) return;
      const trimmed = prompt.trim();
      await commands.spaceActions.selectChatTarget({ kind: "coding" }, { openDock: true });
      core.requestComposer({ ...(trimmed ? { text: trimmed, replace: true } : {}), focus: true });
    },
    async askFromHome(message: string) {
      if (!store.selectedProjectID || !message.trim()) return;
      await commands.spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
      await commands.conversationCommands.sendProjectMessage(message.trim());
    },
    openInboxFromHome: (item: InboxItem, beside = false) => openInboxEntry(item, beside),
    async openCrossProjectInboxItem(item: InboxItem, beside = false) {
      const pid = store.selectedProjectID;
      if (pid && item.projectId !== pid)
        setStore((s) => {
          s.crossProjectReturn = {
            projectID: pid,
            projectName: board.selectedProject()?.name ?? t("common.project"),
            target: store.chatTarget,
          };
        });
      await openInboxEntry(item, beside);
    },
  };
}

export type DesktopContext = ReturnType<typeof buildDesktopContext>;

function KabiroWorkspace(
  props: KabiroDesktopProps & { attachmentLimits?: BootstrapAttachmentLimits | undefined },
) {
  return (
    <DesktopShellContext value={buildDesktopContext(props)}>
      <KabiroDesktopShell attachmentLimits={props.attachmentLimits} />
    </DesktopShellContext>
  );
}

export function AuthenticatedKabiro(props: Bootstrap & { session: Session }) {
  const userId = untrack(() => props.session.user.id);
  try {
    const ctx = useRouter({ warn: false })?.options.context;
    if (ctx && "sessionUserId" in ctx) ctx.sessionUserId = userId;
  } catch {}
  return (
    <KabiroReadProvider userId={props.session.user.id}>
      <KabiroWorkspace
        session={props.session}
        modelRelayConfigured={props.modelRelayConfigured}
        forgeOrigins={props.forgeOrigins}
        attachmentLimits={props.attachmentLimits}
        initialProjects={props.initialProjects}
        initialBoard={props.initialBoard}
      />
    </KabiroReadProvider>
  );
}
