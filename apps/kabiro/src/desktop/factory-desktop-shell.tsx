import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, createSignal, Show, untrack } from "solid-js";
import type { CodingReasoning } from "#conversation-domain/model-settings";
import type { PrerequisiteView } from "#ticket-domain/dependency";
import { AttachmentProvider } from "../attachments/ui";
import { t } from "../i18n/client";
import { MentionSupport } from "../inbox/mentions";
import type { createKnowledgeState } from "../knowledge/state";
import { unavailableLink } from "../navigation/desktop";
import type { FactoryNavigation } from "../navigation/router";
import type { createProjectPlanning } from "../projects/planning";
import type { createProjectSetupInteraction } from "../setup/panel";
import { SmartTooltipHost } from "../ui/tooltip";
import type { createWorkspaceState } from "../workspace/state";
import type { AssistantPanelModel } from "./assistant-panel";
import { CommandPalette } from "./command-palette";
import type { TicketDetail } from "./contracts";
import { ProjectSetupDialog } from "./desktop-modals";
import { DesktopStage } from "./desktop-stage";
import type { DocumentWindowModel } from "./document-window-model";
import type { ImplementationPreparation } from "./factory-agent-state";
import { DesktopMenuBackdrop, DesktopNotices } from "./factory-modals";
import type { createFactoryUrlSync } from "./factory-url-sync";
import type { createFactoryWindowState } from "./factory-window-state";
import { KeyboardShortcutsDialog } from "./keyboard-shortcuts";
import type { ProjectBoardModel } from "./project-board";
import { SkipToBoard } from "./skip-to-board";
import { TopDock, type TopDockModel } from "./top-dock";

export interface FactoryDesktopShellProps {
  selectedProjectID: SourceAccessor<string | undefined>;
  assistantTicketID: Accessor<string | undefined>;
  attachmentScopeKey: Accessor<string>;
  windowState: ReturnType<typeof createFactoryWindowState>;
  navigation: FactoryNavigation | undefined;
  urlSync: ReturnType<typeof createFactoryUrlSync>;
  planning: ReturnType<typeof createProjectPlanning>;
  workspaces: ReturnType<typeof createWorkspaceState>;
  knowledge: ReturnType<typeof createKnowledgeState>;
  trashTickets: DocumentWindowModel["trashTickets"];
  error: SourceAccessor<string>;
  syncError: SourceAccessor<string>;
  refreshServerState: () => Promise<void>;
  projectSetup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  setupVisible: () => boolean;
  detail: Accessor<TicketDetail | undefined>;
  preparingImplementation: () => ImplementationPreparation | undefined;
  setImplementationPreparation: Setter<ImplementationPreparation | undefined>;
  pending: () => boolean;
  modelRelayConfigured: SourceAccessor<boolean>;
  blockersFor: (ticketID: string) => PrerequisiteView[];
  implementTicket: (revisionID: string, codingReasoning?: CodingReasoning) => Promise<void>;
  openSettings: () => void;
  selectProject: (projectID: string, fromInbox?: boolean, publish?: boolean) => void;
  topDockModel: TopDockModel;
  projectBoardModel: ProjectBoardModel;
  assistantPanelModel: AssistantPanelModel;
  documentWindowModel: DocumentWindowModel;
}

