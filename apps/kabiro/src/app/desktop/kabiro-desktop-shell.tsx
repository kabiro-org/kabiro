import { useShortcut } from "@ui-sdk/solid/shortcuts";
import { createSignal, onSettled, Show } from "solid-js";
import { localAgentPrompt } from "#domain/workspace";
import {
  closeLocalConnect,
  localConnectState,
  openLocalConnect,
} from "../../coding/workspace/client";
import { LocalIDEDialog } from "../../coding/workspace/local-ide-dialog";
import { AttachmentProvider } from "../../planning/attachments/ui";
import { MentionSupport } from "../../planning/inbox/mentions";
import type { BootstrapAttachmentLimits } from "../bootstrap/contracts";
import { t } from "../i18n/client";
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

const WEBMCP_VIEWS = ["home", "wiki", "ide", "preview", "agents", "system", "settings"] as const;
type DesktopWebMCPView = (typeof WEBMCP_VIEWS)[number];

function registerDesktopWebMCP(handlers: {
  getContext: () => Promise<Record<string, unknown>>;
  navigate: (view: DesktopWebMCPView) => { navigated?: string; error?: string };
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
          ? handlers.navigate(view as DesktopWebMCPView)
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
      /* Ignore duplicate/unsupported registration in host browser. */
    }
  }
  return () => {
    for (const name of registered) {
      try {
        ctx.unregisterTool?.(name);
      } catch {
        /* Ignore cleanup errors if browser detached modelContext. */
      }
    }
  };
}

export function KabiroDesktopShell(props: {
  attachmentLimits?: BootstrapAttachmentLimits | undefined;
}) {
  const desktop = useDesktopWorkspace();
  const {
    bootstrap,
    core: { signals, permissions, board, windowState, conversationSelection },
    presentation,
    controllers: { knowledge, workspaceActions },
    commands: { spaceActions, openWikiSpace },
    derived,
  } = desktop;

  const attachmentScopeKey = () =>
    `${signals.selectedProjectID() ?? "none"}:${signals.selectedTicketID() ?? "none"}:${conversationSelection.key()}:${knowledge.selectedPageID() ?? ""}:${windowState.activeWorkspaceTab()?.id ?? ""}`;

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
  onSettled(() => {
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
    return () => {
      clearChord();
      unregister();
    };
  });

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
    <AttachmentProvider
      projectId={signals.selectedProjectID()}
      scopeKey={attachmentScopeKey()}
      limits={props.attachmentLimits}
    >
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

        <DesktopMenuBackdrop />

        <DesktopNotices />

        <TopDock onOpenShortcuts={() => setShortcutsOpen(true)} />

        <DesktopStage />

        <CommandPalette
          open={commandPaletteOpen}
          onClose={() => setCommandPaletteOpen(false)}
          onOpenLocalConnect={handleOpenLocalConnect}
          onCopyAgentPrompt={handleCopyAgentPrompt}
          onOpenShortcuts={() => setShortcutsOpen(true)}
        />

        <ProjectSetupDialog />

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
