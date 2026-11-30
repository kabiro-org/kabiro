import { type ComponentProps, For, Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { SaveFeedback } from "../ui/feedback";
import { WorkspaceActionBar } from "../ui/workspace-actions";

type SaveFeedbackState = ComponentProps<typeof SaveFeedback>["state"];

import type {
  AvailableWorkspace,
  CollaborationState,
  SharingMember,
} from "./workspace-sharing-state";

export function WorkspaceSharingToolbar(props: {
  workspaceID: string | undefined;
  userID: string;
  available: AvailableWorkspace[];
  collaboration: CollaborationState | undefined;
  statusText: string;
  busy: boolean;
  actionUnavailable: string;
  submissionUnavailable: string;
  accessError: string;
  alertMessage: string;
  dialogOpen: boolean;
  submitted: string;
  openerRef: (element: HTMLButtonElement) => void;
  onSelectWorkspace: (workspaceID: string) => void;
  onManage: () => void;
  onEnableCollaboration: () => void;
  onSubmitCheckout: () => void;
}) {
  return (
    <>
      <WorkspaceActionBar
        label={t("workspace.sharingBarLabel")}
        leading={
          <label class="workspace-sharing-choice inline-flex items-center gap-2 min-w-0 text-ink-muted text-xs font-medium max-[600px]:flex-wrap">
            {t("workspace.sharingWorkspaceLabel")}
            <select
              class="max-w-64 min-h-7 px-2 py-0.5 border-line-subtle rounded-xs bg-card text-xs font-medium max-[600px]:max-w-48 pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:text-lg"
              aria-label={t("workspace.sharingChooseAria")}
              value={props.workspaceID ?? ""}
              disabled={props.busy}
              onChange={(event) => props.onSelectWorkspace(event.currentTarget.value)}
            >
              <option value="" disabled>
                {t("workspace.sharingChoosePlaceholder")}
              </option>
              <For each={props.available} keyed={(row) => row.workspaceID}>
                {(row) => (
                  <option
                    value={row().workspaceID}
                    selected={row().workspaceID === props.workspaceID}
                  >
                    {row().kind === "ticket"
                      ? row().name
                      : row().ownerID === props.userID
                        ? t("workspace.sharingMyWorkspace")
                        : t("workspace.sharingOwnersWorkspace", { name: row().name })}
                  </option>
                )}
              </For>
            </select>
          </label>
        }
        status={
          <span class="workspace-sharing-status inline-flex items-center px-2 py-0.5 border border-line-subtle rounded-pill bg-card text-ink-muted text-xs leading-[var(--leading-label)] empty:hidden">
            {props.statusText}
          </span>
        }
      >
        <Show
          when={
            props.workspaceID &&
            props.collaboration?.kind === "personal" &&
            props.collaboration?.ownerID === props.userID
          }
        >
          <button
            ref={props.openerRef}
            type="button"
            class="workspace-action min-h-7 px-2 py-0.5 rounded-xs text-xs pointer-coarse:min-h-[var(--touch-target)]"
            disabled={props.busy}
            onClick={props.onManage}
          >
            {t("workspace.sharingShareWorkspace")}
          </button>
        </Show>
        <Show
          when={
            props.workspaceID &&
            !props.collaboration?.collaborative &&
            props.collaboration?.kind === "ticket"
          }
        >
          <button
            type="button"
            class="workspace-action min-h-7 px-2 py-0.5 rounded-xs text-xs pointer-coarse:min-h-[var(--touch-target)]"
            disabled={props.busy || Boolean(props.actionUnavailable)}
            title={props.actionUnavailable || undefined}
            aria-describedby={props.actionUnavailable ? "workspace-action-availability" : undefined}
            onClick={props.onEnableCollaboration}
          >
            {t("workspace.sharingEnableSharedEditing")}
          </button>
        </Show>
        <Show when={props.workspaceID && props.collaboration?.kind === "ticket"}>
          <button
            type="button"
            class="workspace-action min-h-7 px-2 py-0.5 rounded-xs text-xs pointer-coarse:min-h-[var(--touch-target)]"
            disabled={props.busy || Boolean(props.submissionUnavailable)}
            title={props.submissionUnavailable || undefined}
            aria-describedby={
              props.submissionUnavailable ? "workspace-action-availability" : undefined
            }
            onClick={props.onSubmitCheckout}
          >
            {t("workspace.sharingSubmitSavedCheckout")}
          </button>
        </Show>
      </WorkspaceActionBar>
      <Show
        when={
          props.workspaceID &&
          (!props.collaboration || props.collaboration?.kind === "ticket") &&
          (props.actionUnavailable || props.submissionUnavailable)
        }
      >
        <p
          id="workspace-action-availability"
          role="status"
          aria-label={t("workspace.sharingActionAvailabilityAria")}
          class="workspace-sharing-error m-0 px-3 py-1.5 border-t border-line-subtle text-ink-muted text-xs leading-[var(--leading-body)]"
        >
          {props.actionUnavailable || props.submissionUnavailable}
          <Show when={props.accessError}> {props.accessError}</Show>
        </p>
      </Show>
      <Show when={props.alertMessage && !props.dialogOpen}>
        <p
          role="alert"
          class="workspace-sharing-error m-0 px-3 py-1.5 border-t border-line-subtle text-danger text-xs leading-[var(--leading-body)]"
        >
          {props.alertMessage}
        </p>
      </Show>
      <Show when={props.submitted}>
        <p
          role="status"
          class="workspace-sharing-error m-0 px-3 py-1.5 border-t border-line-subtle text-ink-muted text-xs leading-[var(--leading-body)]"
        >
          {props.submitted}
        </p>
      </Show>
    </>
  );
}

export function WorkspaceSharingDialog(props: {
  members: SharingMember[];
  busy: boolean;
  saveStatus: SaveFeedbackState;
  alertMessage: string;
  dialogRef: (element: HTMLDialogElement) => void;
  onClose: () => void;
  onDecide: (member: SharingMember, permission: "observe" | "collaborate" | null) => void;
}) {
  return (
    <dialog
      ref={props.dialogRef}
      class="workspace-sharing-dialog w-[min(38rem,calc(100vw-2rem))] max-h-[calc(100dvh-2rem)] overflow-auto p-0 text-ink bg-document border border-line-default rounded-control backdrop:bg-black/30"
      aria-labelledby="workspace-sharing-title"
      onCancel={(event) => {
        event.preventDefault();
        props.onClose();
      }}
    >
      <header class="window-heading flex items-start justify-between gap-4 border-b border-line-subtle px-5 pt-4 pb-3">
        <div class="grid gap-0.5">
          <p class="eyebrow m-0">{t("workspace.sharingPersonalWorkspaceEyebrow")}</p>
          <h2
            id="workspace-sharing-title"
            class="m-0 font-display text-[length:var(--text-window-title)] leading-[1.15] font-normal italic text-ink"
          >
            {t("workspace.sharingShareWorkspace")}
          </h2>
        </div>
        <button
          type="button"
          class="bare-icon"
          aria-label={t("workspace.sharingCloseDialogAria")}
          title={t("workspace.sharingCloseDialogAria")}
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </header>
      <div class="workspace-sharing-body grid gap-3 p-4 [&_p]:m-0">
        <p>{t("workspace.sharingInviteBody")}</p>
        <p>{t("workspace.sharingRemoveWarning")}</p>
        <Show when={props.alertMessage}>
          <p role="alert">{props.alertMessage}</p>
        </Show>
        <Show when={props.members.length} fallback={<p>{t("workspace.sharingNoDevelopers")}</p>}>
          <For each={props.members} keyed={(member) => member.userID}>
            {(member) => (
              <label class="control-field workspace-sharing-member grid grid-cols-[minmax(0,1fr)_minmax(8rem,auto)] items-center gap-3">
                <span>{member().name}</span>
                <select
                  aria-label={t("workspace.sharingAccessForMember", { name: member().name })}
                  data-member-id={member().userID}
                  value={member().permission ?? "private"}
                  disabled={props.busy}
                  onChange={(event) =>
                    props.onDecide(
                      member(),
                      event.currentTarget.value === "private"
                        ? null
                        : (event.currentTarget.value as "observe" | "collaborate"),
                    )
                  }
                >
                  <option value="private">{t("workspace.sharingPermissionNone")}</option>
                  <option value="observe">{t("workspace.sharingPermissionObserve")}</option>
                  <option value="collaborate">{t("workspace.sharingPermissionCollaborate")}</option>
                </select>
              </label>
            )}
          </For>
        </Show>
        <div class="control-actions">
          <SaveFeedback state={props.saveStatus} />
          <button type="button" class="quiet-button" onClick={props.onClose}>
            {t("common.done")}
          </button>
        </div>
      </div>
    </dialog>
  );
}
