import type { ComponentProps } from "solid-js";
import { createEffect, createSignal, Show, untrack } from "solid-js";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { serverCall } from "../server-functions/result";
import { getRuntimeAttempts } from "../server-functions/runtime";
import {
  enableWorkspaceCollaboration,
  getAvailableWorkspaces,
  getWorkspaceCollaboration,
  getWorkspaceSharing,
  getWorkspaceSource,
  inspectWorkspaceSubmission,
  shareWorkspace,
  submitWorkspace,
} from "../server-functions/workspaces";
import { getChangeWriterStatus } from "../server-functions/writer";
import type { SaveFeedback } from "../ui/feedback";

type SaveFeedbackState = ComponentProps<typeof SaveFeedback>["state"];

import { WorkspaceSharingDialog, WorkspaceSharingToolbar } from "./workspace-sharing-dialog";
import {
  type AvailableWorkspace,
  accessErrorFromAccess,
  beginClosedDialogAction,
  beginMemberDecision,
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
  type WorkspaceAccessSnapshot,
} from "./workspace-sharing-state";

function localizedAgentWriterStatus(
  writer: NonNullable<Extract<WorkspaceAccessSnapshot, { kind: "ticket" }>["writer"]>,
): string {
  const work = writer.actor?.workState;
  const label =
    work === "uncertain"
      ? t("workspace.writerAgentOutcomeUnconfirmed")
      : work === "failed"
        ? t("workspace.writerAgentWorkFailed")
        : ["completed", "stopped"].includes(work ?? "")
          ? t("workspace.writerAgentWorkSettled")
          : writer.state === "agent-preparing"
            ? t("workspace.writerAgentPreparing")
            : t("workspace.writerAgentWorking");
  if (!writer.actor?.user) return label;
  return writer.actor.delegated
    ? t("workspace.writerAgentDelegatedBy", { label, name: writer.actor.user.name })
    : t("workspace.writerAgentRequestedBy", { label, name: writer.actor.user.name });
}

function localizedActionUnavailableReason(
  workspaceID: string | undefined,
  snap: WorkspaceAccessSnapshot,
): string {
  if (!workspaceID) return t("workspace.sharingReasonChooseWorkspace");
  if (snap.kind === "loading") return t("workspace.sharingReasonAccessUnconfirmed");
  if (snap.kind === "error") {
    if (!snap.collaboration) return t("workspace.sharingReasonAccessUnconfirmed");
    if (snap.collaboration.kind !== "ticket") return "";
    return t("workspace.writerStatusUnavailable");
  }
  if (snap.kind === "personal") return "";
  const current = snap.writer;
  if (!current) return t("workspace.writerStatusUnavailable");
  if (current.stopPending) return t("workspace.sharingReasonStopPending");
  if (current.state === "agent" || current.state === "agent-preparing")
    return t("workspace.sharingReasonNeedsHumanWriter", {
      status: localizedAgentWriterStatus(current),
    });
  if (current.state === "handoff") return t("workspace.sharingReasonHandoffUnconfirmed");
  if (current.state !== "human" || !current.canWrite)
    return t("workspace.sharingReasonTakeOverFirst");
  if (!snap.source) return t("workspace.sharingReasonFileAccessUnavailable");
  if (snap.source.state === "paused") return t("workspace.sharingReasonPausedCompute");
  if (snap.source.state !== "ready" || snap.source.failure)
    return snap.computeState === "starting" || snap.computeState === "resuming"
      ? t("workspace.sharingReasonComputeStarting")
      : t("workspace.sharingReasonFileAccessNotReady");
  return "";
}

function localizedSubmissionUnavailableReason(
  workspaceID: string | undefined,
  snap: WorkspaceAccessSnapshot,
): string {
  const unavailable = localizedActionUnavailableReason(workspaceID, snap);
  if (unavailable) return unavailable;
  return snap.kind === "ticket" && snap.computeState !== "ready"
    ? t("workspace.sharingReasonWorkspaceMustRun")
    : "";
}

