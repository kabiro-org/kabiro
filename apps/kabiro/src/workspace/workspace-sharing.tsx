import { createEffect, createSignal, Show, untrack } from "solid-js";
import { plainErrorFor, plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { SettingsDialog } from "../ui/settings-dialog";
import { observeKabiroRead } from "../zero/reads";
import { openLocalConnect } from "./client";
import {
  bindWorkspaceSharingWake,
  decideSharingMember,
  enableSharedCollaboration,
  executeWorkspaceSubmit,
  openManageSharing,
  type PendingSubmitConfirm,
  type SaveFeedbackState,
  type SharingActionHooks,
  startWorkspaceSubmit,
  WORKSPACE_SHARING_READERS,
} from "./workspace-sharing-actions";
import { WorkspaceSharingDialog, WorkspaceSharingToolbar } from "./workspace-sharing-dialog";
import {
  type AvailableWorkspace,
  accessErrorFromAccess,
  actionUnavailableReason,
  beginClosedDialogAction,
  type CollaborationState,
  closeSharingDialog,
  collaborationFromAccess,
  INITIAL_SHARING_DIALOG_STATE,
  isSharingBusy,
  isSharingOpen,
  type PendingWorkspaceSubmission,
  refreshWorkspaceAccess,
  type SharingDialogState,
  settleDialogIdle,
  sharingMembers,
  submissionUnavailableReason,
  type WorkspaceAccessSnapshot,
  workspaceStatusText,
} from "./workspace-sharing-state";

function WorkspaceSharingCompactControls(props: {
  workspaceID: string | undefined;
  userID: string;
  collaboration: CollaborationState | undefined;
  busy: boolean;
  actionUnavailable: string;
  submissionUnavailable: string;
  openerRef: (el: HTMLButtonElement) => void;
  onOpenLocal: () => void;
  onManage: () => void;
  onEnableCollaboration: () => void;
  onSubmitCheckout: () => void;
}) {
  return (
    <>
      <Show when={props.workspaceID}>
        <button
          type="button"
          class="workspace-action min-h-[26px] px-2 py-0 rounded-xs text-xs"
          disabled={props.busy}
          data-tip={t("workspace.localAgentTip")}
          data-tip-speed="quick"
          onClick={() => props.onOpenLocal()}
        >
          {t("workspace.localAgentShortButton")}
        </button>
      </Show>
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
          class="workspace-action min-h-[26px] px-2 py-0 rounded-xs text-xs"
          disabled={props.busy}
          data-tip={t("workspace.sharingShareTip")}
          data-tip-speed="quick"
          onClick={() => props.onManage()}
        >
          {t("workspace.sharingShareShort")}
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
          class="workspace-action min-h-[26px] px-2 py-0 rounded-xs text-xs"
          disabled={props.busy || Boolean(props.actionUnavailable)}
          title={props.actionUnavailable || undefined}
          onClick={() => props.onEnableCollaboration()}
        >
          {t("workspace.sharingShareEditingShort")}
        </button>
      </Show>
      <Show when={props.workspaceID && props.collaboration?.kind === "ticket"}>
        <button
          type="button"
          class="workspace-action min-h-[26px] px-2 py-0 rounded-xs text-xs"
          disabled={props.busy || Boolean(props.submissionUnavailable)}
          title={props.submissionUnavailable || undefined}
          onClick={() => props.onSubmitCheckout()}
        >
          {t("workspace.sharingSubmitCheckoutShort")}
        </button>
      </Show>
    </>
  );
}

function WorkspaceSubmitConfirmDialog(props: {
  pending: PendingSubmitConfirm | undefined;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <SettingsDialog
      open={Boolean(props.pending)}
      title={t("workspace.sharingSubmitConfirmTitle")}
      closeDisabled={props.busy}
      onClose={() => props.onCancel()}
      footer={
        <>
          <button
            type="button"
            class="quiet-button"
            disabled={props.busy}
            onClick={() => props.onCancel()}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            class="primary-button"
            disabled={props.busy}
            onClick={() => props.onConfirm()}
          >
            {t("workspace.sharingSubmitCheckoutShort")}
          </button>
        </>
      }
    >
      <p class="m-0 text-sm text-ink-muted">
        {t("workspace.sharingSubmitConfirm", {
          count: props.pending?.fileCount ?? 0,
        })}
      </p>
    </SettingsDialog>
  );
}

export function WorkspaceSharingBar(props: {
  projectID: string | undefined;
  workspaceID: string | undefined;
  userID: string;
  compact?: boolean | undefined;
  onAvailableWorkspaces?: ((workspaces: readonly AvailableWorkspace[]) => void) | undefined;
  onOpen(workspace: AvailableWorkspace): Promise<void>;
}) {
  const [available, setAvailable] = createSignal<AvailableWorkspace[]>([]);
  const [access, setAccess] = createSignal<WorkspaceAccessSnapshot>({ kind: "loading" });
  const [dialogState, setDialogState] = createSignal<SharingDialogState>(
    INITIAL_SHARING_DIALOG_STATE,
  );
  const [saveStatus, setSaveStatus] = createSignal<SaveFeedbackState>("idle");
  const [listingError, setListingError] = createSignal("");
  const [pendingSubmitConfirm, setPendingSubmitConfirm] = createSignal<PendingSubmitConfirm>();

  let accessGeneration = 0;
  let accessRead = 0;
  let actionGeneration = 0;
  let submission: PendingWorkspaceSubmission | undefined;
  let dialog: HTMLDivElement | undefined;
  let opener: HTMLButtonElement | undefined;

  const collaboration = () => collaborationFromAccess(access());
  const accessError = () => accessErrorFromAccess(access());
  const busy = () => isSharingBusy(dialogState());
  const open = () => isSharingOpen(dialogState());
  const alertMessage = () => dialogState().error || listingError();
  const actionUnavailable = () => actionUnavailableReason(props.workspaceID, access());
  const submissionUnavailable = () => submissionUnavailableReason(props.workspaceID, access());
  const statusText = () => workspaceStatusText(access());

  const openLocal = () => {
    if (!props.workspaceID) return;
    const selected = available().find((row) => row.workspaceID === props.workspaceID);
    openLocalConnect({
      workspaceID: props.workspaceID,
      projectID: props.projectID,
      label: selected?.name,
    });
  };

  function refresh() {
    const [projectID, workspaceID] = untrack(() => [props.projectID, props.workspaceID] as const);
    const generation = accessGeneration;
    const read = ++accessRead;
    return refreshWorkspaceAccess({
      projectID,
      workspaceID,
      isCurrent: () =>
        generation === accessGeneration &&
        read === accessRead &&
        untrack(() => props.projectID === projectID && props.workspaceID === workspaceID),
      readers: WORKSPACE_SHARING_READERS,
      onAvailable: (rows) => {
        setAvailable(rows);
        props.onAvailableWorkspaces?.(rows);
      },
      onListingError: (message) => setListingError(message ? plainErrorMessage(message) : ""),
      onAccess: setAccess,
    });
  }

  const hooks: SharingActionHooks = {
    workspaceID: () => props.workspaceID,
    busy,
    actionUnavailable,
    submissionUnavailable,
    nextToken: () => ++actionGeneration,
    isCurrentAction: (token, workspaceID) =>
      token === actionGeneration && untrack(() => props.workspaceID === workspaceID),
    dialogElement: () => dialog,
    getSubmission: () => submission,
    setSubmission: (next) => {
      submission = next;
    },
    setDialogState,
    setSaveStatus,
    setPendingSubmitConfirm,
    refresh,
  };

  // Zero reactive invalidation whenever workspace/runtime/collaboration state changes (no polling).
  const observed = observeKabiroRead(
    () =>
      props.projectID
        ? { projectId: props.projectID, scope: "lifecycle", resourceId: props.projectID }
        : null,
    async () => {
      await refresh();
    },
  );

  createEffect(
    () => [props.projectID, props.workspaceID] as const,
    ([projectID]) => {
      accessGeneration++;
      accessRead++;
      actionGeneration++;
      setDialogState(INITIAL_SHARING_DIALOG_STATE);
      setSaveStatus("idle");
      setAccess({ kind: "loading" });
      setListingError("");
      setPendingSubmitConfirm(undefined);
      const stopWake = bindWorkspaceSharingWake({
        listenFocus: !observed || !projectID,
        refresh,
        onError: (error) => setDialogState((state) => settleDialogIdle(state, { error })),
      });
      return () => {
        stopWake();
        accessGeneration++;
        actionGeneration++;
      };
    },
  );

  function close() {
    setSaveStatus("idle");
    setDialogState((state) => closeSharingDialog(state));
    opener?.focus();
  }

  function confirmSubmitCheckout() {
    const pending = pendingSubmitConfirm();
    setPendingSubmitConfirm(undefined);
    if (!pending || props.workspaceID !== pending.workspaceID || busy()) return;
    const token = ++actionGeneration;
    setDialogState((state) => beginClosedDialogAction(state, "submitting"));
    void executeWorkspaceSubmit(hooks, pending.workspaceID, token, {
      requestID: crypto.randomUUID(),
      workspaceID: pending.workspaceID,
      expectedHead: pending.head,
      expectedRemoteHead: pending.remoteHead,
      message: "Submit shared Ticket Workspace",
    });
  }

  return (
    <div
      class={
        props.compact
          ? "workspace-sharing-compact inline-flex items-center gap-1"
          : "workspace-sharing-controls col-span-full min-w-0 self-start bg-metadata border-b border-[var(--hairline,var(--line-default))] [&_.workspace-action-bar]:justify-start [&_.workspace-action-bar]:px-3 [&_.workspace-action-bar]:py-1 [&_.workspace-action-bar]:gap-x-3 [&_.workspace-action-bar]:gap-y-1.5 [&_.workspace-action-leading]:flex"
      }
    >
      <Show
        when={props.compact}
        fallback={
          <WorkspaceSharingToolbar
            workspaceID={props.workspaceID}
            userID={props.userID}
            available={available()}
            collaboration={collaboration()}
            statusText={statusText()}
            busy={busy()}
            actionUnavailable={actionUnavailable()}
            submissionUnavailable={submissionUnavailable()}
            accessError={accessError()}
            alertMessage={alertMessage()}
            dialogOpen={open()}
            submitted={dialogState().submitted}
            openerRef={(element) => {
              opener = element;
            }}
            onSelectWorkspace={(workspaceID) => {
              const selected = available().find((row) => row.workspaceID === workspaceID);
              if (selected)
                void props
                  .onOpen(selected)
                  .catch((cause) =>
                    setDialogState((state) =>
                      settleDialogIdle(state, { error: plainErrorFor(cause) }),
                    ),
                  );
            }}
            onManage={() => void openManageSharing(hooks)}
            onEnableCollaboration={() => void enableSharedCollaboration(hooks)}
            onSubmitCheckout={() => void startWorkspaceSubmit(hooks)}
            onOpenLocalIDE={openLocal}
          />
        }
      >
        <WorkspaceSharingCompactControls
          workspaceID={props.workspaceID}
          userID={props.userID}
          collaboration={collaboration()}
          busy={busy()}
          actionUnavailable={actionUnavailable()}
          submissionUnavailable={submissionUnavailable()}
          openerRef={(element) => {
            opener = element;
          }}
          onOpenLocal={openLocal}
          onManage={() => void openManageSharing(hooks)}
          onEnableCollaboration={() => void enableSharedCollaboration(hooks)}
          onSubmitCheckout={() => void startWorkspaceSubmit(hooks)}
        />
      </Show>
      <WorkspaceSharingDialog
        open={open()}
        members={sharingMembers(dialogState())}
        busy={busy()}
        saveStatus={saveStatus()}
        alertMessage={alertMessage()}
        dialogRef={(element) => {
          dialog = element;
        }}
        onClose={close}
        onDecide={(member, permission) => void decideSharingMember(hooks, member, permission)}
      />
      <WorkspaceSubmitConfirmDialog
        pending={pendingSubmitConfirm()}
        busy={busy()}
        onCancel={() => setPendingSubmitConfirm(undefined)}
        onConfirm={confirmSubmitCheckout}
      />
    </div>
  );
}
