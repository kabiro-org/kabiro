import type { Accessor, Setter, SourceAccessor } from "solid-js";
import type { AgentMessage } from "../agent/contracts";
import type { Change } from "../change/contracts";
import { plainErrorMessage, untilReachable } from "../command-error";
import { t } from "../i18n/client";
import type { ActivityNavigationRequest } from "../ide-messages";
import type { ConversationView } from "../project-agent/contracts";
import type { RuntimeAttempt, RuntimeDockTarget } from "../runtime/contracts";
import { retryableMainPreview } from "../runtime-workspace-state";
import { serverCall } from "../server-functions/result";
import { ensureStaging, startPersonalWorkspace } from "../server-functions/runtime";
import {
  ensureChangeSource,
  ensurePersonalSource,
  ensureWorkspaceSource,
} from "../server-functions/workspaces";
import type { WorkspaceTab } from "../workspace-tabs";
import type { DesktopMutation, TicketDetail } from "./contracts";

interface RuntimeNavigationDependencies {
  canDevelopProject: () => boolean;
  selectedProjectID: SourceAccessor<string | undefined>;
  changes: Accessor<Change[]>;
  loadTicketContext: (ticketID: string, read?: boolean) => void;
  setSelectedTicketID: Setter<string | undefined>;
  setDetail: Setter<TicketDetail | undefined>;
  resetAgentView: () => void;
  setConversation: (value: ConversationView | undefined) => void;
  openWorkspaceTab: (tab: WorkspaceTab, publish?: boolean) => void;
  upsertBackgroundTab: (tab: WorkspaceTab) => void;
  onShowTicketIDE?: () => void;
  mutate: DesktopMutation;
  updateWorkspaceTab: (tab: WorkspaceTab, key?: string | undefined) => void;
  refreshServerState: () => Promise<void>;
  selectedChange: Accessor<Change | undefined>;
  ideTargets: () => RuntimeDockTarget[];
  activeWorkspaceTab: () => WorkspaceTab | undefined;
  setIDENavigation: Setter<ActivityNavigationRequest | undefined>;
  workspaceTabs: () => WorkspaceTab[];
  activateWorkspaceTab: (tab: WorkspaceTab) => void;
  attempts: Accessor<RuntimeAttempt[]>;
  previewTargets: () => RuntimeDockTarget[];
}

