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
import { type TranslationKey, t } from "../i18n/client";
import { PlanningSyncStatus } from "../realtime/sync-status";
import { Button } from "../ui/button";
import { hasOpenDialog, selectNewInboxNotifications } from "../ui/client";
import { definePanel } from "../ui/feedback";
import { playNotificationSound } from "../ui/notification-sound";
import { KabiroToastHost, notify } from "../ui/toast";
import { SmartTooltipHost } from "../ui/tooltip";
import { dispatchQueuedMessage } from "./companion-shared";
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

const IDE_SHORTCUTS: readonly [TranslationKey, readonly string[]][] = [
  ["desktop.shortcutIdeQuickOpen", ["mod+p"]],
  ["desktop.shortcutIdeCommandPalette", ["mod+shift+p"]],
  ["desktop.shortcutIdeSave", ["mod+s"]],
  ["desktop.shortcutIdeSearch", ["mod+shift+f"]],
  ["desktop.shortcutIdeGoToSymbol", ["mod+shift+o"]],
  ["desktop.shortcutIdeToggleSidebar", ["mod+b"]],
];

function KeyboardShortcutsDialog(props: { open: () => boolean; onClose: () => void }) {
  const s = useDesktopShell();
  const sections = (): readonly [string, readonly [string, readonly string[]][]][] => [
    [
      t("desktop.shortcutsSectionGeneral"),
      [
        [t("desktop.shortcutQuickJump"), [formatShortcut("mod+k")]],
        [t("desktop.shortcutToggleOrchestrator"), [formatShortcut("mod+j")]],
        [t("desktop.shortcutOpenSettings"), [formatShortcut("mod+,")]],
        [t("desktop.shortcutShowShortcuts"), ["?"]],
      ],
    ],
    [
      t("desktop.shortcutsSectionNavigation"),
      [
        ...DESKTOP_SPACES.filter((sp) => sp.isVisible?.(s) !== false).map(
          (sp): [string, readonly string[]] => [
            t(sp.shortcutLabel),
            ["G", sp.chordKey.toUpperCase()],
          ],
        ),
        [t("desktop.shortcutNewManualTicket"), ["N"]],
        [t("desktop.shortcutMoveBoardCards"), ["J", "K"]],
        [t("desktop.shortcutOpenFocusedCard"), ["Enter"]],
        [t("desktop.shortcutResetSplit"), [t("desktop.keyDoubleClickDivider")]],
      ],
    ],
    [
      t("desktop.shortcutsSectionComposer"),
      [
        [t("desktop.shortcutToggleBuildPlan"), ["Shift", "Tab"]],
        [t("desktop.shortcutVoiceSend"), [formatShortcut("mod+enter")]],
      ],
    ],
    ...(s.permissions.canDevelopProject()
      ? [
          [
            t("desktop.shortcutsSectionIde"),
            IDE_SHORTCUTS.map(([k, keys]): [string, readonly string[]] => [
              t(k),
              keys.map((sc) => formatShortcut(sc)),
            ]),
          ] as [string, readonly [string, readonly string[]][]],
        ]
      : []),
  ];
  return (
    <SettingsDialog
      open={props.open()}
      title={t("desktop.keyboardShortcuts")}
      subtitle={t("desktop.shortcutsSubtitle")}
      onClose={props.onClose}
    >
      <div class="shortcuts-list grid gap-4">
        <For each={sections()} keyed={([title]) => title}>
          {(section) => (
            <section class="grid gap-1">
              <h3 class="m-0 px-2 font-sans text-[var(--text-2xs)] font-semibold uppercase tracking-[var(--tracking-wide)] text-ink-faint">
                {section()[0]}
              </h3>
              <ul class="m-0 grid list-none divide-y divide-line-subtle border-y border-line-subtle p-0">
                <For each={section()[1]} keyed={([label]) => label}>
                  {(entry) => (
                    <li class="shortcuts-row flex items-center justify-between gap-3 px-2 py-2 text-sm text-ink">
                      <span>{entry()[0]}</span>
                      <span class="shortcuts-keys inline-flex flex-none items-center gap-1">
                        <For each={entry()[1]}>
                          {(key) => (
                            <kbd class="inline-flex h-[22px] min-w-[22px] items-center justify-center rounded-xs border border-line-default bg-chrome px-1.5 font-mono text-[var(--text-2xs)] font-semibold leading-none tracking-[var(--tracking-wide)] text-ink-soft">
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

const isEditorFocused = (sel: string) =>
  Boolean(document.activeElement instanceof HTMLElement && document.activeElement.closest(sel));

export function KabiroDesktopShell(props: {
  attachmentLimits?: BootstrapAttachmentLimits | undefined;
}) {
  const s = useDesktopShell();
  const [commandPaletteOpen, setCommandPaletteOpen] = createSignal(false);
  const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
  const [gChordActive, setGChordActive] = createSignal(false);
  let [pulseTimer, chordTimer, seenInboxKeys] = [
    undefined as ReturnType<typeof setTimeout> | undefined,
    undefined as ReturnType<typeof setTimeout> | undefined,
    undefined as Set<string> | undefined,
  ];
  const clearChord = () => {
    setGChordActive(false);
    clearTimeout(chordTimer);
    chordTimer = undefined;
  };
  onCleanup(() => {
    clearTimeout(pulseTimer);
    clearChord();
  });

  createChangeEffect(
    () => {
      const scope = s.conversationScopeKey();
      const busy =
        s.presentation.conversationMode() === "build"
          ? s.presentation.agentTurnBusy(s.presentation.threadChange()?.id ?? s.assistantTicketID())
          : s.assistantPending();
      return [
        scope,
        busy,
        s.composerQueue.editingId(scope) !== undefined,
        s.composerQueue.isDraining(scope),
        s.composerQueue.items(scope).length,
      ] as const;
    },
    ([scope, busy, isEditing, draining, count]) => {
      if (busy || isEditing || draining || count === 0) return;
      const next = s.composerQueue.popNext(scope);
      if (!next) return;
      if (
        !next.isBuild &&
        next.targetTicketId !== undefined &&
        next.targetTicketId !== (s.assistantTicketID() ?? null)
      )
        s.setStore((st) => {
          st.chatTarget = next.targetTicketId
            ? { kind: "ticket", ticketID: next.targetTicketId }
            : { kind: "orchestrator" };
        });
      void dispatchQueuedMessage(s, next);
    },
  );

  const emitInboxPulse = (
    top: NonNullable<ReturnType<typeof s.inbox.client.view>>["items"][number],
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
    if (
      !untrack(s.windowState.agentOpen) &&
      ["settings", "trash", "ide"].includes(untrack(s.windowState.desktopSpace))
    ) {
      (isReview ? notify.success : notify.info)(title, {
        id: `kabiro:inbox:${top.id}`,
        description: subtitle,
        duration: 6_000,
        dismissible: true,
        action: {
          label: t("desktop.openNotificationAction"),
          onAction: () => void s.inbox.openCrossProject(top),
        },
        meta: { icon: isReview ? "check" : "agent", badge, role: "status" },
      });
      return;
    }
    const pulseID = `${top.id}:${top.eventId}`;
    s.setStore((st) => {
      st.islandNotification = {
        id: pulseID,
        title,
        subtitle,
        tone: isReview ? "success" : "info",
        badge,
        onOpen: () => void s.inbox.openCrossProject(top),
      };
    });
    clearTimeout(pulseTimer);
    pulseTimer = setTimeout(() => {
      s.setStore((st) => {
        if (st.islandNotification?.id === pulseID) st.islandNotification = undefined;
      });
    }, 6_000);
  };

  createChangeEffect(s.inbox.client.view, (inboxView) => {
    if (!inboxView) return;
    const items = inboxView.items.filter((i) => i.needsAction);
    if (!seenInboxKeys) {
      seenInboxKeys = new Set(items.map((i) => `${i.id}:${i.eventId}`));
      return;
    }
    const pid = untrack(s.selectedProjectID);
    const fresh = selectNewInboxNotifications(items, seenInboxKeys, {
      chatOpen: untrack(s.windowState.agentOpen),
      assistantTicketID: untrack(s.assistantTicketID),
      selectedProjectID: pid,
      chatTargetKind: untrack(() => s.store.chatTarget.kind),
    });
    for (const i of items) seenInboxKeys.add(`${i.id}:${i.eventId}`);
    if (fresh[0]) emitInboxPulse(fresh[0], pid);
  });

  const resolveLocalContext = () => {
    const activeTicket = s.windowState.desktopSpace() === "ticket" ? s.detail()?.ticket : undefined;
    return resolveLocalConnectContext({
      projectID: s.selectedProjectID(),
      userID: s.bootstrap.session.user.id,
      canDevelop: s.permissions.canDevelopProject(),
      ticket: activeTicket,
      change: activeTicket ? s.presentation.selectedChange() : undefined,
      attempts: s.attempts(),
    });
  };

  const setupVisible = () => s.projectSetup?.visible() === true;
  const closeSetup = () => {
    s.projectSetup?.show(false);
    if (!s.projectSetup?.pending()) s.projectSetup?.clear();
  };
  const anyModal = () =>
    commandPaletteOpen() ||
    shortcutsOpen() ||
    setupVisible() ||
    localConnectState().open ||
    hasOpenDialog();
  const navEnabled = () => s.windowState.activeMenu() === "none" && !anyModal();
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
      s.windowState.closeMenus();
      setShortcutsOpen(false);
      if (setupVisible()) closeSetup();
      if (localConnectState().open) closeLocalConnect();
      setCommandPaletteOpen((o) => !o);
    },
    true,
    () => !isEditorFocused(".xterm, .monaco-editor"),
  );
  bind(
    "mod+j",
    () => void s.commands.space.openOrchestrator(true, { toggle: true }),
    true,
    () => !anyModal() && !isEditorFocused(".xterm"),
  );
  bind(
    "mod+, ctrl+,",
    () => s.nav.openSettings(),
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
  for (const sp of DESKTOP_SPACES)
    bind(
      sp.chordKey,
      () => sp.isAvailable(s) && sp.open(s),
      false,
      () => navEnabled() && gChordActive(),
    );

  const activeScopeID = () => {
    const space = s.windowState.desktopSpace();
    return space === "ide"
      ? (s.panes.ide()?.id ?? "")
      : space === "preview"
        ? (s.panes.preview()?.id ?? "")
        : (s.windowState.activeDraftID() ?? "");
  };

  return (
    <AttachmentProvider
      projectId={s.selectedProjectID()}
      scopeKey={`${s.selectedProjectID() ?? "none"}:${s.selectedTicketID() ?? "none"}:${s.conversationScopeKey()}:${activeScopeID()}`}
      limits={props.attachmentLimits}
    >
      <MentionSupport
        projectID={s.selectedProjectID()}
        sharedTicket={Boolean(s.assistantTicketID())}
      >
        <main
          class="kabiro-desktop"
          data-background={s.windowState.desktopBackgroundKey()}
          data-space={s.windowState.desktopSpace()}
          data-chat-docked={s.windowState.agentOpen() ? "true" : undefined}
        >
          <h1 class="sr-only">{t("desktop.kabiroWorkspaceHeading")}</h1>
          <Show when={!s.windowState.workspaceVisible()}>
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
            queries={[
              s.planning.projectsQuery,
              ...(s.selectedProjectID() ? [s.planning.boardQuery] : []),
            ]}
            readError={s.syncError()}
            onRetry={s.refreshServerState}
          />
          <KabiroToastHost />
          <Show when={!s.windowState.agentOpen() || s.windowState.narrowViewport()}>
            <TopDock variant="rail" onOpenShortcuts={() => setShortcutsOpen(true)} />
          </Show>
          <DesktopStage onOpenShortcuts={() => setShortcutsOpen(true)} />
          <KabiroIsland
            hiddenForModal={
              commandPaletteOpen() || shortcutsOpen() || setupVisible() || localConnectState().open
            }
          />
          <Show when={commandPaletteOpen()}>
            <Loading fallback={null}>
              <CommandPalette
                open={commandPaletteOpen()}
                onClose={() => setCommandPaletteOpen(false)}
                onOpenLocalConnect={() =>
                  void resolveLocalContext().then((ctx) =>
                    openLocalConnect({
                      ...ctx,
                      label: ctx.ticketTitle ?? s.board.selectedProject()?.name,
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
          <Show when={setupVisible() && s.projectSetup ? s.projectSetup : undefined}>
            {(setup) => (
              <Loading fallback={null}>
                <SettingsDialog
                  open={setupVisible()}
                  title={t("desktop.newProjectTitle")}
                  subtitle={t("desktop.projectSetupNewSubtitle")}
                  wide
                  onClose={closeSetup}
                >
                  <ProjectSetupPanel
                    setup={setup()}
                    onCancel={closeSetup}
                    onSettings={() => {
                      s.nav.openSettings();
                      closeSetup();
                    }}
                    onProject={(id) => {
                      closeSetup();
                      s.nav.selectProject(id);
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
