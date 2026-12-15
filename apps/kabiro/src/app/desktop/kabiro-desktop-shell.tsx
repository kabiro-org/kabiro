import { formatShortcut, useShortcut } from "@ui-sdk/solid/shortcuts";
import { createEffect, createSignal, For, Loading, lazy, onSettled, Show, untrack } from "solid-js";
import { localAgentPrompt } from "#domain/workspace";
import {
  closeLocalConnect,
  localConnectState,
  openLocalConnect,
} from "../../coding/workspace/client";
import { AttachmentProvider } from "../../planning/attachments/ui";
import type { InboxItem } from "../../planning/inbox/contracts";
import { MentionSupport } from "../../planning/inbox/mentions";
import { ticketReference } from "../../planning/projects/contracts";
import type { BootstrapAttachmentLimits } from "../bootstrap/contracts";
import { t } from "../i18n/client";
import { unavailableLink } from "../navigation/desktop";
import { PlanningSyncStatus } from "../realtime/sync-status";
import { selectNewInboxNotifications } from "../ui/client";
import { KabiroToastHost, notify } from "../ui/toast";
import { SmartTooltipHost } from "../ui/tooltip";
import { resolveLocalConnectContext, useDesktopWorkspace } from "./desktop-space-state";
import { DesktopStage } from "./desktop-stage";
import { TopDock } from "./top-dock";

const LocalIDEDialog = lazy(async () => ({
  default: (await import("../../coding/workspace/local-ide-dialog")).LocalIDEDialog,
}));
const ProjectSetupPanel = lazy(async () => ({
  default: (await import("../../platform/setup/panel")).ProjectSetupPanel,
}));
const SettingsDialog = lazy(async () => ({
  default: (await import("../ui/settings-dialog")).SettingsDialog,
}));
const CommandPalette = lazy(async () => ({
  default: (await import("./command-palette")).CommandPalette,
}));

function focusBoard(root: ParentNode = document) {
  const board = root.querySelector<HTMLElement>(".kanban-desktop");
  (
    board?.querySelector<HTMLElement>(".ticket-card-body, .epic-stack-open") ??
    board?.querySelector<HTMLElement>("button:not(:disabled), [href]") ??
    board
  )?.focus();
}

const INBOX_TEXT_KEYS: Record<string, Parameters<typeof t>[0]> = {
  "Confirm proposed requirements": "common.inboxConfirmRequirements",
  "Answer the Agent’s question": "common.inboxAnswerQuestion",
  "Review the technical design": "common.inboxReviewDesign",
  "Technical planning is complete. Review the design before approving implementation.":
    "common.inboxReviewDesignPreview",
};
const localizeInbox = (v: string) => {
  const trimmed = v.trim();
  const key = INBOX_TEXT_KEYS[trimmed];
  return key ? t(key) : trimmed;
};

function showInboxToast(
  item: InboxItem,
  selectedProjectID: string | undefined,
  onOpen: (item: InboxItem) => void | Promise<void>,
) {
  const isReview = item.target === "review";
  const ref = item.ticketId ? ticketReference(item.ticketId) : undefined;
  const badge =
    selectedProjectID && item.projectId !== selectedProjectID
      ? ref
        ? `${item.projectName} · ${ref}`
        : item.projectName
      : ref;
  const title = localizeInbox(item.title) || item.ticketTitle.trim();
  const options = {
    id: `kabiro:inbox:${item.id}`,
    description:
      localizeInbox(item.preview) ||
      t(isReview ? "desktop.notificationReadyForReview" : "desktop.notificationNeedsInput"),
    duration: 8_000,
    dismissible: true,
    action: { label: t("desktop.openNotificationAction"), onAction: () => onOpen(item) },
    meta: {
      icon: (isReview ? "check" : "agent") as "check" | "agent",
      badge,
      role: "status" as const,
    },
  };
  if (isReview) notify.success(title, options);
  else notify.info(title, options);
}

const WEBMCP_VIEWS = ["home", "wiki", "ide", "preview", "agents", "system", "settings"] as const;
type WebMCPView = (typeof WEBMCP_VIEWS)[number];

