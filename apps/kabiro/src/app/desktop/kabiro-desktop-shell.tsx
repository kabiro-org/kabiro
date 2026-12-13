import { useShortcut } from "@ui-sdk/solid/shortcuts";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { localAgentPrompt } from "#domain/workspace";
import {
  closeLocalConnect,
  localConnectState,
  openLocalConnect,
} from "../../coding/workspace/client";
import { LocalIDEDialog } from "../../coding/workspace/local-ide-dialog";
import { AttachmentProvider } from "../../planning/attachments/ui";
import { MentionSupport } from "../../planning/inbox/mentions";
import { t } from "../i18n/client";
import { unavailableLink } from "../navigation/desktop";
import { SmartTooltipHost } from "../ui/tooltip";
import { CommandPalette } from "./command-palette";
import {
  DesktopMenuBackdrop,
  DesktopNotices,
  KeyboardShortcutsDialog,
  ProjectSetupDialog,
  resolveLocalConnectContext,
  SkipToBoard,
} from "./desktop-modals";
import { DesktopStage } from "./desktop-stage";
import { useDesktopWorkspace } from "./kabiro-view-models";
import { TopDock } from "./top-dock";
import { registerDesktopWebMCP } from "./webmcp";

export function KabiroDesktopShell() {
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
      workspaces,
      conversationSelection,
      projectSetup,
      setupVisible,
      error,
      setError,
    },
    presentation,
    controllers: { urlSync, knowledge, reads, workspaceActions },
    commands: { spaceActions, openWikiSpace },
    derived,
  } = desktop;

  const attachmentScopeKey = () =>
    `${signals.selectedProjectID() ?? "none"}:${signals.selectedTicketID() ?? "none"}:${conversationSelection.key()}:${knowledge.selectedPageID() ?? ""}:${windowState.activeWorkspaceTab()?.id ?? ""}`;

  const syncQueries = () => {
    const knowledgeOpen = workspaces.tabs().some((tab) => tab.view === "knowledge");
    return [
      planning.projects,
      planning.memberships,
      ...(signals.selectedProjectID()
        ? [
            planning.tickets,
            planning.history,
            planning.epics,
            planning.dependencies,
            planning.prerequisiteTickets,
          ]
        : []),
      ...(knowledgeOpen ? [knowledge.pages] : []),
      ...(workspaces.tabs().some((tab) => tab.view === "trash") ? [trashTickets] : []),
      ...(knowledge.selectedPageID() && knowledgeOpen ? [knowledge.page] : []),
    ];
  };

  const navigationFailure = () =>
    urlSync.desktopNavigation.failure() ||
    navigation?.failure() ||
    (urlSync.missingWikiLink() ? unavailableLink : undefined);

  const [commandPaletteOpen, setCommandPaletteOpen] = createSignal(false);
  const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
  const [gChordActive, setGChordActive] = createSignal(false);

  function resolveCurrentLocalContext() {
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
  }

  function handleOpenLocalConnect() {
    void resolveCurrentLocalContext().then((ctx) => {
      openLocalConnect({
        projectID: ctx.projectID,
        ticketID: ctx.ticketID,
        ticketTitle: ctx.ticketTitle,
        changeID: ctx.changeID,
        workspaceID: ctx.workspaceID,
        label: ctx.ticketTitle ?? board.selectedProject()?.name,
      });
    });
  }

  function handleCopyAgentPrompt() {
    void resolveCurrentLocalContext().then(async (ctx) => {
      const prompt = localAgentPrompt({
        projectID: ctx.projectID,
        ticketID: ctx.ticketID,
        ticketTitle: ctx.ticketTitle,
        changeID: ctx.changeID,
        workspaceID: ctx.workspaceID,
      });
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        await navigator.clipboard.writeText(prompt).catch(() => {});
      }
    });
  }

  let chordTimer: ReturnType<typeof setTimeout> | undefined;
  const clearChord = () => {
    setGChordActive(false);
    if (chordTimer) {
      clearTimeout(chordTimer);
      chordTimer = undefined;
    }
  };
  onCleanup(clearChord);

  createEffect(
    () => undefined,
    () => {
      const canOperateStudio = () =>
        permissions.canDevelopProject() || permissions.canManageProject();
      const projectRoutes: Record<
        "wiki" | "preview" | "ide" | "agents" | "system",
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
        getContext: resolveCurrentLocalContext,
        navigate(view) {
          if (view === "settings") {
            workspaceActions.openSettings();
            return { navigated: "settings" };
          }
          if (view === "home") {
            spaceActions.openHome();
            return { navigated: "home" };
          }
          if (!board.selectedProject()) return { error: "Select a Project first" };
          return projectRoutes[view]();
        },
        openLocalConnect() {
          if (!permissions.canDevelopProject()) return { error: "Developer access is required" };
          handleOpenLocalConnect();
          return { navigated: "connect" };
        },
      });
      onCleanup(unregister);
    },
  );

  const navigationShortcutsEnabled = () =>
    !commandPaletteOpen() &&
    !shortcutsOpen() &&
    windowState.activeMenu() === "none" &&
    !document.querySelector('dialog[open], [role="dialog"]');

  useShortcut(
    "mod+k ctrl+k",
    () => {
      clearChord();
      setShortcutsOpen(false);
      setCommandPaletteOpen((open) => !open);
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
    { allowInInput: false, when: navigationShortcutsEnabled },
  );
  useShortcut(
    "g",
    () => {
      clearChord();
      setGChordActive(true);
      chordTimer = setTimeout(clearChord, 750);
    },
    { allowInInput: false, when: () => navigationShortcutsEnabled() && !gChordActive() },
  );
  const gChordRoutes: ReadonlyArray<readonly [string, () => void]> = [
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
  for (const [key, run] of gChordRoutes) {
    useShortcut(
      key,
      () => {
        clearChord();
        run();
      },
      { allowInInput: false, when: () => navigationShortcutsEnabled() && gChordActive() },
    );
  }

  return (
    <AttachmentProvider projectId={signals.selectedProjectID()} scopeKey={attachmentScopeKey()}>
      <main
        ref={(element) => {
          windowState.refs.desktopElement = element;
        }}
        class="kabiro-desktop"
        data-background={windowState.desktopBackgroundKey()}
        data-space={windowState.desktopSpace()}
      >
        <h1 class="sr-only">{t("desktop.kabiroWorkspaceHeading")}</h1>
        <Show when={!windowState.workspaceVisible()}>
          <SkipToBoard />
        </Show>
        <MentionSupport
          projectID={signals.selectedProjectID()}
          sharedTicket={Boolean(signals.assistantTicketID())}
        />

        <DesktopMenuBackdrop
          open={() => windowState.activeMenu() !== "none"}
          onClose={windowState.closeMenus}
        />

        <DesktopNotices
          selectedProjectID={signals.selectedProjectID}
          pendingNavigation={() => urlSync.desktopNavigation.pending()}
          navigationFailure={navigationFailure}
          onRetryNavigation={() => urlSync.desktopNavigation.retry()}
          error={error}
          onDismissError={() => setError("")}
          syncQueries={syncQueries}
          syncError={signals.syncError}
          onRetrySync={reads.refreshServerState}
          needsYouItems={derived.allNeedsYouItems}
          chatOpen={windowState.agentOpen}
          chatTargetKind={() => signals.chatTarget().kind}
          assistantTicketID={signals.assistantTicketID}
          onOpenInboxItem={(item) => derived.openCrossProjectInboxItem(item)}
        />

        <TopDock onOpenShortcuts={() => setShortcutsOpen(true)} />

        <DesktopStage />

        <CommandPalette
          open={commandPaletteOpen}
          onClose={() => setCommandPaletteOpen(false)}
          onOpenLocalConnect={handleOpenLocalConnect}
          onCopyAgentPrompt={handleCopyAgentPrompt}
          onOpenShortcuts={() => setShortcutsOpen(true)}
        />

        <ProjectSetupDialog
          setup={projectSetup}
          open={setupVisible}
          onClose={() => projectSetup?.show(false)}
          onSettings={workspaceActions.openSettings}
          onProject={(projectID) => workspaceActions.selectProject(projectID)}
        />

        <KeyboardShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        <LocalIDEDialog
          open={localConnectState().open}
          target={localConnectState().target}
          onClose={closeLocalConnect}
        />
        <SmartTooltipHost />
      </main>
    </AttachmentProvider>
  );
}
