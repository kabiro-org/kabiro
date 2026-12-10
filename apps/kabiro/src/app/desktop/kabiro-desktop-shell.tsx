import { useShortcut } from "@ui-sdk/solid/shortcuts";
import type { Accessor, SourceAccessor } from "solid-js";
import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import { localAgentPrompt } from "#domain/workspace";
import {
  closeLocalConnect,
  localConnectState,
  openLocalConnect,
} from "../../coding/workspace/client";
import { LocalIDEDialog } from "../../coding/workspace/local-ide-dialog";
import type { createWorkspaceState } from "../../coding/workspace/state";
import { AttachmentProvider } from "../../planning/attachments/ui";
import { MentionSupport } from "../../planning/inbox/mentions";
import type { createKnowledgeState } from "../../planning/knowledge/state";
import type { createProjectPlanning } from "../../planning/projects/planning";
import type { createProjectSetupInteraction } from "../../platform/setup/panel";
import { t } from "../i18n/client";
import { unavailableLink } from "../navigation/desktop";
import type { KabiroNavigation } from "../navigation/router";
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
import type { createKabiroUrlSync } from "./kabiro-url-sync";
import { type DocumentWindowModel, useDesktopWorkspace } from "./kabiro-view-models";
import type { createKabiroWindowState } from "./kabiro-window-state";
import { TopDock } from "./top-dock";
import { registerDesktopWebMCP } from "./webmcp";

export interface KabiroDesktopShellProps {
  selectedProjectID: SourceAccessor<string | undefined>;
  assistantTicketID: Accessor<string | undefined>;
  attachmentScopeKey: Accessor<string>;
  windowState: ReturnType<typeof createKabiroWindowState>;
  navigation: KabiroNavigation | undefined;
  urlSync: ReturnType<typeof createKabiroUrlSync>;
  planning: ReturnType<typeof createProjectPlanning>;
  workspaces: ReturnType<typeof createWorkspaceState>;
  knowledge: ReturnType<typeof createKnowledgeState>;
  trashTickets: DocumentWindowModel["trashTickets"];
  error: SourceAccessor<string>;
  syncError: SourceAccessor<string>;
  refreshServerState: () => Promise<void>;
  projectSetup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  setupVisible: () => boolean;
  openSettings: () => void;
  selectProject: (projectID: string, fromInbox?: boolean, publish?: boolean) => void;
}

