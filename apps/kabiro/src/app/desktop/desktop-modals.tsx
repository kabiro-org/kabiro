import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { For, onSettled, Show, untrack } from "solid-js";
import type { Change, Ticket } from "../../coding/change/contracts";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import { deriveWorkspaceID } from "../../coding/workspace/client";
import type { InboxItem } from "../../planning/inbox/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { type createProjectSetupInteraction, ProjectSetupPanel } from "../../platform/setup/panel";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { unavailableLink } from "../navigation/desktop";
import { createChangeEffect } from "../realtime/reads";
import { PlanningSyncStatus } from "../realtime/sync-status";
import { selectNewInboxNotifications } from "../ui/client";
import { SettingsDialog } from "../ui/settings-dialog";
import { KabiroToastHost, notify } from "../ui/toast";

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
              ? (setup().draft()?.name ?? t("common.projectSetup"))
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

const NAV_PENDING_TOAST_ID = "kabiro:nav-pending";
const NAV_FAILURE_TOAST_ID = "kabiro:nav-failure";
const DESKTOP_ERROR_TOAST_ID = "kabiro:desktop-error";

function localizeInboxSystemText(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "Confirm proposed requirements") return t("common.inboxConfirmRequirements");
  if (trimmed === "Answer the Agent’s question") return t("common.inboxAnswerQuestion");
  if (trimmed === "Review the technical design") return t("common.inboxReviewDesign");
  if (
    trimmed === "Technical planning is complete. Review the design before approving implementation."
  )
    return t("common.inboxReviewDesignPreview");
  return trimmed;
}

function showInboxNotificationToast(
  item: InboxItem,
  selectedProjectID: string | undefined,
  onOpenInboxItem?: ((item: InboxItem) => void | Promise<void>) | undefined,
) {
  const isReview = item.target === "review";
  const ref = item.ticketId ? ticketReference(item.ticketId) : undefined;
  const isOtherProject = Boolean(selectedProjectID && item.projectId !== selectedProjectID);
  const badge = isOtherProject ? (ref ? `${item.projectName} · ${ref}` : item.projectName) : ref;
  const title = localizeInboxSystemText(item.title) || item.ticketTitle.trim();
  const description =
    localizeInboxSystemText(item.preview) ||
    (isReview ? t("desktop.notificationReadyForReview") : t("desktop.notificationNeedsInput"));
  const options = {
    id: `kabiro:inbox:${item.id}`,
    description,
    duration: 8_000,
    dismissible: true,
    action: onOpenInboxItem
      ? {
          label: t("desktop.openNotificationAction"),
          onAction: () => onOpenInboxItem(item),
        }
      : undefined,
    meta: {
      icon: isReview ? ("check" as const) : ("agent" as const),
      badge,
      role: "status" as const,
    },
  };
  if (isReview) notify.success(title, options);
  else notify.info(title, options);
}

export function DesktopNotices(props: {
  selectedProjectID?: (() => string | undefined) | undefined;
  pendingNavigation: () => boolean;
  navigationFailure: () => string | undefined;
  onRetryNavigation: () => void;
  error: () => string;
  onDismissError?: (() => void) | undefined;
  syncQueries: () => SyncQueries;
  syncError: () => string;
  onRetrySync: () => Promise<void>;
  needsYouItems?: (() => readonly InboxItem[]) | undefined;
  chatOpen?: (() => boolean) | undefined;
  chatTargetKind?: (() => "orchestrator" | "ticket" | "coding") | undefined;
  assistantTicketID?: (() => string | undefined) | undefined;
  onOpenInboxItem?: ((item: InboxItem) => void | Promise<void>) | undefined;
}) {
  createChangeEffect(
    () => props.pendingNavigation(),
    (pending) => {
      if (!pending) {
        notify.dismiss(NAV_PENDING_TOAST_ID);
        return;
      }
      notify.loading(t("desktop.openingLinkedView"), {
        id: NAV_PENDING_TOAST_ID,
        duration: Infinity,
        dismissible: false,
        meta: {
          role: "status",
          className: "sync-notice",
          transient: true,
        },
      });
    },
  );

  createChangeEffect(
    () => props.navigationFailure(),
    (failure) => {
      if (!failure) {
        notify.dismiss(NAV_FAILURE_TOAST_ID);
        return;
      }
      const message =
        !failure || failure === unavailableLink ? t("desktop.unavailableLink") : failure;
      notify.error(message, {
        id: NAV_FAILURE_TOAST_ID,
        duration: Infinity,
        dismissible: true,
        action: {
          label: t("desktop.retryLink"),
          onAction: () => props.onRetryNavigation(),
        },
        meta: {
          role: "alert",
          className: "sync-notice",
        },
      });
    },
  );

  createChangeEffect(
    () => props.error(),
    (rawError) => {
      const cleaned = rawError ? plainErrorMessage(rawError) : "";
      if (!cleaned) {
        notify.dismiss(DESKTOP_ERROR_TOAST_ID);
        return;
      }
      notify.error(cleaned, {
        id: DESKTOP_ERROR_TOAST_ID,
        duration: 7_500,
        dismissible: true,
        onDismiss: () => props.onDismissError?.(),
        meta: {
          role: "alert",
          className: "error-toast",
        },
      });
    },
  );

  // Surface live agent changes / orchestrator input requests across all projects
  // without replaying already-present items on initial load.
  let baselinePrimed = false;
  const seenInboxKeys = new Set<string>();

  const emptyInboxItems: readonly InboxItem[] = [];

  createChangeEffect(
    () => props.needsYouItems?.() ?? emptyInboxItems,
    (items) => {
      if (!baselinePrimed) {
        for (const item of items) seenInboxKeys.add(`${item.id}:${item.eventId}`);
        baselinePrimed = true;
        return;
      }
      const projectID = untrack(() => props.selectedProjectID?.());
      const fresh = selectNewInboxNotifications(items, seenInboxKeys, {
        chatOpen: untrack(() => props.chatOpen?.() ?? false),
        assistantTicketID: untrack(() => props.assistantTicketID?.()),
        selectedProjectID: projectID,
        chatTargetKind: untrack(() => props.chatTargetKind?.()),
      });
      for (const item of items) seenInboxKeys.add(`${item.id}:${item.eventId}`);
      for (const item of fresh.slice(0, 3)) {
        showInboxNotificationToast(item, projectID, props.onOpenInboxItem);
      }
    },
  );

  onSettled(() => () => {
    notify.dismiss(NAV_PENDING_TOAST_ID);
    notify.dismiss(NAV_FAILURE_TOAST_ID);
    notify.dismiss(DESKTOP_ERROR_TOAST_ID);
  });

  return (
    <>
      <PlanningSyncStatus
        queries={props.syncQueries()}
        readError={props.syncError()}
        onRetry={props.onRetrySync}
      />
      <KabiroToastHost />
    </>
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