export function FactoryDesktopShell(props: FactoryDesktopShellProps) {
  const shell = untrack(() => props);
  const { windowState, urlSync, planning, workspaces, knowledge } = shell;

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

  createEffect(
    () => true,
    () => {
      let pendingChord: "g" | undefined;
      let chordTimer: ReturnType<typeof setTimeout> | undefined;
      const clearChord = () => {
        pendingChord = undefined;
        if (chordTimer) {
          clearTimeout(chordTimer);
          chordTimer = undefined;
        }
      };
      const isEditableTarget = (target: EventTarget | null) => {
        if (!(target instanceof HTMLElement)) return false;
        return (
          target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable
        );
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented || event.isComposing) return;
        const key = event.key.toLowerCase();
        if ((event.metaKey || event.ctrlKey) && !event.altKey) {
          if (key === "k" && !event.shiftKey) {
            event.preventDefault();
            clearChord();
            setShortcutsOpen(false);
            setCommandPaletteOpen((open) => !open);
          } else if (key === "j" && !event.shiftKey) {
            event.preventDefault();
            clearChord();
            shell.topDockModel.openOrchestrator(true);
          } else if (key === "," && !event.shiftKey) {
            event.preventDefault();
            clearChord();
            shell.topDockModel.openSettings();
          }
          return;
        }
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (isEditableTarget(event.target)) return;
        if (commandPaletteOpen() || shortcutsOpen() || windowState.activeMenu() !== "none") return;
        if (document.querySelector("dialog[open]")) return;

        if (event.key === "?") {
          event.preventDefault();
          clearChord();
          setShortcutsOpen(true);
          return;
        }

        // Linear-style G + <key> navigation chords
        if (pendingChord === "g") {
          clearChord();
          if (key === "h") {
            event.preventDefault();
            shell.topDockModel.openHome();
          } else if (key === "w" && shell.topDockModel.selectedProject()) {
            event.preventDefault();
            shell.topDockModel.openWiki(false);
          } else if (
            key === "i" &&
            shell.topDockModel.selectedProject() &&
            shell.topDockModel.canDevelopProject()
          ) {
            event.preventDefault();
            shell.topDockModel.openIDE(false);
          } else if (
            key === "p" &&
            shell.topDockModel.selectedProject() &&
            shell.topDockModel.hasLiveApp()
          ) {
            event.preventDefault();
            shell.topDockModel.openPreview(false);
          } else if (key === "s") {
            event.preventDefault();
            shell.topDockModel.openSettings();
          }
          return;
        }

        if (key === "g" && !event.shiftKey) {
          pendingChord = "g";
          chordTimer = setTimeout(clearChord, 750);
        }
      };
      window.addEventListener("keydown", onKeyDown);
      return () => {
        clearChord();
        window.removeEventListener("keydown", onKeyDown);
      };
    },
  );

  return (
    <AttachmentProvider projectId={shell.selectedProjectID()} scopeKey={shell.attachmentScopeKey()}>
      <main
        ref={(element) => {
          windowState.refs.desktopElement = element;
        }}
        class="factory-desktop"
        data-background={windowState.desktopBackgroundKey()}
        data-space={windowState.desktopSpace()}
      >
        <h1 class="sr-only">{t("desktop.factoryWorkspaceHeading")}</h1>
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
          syncQueries={syncQueries}
          syncError={shell.syncError}
          onRetrySync={shell.refreshServerState}
        />

        <TopDock model={shell.topDockModel} onOpenShortcuts={() => setShortcutsOpen(true)} />

        <DesktopStage
          projectBoardModel={shell.projectBoardModel}
          documentWindowModel={shell.documentWindowModel}
          assistantPanelModel={shell.assistantPanelModel}
        />

        <CommandPalette
          open={commandPaletteOpen}
          onClose={() => setCommandPaletteOpen(false)}
          selectedProject={shell.topDockModel.selectedProject}
          projects={() => planning.projects.data() ?? []}
          tickets={() => shell.projectBoardModel.scopedTickets()}
          boardStatus={shell.projectBoardModel.boardStatus}
          canDevelop={shell.topDockModel.canDevelopProject}
          hasLiveApp={shell.topDockModel.hasLiveApp}
          boardHistoryOpen={shell.projectBoardModel.boardHistoryOpen}
          onSelectTicket={(ticketID) =>
            shell.projectBoardModel.selectTicket(ticketID, false, true, true, "document")
          }
          onSelectProject={(projectID) => shell.selectProject(projectID)}
          onOpenBoard={shell.topDockModel.openHome}
          onOpenWiki={() => shell.topDockModel.openWiki(false)}
          onOpenLiveApp={() => shell.topDockModel.openPreview(false)}
          onOpenIDE={() => shell.topDockModel.openIDE(false)}
          onOpenSettings={() => shell.topDockModel.openSettings()}
          onNewChat={() => shell.topDockModel.openOrchestrator(true)}
          onNewTicket={() => shell.projectBoardModel.openTicketDraft()}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onToggleHistory={() => {
            shell.topDockModel.openHome();
            shell.projectBoardModel.setBoardHistoryOpen((open) => !open);
          }}
          onOpenWallpaper={() => {
            shell.topDockModel.openHome();
            shell.projectBoardModel.setActiveMenu("wallpaper-menu");
          }}
          onOpenTrash={() =>
            shell.projectBoardModel.openWorkspaceTab({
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
        <SmartTooltipHost />
      </main>
    </AttachmentProvider>
  );
}
