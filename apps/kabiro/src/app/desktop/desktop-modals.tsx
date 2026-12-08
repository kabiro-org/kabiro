import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { For, Show } from "solid-js";
import type { Change, Ticket } from "../../coding/change/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { unavailableLink } from "../navigation/desktop";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import { type createProjectSetupInteraction, ProjectSetupPanel } from "../../platform/setup/panel";
import { SettingsDialog } from "../ui/settings-dialog";
import { deriveWorkspaceID } from "../../coding/workspace/client";
import { PlanningSyncStatus } from "../realtime/sync-status";

type SyncQueries = Parameters<typeof PlanningSyncStatus>[0]["queries"];

const TERMINAL_CHANGE_STATES = new Set(["cancelled", "cancelling", "delivering", "delivered"]);

export async function resolveLocalConnectContext(input: {
  projectID: string | undefined;
  userID: string;
  canDevelop: boolean;
  ticket?: Pick<Ticket, "id" | "title"> | undefined;
  change?: Pick<Change, "id" | "state"> | undefined;
  attempts: readonly Pick<RuntimeAttempt, "changeId" | "workspaceId">[];
}) {
  const hasLiveChange = Boolean(
    input.change && input.canDevelop && !TERMINAL_CHANGE_STATES.has(input.change.state),
  );
  const attemptWorkspaceID = input.change
    ? input.attempts.find((attempt) => attempt.changeId === input.change?.id)?.workspaceId
    : undefined;
  const workspaceID =
    hasLiveChange && input.change
      ? (attemptWorkspaceID ?? (await deriveWorkspaceID("ticket", input.change.id)))
      : input.canDevelop && input.projectID
        ? await deriveWorkspaceID("personal", `${input.projectID}:${input.userID}`)
        : undefined;
  return {
    projectID: input.projectID,
    ticketID: input.ticket?.id,
    ticketTitle: input.ticket?.title,
    changeID: hasLiveChange ? input.change?.id : undefined,
    workspaceID,
  };
}

// The header and dock come first in reading order. This control is the first Tab stop and
// moves keyboard focus past them to the first Ticket card, or to the board itself when empty.
function focusBoard(root: ParentNode = document) {
  const board = root.querySelector<HTMLElement>(".kanban-desktop");
  const target =
    board?.querySelector<HTMLElement>(".ticket-card-body, .epic-stack-open") ??
    board?.querySelector<HTMLElement>("button:not(:disabled), [href]") ??
    board;
  target?.focus();
  return target;
}

export function SkipToBoard() {
  return (
    <button type="button" class="skip-to-board quiet-button" onClick={() => focusBoard()}>
      {t("desktop.skipToBoard")}
    </button>
  );
}

export function ProjectSetupDialog(props: {
  setup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  open: () => boolean;
  onClose: () => void;
  onSettings: () => void;
  onProject: (projectID: string) => void;
}) {
  return (
    <Show when={props.setup}>
      {(setup) => (
        <SettingsDialog
          open={props.open()}
          title={
            setup().draft()?.state === "created"
              ? (setup().draft()?.name ?? t("desktop.projectSetupTitle"))
              : t("desktop.newProjectTitle")
          }
          subtitle={
            setup().draft()?.state === "created"
              ? t("desktop.projectSetupCreatingSubtitle")
              : t("desktop.projectSetupNewSubtitle")
          }
          wide
          onClose={props.onClose}
        >
          <ProjectSetupPanel
            setup={setup()}
            onSettings={() => {
              props.onClose();
              props.onSettings();
            }}
            onProject={(projectID) => {
              props.onClose();
              props.onProject(projectID);
            }}
          />
        </SettingsDialog>
      )}
    </Show>
  );
}

export function DesktopMenuBackdrop(props: { open: () => boolean; onClose: () => void }) {
  return (
    <Show when={props.open()}>
      <button
        type="button"
        class="popover-backdrop"
        aria-label={t("desktop.closeMenu")}
        tabindex={-1}
        onClick={() => props.onClose()}
      />
    </Show>
  );
}

