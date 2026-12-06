import type { ComponentProps, Setter } from "solid-js";
import { plainErrorFor, plainErrorMessage } from "../command-error";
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
import {
  beginClosedDialogAction,
  beginMemberDecision,
  finishMemberDecision,
  openSharingDialog,
  type PendingWorkspaceSubmission,
  type SharingDialogState,
  type SharingMember,
  settleDialogIdle,
} from "./workspace-sharing-state";

export type SaveFeedbackState = ComponentProps<typeof SaveFeedback>["state"];

export type PendingSubmitConfirm = {
  workspaceID: string;
  fileCount: number;
  head: string;
  remoteHead: string;
};

export const WORKSPACE_SHARING_READERS = {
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

export function errorOrFallback(cause: unknown, fallback: string): string {
  return cause instanceof Error ? plainErrorMessage(cause.message) : fallback;
}

export function bindWorkspaceSharingWake(params: {
  listenFocus: boolean;
  refresh: () => Promise<void>;
  onError: (message: string) => void;
}) {
  let active = true;
  let lastWakeAt = 0;
  const read = () => {
    if (!active || document.hidden) return;
    void params.refresh().catch((cause) => {
      if (active) params.onError(errorOrFallback(cause, t("workspace.sharingAccessUnavailable")));
    });
  };
  const onWake = () => {
    if (document.hidden) return;
    const now = Date.now();
    if (now - lastWakeAt < 500) return;
    lastWakeAt = now;
    read();
  };
  read();
  if (params.listenFocus) {
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
  }
  return () => {
    active = false;
    if (params.listenFocus) {
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
    }
  };
}

export type SharingActionHooks = {
  workspaceID: () => string | undefined;
  busy: () => boolean;
  actionUnavailable: () => string;
  submissionUnavailable: () => string;
  nextToken: () => number;
  isCurrentAction: (token: number, workspaceID: string) => boolean;
  dialogElement: () => HTMLDivElement | undefined;
  getSubmission: () => PendingWorkspaceSubmission | undefined;
  setSubmission: (next: PendingWorkspaceSubmission | undefined) => void;
  setDialogState: Setter<SharingDialogState>;
  setSaveStatus: Setter<SaveFeedbackState>;
  setPendingSubmitConfirm: Setter<PendingSubmitConfirm | undefined>;
  refresh: () => Promise<void>;
};

export async function openManageSharing(hooks: SharingActionHooks) {
  const workspaceID = hooks.workspaceID();
  if (!workspaceID || hooks.busy()) return;
  const token = hooks.nextToken();
  hooks.setSaveStatus("idle");
  hooks.setDialogState((state) => beginClosedDialogAction(state, "opening"));
  try {
    const value = await serverCall(getWorkspaceSharing({ data: [workspaceID] }));
    if (hooks.isCurrentAction(token, workspaceID))
      hooks.setDialogState((state) => openSharingDialog(state, value));
  } catch (cause) {
    if (hooks.isCurrentAction(token, workspaceID))
      hooks.setDialogState((state) =>
        settleDialogIdle(state, {
          error: errorOrFallback(cause, t("workspace.sharingCouldNotOpen")),
        }),
      );
  }
}

export async function decideSharingMember(
  hooks: SharingActionHooks,
  member: SharingMember,
  permission: "observe" | "collaborate" | null,
) {
  const workspaceID = hooks.workspaceID();
  if (!workspaceID || hooks.busy()) return;
  const token = hooks.nextToken();
  const focused = document.activeElement;
  hooks.setSaveStatus("saving");
  hooks.setDialogState((state) => beginMemberDecision(state));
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
    if (!hooks.isCurrentAction(token, workspaceID)) return;
    hooks.setDialogState((state) => finishMemberDecision(state, value));
    hooks.setSaveStatus("saved");
    requestAnimationFrame(() => {
      if (hooks.isCurrentAction(token, workspaceID) && focused && !focused.isConnected)
        hooks
          .dialogElement()
          ?.querySelector<HTMLElement>(`[data-member-id="${member.userID}"]`)
          ?.focus();
    });
    await hooks.refresh();
  } catch (cause) {
    if (hooks.isCurrentAction(token, workspaceID)) {
      hooks.setSaveStatus("idle");
      hooks.setDialogState((state) =>
        settleDialogIdle(state, {
          error: errorOrFallback(cause, t("workspace.sharingOutcomeUnconfirmed")),
        }),
      );
    }
  }
}

export async function enableSharedCollaboration(hooks: SharingActionHooks) {
  const id = hooks.workspaceID();
  if (!id || hooks.busy() || hooks.actionUnavailable()) return;
  const token = hooks.nextToken();
  hooks.setDialogState((state) => beginClosedDialogAction(state, "enabling"));
  try {
    await serverCall(enableWorkspaceCollaboration({ data: [id, crypto.randomUUID()] }));
    if (hooks.isCurrentAction(token, id)) {
      await hooks.refresh();
      if (hooks.isCurrentAction(token, id))
        hooks.setDialogState((state) => settleDialogIdle(state));
    }
  } catch (cause) {
    if (hooks.isCurrentAction(token, id))
      hooks.setDialogState((state) => settleDialogIdle(state, { error: plainErrorFor(cause) }));
  }
}

export async function executeWorkspaceSubmit(
  hooks: SharingActionHooks,
  id: string,
  token: number,
  nextSubmission: PendingWorkspaceSubmission,
) {
  hooks.setSubmission(nextSubmission);
  try {
    const result = await serverCall(submitWorkspace({ data: [nextSubmission] }));
    if (result.state === "succeeded" || result.state === "failed") hooks.setSubmission(undefined);
    if (!hooks.isCurrentAction(token, id)) return;
    hooks.setDialogState((state) =>
      settleDialogIdle(state, {
        submitted:
          result.state === "succeeded"
            ? t("workspace.sharingSubmittedSuccess")
            : t("workspace.sharingSubmittedState", { state: result.state }),
      }),
    );
    void hooks.refresh();
  } catch (cause) {
    if (hooks.isCurrentAction(token, id))
      hooks.setDialogState((state) =>
        settleDialogIdle(state, {
          error: errorOrFallback(cause, t("workspace.sharingSubmissionUnconfirmed")),
        }),
      );
  }
}

export async function startWorkspaceSubmit(hooks: SharingActionHooks) {
  const id = hooks.workspaceID();
  if (!id || hooks.busy() || hooks.submissionUnavailable()) return;
  const token = hooks.nextToken();
  hooks.setDialogState((state) => beginClosedDialogAction(state, "submitting"));
  const existing = hooks.getSubmission();
  if (existing && existing.workspaceID === id) {
    await executeWorkspaceSubmit(hooks, id, token, existing);
    return;
  }
  try {
    const observedSubmission = await serverCall(inspectWorkspaceSubmission({ data: [id] }));
    if (!hooks.isCurrentAction(token, id)) return;
    hooks.setDialogState((state) => settleDialogIdle(state));
    hooks.setPendingSubmitConfirm({
      workspaceID: id,
      fileCount: observedSubmission.files.length,
      head: observedSubmission.head,
      remoteHead: observedSubmission.remoteHead,
    });
  } catch (cause) {
    if (hooks.isCurrentAction(token, id))
      hooks.setDialogState((state) =>
        settleDialogIdle(state, {
          error: errorOrFallback(cause, t("workspace.sharingSubmissionUnconfirmed")),
        }),
      );
  }
}
