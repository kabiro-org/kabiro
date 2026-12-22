import { formatShortcut, useShortcut } from "@ui-sdk/solid/shortcuts";
import { createSignal, For, Loading, onCleanup, Show, untrack } from "solid-js";
import { localAgentPrompt } from "#domain/workspace";
import {
  closeLocalConnect,
  localConnectState,
  openLocalConnect,
} from "../../coding/workspace/client";
import { AttachmentProvider } from "../../planning/attachments/ui";
import { MentionSupport } from "../../planning/inbox/mentions";
import { ticketReference } from "../../planning/projects/contracts";
import { createChangeEffect } from "../../shared/change-effect";
import type { BootstrapAttachmentLimits } from "../bootstrap/contracts";
import { t } from "../i18n/client";
import { PlanningSyncStatus } from "../realtime/sync-status";
import { Button } from "../ui/button";
import { hasOpenDialog, selectNewInboxNotifications } from "../ui/client";
import { definePanel } from "../ui/feedback";
import { playNotificationSound } from "../ui/notification-sound";
import { KabiroToastHost, notify } from "../ui/toast";
import { SmartTooltipHost } from "../ui/tooltip";
import { DESKTOP_SPACES, resolveLocalConnectContext, useDesktopShell } from "./desktop-space-state";
import { DesktopStage } from "./desktop-stage";
import { KabiroIsland } from "./kabiro-island";
import { TopDock } from "./top-dock";

const LocalIDEDialog = definePanel(
  async () => (await import("../../coding/workspace/local-ide-dialog")).LocalIDEDialog,
);
const SettingsDialog = definePanel(
  async () => (await import("../ui/settings-dialog")).SettingsDialog,
);
const CommandPalette = definePanel(async () => (await import("./command-palette")).CommandPalette);
const ProjectSetupPanel = definePanel(
  async () => (await import("../../platform/setup/panel")).ProjectSetupPanel,
);

function KeyboardShortcutsDialog(props: { open: () => boolean; onClose: () => void }) {
  const shell = useDesktopShell();
  const rows = (): readonly [string, readonly string[]][] => [
    [t("desktop.shortcutQuickJump"), [formatShortcut("mod+k")]],
    [t("desktop.shortcutToggleOrchestrator"), [formatShortcut("mod+j")]],
    ...DESKTOP_SPACES.filter((s) => s.isVisible?.(shell) !== false).map(
      (s): [string, readonly string[]] => [t(s.shortcutLabel), ["G", s.chordKey.toUpperCase()]],
    ),
    [t("desktop.shortcutOpenSettings"), [formatShortcut("mod+,")]],
    [t("desktop.shortcutNewManualTicket"), ["N"]],
    [t("desktop.shortcutMoveBoardCards"), ["J", "K"]],
    [t("desktop.shortcutOpenFocusedCard"), ["Enter"]],
    [t("desktop.shortcutOpenBeside"), ["⌥", t("desktop.keyClick")]],
    [t("desktop.shortcutToggleBuildPlan"), ["Shift", "Tab"]],
    [t("desktop.shortcutResetSplit"), [t("desktop.keyDoubleClickDivider")]],
    ...(shell.permissions.canDevelopProject()
      ? ([
          [t("desktop.shortcutIdeQuickOpen"), [formatShortcut("mod+p")]],
          [t("desktop.shortcutIdeCommandPalette"), [formatShortcut("mod+shift+p")]],
          [t("desktop.shortcutIdeGoToSymbol"), [formatShortcut("mod+shift+o")]],
          [
            t("desktop.shortcutIdeBackForward"),
            [formatShortcut("ctrl+-"), formatShortcut("ctrl+shift+-")],
          ],
          [t("desktop.shortcutIdeSearch"), [formatShortcut("mod+shift+f")]],
          [t("desktop.shortcutIdeToggleSidebar"), [formatShortcut("mod+b")]],
          [t("desktop.shortcutIdeToggleTerminal"), [formatShortcut("ctrl+`")]],
          [t("desktop.shortcutIdeToggleSplit"), [formatShortcut("mod+\\")]],
        ] satisfies [string, readonly string[]][])
      : []),
    [t("desktop.shortcutShowShortcuts"), ["?"]],
  ];
  return (
    <SettingsDialog
      open={props.open()}
      title={t("desktop.keyboardShortcuts")}
      subtitle={t("desktop.shortcutsSubtitle")}
      onClose={props.onClose}
    >
      <ul class="shortcuts-list m-0 grid list-none divide-y divide-line-subtle border-y border-line-subtle p-0">
        <For each={rows()} keyed={([label]) => label}>
          {(entry) => (
            <li class="shortcuts-row flex items-center justify-between gap-3 px-2 py-2 text-sm text-ink">
              <span>{entry()[0]}</span>
              <span class="shortcuts-keys inline-flex flex-none items-center gap-1">
                <For each={entry()[1]}>
                  {(key) => (
                    <kbd class="inline-flex h-[22px] min-w-[22px] items-center justify-center rounded-xs border border-line-default bg-chrome px-1.5 font-mono text-[11px] font-semibold leading-none tracking-[var(--tracking-wide)] text-ink-soft">
                      {key}
                    </kbd>
                  )}
                </For>
              </span>
            </li>
          )}
        </For>
      </ul>
    </SettingsDialog>
  );
}

