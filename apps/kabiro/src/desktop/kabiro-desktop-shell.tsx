import { useShortcut } from "@ui-sdk/solid/shortcuts";
import type { Accessor, SourceAccessor } from "solid-js";
import { createSignal, Show, untrack } from "solid-js";
import { localAgentPrompt } from "#domain/workspace/ssh";
import { AttachmentProvider } from "../attachments/ui";
import { t } from "../i18n/client";
import { MentionSupport } from "../inbox/mentions";
import type { createKnowledgeState } from "../knowledge/state";
import { unavailableLink } from "../navigation/desktop";
import type { KabiroNavigation } from "../navigation/router";
import type { createProjectPlanning } from "../projects/planning";
import type { createProjectSetupInteraction } from "../setup/panel";
import { SmartTooltipHost } from "../ui/tooltip";
import {
  closeLocalConnect,
  deriveWorkspaceID,
  localConnectState,
  openLocalConnect,
} from "../workspace/client";
import { LocalIDEDialog } from "../workspace/local-ide-dialog";
import type { createWorkspaceState } from "../workspace/state";
import { CommandPalette } from "./command-palette";
import { ProjectSetupDialog } from "./desktop-modals";
import { DesktopStage } from "./desktop-stage";
import { DesktopMenuBackdrop, DesktopNotices } from "./kabiro-modals";
import type { createKabiroUrlSync } from "./kabiro-url-sync";
import type { DocumentWindowModel, KabiroViewModels } from "./kabiro-view-models";
import type { createKabiroWindowState } from "./kabiro-window-state";
import { KeyboardShortcutsDialog } from "./keyboard-shortcuts";
import { SkipToBoard } from "./skip-to-board";
import { TopDock } from "./top-dock";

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
  models: KabiroViewModels;
}

export function KabiroDesktopShell(props: KabiroDesktopShellProps) {
  const shell = untrack(() => props);
  const { windowState, urlSync, planning, workspaces, knowledge, models } = shell;
  const { topDockModel, projectBoardModel } = models;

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

  async function resolveCurrentLocalContext() {
    const projectID = shell.selectedProjectID();
    const doc = models.documentWindowModel;
    const detail = doc.detail();
    const activeTicket = doc.workspaceView() === "ticket" && detail ? detail.ticket : undefined;
    const activeChange = activeTicket ? doc.selectedChange() : undefined;
    const canDevelop = topDockModel.canDevelopProject();
    const hasLiveChange = Boolean(
      activeChange &&
        canDevelop &&
        !["cancelled", "cancelling", "delivering", "delivered"].includes(activeChange.state),
    );
    const attemptWorkspaceID = activeChange
      ? doc.attempts().find((attempt) => attempt.changeId === activeChange.id)?.workspaceId
      : undefined;
    const workspaceID =
      hasLiveChange && activeChange
        ? (attemptWorkspaceID ?? (await deriveWorkspaceID("ticket", activeChange.id)))
        : canDevelop && projectID
          ? await deriveWorkspaceID("personal", `${projectID}:${doc.bootstrap.session.user.id}`)
          : undefined;
    return {
      projectID,
      ticketID: activeTicket?.id,
      ticketTitle: activeTicket?.title,
      changeID: hasLiveChange ? activeChange?.id : undefined,
      workspaceID,
      canConnectIDE: Boolean(canDevelop && workspaceID),
      hasLiveChange,
    };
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
  useShortcut(
    "h",
    () => {
      clearChord();
      topDockModel.openHome();
    },
    { allowInInput: false, when: () => navigationShortcutsEnabled() && gChordActive() },
  );
  useShortcut(
    "a",
    () => {
      clearChord();
      if (topDockModel.selectedProject()) topDockModel.openAgents(false);
    },
    { allowInInput: false, when: () => navigationShortcutsEnabled() && gChordActive() },
  );
  useShortcut(
    "s",
    () => {
      clearChord();
      if (
        topDockModel.selectedProject() &&
        (topDockModel.canDevelopProject() || topDockModel.canManageProject())
      ) {
        topDockModel.openSystem(false);
      }
    },
    { allowInInput: false, when: () => navigationShortcutsEnabled() && gChordActive() },
  );
  useShortcut(
    "w",
    () => {
      clearChord();
      if (topDockModel.selectedProject()) topDockModel.openWiki(false);
    },
    { allowInInput: false, when: () => navigationShortcutsEnabled() && gChordActive() },
  );
  useShortcut(
    "i",
    () => {
      clearChord();
      if (topDockModel.selectedProject() && topDockModel.canDevelopProject()) {
        topDockModel.openIDE(false);
      }
    },
    { allowInInput: false, when: () => navigationShortcutsEnabled() && gChordActive() },
  );
  useShortcut(
    "p",
    () => {
      clearChord();
      if (topDockModel.selectedProject() && topDockModel.hasLiveApp()) {
        topDockModel.openPreview(false);
      }
    },
    { allowInInput: false, when: () => navigationShortcutsEnabled() && gChordActive() },
  );
  useShortcut(
    "s",
    () => {
      clearChord();
      topDockModel.openSettings();
    },
    { allowInInput: false, when: () => navigationShortcutsEnabled() && gChordActive() },
  );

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
          onNoticesRef={(element) => {
            windowState.refs.noticesElement = element;
          }}
          pendingNavigation={() => urlSync.desktopNavigation.pending()}
          navigationFailure={navigationFailure}
          onRetryNavigation={() => urlSync.desktopNavigation.retry()}
          error={shell.error}
          onDismissError={() => topDockModel.setError("")}
          syncQueries={syncQueries}
          syncError={shell.syncError}
          onRetrySync={shell.refreshServerState}
        />

        <TopDock model={topDockModel} onOpenShortcuts={() => setShortcutsOpen(true)} />

        <DesktopStage models={models} />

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
          onSelectTicket={(ticketID) =>
            projectBoardModel.selectTicket(ticketID, false, true, true, "document")
          }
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
