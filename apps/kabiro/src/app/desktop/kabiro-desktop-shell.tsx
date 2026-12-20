import { formatShortcut, useShortcut } from "@ui-sdk/solid/shortcuts";
import { createSignal, For, Loading, onCleanup, Show, untrack } from "solid-js";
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
import { createChangeEffect } from "../../shared/change-effect";
import type { BootstrapAttachmentLimits } from "../bootstrap/contracts";
import { t } from "../i18n/client";
import { PlanningSyncStatus } from "../realtime/sync-status";
import { hasOpenDialog, selectNewInboxNotifications } from "../ui/client";
import { definePanel } from "../ui/feedback";
import { KabiroToastHost, notify } from "../ui/toast";
import { SmartTooltipHost } from "../ui/tooltip";
import {
  DESKTOP_SPACES,
  resolveLocalConnectContext,
  useDesktopAssistant,
  useDesktopShell,
} from "./desktop-space-state";
import { DesktopStage } from "./desktop-stage";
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
  (isReview ? notify.success : notify.info)(
    localizeInbox(item.title) || item.ticketTitle.trim(),
    options,
  );
}

function KeyboardShortcutsDialog(props: { open: () => boolean; onClose: () => void }) {
  const shell = useDesktopShell();
  const groups = () => [
    {
      title: t("desktop.shortcutsGroupNavigation"),
      items: [
        [t("desktop.shortcutQuickJump"), [formatShortcut("mod+k")]],
        [t("desktop.shortcutToggleOrchestrator"), [formatShortcut("mod+j")]],
        ...DESKTOP_SPACES.filter((s) => s.isVisible?.(shell) !== false).map(
          (s) => [t(s.shortcutLabel), ["G", s.chordKey.toUpperCase()]] as const,
        ),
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
        [t("desktop.shortcutMentionTicket"), ["#"]],
        [t("desktop.shortcutSendOrQueue"), ["Enter"]],
        [t("desktop.shortcutQueueWhileRunning"), ["⌥", "Enter"]],
        [t("desktop.shortcutToggleBuildPlan"), ["Shift", "Tab"]],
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
        <For each={groups()} keyed={(group) => group.title}>
          {(group) => (
            <section class="shortcuts-group grid gap-2" aria-label={group().title}>
              <h3 class="m-0 font-mono text-xs font-semibold leading-[1.3] tracking-[var(--tracking-wide)] text-ink-muted uppercase">
                {group().title}
              </h3>
              <ul class="shortcuts-list m-0 grid list-none divide-y divide-line-subtle border-y border-line-subtle bg-transparent p-0">
                <For each={group().items} keyed={([label]) => label}>
                  {(entry) => (
                    <li class="shortcuts-row flex items-center justify-between gap-3 px-2 py-2 text-sm text-ink">
                      <span>{entry()[0]}</span>
                      <span class="shortcuts-keys inline-flex flex-none items-center gap-1">
                        <For each={entry()[1]}>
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
  const shell = useDesktopShell();
  const { conversationSelection, presentation } = useDesktopAssistant();
  const {
    bootstrap,
    permissions,
    store,
    assistantTicketID,
    detail,
    attempts,
    board,
    planning,
    trashTickets,
    projectSetup,
    setupVisible,
    windowState,
    controllers: { inboxState, knowledge, workspaceActions, reads },
    commands: { spaceActions },
    derived,
  } = shell;

  const [commandPaletteOpen, setCommandPaletteOpen] = createSignal(false);
  const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
  const [gChordActive, setGChordActive] = createSignal(false);

  const syncQueries = () => {
    const activeView = windowState.hasPane("document") ? windowState.workspaceView() : undefined;
    const wikiActive = activeView === "knowledge";
    return [
      planning.projects,
      ...(store.selectedProjectID ? [planning.tickets] : []),
      ...(wikiActive ? [knowledge.pages] : []),
      ...(activeView === "trash" ? [trashTickets] : []),
      ...(knowledge.selectedPageID() && wikiActive ? [knowledge.page] : []),
    ];
  };

  let baselinePrimed = false;
  const seenInboxKeys = new Set<string>();
  createChangeEffect(inboxState.inbox.view, (inboxView) => {
    if (!inboxView) return;
    const items = inboxView.items.filter((i) => i.needsAction && i.target !== "inputs");
    if (!baselinePrimed) {
      for (const i of items) seenInboxKeys.add(`${i.id}:${i.eventId}`);
      baselinePrimed = true;
      return;
    }
    const pid = untrack(() => store.selectedProjectID);
    const fresh = selectNewInboxNotifications(items, seenInboxKeys, {
      chatOpen: untrack(windowState.agentOpen),
      assistantTicketID: untrack(assistantTicketID),
      selectedProjectID: pid,
      chatTargetKind: untrack(() => store.chatTarget.kind),
    });
    for (const i of items) seenInboxKeys.add(`${i.id}:${i.eventId}`);
    for (const i of fresh.slice(0, 3))
      showInboxToast(i, pid, (next) => derived.openCrossProjectInboxItem(next));
  });

  const resolveLocalContext = () => {
    const activeTicket = windowState.workspaceView() === "ticket" ? detail()?.ticket : undefined;
    return resolveLocalConnectContext({
      projectID: store.selectedProjectID,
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

  const anyModalOpen = () =>
    commandPaletteOpen() ||
    shortcutsOpen() ||
    setupVisible() ||
    localConnectState().open ||
    hasOpenDialog();

  const navShortcutsEnabled = () => windowState.activeMenu() === "none" && !anyModalOpen();

  const bindGlobal = (keys: string, run: () => void, when?: () => boolean) =>
    useShortcut(
      keys,
      () => {
        clearChord();
        run();
      },
      { allowInInput: true, ...(when ? { when } : {}) },
    );
  bindGlobal("mod+k ctrl+k", () => {
    windowState.closeMenus();
    setShortcutsOpen(false);
    if (setupVisible()) closeSetup();
    if (localConnectState().open) closeLocalConnect();
    setCommandPaletteOpen((o) => !o);
  });
  bindGlobal(
    "mod+j ctrl+j",
    () => void spaceActions.openOrchestrator(true, { toggle: true }),
    () => !anyModalOpen(),
  );
  bindGlobal(
    "mod+, ctrl+,",
    () => workspaceActions.openSettings(),
    () => !anyModalOpen(),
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
  for (const space of DESKTOP_SPACES)
    useShortcut(
      space.chordKey,
      () => {
        clearChord();
        if (space.isAvailable(shell)) space.open(shell, false);
      },
      { allowInInput: false, when: () => navShortcutsEnabled() && gChordActive() },
    );

  const closeSetup = () => {
    projectSetup?.show(false);
    if (!projectSetup?.pending()) projectSetup?.clear();
  };

  return (
    <AttachmentProvider
      projectId={store.selectedProjectID}
      scopeKey={`${store.selectedProjectID ?? "none"}:${store.selectedTicketID ?? "none"}:${conversationSelection.key()}:${knowledge.selectedPageID() ?? ""}:${windowState.activeWorkspaceTab()?.id ?? ""}`}
      limits={props.attachmentLimits}
    >
      <MentionSupport
        projectID={store.selectedProjectID}
        sharedTicket={Boolean(assistantTicketID())}
      >
        <main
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
          <PlanningSyncStatus
            queries={syncQueries()}
            readError={store.syncError}
            onRetry={reads.refreshServerState}
          />
          <KabiroToastHost />
          <TopDock
            onOpenShortcuts={() => setShortcutsOpen(true)}
            onOpenCommandPalette={() => {
              windowState.closeMenus();
              setShortcutsOpen(false);
              setCommandPaletteOpen(true);
            }}
          />
          <DesktopStage />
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
                    if (typeof navigator !== "undefined" && navigator.clipboard)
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
                      workspaceActions.openSettings();
                      closeSetup();
                    }}
                    onProject={(projectID) => {
                      closeSetup();
                      workspaceActions.selectProject(projectID);
                    }}
                    onOpenSystem={(projectID) => {
                      closeSetup();
                      workspaceActions.selectProject(projectID);
                      derived.openSystemSpace();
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