export function KabiroDesktopShell(props: {
  attachmentLimits?: BootstrapAttachmentLimits | undefined;
}) {
  const shell = useDesktopShell();
  const {
    bootstrap,
    permissions,
    store,
    selectedProjectID,
    selectedTicketID,
    routePageID,
    assistantTicketID,
    detail,
    attempts,
    board,
    planning,
    projectSetup,
    windowState,
    inbox,
    nav,
    refreshServerState,
    conversationScopeKey,
    presentation,
    commands: { space },
  } = shell;
  const setupVisible = () => projectSetup?.visible() === true;
  const [commandPaletteOpen, setCommandPaletteOpen] = createSignal(false);
  const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
  const [gChordActive, setGChordActive] = createSignal(false);

  const syncQueries = () => [
    planning.projectsQuery,
    ...(selectedProjectID() ? [planning.boardQuery] : []),
  ];

  let baselinePrimed = false;
  let pulseTimer: ReturnType<typeof setTimeout> | undefined;
  const seenInboxKeys = new Set<string>();
  onCleanup(() => clearTimeout(pulseTimer));
  const publishInboxNotification = (
    top: NonNullable<ReturnType<typeof inbox.client.view>>["items"][number],
    pid: string | undefined,
  ) => {
    const isReview = top.target === "review";
    const ref = top.ticketId ? ticketReference(top.ticketId) : undefined;
    const badge =
      pid && top.projectId !== pid ? (ref ? `${top.projectName} · ${ref}` : top.projectName) : ref;
    const title = top.title.trim() || top.ticketTitle.trim();
    const subtitle =
      top.preview.trim() ||
      t(isReview ? "desktop.notificationReadyForReview" : "desktop.notificationNeedsInput");
    playNotificationSound("attention");
    const islandHidden =
      !untrack(windowState.agentOpen) &&
      ["settings", "trash", "ide"].includes(untrack(windowState.desktopSpace));
    if (islandHidden) {
      (isReview ? notify.success : notify.info)(title, {
        id: `kabiro:inbox:${top.id}`,
        description: subtitle,
        duration: 6_000,
        dismissible: true,
        action: {
          label: t("desktop.openNotificationAction"),
          onAction: () => void inbox.openCrossProject(top),
        },
        meta: { icon: isReview ? "check" : "agent", badge, role: "status" },
      });
      return;
    }
    const pulseID = `${top.id}:${top.eventId}`;
    shell.setStore((s) => {
      s.islandNotification = {
        id: pulseID,
        title,
        subtitle,
        tone: isReview ? "success" : "info",
        badge,
        onOpen: () => void inbox.openCrossProject(top),
      };
    });
    clearTimeout(pulseTimer);
    pulseTimer = setTimeout(() => {
      shell.setStore((s) => {
        if (s.islandNotification?.id === pulseID) s.islandNotification = undefined;
      });
    }, 6_000);
  };

  createChangeEffect(inbox.client.view, (inboxView) => {
    if (!inboxView) return;
    const items = inboxView.items.filter((i) => i.needsAction && i.target !== "inputs");
    if (!baselinePrimed) {
      for (const i of items) seenInboxKeys.add(`${i.id}:${i.eventId}`);
      baselinePrimed = true;
      return;
    }
    const pid = untrack(selectedProjectID);
    const fresh = selectNewInboxNotifications(items, seenInboxKeys, {
      chatOpen: untrack(windowState.agentOpen),
      assistantTicketID: untrack(assistantTicketID),
      selectedProjectID: pid,
      chatTargetKind: untrack(() => store.chatTarget.kind),
    });
    for (const i of items) seenInboxKeys.add(`${i.id}:${i.eventId}`);
    const top = fresh[0];
    if (top) publishInboxNotification(top, pid);
  });

  const resolveLocalContext = () => {
    const activeTicket = windowState.desktopSpace() === "ticket" ? detail()?.ticket : undefined;
    return resolveLocalConnectContext({
      projectID: selectedProjectID(),
      userID: bootstrap.session.user.id,
      canDevelop: permissions.canDevelopProject(),
      ticket: activeTicket,
      change: activeTicket ? presentation.selectedChange() : undefined,
      attempts: attempts(),
    });
  };

  let chordTimer: ReturnType<typeof setTimeout> | undefined;
  const clearChord = () => {
    setGChordActive(false);
    clearTimeout(chordTimer);
    chordTimer = undefined;
  };
  onCleanup(clearChord);

  const closeSetup = () => {
    projectSetup?.show(false);
    if (!projectSetup?.pending()) projectSetup?.clear();
  };
  const anyModal = () =>
    commandPaletteOpen() ||
    shortcutsOpen() ||
    setupVisible() ||
    localConnectState().open ||
    hasOpenDialog();
  const navEnabled = () => windowState.activeMenu() === "none" && !anyModal();
  const bind = (keys: string, run: () => void, allowInInput: boolean, when?: () => boolean) =>
    useShortcut(
      keys,
      () => {
        clearChord();
        run();
      },
      { allowInInput, ...(when ? { when } : {}) },
    );

  const isXtermFocused = () =>
    Boolean(
      document.activeElement instanceof HTMLElement && document.activeElement.closest(".xterm"),
    );
  const isMonacoFocused = () =>
    Boolean(
      document.activeElement instanceof HTMLElement &&
        document.activeElement.closest(".monaco-editor"),
    );

  bind(
    "mod+k",
    () => {
      windowState.closeMenus();
      setShortcutsOpen(false);
      if (setupVisible()) closeSetup();
      if (localConnectState().open) closeLocalConnect();
      setCommandPaletteOpen((o) => !o);
    },
    true,
    () => !isXtermFocused() && !isMonacoFocused(),
  );
  bind(
    "mod+j",
    () => void space.openOrchestrator(true, { toggle: true }),
    true,
    () => !anyModal() && !isXtermFocused(),
  );
  bind(
    "mod+, ctrl+,",
    () => nav.openSettings(),
    true,
    () => !anyModal(),
  );
  bind("?", () => setShortcutsOpen(true), false, navEnabled);
  useShortcut(
    "g",
    () => {
      clearChord();
      setGChordActive(true);
      chordTimer = setTimeout(clearChord, 750);
    },
    { allowInInput: false, when: () => navEnabled() && !gChordActive() },
  );
  for (const space of DESKTOP_SPACES)
    bind(
      space.chordKey,
      () => space.isAvailable(shell) && space.open(shell, false),
      false,
      () => navEnabled() && gChordActive(),
    );

  const activeScopeID = () => {
    const active = windowState.activeEphemeral();
    return !active
      ? ""
      : active.view === "ide"
        ? (shell.panes.ide()?.id ?? "")
        : active.view === "preview"
          ? (shell.panes.preview()?.id ?? "")
          : active.id;
  };

  return (
    <AttachmentProvider
      projectId={selectedProjectID()}
      scopeKey={`${selectedProjectID() ?? "none"}:${selectedTicketID() ?? "none"}:${conversationScopeKey()}:${routePageID() ?? ""}:${activeScopeID()}`}
      limits={props.attachmentLimits}
    >
      <MentionSupport projectID={selectedProjectID()} sharedTicket={Boolean(assistantTicketID())}>
        <main
          class="kabiro-desktop"
          data-background={windowState.desktopBackgroundKey()}
          data-space={windowState.desktopSpace()}
          data-chat-docked={windowState.agentOpen() ? "true" : undefined}
        >
          <h1 class="sr-only">{t("desktop.kabiroWorkspaceHeading")}</h1>
          <Show when={!windowState.workspaceVisible()}>
            <Button
              variant="quiet"
              size="md"
              class="skip-to-board"
              onClick={() => {
                const el = document.querySelector<HTMLElement>(".kanban-desktop");
                (
                  el?.querySelector<HTMLElement>(
                    ".ticket-card-body, .epic-stack-open, button:not(:disabled), [href]",
                  ) ?? el
                )?.focus();
              }}
            >
              {t("desktop.skipToBoard")}
            </Button>
          </Show>
          <PlanningSyncStatus
            queries={syncQueries()}
            readError={store.syncError}
            onRetry={refreshServerState}
          />
          <KabiroToastHost />
          <Show when={!windowState.agentOpen() || windowState.narrowViewport()}>
            <TopDock
              variant="rail"
              onOpenShortcuts={() => setShortcutsOpen(true)}
              onOpenCommandPalette={() => {
                windowState.closeMenus();
                setShortcutsOpen(false);
                setCommandPaletteOpen(true);
              }}
            />
          </Show>
          <DesktopStage
            onOpenShortcuts={() => setShortcutsOpen(true)}
            onOpenCommandPalette={() => {
              windowState.closeMenus();
              setShortcutsOpen(false);
              setCommandPaletteOpen(true);
            }}
          />
          <KabiroIsland />
          <Show when={commandPaletteOpen()}>
            <Loading fallback={null}>
              <CommandPalette
                open={commandPaletteOpen()}
                onClose={() => setCommandPaletteOpen(false)}
                onOpenLocalConnect={() =>
                  void resolveLocalContext().then((ctx) =>
                    openLocalConnect({
                      ...ctx,
                      label: ctx.ticketTitle ?? board.selectedProject()?.name,
                    }),
                  )
                }
                onCopyAgentPrompt={() =>
                  void resolveLocalContext().then(async (ctx) => {
                    if (navigator.clipboard)
                      await navigator.clipboard.writeText(localAgentPrompt(ctx)).catch(() => {});
                  })
                }
                onOpenShortcuts={() => setShortcutsOpen(true)}
              />
            </Loading>
          </Show>
          <Show when={setupVisible() && projectSetup ? projectSetup : undefined}>
            {(setup) => (
              <Loading fallback={null}>
                <SettingsDialog
                  open={setupVisible()}
                  title={setup().created()?.name ?? t("desktop.newProjectTitle")}
                  subtitle={t(
                    setup().created()
                      ? "desktop.projectSetupCreatingSubtitle"
                      : "desktop.projectSetupNewSubtitle",
                  )}
                  wide
                  onClose={closeSetup}
                >
                  <ProjectSetupPanel
                    setup={setup()}
                    onCancel={closeSetup}
                    onSettings={() => {
                      nav.openSettings();
                      closeSetup();
                    }}
                    onProject={(id) => {
                      closeSetup();
                      nav.selectProject(id);
                    }}
                    onOpenSystem={(id) => {
                      closeSetup();
                      nav.selectProject(id);
                      nav.openSystemSpace();
                    }}
                  />
                </SettingsDialog>
              </Loading>
            )}
          </Show>
          <Show when={shortcutsOpen()}>
            <Loading fallback={null}>
              <KeyboardShortcutsDialog
                open={shortcutsOpen}
                onClose={() => setShortcutsOpen(false)}
              />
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
      </MentionSupport>
    </AttachmentProvider>
  );
}