function registerDesktopWebMCP(handlers: {
  getContext: () => Promise<Record<string, unknown>>;
  navigate: (view: WebMCPView) => { navigated?: string; error?: string };
  openLocalConnect: () => { navigated?: string; error?: string };
}): () => void {
  const ctx =
    typeof navigator !== "undefined"
      ? (
          navigator as Navigator & {
            modelContext?: {
              registerTool?: (tool: Record<string, unknown>) => void;
              unregisterTool?: (name: string) => void;
            };
          }
        ).modelContext
      : undefined;
  if (typeof window === "undefined" || !ctx?.registerTool) return () => {};
  const tools = [
    {
      name: "kabiro_get_context",
      description:
        "Return the currently active Kabiro Project, Ticket, Change, Workspace, and MCP endpoint URL in this browser tab.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => ({
        ...(await handlers.getContext()),
        mcpUrl: `${window.location.origin}/api/mcp`,
      }),
    },
    {
      name: "kabiro_navigate",
      description:
        "Navigate the active Kabiro browser tab to a workspace surface (home, wiki, ide, preview, agents, system, settings, or connect).",
      inputSchema: {
        type: "object",
        properties: { view: { type: "string", enum: [...WEBMCP_VIEWS, "connect"] } },
        required: ["view"],
        additionalProperties: false,
      },
      execute: (args?: Record<string, unknown>) => {
        const view = typeof args?.["view"] === "string" ? args["view"] : "";
        if (view === "connect") return handlers.openLocalConnect();
        return (WEBMCP_VIEWS as readonly string[]).includes(view)
          ? handlers.navigate(view as WebMCPView)
          : { error: "Unsupported view" };
      },
    },
  ];
  const registered: string[] = [];
  for (const tool of tools) {
    try {
      ctx.registerTool(tool);
      registered.push(tool.name);
    } catch {
      /* Host browser declined registration. */
    }
  }
  return () => {
    for (const name of registered) {
      try {
        ctx.unregisterTool?.(name);
      } catch {
        /* Host browser detached modelContext. */
      }
    }
  };
}

function KeyboardShortcutsDialog(props: { open: () => boolean; onClose: () => void }) {
  const groups = () => [
    {
      title: t("desktop.shortcutsGroupNavigation"),
      items: [
        [t("desktop.shortcutQuickJump"), [formatShortcut("mod+k")]],
        [t("desktop.shortcutToggleOrchestrator"), [formatShortcut("mod+j")]],
        [t("desktop.shortcutGoHome"), ["G", "H"]],
        [t("desktop.shortcutGoAgents"), ["G", "A"]],
        [t("desktop.shortcutGoSystem"), ["G", "S"]],
        [t("desktop.shortcutGoWiki"), ["G", "W"]],
        [t("desktop.shortcutGoIde"), ["G", "I"]],
        [t("desktop.shortcutGoPreview"), ["G", "P"]],
        [t("desktop.shortcutOpenSettings"), [formatShortcut("mod+,")]],
      ] as const,
    },
    {
      title: t("desktop.shortcutsGroupTicketsWriting"),
      items: [
        [t("desktop.shortcutNewManualTicket"), ["N"]],
        [t("desktop.shortcutMoveBoardCards"), ["J", "K"]],
        [t("desktop.shortcutOpenFocusedCard"), ["Enter"]],
        [t("desktop.shortcutOpenBeside"), ["⌥", t("desktop.keyClick")]],
        [t("desktop.shortcutInsertOrVoice"), ["/"]],
        [t("desktop.shortcutSendOrQueue"), ["Enter"]],
        [t("desktop.shortcutNewLine"), ["Shift", "Enter"]],
      ] as const,
    },
    {
      title: t("desktop.shortcutsGroupPanelsControls"),
      items: [
        [t("desktop.shortcutResetSplit"), [t("desktop.keyDoubleClickDivider")]],
        [t("desktop.shortcutNavigateMenus"), ["↑", "↓", "Enter"]],
        [t("desktop.shortcutDismissPopover"), ["Esc"]],
        [t("desktop.shortcutShowShortcuts"), ["?"]],
      ] as const,
    },
  ];
  return (
    <SettingsDialog
      open={props.open()}
      title={t("desktop.keyboardShortcuts")}
      subtitle={t("desktop.shortcutsSubtitle")}
      onClose={props.onClose}
    >
      <div class="shortcuts-grid grid gap-4">
        <For each={groups()}>
          {(group) => (
            <section class="shortcuts-group grid gap-2" aria-label={group.title}>
              <h3 class="m-0 font-mono text-xs font-semibold leading-[1.3] tracking-[var(--tracking-wide)] text-ink-muted uppercase">
                {group.title}
              </h3>
              <ul class="shortcuts-list m-0 grid list-none divide-y divide-line-subtle overflow-hidden rounded-md border border-line-subtle bg-card p-0">
                <For each={group.items}>
                  {([label, keys]) => (
                    <li class="shortcuts-row flex items-center justify-between gap-3 px-3 py-2 text-sm text-ink">
                      <span>{label}</span>
                      <span class="shortcuts-keys inline-flex flex-none items-center gap-1">
                        <For each={keys}>
                          {(key) => (
                            <kbd class="inline-flex h-[22px] min-w-[22px] items-center justify-center rounded-xs border border-line-default bg-chrome px-1.5 font-mono text-[11px] font-semibold leading-none text-ink-soft">
                              {key}
                            </kbd>
                          )}
                        </For>
                      </span>
                    </li>
                  )}
                </For>
              </ul>
            </section>
          )}
        </For>
      </div>
    </SettingsDialog>
  );
}