export function createRuntimeNavigation(dependencies: RuntimeNavigationDependencies) {
  const preparingPreviews = new Set<string>();
  async function startPersonalIDE() {
    const projectID = dependencies.selectedProjectID();
    const tab =
      dependencies
        .workspaceTabs()
        .find((candidate) => candidate.id === `ide:personal:${projectID}`) ??
      dependencies.activeWorkspaceTab();
    if (
      !projectID ||
      !dependencies.canDevelopProject() ||
      tab?.id !== `ide:personal:${projectID}` ||
      tab.workspaceID
    )
      return;
    await dependencies.mutate(async () => {
      const attempt = await serverCall(startPersonalWorkspace({ data: [projectID] }));
      if (!attempt.workspaceId) throw new Error(t("desktop.errWorkspaceStartUnconfirmed"));
      const started = { ...tab, workspaceID: attempt.workspaceId, attemptID: attempt.id };
      delete started.preparationFailure;
      dependencies.updateWorkspaceTab(started, projectID);
      await dependencies.refreshServerState();
    });
  }

  async function openIDETarget(target: RuntimeDockTarget, options?: { activate?: boolean }) {
    if (!dependencies.canDevelopProject()) return;
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    const activate = options?.activate !== false;
    const tabID = `ide:${target.id}`;
    const change = target.changeId
      ? dependencies.changes().find((candidate) => candidate.id === target.changeId)
      : undefined;
    const previous = dependencies.workspaceTabs().find((tab) => tab.id === tabID);
    const workspaceID = previous?.workspaceID ?? target.workspaceId;
    const opening: WorkspaceTab = {
      id: tabID,
      view: "ide",
      label: t("desktop.ideTabLabel", { label: target.label }),
      ...(workspaceID ? { workspaceID } : {}),
      ...(target.attemptId ? { attemptID: target.attemptId } : {}),
      ...(target.changeId ? { changeID: target.changeId } : {}),
      ...(change ? { ticketID: change.ticketId } : {}),
    };
    if (activate) dependencies.openWorkspaceTab(opening);
    else dependencies.upsertBackgroundTab(opening);
    await dependencies.mutate(async () => {
      const source = await untilReachable(() =>
        serverCall(
          target.workspaceId
            ? ensureWorkspaceSource({ data: [target.workspaceId] })
            : target.changeId
              ? ensureChangeSource({ data: [target.changeId] })
              : ensurePersonalSource({ data: [projectID] }),
        ),
      ).catch((cause: unknown) => {
        dependencies.updateWorkspaceTab(
          {
            ...opening,
            preparationFailure:
              cause instanceof Error
                ? plainErrorMessage(cause.message)
                : t("desktop.errWorkspaceFilesFailed"),
          },
          projectID,
        );
        throw cause;
      });
      dependencies.updateWorkspaceTab(
        {
          id: tabID,
          view: "ide",
          label: t("desktop.ideTabLabel", { label: target.label }),
          workspaceID: source.workspaceID,
          ...(target.attemptId ? { attemptID: target.attemptId } : {}),
          ...(target.changeId ? { changeID: target.changeId } : {}),
          ...(change ? { ticketID: change.ticketId } : {}),
        },
        projectID,
      );
      await dependencies.refreshServerState();
    });
  }

  async function openChatActivity(message: AgentMessage, kind: "file" | "diff") {
    const navigation = message.activity?.navigation;
    const projectID = dependencies.selectedProjectID();
    const changeID = dependencies.selectedChange()?.id;
    const target = dependencies.ideTargets().find((candidate) => candidate.changeId === changeID);
    if (!navigation || !projectID || !changeID || !target || !dependencies.canDevelopProject())
      return;
    const inTicketDesktop = dependencies.activeWorkspaceTab()?.view === "ticket";
    if (inTicketDesktop) {
      dependencies.onShowTicketIDE?.();
      await openIDETarget(target, { activate: false });
    } else {
      await openIDETarget(target);
    }
    const tab = dependencies
      .workspaceTabs()
      .find((candidate) => candidate.view === "ide" && candidate.changeID === changeID);
    if (dependencies.selectedProjectID() !== projectID || !tab?.workspaceID) return;
    dependencies.setIDENavigation({
      id: crypto.randomUUID(),
      workspaceID: tab.workspaceID,
      path: navigation.path,
      kind,
      ...(navigation.diff ? { diff: navigation.diff } : {}),
      ...(navigation.truncated ? { truncated: true } : {}),
    });
  }

  async function openPreviewTarget(target: RuntimeDockTarget, options?: { activate?: boolean }) {
    const activate = options?.activate !== false;
    const existing = dependencies
      .workspaceTabs()
      .find(
        (tab) =>
          tab.view === "preview" &&
          (tab.id === `preview:${target.id}` ||
            Boolean(
              target.attemptId &&
                tab.attemptID === target.attemptId &&
                tab.appChannel === target.appChannel,
            )),
      );
    const readyOrPreparing =
      existing &&
      (preparingPreviews.has(existing.id) ||
        (target.attemptId
          ? existing.attemptID === target.attemptId
          : Boolean(existing.attemptID) || (!target.projectId && Boolean(existing.appChannel))));
    if (existing && readyOrPreparing) {
      if (activate) dependencies.activateWorkspaceTab(existing);
      return;
    }
    const projectID = dependencies.selectedProjectID();
    const tabID = `preview:${target.id}`;
    const previewTab: WorkspaceTab = {
      id: tabID,
      view: "preview",
      label: t("desktop.previewTabLabel", { label: target.label }),
      ...(target.attemptId ? { attemptID: target.attemptId } : {}),
      ...(target.appChannel ? { appChannel: target.appChannel } : {}),
    };
    if (activate) dependencies.openWorkspaceTab(previewTab);
    else dependencies.upsertBackgroundTab(previewTab);
    if (target.attemptId) {
      return;
    }
    const stagingProjectID = target.projectId;
    if (!stagingProjectID) return;
    preparingPreviews.add(tabID);
    try {
      await dependencies.mutate(async () => {
        const attempt = await serverCall(ensureStaging({ data: [stagingProjectID] }));
        dependencies.updateWorkspaceTab(
          {
            id: tabID,
            view: "preview",
            label: t("desktop.previewTabLabel", { label: target.label }),
            attemptID: attempt.id,
            ...(target.appChannel ? { appChannel: target.appChannel } : {}),
          },
          projectID,
        );
        await dependencies.refreshServerState();
      });
    } finally {
      preparingPreviews.delete(tabID);
    }
  }

  async function retryMainPreview(tab: WorkspaceTab) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID || preparingPreviews.has(tab.id)) return;
    const original = dependencies
      .attempts()
      .find((attempt) => attempt.id === tab.attemptID && attempt.projectId === projectID);
    if (tab.view !== "preview" || !retryableMainPreview(original, projectID))
      throw new Error(t("desktop.errMainPreviewNotSettled"));
    preparingPreviews.add(tab.id);
    try {
      // Keep the failed view and its cause until this command has returned its
      // recorded Attempt. Unknown starts are observed by ensureStaging itself.
      const attempt = await serverCall(ensureStaging({ data: [projectID] }));
      dependencies.updateWorkspaceTab(
        {
          id: tab.id,
          view: "preview",
          label: tab.label,
          attemptID: attempt.id,
          ...(tab.appChannel ? { appChannel: tab.appChannel } : {}),
        },
        projectID,
      );
      await dependencies.refreshServerState();
    } finally {
      preparingPreviews.delete(tab.id);
    }
  }

  function ticketPreviewTarget(changeID: string | undefined) {
    if (!changeID) return undefined;
    const owned = new Set(
      dependencies
        .attempts()
        .filter(
          (attempt) =>
            attempt.projectId === dependencies.selectedProjectID() &&
            attempt.changeId === changeID &&
            attempt.state === "ready",
        )
        .map((attempt) => attempt.id),
    );
    return dependencies
      .previewTargets()
      .find((target) => target.attemptId && owned.has(target.attemptId) && target.appChannel);
  }

  function openDevelopmentPreview(
    attemptID: string,
    process: string,
    label: string,
    options?: { activate?: boolean },
  ): string | undefined {
    const attempt = dependencies
      .attempts()
      .find(
        (candidate) =>
          candidate.id === attemptID &&
          candidate.projectId === dependencies.selectedProjectID() &&
          candidate.state === "ready" &&
          candidate.workspaceId !== null,
      );
    if (!attempt) return undefined;
    const tab = {
      id: `preview:workspace:${attempt.workspaceId}:${process}`,
      view: "preview" as const,
      label: t("desktop.developmentTabLabel", { label }),
      attemptID,
      appChannel: process,
    };
    if (options?.activate === false) {
      dependencies.upsertBackgroundTab(tab);
    } else {
      dependencies.openWorkspaceTab(tab);
    }
    return tab.id;
  }

  return {
    openIDETarget,
    startPersonalIDE,
    openChatActivity,
    openPreviewTarget,
    retryMainPreview,
    ticketPreviewTarget,
    openDevelopmentPreview,
  };
}
