import { type ComponentProps, createEffect, createSignal, For, Show, untrack } from "solid-js";
import { plainErrorFor, plainErrorMessage } from "../../shared/command-error";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { serverCall } from "../../platform/server-functions/result";
import { getRuntimeAttempts } from "../../platform/server-functions/runtime";
import {
  enableWorkspaceCollaboration,
  getAvailableWorkspaces,
  getWorkspaceCollaboration,
  getWorkspaceSharing,
  getWorkspaceSource,
  inspectWorkspaceSubmission,
  shareWorkspace,
  submitWorkspace,
} from "../../platform/server-functions/workspaces";
import { getChangeWriterStatus } from "../../platform/server-functions/writer";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "../../app/ui/dialog";
import { SaveFeedback } from "../../app/ui/feedback";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { WorkspaceActionBar } from "../../app/ui/workspace-actions";
import { observeKabiroRead } from "../../app/realtime/reads";
import { openLocalConnect } from "./client";
import {
  type AvailableWorkspace,
  accessErrorFromAccess,
  actionUnavailableReason,
  beginClosedDialogAction,
  beginMemberDecision,
  type CollaborationState,
  closeSharingDialog,
  collaborationFromAccess,
  finishMemberDecision,
  INITIAL_SHARING_DIALOG_STATE,
  isSharingBusy,
  isSharingOpen,
  openSharingDialog,
  type PendingWorkspaceSubmission,
  refreshWorkspaceAccess,
  type SharingDialogState,
  type SharingMember,
  settleDialogIdle,
  sharingMembers,
  submissionUnavailableReason,
  type WorkspaceAccessSnapshot,
  workspaceStatusText,
} from "./workspace-sharing-state";

type SaveFeedbackState = ComponentProps<typeof SaveFeedback>["state"];
type PendingSubmitConfirm = {
  workspaceID: string;
  fileCount: number;
  head: string;
  remoteHead: string;
};

const WORKSPACE_SHARING_READERS = {
  readAvailable: (projectID: string, signal: AbortSignal) =>
    serverCall(getAvailableWorkspaces({ signal, data: [projectID] })),
  readCollaboration: (workspaceID: string, signal: AbortSignal) =>
    serverCall(getWorkspaceCollaboration({ signal, data: [workspaceID] })),
  readSource: (workspaceID: string, signal: AbortSignal) =>
    serverCall(getWorkspaceSource({ signal, data: [workspaceID] })),
  readAttempts: (projectID: string, signal: AbortSignal) =>
    serverCall(getRuntimeAttempts({ signal, data: [projectID] })),
  readWriter: (changeID: string, signal: AbortSignal) =>
    serverCall(getChangeWriterStatus({ signal, data: [changeID] })),
};

const errorOrFallback = (cause: unknown, fallback: string) =>
  cause instanceof Error ? plainErrorMessage(cause.message) : fallback;