export function KabiroDesktopShell(props: {
  attachmentLimits?: BootstrapAttachmentLimits | undefined;
}) {
  const desktop = useDesktopWorkspace();
  const {
    bootstrap,
    trashTickets,
    core: {
      signals,
      permissions,
      board,
      windowState,
      navigation,
      planning,
      conversationSelection,
      projectSetup,
      setupVisible,
    },
    presentation,
    controllers: { knowledge, workspaceActions, urlSync, reads },
    commands: { spaceActions, openWikiSpace },
    derived,
  } = desktop;

  const [commandPaletteOpen, setCommandPaletteOpen] = createSignal(false);
  const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
  const [gChordActive, setGChordActive] = createSignal(false);

  const syncQueries = () => {
    const activeView = windowState.hasPane("document") ? windowState.workspaceView() : undefined;
    const knowledgeActive = activeView === "knowledge";
    return [
      planning.projects,
      ...(signals.selectedProjectID() ? [planning.tickets] : []),
      ...(knowledgeActive ? [knowledge.pages] : []),
      ...(activeView === "trash" ? [trashTickets] : []),
      ...(knowledge.selectedPageID() && knowledgeActive ? [knowledge.page] : []),
    ];
  };

  const secondaryNavFailure = () =>
    navigation?.failure() || (urlSync.missingWikiLink() ? unavailableLink : "");
  createEffect(secondaryNavFailure, (failure) => {
    if (failure) urlSync.showNavFailureToast(failure);
    else if (!untrack(urlSync.desktopNavigation.failure)) urlSync.showNavFailureToast("");
  });

  let baselinePrimed = false;
  const seenInboxKeys = new Set<string>();
  createEffect(derived.allNeedsYouItems, (items) => {
    if (!baselinePrimed) {
      for (const item of items) seenInboxKeys.add(`${item.id}:${item.eventId}`);
      baselinePrimed = true;
      return;
    }
    const projectID = untrack(signals.selectedProjectID);
    const fresh = selectNewInboxNotifications(items, seenInboxKeys, {
      chatOpen: untrack(windowState.agentOpen),
      assistantTicketID: untrack(signals.assistantTicketID),
      selectedProjectID: projectID,
      chatTargetKind: untrack(() => signals.chatTarget().kind),
    });
    for (const item of items) seenInboxKeys.add(`${item.id}:${item.eventId}`);
    for (const item of fresh.slice(0, 3))
      showInboxToast(item, projectID, (next) => derived.openCrossProjectInboxItem(next));
  });

  const resolveLocalContext = () => {
    const detail = signals.detail();
    const activeTicket =
      windowState.workspaceView() === "ticket" && detail ? detail.ticket : undefined;
    return resolveLocalConnectContext({
      projectID: signals.selectedProjectID(),
      userID: bootstrap.session.user.id,
      canDevelop: permissions.canDevelopProject(),
      ticket: activeTicket,
      change: activeTicket ? presentation.selectedChange() : undefined,
      attempts: signals.attempts(),
    });
  };
  const handleOpenLocalConnect = () =>
    void resolveLocalContext().then((ctx) =>
      openLocalConnect({ ...ctx, label: ctx.ticketTitle ?? board.selectedProject()?.name }),
    );
  const handleCopyAgentPrompt = () =>
    void resolveLocalContext().then(async (ctx) => {
      if (typeof navigator !== "undefined" && navigator.clipboard)
        await navigator.clipboard.writeText(localAgentPrompt(ctx)).catch(() => {});
    });

  let chordTimer: ReturnType<typeof setTimeout> | undefined;
  const clearChord = () => {
    setGChordActive(false);
    if (chordTimer) clearTimeout(chordTimer);
    chordTimer = undefined;
  };
  onSettled(() => {
    const canOperateStudio = () =>
      permissions.canDevelopProject() || permissions.canManageProject();
    const routes: Record<
      Exclude<WebMCPView, "home" | "settings">,
      () => { navigated?: string; error?: string }
    > = {
      wiki: () => {
        void openWikiSpace(false);
        return { navigated: "wiki" };
      },
      preview: () => {
        if (!spaceActions.mainPreviewTarget()) return { error: "No live preview is available" };
        void spaceActions.openLiveApp(false);
        return { navigated: "preview" };
      },
      ide: () => {
        if (!permissions.canDevelopProject()) return { error: "Developer access is required" };
        void spaceActions.openPersonalIDE(false);
        return { navigated: "ide" };
      },
      agents: () => {
        if (!canOperateStudio())
          return { error: "Developer or Project Manager access is required" };
        derived.openAgentsSpace(false);
        return { navigated: "agents" };
      },
      system: () => {
        if (!canOperateStudio())
          return { error: "Developer or Project Manager access is required" };
        derived.openSystemSpace(false);
        return { navigated: "system" };
      },
    };
    const unregister = registerDesktopWebMCP({
      getContext: resolveLocalContext,
      navigate(view) {
        if (view === "settings") {
          workspaceActions.openSettings();
          return { navigated: "settings" };
        }
        if (view === "home") {
          spaceActions.openHome();
          return { navigated: "home" };
        }
        return board.selectedProject() ? routes[view]() : { error: "Select a Project first" };
      },
      openLocalConnect() {
        if (!permissions.canDevelopProject()) return { error: "Developer access is required" };
        handleOpenLocalConnect();
        return { navigated: "connect" };
      },
    });
    return () => {
      clearChord();
      unregister();
    };
  });

  const navShortcutsEnabled = () =>
    !commandPaletteOpen() &&
    !shortcutsOpen() &&
    windowState.activeMenu() === "none" &&
    !document.querySelector('dialog[open], [role="dialog"]');

  useShortcut(
    "mod+k ctrl+k",
    () => {
      clearChord();
      setShortcutsOpen(false);
      setCommandPaletteOpen((o) => !o);
    },
    { allowInInput: true },
  );
  useShortcut(
    "mod+j ctrl+j",
    () => {
      clearChord();
      void spaceActions.openOrchestrator(true, { toggle: true });
    },
    { allowInInput: true },
  );
  useShortcut(
    "mod+, ctrl+,",
    () => {
      clearChord();
      workspaceActions.openSettings();
    },
    { allowInInput: true },
  );
  useShortcut(
    "?",
    () => {
      clearChord();
      setShortcutsOpen(true);
    },
    { allowInInput: false, when: navShortcutsEnabled },
  );
  useShortcut(
    "g",
    () => {
      clearChord();
      setGChordActive(true);
      chordTimer = setTimeout(clearChord, 750);
    },
    { allowInInput: false, when: () => navShortcutsEnabled() && !gChordActive() },
  );
  const gChords: ReadonlyArray<readonly [string, () => void]> = [
    ["h", () => spaceActions.openHome()],
    ["a", () => board.selectedProject() && derived.openAgentsSpace(false)],
    [
      "s",
      () =>
        board.selectedProject() &&
        (permissions.canDevelopProject() || permissions.canManageProject()) &&
        derived.openSystemSpace(false),
    ],
    ["w", () => board.selectedProject() && void openWikiSpace(false)],
    [
      "i",
      () =>
        board.selectedProject() &&
        permissions.canDevelopProject() &&
        void spaceActions.openPersonalIDE(false),
    ],
    [
      "p",
      () =>
        board.selectedProject() &&
        spaceActions.mainPreviewTarget() &&
        void spaceActions.openLiveApp(false),
    ],
  ];
  for (const [key, run] of gChords) {
    useShortcut(
      key,
      () => {
        clearChord();
        run();
      },
      { allowInInput: false, when: () => navShortcutsEnabled() && gChordActive() },
    );
  }

  const closeSetup = () => projectSetup?.show(false);
  return (
    <AttachmentProvider
      projectId={signals.selectedProjectID()}
      scopeKey={`${signals.selectedProjectID() ?? "none"}:${signals.selectedTicketID() ?? "none"}:${conversationSelection.key()}:${knowledge.selectedPageID() ?? ""}:${windowState.activeWorkspaceTab()?.id ?? ""}`}
      limits={props.attachmentLimits}
    >
      <main
        ref={(el) => {
          windowState.refs.desktopElement = el;
        }}
        class="kabiro-desktop"
        data-background={windowState.desktopBackgroundKey()}
        data-space={windowState.desktopSpace()}
      >
        <h1 class="sr-only">{t("desktop.kabiroWorkspaceHeading")}</h1>
        <Show when={!windowState.workspaceVisible()}>
          <button type="button" class="skip-to-board quiet-button" onClick={() => focusBoard()}>
            {t("desktop.skipToBoard")}
          </button>
        </Show>
        <MentionSupport
          projectID={signals.selectedProjectID()}
          sharedTicket={Boolean(signals.assistantTicketID())}
        />
        <Show when={windowState.activeMenu() !== "none"}>
          <button
            type="button"
            class="popover-backdrop"
            aria-label={t("desktop.closeMenu")}
            tabindex={-1}
            onClick={windowState.closeMenus}
          />
        </Show>
        <PlanningSyncStatus
          queries={syncQueries()}
          readError={signals.syncError()}
          onRetry={reads.refreshServerState}
        />
        <KabiroToastHost />
        <TopDock onOpenShortcuts={() => setShortcutsOpen(true)} />
        <DesktopStage />
        <Show when={commandPaletteOpen()}>
          <Loading fallback={null}>
            <CommandPalette
              open={commandPaletteOpen}
              onClose={() => setCommandPaletteOpen(false)}
              onOpenLocalConnect={handleOpenLocalConnect}
              onCopyAgentPrompt={handleCopyAgentPrompt}
              onOpenShortcuts={() => setShortcutsOpen(true)}
            />
          </Loading>
        </Show>
        <Show when={setupVisible() && projectSetup ? projectSetup : undefined}>
          {(setup) => (
            <Loading fallback={null}>
              <SettingsDialog
                open={setupVisible()}
                title={
                  setup().draft()?.state === "created"
                    ? (setup().draft()?.name ?? t("common.projectSetup"))
                    : t("desktop.newProjectTitle")
                }
                subtitle={t(
                  setup().draft()?.state === "created"
                    ? "desktop.projectSetupCreatingSubtitle"
                    : "desktop.projectSetupNewSubtitle",
                )}
                wide
                onClose={closeSetup}
              >
                <ProjectSetupPanel
                  setup={setup()}
                  onSettings={() => {
                    closeSetup();
                    workspaceActions.openSettings();
                  }}
                  onProject={(projectID) => {
                    closeSetup();
                    workspaceActions.selectProject(projectID);
                  }}
                />
              </SettingsDialog>
            </Loading>
          )}
        </Show>
        <Show when={shortcutsOpen()}>
          <Loading fallback={null}>
            <KeyboardShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
          </Loading>
        </Show>
        <Show when={localConnectState().open}>
          <Loading fallback={null}>
            <LocalIDEDialog
              open={localConnectState().open}
              target={localConnectState().target}
              onClose={closeLocalConnect}
            />
          </Loading>
        </Show>
        <SmartTooltipHost />
      </main>
    </AttachmentProvider>
  );
}