export function DesktopNotices(props: {
  onNoticesRef: (element: HTMLDivElement) => void;
  pendingNavigation: () => boolean;
  navigationFailure: () => string | undefined;
  onRetryNavigation: () => void;
  error: () => string;
  onDismissError?: (() => void) | undefined;
  syncQueries: () => SyncQueries;
  syncError: () => string;
  onRetrySync: () => Promise<void>;
}) {
  return (
    <div
      class="desktop-notices pointer-events-none absolute top-[var(--notices-top)] left-1/2 z-[var(--layer-toast)] flex w-[min(var(--notice-max-width),calc(100%-var(--space-8)))] -translate-x-1/2 flex-col gap-2 [--notices-top:calc(var(--desktop-gutter,10px)+env(safe-area-inset-top,0px))] in-[.kabiro-desktop[data-space]]:[--notices-top:calc(var(--desktop-gutter,10px)+var(--top-dock-height,44px)+var(--desktop-gutter,10px)+env(safe-area-inset-top,0px))] [&_.sync-notice_button]:pointer-events-auto"
      ref={(element) => props.onNoticesRef(element)}
    >
      <Show when={props.pendingNavigation()}>
        <div
          class="sync-notice glass-menu flex flex-wrap items-center gap-3 rounded-sm px-3 py-2 text-sm text-ink [&>span]:min-w-0 [&>span]:flex-[1_1_var(--notice-text-min-width)]"
          role="status"
          data-transient
        >
          <span>{t("desktop.openingLinkedView")}</span>
        </div>
      </Show>
      <Show when={props.navigationFailure()}>
        <div
          class="sync-notice glass-menu flex flex-wrap items-center gap-3 rounded-sm px-3 py-2 text-sm text-ink [&>span]:min-w-0 [&>span]:flex-[1_1_var(--notice-text-min-width)] [&>button]:ml-auto [&>button]:shrink-0"
          role="alert"
        >
          <span>{props.navigationFailure() || unavailableLink}</span>
          <button type="button" class="quiet-button" onClick={() => props.onRetryNavigation()}>
            {t("desktop.retryLink")}
          </button>
        </div>
      </Show>
      <Show when={props.error()}>
        <div
          class="error-toast pointer-events-auto flex items-start justify-between gap-2 m-0 rounded-sm border border-line-danger bg-danger-surface px-3 py-2 text-sm leading-[1.6] text-danger shadow-float"
          role="alert"
        >
          <p class="m-0 min-w-0 flex-1 [overflow-wrap:anywhere]">
            {plainErrorMessage(props.error())}
          </p>
          <Show when={props.onDismissError}>
            {(dismiss) => (
              <button
                type="button"
                class="bare-icon -my-0.5 -mr-1 inline-grid size-6 flex-none place-items-center rounded-xs border-0 bg-transparent p-0 text-danger/80 shadow-none hover:bg-[color-mix(in_srgb,var(--color-danger)_12%,transparent)] hover:text-danger"
                aria-label={t("common.dismiss")}
                onClick={() => dismiss()()}
              >
                <span aria-hidden="true">×</span>
              </button>
            )}
          </Show>
        </div>
      </Show>
      <PlanningSyncStatus
        queries={props.syncQueries()}
        readError={props.syncError()}
        onRetry={props.onRetrySync}
      />
    </div>
  );
}

interface ShortcutGroup {
  readonly title: string;
  readonly items: ReadonlyArray<{
    readonly label: string;
    readonly keys: readonly string[];
  }>;
}

export function KeyboardShortcutsDialog(props: { open: () => boolean; onClose: () => void }) {
  const groups = (): readonly ShortcutGroup[] => [
    {
      title: t("desktop.shortcutsGroupNavigation"),
      items: [
        { label: t("desktop.shortcutQuickJump"), keys: [formatShortcut("mod+k")] },
        { label: t("desktop.shortcutToggleOrchestrator"), keys: [formatShortcut("mod+j")] },
        { label: t("desktop.shortcutGoHome"), keys: ["G", "H"] },
        { label: t("desktop.shortcutGoAgents"), keys: ["G", "A"] },
        { label: t("desktop.shortcutGoSystem"), keys: ["G", "S"] },
        { label: t("desktop.shortcutGoWiki"), keys: ["G", "W"] },
        { label: t("desktop.shortcutGoIde"), keys: ["G", "I"] },
        { label: t("desktop.shortcutGoPreview"), keys: ["G", "P"] },
        { label: t("desktop.shortcutOpenSettings"), keys: [formatShortcut("mod+,")] },
      ],
    },
    {
      title: t("desktop.shortcutsGroupTicketsWriting"),
      items: [
        { label: t("desktop.shortcutNewManualTicket"), keys: ["N"] },
        { label: t("desktop.shortcutMoveBoardCards"), keys: ["J", "K"] },
        { label: t("desktop.shortcutOpenFocusedCard"), keys: ["Enter"] },
        { label: t("desktop.shortcutOpenBeside"), keys: ["⌥", t("desktop.keyClick")] },
        { label: t("desktop.shortcutInsertOrVoice"), keys: ["/"] },
        { label: t("desktop.shortcutSendOrQueue"), keys: ["Enter"] },
        { label: t("desktop.shortcutNewLine"), keys: ["Shift", "Enter"] },
      ],
    },
    {
      title: t("desktop.shortcutsGroupPanelsControls"),
      items: [
        { label: t("desktop.shortcutResetSplit"), keys: [t("desktop.keyDoubleClickDivider")] },
        { label: t("desktop.shortcutNavigateMenus"), keys: ["↑", "↓", "Enter"] },
        { label: t("desktop.shortcutDismissPopover"), keys: ["Esc"] },
        { label: t("desktop.shortcutShowShortcuts"), keys: ["?"] },
      ],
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
                  {(item) => (
                    <li class="shortcuts-row flex items-center justify-between gap-3 px-3 py-2 text-sm text-ink">
                      <span>{item.label}</span>
                      <span class="shortcuts-keys inline-flex flex-none items-center gap-1">
                        <For each={item.keys}>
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