function localizedWorkspaceStatusText(snap: WorkspaceAccessSnapshot): string {
  if (snap.kind === "loading" || (snap.kind === "error" && !snap.collaboration))
    return t("workspace.sharingCheckingAccess");
  if (
    (snap.kind === "ticket" && !snap.writer) ||
    (snap.kind === "error" && snap.collaboration?.kind === "ticket")
  )
    return t("workspace.sharingEditingStatusUnavailable");
  const current = snap.collaboration;
  return current?.collaborative
    ? current.participants.map((peer) => peer.name).join(", ") ||
        t("workspace.sharingSharedEditingEnabled")
    : t("workspace.sharingPrivateEditing");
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
  let accessGeneration = 0;
  let accessRead = 0;
  let actionGeneration = 0;
  let submission: PendingWorkspaceSubmission | undefined;
  let dialog: HTMLDialogElement | undefined;
  let opener: HTMLButtonElement | undefined;

  const collaboration = () => collaborationFromAccess(access());
  const accessError = () => accessErrorFromAccess(access());
  const busy = () => isSharingBusy(dialogState());
  const open = () => isSharingOpen(dialogState());
  const alertMessage = () => dialogState().error || listingError();
  const actionUnavailable = () => localizedActionUnavailableReason(props.workspaceID, access());
  const submissionUnavailable = () =>
    localizedSubmissionUnavailableReason(props.workspaceID, access());
  const statusText = () => localizedWorkspaceStatusText(access());
  const isCurrentAction = (token: number, workspaceID: string) =>
    token === actionGeneration && untrack(() => props.workspaceID === workspaceID);

  const readers = {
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
      readers,
      onAvailable: (rows) => {
        setAvailable(rows);
        props.onAvailableWorkspaces?.(rows);
      },
      onListingError: setListingError,
      onAccess: setAccess,
    });
  }

  createEffect(
    () => [props.projectID, props.workspaceID] as const,
    () => {
      accessGeneration++;
      accessRead++;
      actionGeneration++;
      setDialogState(INITIAL_SHARING_DIALOG_STATE);
      setSaveStatus("idle");
      setAccess({ kind: "loading" });
      setListingError("");
      let active = true;
      const read = () => {
        if (active)
          void refresh().catch((cause) => {
            if (active)
              setDialogState((state) =>
                settleDialogIdle(state, {
                  error:
                    cause instanceof Error
                      ? plainErrorMessage(cause.message)
                      : t("workspace.sharingAccessUnavailable"),
                }),
              );
          });
      };
      read();
      const timer = setInterval(read, 5000);
      return () => {
        active = false;
        accessGeneration++;
        actionGeneration++;
        clearInterval(timer);
      };
    },
  );

  createEffect(
    () => open(),
    (value) => {
      if (value) dialog?.showModal();
      else dialog?.close();
    },
  );

  function close() {
    dialog?.close();
    setSaveStatus("idle");
    setDialogState((state) => closeSharingDialog(state));
    opener?.focus();
  }

  async function manage() {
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
            error:
              cause instanceof Error
                ? plainErrorMessage(cause.message)
                : t("workspace.sharingCouldNotOpen"),
          }),
        );
    }
  }

  async function decide(member: SharingMember, permission: "observe" | "collaborate" | null) {
    const workspaceID = props.workspaceID;
    if (!workspaceID || busy()) return;
    const token = ++actionGeneration;
    const focused = document.activeElement;
    setSaveStatus("saving");
    setDialogState((state) => beginMemberDecision(state));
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
          dialog
            ?.querySelector<HTMLSelectElement>(`select[data-member-id="${member.userID}"]`)
            ?.focus();
      });
      await refresh();
    } catch (cause) {
      if (isCurrentAction(token, workspaceID)) {
        setSaveStatus("idle");
        setDialogState((state) =>
          settleDialogIdle(state, {
            error:
              cause instanceof Error
                ? plainErrorMessage(cause.message)
                : t("workspace.sharingOutcomeUnconfirmed"),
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
        setDialogState((state) => settleDialogIdle(state, { error: String(cause) }));
    }
  }

  async function submitCheckout() {
    const id = props.workspaceID;
    if (!id || busy() || submissionUnavailable()) return;
    const token = ++actionGeneration;
    setDialogState((state) => beginClosedDialogAction(state, "submitting"));
    try {
      if (!submission || submission.workspaceID !== id) {
        const observed = await serverCall(inspectWorkspaceSubmission({ data: [id] }));
        if (!isCurrentAction(token, id)) return;
        if (
          !window.confirm(t("workspace.sharingSubmitConfirm", { count: observed.files.length }))
        ) {
          setDialogState((state) => settleDialogIdle(state));
          return;
        }
        submission = {
          requestID: crypto.randomUUID(),
          workspaceID: id,
          expectedHead: observed.head,
          expectedRemoteHead: observed.remoteHead,
          message: "Submit shared Ticket Workspace",
        };
      }
      const result = await serverCall(submitWorkspace({ data: [submission] }));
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
    } catch (cause) {
      if (isCurrentAction(token, id))
        setDialogState((state) =>
          settleDialogIdle(state, {
            error:
              cause instanceof Error
                ? plainErrorMessage(cause.message)
                : t("workspace.sharingSubmissionUnconfirmed"),
          }),
        );
    }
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
                    setDialogState((state) => settleDialogIdle(state, { error: String(cause) })),
                  );
            }}
            onManage={() => void manage()}
            onEnableCollaboration={() => void enableCollaboration()}
            onSubmitCheckout={() => void submitCheckout()}
          />
        }
      >
        <Show
          when={
            props.workspaceID &&
            collaboration()?.kind === "personal" &&
            collaboration()?.ownerID === props.userID
          }
        >
          <button
            ref={(element) => {
              opener = element;
            }}
            type="button"
            class="workspace-action min-h-[26px] px-2 py-0 rounded-xs text-xs"
            disabled={busy()}
            data-tip={t("workspace.sharingShareTip")}
            data-tip-speed="quick"
            onClick={() => void manage()}
          >
            {t("workspace.sharingShareShort")}
          </button>
        </Show>
        <Show
          when={
            props.workspaceID &&
            !collaboration()?.collaborative &&
            collaboration()?.kind === "ticket"
          }
        >
          <button
            type="button"
            class="workspace-action min-h-[26px] px-2 py-0 rounded-xs text-xs"
            disabled={busy() || Boolean(actionUnavailable())}
            title={actionUnavailable() || undefined}
            onClick={() => void enableCollaboration()}
          >
            {t("workspace.sharingShareEditingShort")}
          </button>
        </Show>
        <Show when={props.workspaceID && collaboration()?.kind === "ticket"}>
          <button
            type="button"
            class="workspace-action min-h-[26px] px-2 py-0 rounded-xs text-xs"
            disabled={busy() || Boolean(submissionUnavailable())}
            title={submissionUnavailable() || undefined}
            onClick={() => void submitCheckout()}
          >
            {t("workspace.sharingSubmitCheckoutShort")}
          </button>
        </Show>
      </Show>
      <WorkspaceSharingDialog
        members={sharingMembers(dialogState())}
        busy={busy()}
        saveStatus={saveStatus()}
        alertMessage={alertMessage()}
        dialogRef={(element) => {
          dialog = element;
        }}
        onClose={close}
        onDecide={(member, permission) => void decide(member, permission)}
      />
    </div>
  );
}
