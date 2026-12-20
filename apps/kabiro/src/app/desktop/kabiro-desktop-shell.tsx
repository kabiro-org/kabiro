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
import { type TranslationKey, t } from "../i18n/client";
import { PlanningSyncStatus } from "../realtime/sync-status";
import { hasOpenDialog, selectNewInboxNotifications } from "../ui/client";
import { definePanel } from "../ui/feedback";
import { KabiroToastHost, notify } from "../ui/toast";
import { SmartTooltipHost } from "../ui/tooltip";
import { DESKTOP_SPACES, resolveLocalConnectContext, useDesktopShell } from "./desktop-space-state";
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

const INBOX_TEXT_KEYS: Record<string, TranslationKey> = {
  "Confirm proposed requirements": "common.inboxConfirmRequirements",
  "Answer the Agent’s question": "common.inboxAnswerQuestion",
  "Review the technical design": "common.inboxReviewDesign",
  "Technical planning is complete. Review the design before approving implementation.":
    "common.inboxReviewDesignPreview",
};
const localizeInbox = (v: string) => {
  const key = INBOX_TEXT_KEYS[v.trim()];
  return key ? t(key) : v.trim();
};

function showInboxToast(
  item: InboxItem,
  pid: string | undefined,
  onOpen: (i: InboxItem) => void | Promise<void>,
) {
  const isReview = item.target === "review";
  const ref = item.ticketId ? ticketReference(item.ticketId) : undefined;
  const badge =
    pid && item.projectId !== pid ? (ref ? `${item.projectName} · ${ref}` : item.projectName) : ref;
  (isReview ? notify.success : notify.info)(localizeInbox(item.title) || item.ticketTitle.trim(), {
    id: `kabiro:inbox:${item.id}`,
    description:
      localizeInbox(item.preview) ||
      t(isReview ? "desktop.notificationReadyForReview" : "desktop.notificationNeedsInput"),
    duration: 8_000,
    dismissible: true,
    action: { label: t("desktop.openNotificationAction"), onAction: () => onOpen(item) },
    meta: { icon: isReview ? "check" : "agent", badge, role: "status" },
  });
}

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
    assistantTicketID,
    detail,
    attempts,
    board,
    planning,
    trashTickets,
    projectSetup,
    setupVisible,
    windowState,
    inboxState,
    knowledge,
    workspaceActions,
    reads,
    conversationSelection,
    presentation,
    commands: { spaceActions },
  } = shell;
  const [commandPaletteOpen, setCommandPaletteOpen] = createSignal(false);
  const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
  const [gChordActive, setGChordActive] = createSignal(false);

  const syncQueries = () => {
    const view = windowState.hasPane("document") ? windowState.workspaceView() : undefined;
    return [
      planning.projects,
      ...(store.selectedProjectID ? [planning.tickets] : []),
      ...(view === "knowledge"
        ? [knowledge.pages, ...(knowledge.selectedPageID() ? [knowledge.page] : [])]
        : []),
      ...(view === "trash" ? [trashTickets] : []),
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
      showInboxToast(i, pid, (next) => shell.openCrossProjectInboxItem(next));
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

  bind(
    "mod+k ctrl+k",
    () => {
      windowState.closeMenus();
      setShortcutsOpen(false);
      if (setupVisible()) closeSetup();
      if (localConnectState().open) closeLocalConnect();
      setCommandPaletteOpen((o) => !o);
    },
    true,
  );
  bind(
    "mod+j ctrl+j",
    () => void spaceActions.openOrchestrator(true, { toggle: true }),
    true,
    () => !anyModal(),
  );
  bind(
    "mod+, ctrl+,",
    () => workspaceActions.openSettings(),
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
            <button
              type="button"
              class="skip-to-board quiet-button"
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
                    onProject={(id) => {
                      closeSetup();
                      workspaceActions.selectProject(id);
                    }}
                    onOpenSystem={(id) => {
                      closeSetup();
                      workspaceActions.selectProject(id);
                      shell.openSystemSpace();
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