function WorkspaceSharingButtons(props: {
  compact: boolean;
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
  const btnClass = () =>
    props.compact
      ? "workspace-action min-h-[26px] px-2 py-0 rounded-xs text-xs"
      : "workspace-action min-h-7 px-2 py-0.5 rounded-xs text-xs pointer-coarse:min-h-[var(--touch-target)]";
  return (
    <>
      <Show when={props.workspaceID}>
        <button
          type="button"
          class={btnClass()}
          disabled={props.busy}
          data-tip={props.compact ? t("workspace.localAgentTip") : undefined}
          data-tip-speed={props.compact ? "quick" : undefined}
          onClick={props.onOpenLocal}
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
          class={btnClass()}
          disabled={props.busy}
          data-tip={props.compact ? t("workspace.sharingShareTip") : undefined}
          data-tip-speed={props.compact ? "quick" : undefined}
          onClick={props.onManage}
        >
          {props.compact ? t("workspace.sharingShareShort") : t("workspace.sharingShareWorkspace")}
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
          class={btnClass()}
          disabled={props.busy || Boolean(props.actionUnavailable)}
          title={props.actionUnavailable || undefined}
          aria-describedby={
            !props.compact && props.actionUnavailable ? "workspace-action-availability" : undefined
          }
          onClick={props.onEnableCollaboration}
        >
          {props.compact
            ? t("workspace.sharingShareEditingShort")
            : t("workspace.sharingEnableSharedEditing")}
        </button>
      </Show>
      <Show when={props.workspaceID && props.collaboration?.kind === "ticket"}>
        <button
          type="button"
          class={btnClass()}
          disabled={props.busy || Boolean(props.submissionUnavailable)}
          title={props.submissionUnavailable || undefined}
          aria-describedby={
            !props.compact && props.submissionUnavailable
              ? "workspace-action-availability"
              : undefined
          }
          onClick={props.onSubmitCheckout}
        >
          {props.compact
            ? t("workspace.sharingSubmitCheckoutShort")
            : t("workspace.sharingSubmitSavedCheckout")}
        </button>
      </Show>
    </>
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
  const isCurrentAction = (token: number, workspaceID: string) =>
    token === actionGeneration && untrack(() => props.workspaceID === workspaceID);

  const openLocal = () => {
    if (!props.workspaceID) return;
    openLocalConnect({
      workspaceID: props.workspaceID,
      projectID: props.projectID,
      label: available().find((row) => row.workspaceID === props.workspaceID)?.name,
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

  async function openManage() {
    const workspaceID = props.workspaceID;
    if (!workspaceID || busy()) return;
    const token = ++actionGeneration;
    setSaveStatus("idle");
    setDialogState((state) => beginClosedDialogAction(state, "opening"));
    try {
      const value = await serverCall(getWorkspaceSharing({ data: [workspaceID] }));
      if (isCurrentAction(token, workspaceID))
        setDialogState((state) => openSharingDialog(state, value));
    } catch (cause) {
      if (isCurrentAction(token, workspaceID))
        setDialogState((state) =>
          settleDialogIdle(state, {
            error: errorOrFallback(cause, t("workspace.sharingCouldNotOpen")),
          }),
        );
    }
  }

  async function decideMember(member: SharingMember, permission: "observe" | "collaborate" | null) {
    const workspaceID = props.workspaceID;
    if (!workspaceID || busy()) return;
    const token = ++actionGeneration;
    const focused = document.activeElement;
    setSaveStatus("saving");
    setDialogState(beginMemberDecision);
    try {
      await serverCall(
        shareWorkspace({
          data: [
            {
              commandID: crypto.randomUUID(),
              workspaceID,
              userID: member.userID,
              permission,
              expectedVersion: member.version,
            },
          ],
        }),
      );
      const value = await serverCall(getWorkspaceSharing({ data: [workspaceID] }));
      if (!isCurrentAction(token, workspaceID)) return;
      setDialogState((state) => finishMemberDecision(state, value));
      setSaveStatus("saved");
      requestAnimationFrame(() => {
        if (isCurrentAction(token, workspaceID) && focused && !focused.isConnected)
          dialog?.querySelector<HTMLElement>(`[data-member-id="${member.userID}"]`)?.focus();
      });
      await refresh();
    } catch (cause) {
      if (isCurrentAction(token, workspaceID)) {
        setSaveStatus("idle");
        setDialogState((state) =>
          settleDialogIdle(state, {
            error: errorOrFallback(cause, t("workspace.sharingOutcomeUnconfirmed")),
          }),
        );
      }
    }
  }

  async function enableCollaboration() {
    const id = props.workspaceID;
    if (!id || busy() || actionUnavailable()) return;
    const token = ++actionGeneration;
    setDialogState((state) => beginClosedDialogAction(state, "enabling"));
    try {
      await serverCall(enableWorkspaceCollaboration({ data: [id, crypto.randomUUID()] }));
      if (isCurrentAction(token, id)) {
        await refresh();
        if (isCurrentAction(token, id)) setDialogState((state) => settleDialogIdle(state));
      }
    } catch (cause) {
      if (isCurrentAction(token, id))
        setDialogState((state) => settleDialogIdle(state, { error: plainErrorFor(cause) }));
    }
  }

  async function executeSubmit(
    id: string,
    token: number,
    nextSubmission: PendingWorkspaceSubmission,
  ) {
    submission = nextSubmission;
    try {
      const result = await serverCall(submitWorkspace({ data: [nextSubmission] }));
      if (result.state === "succeeded" || result.state === "failed") submission = undefined;
      if (!isCurrentAction(token, id)) return;
      setDialogState((state) =>
        settleDialogIdle(state, {
          submitted:
            result.state === "succeeded"
              ? t("workspace.sharingSubmittedSuccess")
              : t("workspace.sharingSubmittedState", { state: result.state }),
        }),
      );
      void refresh();
    } catch (cause) {
      if (isCurrentAction(token, id))
        setDialogState((state) =>
          settleDialogIdle(state, {
            error: errorOrFallback(cause, t("workspace.sharingSubmissionUnconfirmed")),
          }),
        );
    }
  }

  async function startSubmit() {
    const id = props.workspaceID;
    if (!id || busy() || submissionUnavailable()) return;
    const token = ++actionGeneration;
    setDialogState((state) => beginClosedDialogAction(state, "submitting"));
    if (submission && submission.workspaceID === id) {
      await executeSubmit(id, token, submission);
      return;
    }
    try {
      const observedSubmission = await serverCall(inspectWorkspaceSubmission({ data: [id] }));
      if (!isCurrentAction(token, id)) return;
      setDialogState((state) => settleDialogIdle(state));
      setPendingSubmitConfirm({
        workspaceID: id,
        fileCount: observedSubmission.files.length,
        head: observedSubmission.head,
        remoteHead: observedSubmission.remoteHead,
      });
    } catch (cause) {
      if (isCurrentAction(token, id))
        setDialogState((state) =>
          settleDialogIdle(state, {
            error: errorOrFallback(cause, t("workspace.sharingSubmissionUnconfirmed")),
          }),
        );
    }
  }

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
      let active = true;
      let lastWakeAt = 0;
      const read = () => {
        if (!active || document.hidden) return;
        void refresh().catch((cause) => {
          if (active)
            setDialogState((state) =>
              settleDialogIdle(state, {
                error: errorOrFallback(cause, t("workspace.sharingAccessUnavailable")),
              }),
            );
        });
      };
      const onWake = () => {
        if (document.hidden || Date.now() - lastWakeAt < 500) return;
        lastWakeAt = Date.now();
        read();
      };
      read();
      const listenFocus = !observed || !projectID;
      if (listenFocus) {
        document.addEventListener("visibilitychange", onWake);
        window.addEventListener("focus", onWake);
      }
      return () => {
        active = false;
        if (listenFocus) {
          document.removeEventListener("visibilitychange", onWake);
          window.removeEventListener("focus", onWake);
        }
        accessGeneration++;
        actionGeneration++;
      };
    },
  );

  const buttons = (compact: boolean) => (
    <WorkspaceSharingButtons
      compact={compact}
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
      onManage={() => void openManage()}
      onEnableCollaboration={() => void enableCollaboration()}
      onSubmitCheckout={() => void startSubmit()}
    />
  );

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
          <>
            <WorkspaceActionBar
              label={t("workspace.sharingBarLabel")}
              leading={
                <div class="workspace-sharing-choice inline-flex items-center gap-2 min-w-0 text-ink-muted text-xs font-medium max-[600px]:flex-wrap">
                  <span>{t("workspace.sharingWorkspaceLabel")}</span>
                  <ChoiceSelect
                    class="max-w-64 min-h-7! px-2! py-0.5! border-line-subtle rounded-xs bg-card! text-xs font-medium max-[600px]:max-w-48 pointer-coarse:min-h-[var(--touch-target)]! pointer-coarse:text-lg"
                    aria-label={t("workspace.sharingChooseAria")}
                    value={props.workspaceID ?? ""}
                    placeholder={t("workspace.sharingChoosePlaceholder")}
                    disabled={busy()}
                    options={available().map((row) => ({
                      value: row.workspaceID,
                      label:
                        row.kind === "ticket"
                          ? row.name
                          : row.ownerID === props.userID
                            ? t("workspace.sharingMyWorkspace")
                            : t("workspace.sharingOwnersWorkspace", { name: row.name }),
                    }))}
                    onChange={(workspaceID) => {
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
                  />
                </div>
              }
              status={
                <span class="workspace-sharing-status inline-flex items-center px-2 py-0.5 border border-line-subtle rounded-pill bg-card text-ink-muted text-xs leading-[var(--leading-label)] empty:hidden">
                  {workspaceStatusText(access())}
                </span>
              }
            >
              {buttons(false)}
            </WorkspaceActionBar>
            <Show
              when={
                props.workspaceID &&
                (!collaboration() || collaboration()?.kind === "ticket") &&
                (actionUnavailable() || submissionUnavailable())
              }
            >
              <p
                id="workspace-action-availability"
                role="status"
                aria-label={t("workspace.sharingActionAvailabilityAria")}
                class="workspace-sharing-error m-0 px-3 py-1.5 border-t border-line-subtle text-ink-muted text-xs leading-[var(--leading-body)]"
              >
                {actionUnavailable() || submissionUnavailable()}
                <Show when={accessError()}> {accessError()}</Show>
              </p>
            </Show>
            <Show when={alertMessage() && !open()}>
              <p
                role="alert"
                class="workspace-sharing-error m-0 px-3 py-1.5 border-t border-line-subtle text-danger text-xs leading-[var(--leading-body)]"
              >
                {alertMessage()}
              </p>
            </Show>
            <Show when={dialogState().submitted}>
              <p
                role="status"
                class="workspace-sharing-error m-0 px-3 py-1.5 border-t border-line-subtle text-ink-muted text-xs leading-[var(--leading-body)]"
              >
                {dialogState().submitted}
              </p>
            </Show>
          </>
        }
      >
        {buttons(true)}
      </Show>
      <Dialog
        open={open()}
        onOpenChange={(next) => {
          if (!next) {
            setSaveStatus("idle");
            setDialogState(closeSharingDialog);
            opener?.focus();
          }
        }}
      >
        <DialogBackdrop class="bg-black/30" />
        <DialogContent
          ref={(element) => {
            dialog = element;
          }}
          class="workspace-sharing-dialog w-[min(38rem,calc(100vw-2rem))] max-h-[calc(100dvh-2rem)] overflow-auto p-0 text-ink bg-document border border-line-default rounded-control"
        >
          <header class="window-heading flex items-start justify-between gap-4 border-b border-line-subtle px-5 pt-4 pb-3">
            <div class="grid gap-0.5">
              <p class="eyebrow m-0">{t("workspace.sharingPersonalWorkspaceEyebrow")}</p>
              <DialogTitle
                id="workspace-sharing-title"
                class="m-0 font-display text-[length:var(--text-window-title)] leading-[1.15] font-normal italic text-ink"
              >
                {t("workspace.sharingShareWorkspace")}
              </DialogTitle>
            </div>
            <DialogClose
              class="bare-icon"
              aria-label={t("workspace.sharingCloseDialogAria")}
              title={t("workspace.sharingCloseDialogAria")}
            >
              <Icon name="close" />
            </DialogClose>
          </header>
          <div class="workspace-sharing-body grid gap-3 p-4 [&_p]:m-0">
            <p>{t("workspace.sharingInviteBody")}</p>
            <p>{t("workspace.sharingRemoveWarning")}</p>
            <Show when={alertMessage()}>
              <p role="alert">{alertMessage()}</p>
            </Show>
            <Show
              when={sharingMembers(dialogState()).length}
              fallback={<p>{t("workspace.sharingNoDevelopers")}</p>}
            >
              <For each={sharingMembers(dialogState())} keyed={(member) => member.userID}>
                {(member) => (
                  <div class="control-field workspace-sharing-member grid grid-cols-[minmax(0,1fr)_minmax(8rem,auto)] items-center gap-3">
                    <span>{member().name}</span>
                    <ChoiceSelect
                      aria-label={t("workspace.sharingAccessForMember", { name: member().name })}
                      triggerDataAttributes={{ "data-member-id": member().userID }}
                      value={member().permission ?? "private"}
                      disabled={busy()}
                      options={[
                        { value: "private", label: t("workspace.sharingPermissionNone") },
                        { value: "observe", label: t("workspace.sharingPermissionObserve") },
                        {
                          value: "collaborate",
                          label: t("workspace.sharingPermissionCollaborate"),
                        },
                      ]}
                      onChange={(value) =>
                        void decideMember(
                          member(),
                          value === "private" ? null : (value as "observe" | "collaborate"),
                        )
                      }
                    />
                  </div>
                )}
              </For>
            </Show>
            <div class="control-actions">
              <SaveFeedback state={saveStatus()} />
              <DialogClose class="quiet-button">{t("common.done")}</DialogClose>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <SettingsDialog
        open={Boolean(pendingSubmitConfirm())}
        title={t("workspace.sharingSubmitConfirmTitle")}
        closeDisabled={busy()}
        onClose={() => setPendingSubmitConfirm(undefined)}
        footer={
          <>
            <button
              type="button"
              class="quiet-button"
              disabled={busy()}
              onClick={() => setPendingSubmitConfirm(undefined)}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              class="primary-button"
              disabled={busy()}
              onClick={() => {
                const pending = pendingSubmitConfirm();
                setPendingSubmitConfirm(undefined);
                if (!pending || props.workspaceID !== pending.workspaceID || busy()) return;
                const token = ++actionGeneration;
                setDialogState((state) => beginClosedDialogAction(state, "submitting"));
                void executeSubmit(pending.workspaceID, token, {
                  requestID: crypto.randomUUID(),
                  workspaceID: pending.workspaceID,
                  expectedHead: pending.head,
                  expectedRemoteHead: pending.remoteHead,
                  message: "Submit shared Ticket Workspace",
                });
              }}
            >
              {t("workspace.sharingSubmitCheckoutShort")}
            </button>
          </>
        }
      >
        <p class="m-0 text-sm text-ink-muted">
          {t("workspace.sharingSubmitConfirm", {
            count: pendingSubmitConfirm()?.fileCount ?? 0,
          })}
        </p>
      </SettingsDialog>
    </div>
  );
}