export function KabiroDesktopShell(props: KabiroDesktopShellProps) {
  const shell = untrack(() => props);
  const { windowState, urlSync, planning, workspaces, knowledge } = shell;
  const { documentWindowModel, projectBoardModel, topDockModel } = useDesktopWorkspace();

  const syncQueries = () => {
    const knowledgeOpen = workspaces.tabs().some((tab) => tab.view === "knowledge");
    return [
      planning.projects,
      planning.memberships,
      ...(shell.selectedProjectID()
        ? [
            planning.tickets,
            planning.history,
            planning.epics,
            planning.dependencies,
            planning.prerequisiteTickets,
          ]
        : []),
      ...(knowledgeOpen ? [knowledge.pages] : []),
      ...(workspaces.tabs().some((tab) => tab.view === "trash") ? [shell.trashTickets] : []),
      ...(knowledge.selectedPageID() && knowledgeOpen ? [knowledge.page] : []),
    ];
  };

  const navigationFailure = () =>
    urlSync.desktopNavigation.failure() ||
    shell.navigation?.failure() ||
    (urlSync.missingWikiLink() ? unavailableLink : undefined);

  const [commandPaletteOpen, setCommandPaletteOpen] = createSignal(false);
  const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
  const [gChordActive, setGChordActive] = createSignal(false);

  function resolveCurrentLocalContext() {
    const doc = documentWindowModel;
    const detail = doc.detail();
    const activeTicket = doc.workspaceView() === "ticket" && detail ? detail.ticket : undefined;
    return resolveLocalConnectContext({
      projectID: shell.selectedProjectID(),
      userID: doc.bootstrap.session.user.id,
      canDevelop: topDockModel.canDevelopProject(),
      ticket: activeTicket,
      change: activeTicket ? doc.selectedChange() : undefined,
      attempts: doc.attempts(),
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
        label: ctx.ticketTitle ?? topDockModel.selectedProject()?.name,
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
        topDockModel.canDevelopProject() || topDockModel.canManageProject();
      const projectRoutes: Record<
        "wiki" | "preview" | "ide" | "agents" | "system",
        () => { navigated?: string; error?: string }
      > = {
        wiki: () => {
          topDockModel.openWiki(false);
          return { navigated: "wiki" };
        },
        preview: () => {
          if (!topDockModel.hasLiveApp()) return { error: "No live preview is available" };
          topDockModel.openPreview(false);
          return { navigated: "preview" };
        },
        ide: () => {
          if (!topDockModel.canDevelopProject()) return { error: "Developer access is required" };
          topDockModel.openIDE(false);
          return { navigated: "ide" };
        },
        agents: () => {
          if (!canOperateStudio())
            return { error: "Developer or Project Manager access is required" };
          topDockModel.openAgents(false);
          return { navigated: "agents" };
        },
        system: () => {
          if (!canOperateStudio())
            return { error: "Developer or Project Manager access is required" };
          topDockModel.openSystem(false);
          return { navigated: "system" };
        },
      };
      const unregister = registerDesktopWebMCP({
        getContext: resolveCurrentLocalContext,
        navigate(view) {
          if (view === "settings") {
            topDockModel.openSettings();
            return { navigated: "settings" };
          }
          if (view === "home") {
            topDockModel.openHome();
            return { navigated: "home" };
          }
          if (!topDockModel.selectedProject()) return { error: "Select a Project first" };
          return projectRoutes[view]();
        },
        openLocalConnect() {
          if (!topDockModel.canDevelopProject()) return { error: "Developer access is required" };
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
      topDockModel.openOrchestrator(true);
    },
    { allowInInput: true },
  );
  useShortcut(
    "mod+, ctrl+,",
    () => {
      clearChord();
      topDockModel.openSettings();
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
    ["h", () => topDockModel.openHome()],
    ["a", () => topDockModel.selectedProject() && topDockModel.openAgents(false)],
    [
      "s",
      () =>
        topDockModel.selectedProject() &&
        (topDockModel.canDevelopProject() || topDockModel.canManageProject()) &&
        topDockModel.openSystem(false),
    ],
    ["w", () => topDockModel.selectedProject() && topDockModel.openWiki(false)],
    [
      "i",
      () =>
        topDockModel.selectedProject() &&
        topDockModel.canDevelopProject() &&
        topDockModel.openIDE(false),
    ],
    [
      "p",
      () =>
        topDockModel.selectedProject() &&
        topDockModel.hasLiveApp() &&
        topDockModel.openPreview(false),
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
    <AttachmentProvider projectId={shell.selectedProjectID()} scopeKey={shell.attachmentScopeKey()}>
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
          projectID={shell.selectedProjectID()}
          sharedTicket={Boolean(shell.assistantTicketID())}
        />

        <DesktopMenuBackdrop
          open={() => windowState.activeMenu() !== "none"}
          onClose={windowState.closeMenus}
        />

        <DesktopNotices
          selectedProjectID={shell.selectedProjectID}
          pendingNavigation={() => urlSync.desktopNavigation.pending()}
          navigationFailure={navigationFailure}
          onRetryNavigation={() => urlSync.desktopNavigation.retry()}
          error={shell.error}
          onDismissError={() => topDockModel.setError("")}
          syncQueries={syncQueries}
          syncError={shell.syncError}
          onRetrySync={shell.refreshServerState}
          needsYouItems={projectBoardModel.needsYouItems}
          chatOpen={projectBoardModel.chatOpen}
          assistantTicketID={shell.assistantTicketID}
          onOpenInboxItem={(item) => projectBoardModel.openInboxItem(item)}
        />

        <TopDock onOpenShortcuts={() => setShortcutsOpen(true)} />

        <DesktopStage />

        <CommandPalette
          open={commandPaletteOpen}
          onClose={() => setCommandPaletteOpen(false)}
          selectedProject={topDockModel.selectedProject}
          projects={() => planning.projects.data() ?? []}
          tickets={() => projectBoardModel.scopedTickets()}
          boardStatus={projectBoardModel.boardStatus}
          canDevelop={topDockModel.canDevelopProject}
          canManage={topDockModel.canManageProject}
          hasLiveApp={topDockModel.hasLiveApp}
          boardHistoryOpen={projectBoardModel.boardHistoryOpen}
          onSelectTicket={(ticketID) => projectBoardModel.selectTicket(ticketID, false, true, true)}
          onSelectProject={(projectID) => shell.selectProject(projectID)}
          onOpenBoard={topDockModel.openHome}
          onOpenAgents={() => topDockModel.openAgents(false)}
          onOpenSystem={() => topDockModel.openSystem(false)}
          onOpenWiki={() => topDockModel.openWiki(false)}
          onOpenLiveApp={() => topDockModel.openPreview(false)}
          onOpenIDE={() => topDockModel.openIDE(false)}
          onOpenLocalConnect={handleOpenLocalConnect}
          onCopyAgentPrompt={handleCopyAgentPrompt}
          onOpenSettings={() => topDockModel.openSettings()}
          onNewChat={() => topDockModel.openOrchestrator(true)}
          onNewTicket={() => projectBoardModel.openTicketDraft()}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onToggleHistory={() => {
            topDockModel.openHome();
            projectBoardModel.setBoardHistoryOpen((open) => !open);
          }}
          onOpenWallpaper={() => {
            topDockModel.openHome();
            projectBoardModel.setActiveMenu("wallpaper-menu");
          }}
          onOpenTrash={() =>
            projectBoardModel.openWorkspaceTab({
              id: "trash",
              view: "trash",
              label: t("common.trash"),
            })
          }
        />

        <ProjectSetupDialog
          setup={shell.projectSetup}
          open={shell.setupVisible}
          onClose={() => shell.projectSetup?.show(false)}
          onSettings={shell.openSettings}
          onProject={(projectID) => shell.selectProject(projectID)}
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
