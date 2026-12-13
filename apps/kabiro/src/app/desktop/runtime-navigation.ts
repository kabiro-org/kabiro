import { lazy } from "solid-js";
import type { AgentMessage } from "../../agents/agent/contracts";
import { retryableMainPreview } from "../../coding/runtime/client";
import type { RuntimeDockTarget } from "../../coding/runtime/contracts";
import {
  ensureChangeSource,
  ensurePersonalSource,
  ensureStaging,
  ensureWorkspaceSource,
} from "../../platform/server-functions/coding";
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage, untilReachable } from "../../shared/command-error";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { ensureI18nNamespaces, t } from "../i18n/client";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";
import type { DesktopCore } from "./kabiro-workspace-state";
import type { createDesktopReads } from "./reads";

interface RuntimeNavigationDependencies {
  core: Pick<DesktopCore, "signals" | "workspaces" | "windowState" | "permissions" | "mutate">;
  agentState: Pick<ReturnType<typeof createKabiroAgentState>, "ideTargets" | "previewTargets">;
  presentation: Pick<ReturnType<typeof createAssistantPresentation>, "selectedChange">;
  workspaceActions: Pick<
    ReturnType<typeof createKabiroWorkspaceActions>,
    "openWorkspaceTab" | "upsertBackgroundTab" | "activateWorkspaceTab"
  >;
  reads: Pick<ReturnType<typeof createDesktopReads>, "refreshServerState">;
}

export function createRuntimeNavigation(dependencies: RuntimeNavigationDependencies) {
  const { signals, workspaces, windowState, permissions, mutate } = dependencies.core;
  const { agentState, presentation, workspaceActions, reads } = dependencies;
  const preparingPreviews = new Set<string>();

  async function openIDETarget(target: RuntimeDockTarget, options?: { activate?: boolean }) {
    if (!permissions.canDevelopProject()) return;
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    const activate = options?.activate !== false;
    const tabID = `ide:${target.id}`;
    const change = target.changeId
      ? signals.changes().find((candidate) => candidate.id === target.changeId)
      : undefined;
    const previous = workspaces.tabs().find((tab) => tab.id === tabID);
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
    if (activate) workspaceActions.openWorkspaceTab(opening);
    else workspaceActions.upsertBackgroundTab(opening);
    await mutate(
      async () => {
        const source = await untilReachable(() =>
          serverCall(
            target.workspaceId
              ? ensureWorkspaceSource({ data: [target.workspaceId] })
              : target.changeId
                ? ensureChangeSource({ data: [target.changeId] })
                : ensurePersonalSource({ data: [projectID] }),
          ),
        ).catch((cause: unknown) => {
          workspaces.update(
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
        workspaces.update(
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
        if (source.workspaceID !== workspaceID) {
          await reads.refreshServerState();
        }
      },
      () => signals.selectedProjectID() === projectID,
      `runtime:${tabID}`,
    );
  }

  async function openIDEFile(filePath: string, line?: number) {
    if (!permissions.canDevelopProject()) return;
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    const target =
      agentState.ideTargets().find((entry) => !entry.changeId) ?? agentState.ideTargets()[0];
    if (!target) return;
    await openIDETarget(target);
    const tabID = `ide:${target.id}`;
    const tab = workspaces.tabs().find((candidate) => candidate.id === tabID);
    if (signals.selectedProjectID() !== projectID || !tab?.workspaceID) return;
    const normalizedPath = filePath.replace(/^\/+/, "").trim();
    if (!normalizedPath) return;
    signals.setIDENavigation({
      id: crypto.randomUUID(),
      workspaceID: tab.workspaceID,
      path: normalizedPath,
      kind: "file",
      ...(line && line > 0 ? { line } : {}),
    });
  }

  async function openChatActivity(message: AgentMessage, kind: "file" | "diff") {
    const navigation = message.activity?.navigation;
    const projectID = signals.selectedProjectID();
    const changeID = presentation.selectedChange()?.id;
    const target = agentState.ideTargets().find((candidate) => candidate.changeId === changeID);
    if (!navigation || !projectID || !changeID || !target || !permissions.canDevelopProject())
      return;
    const inTicketDesktop = windowState.activeWorkspaceTab()?.view === "ticket";
    if (inTicketDesktop) {
      if (windowState.agentOpen()) windowState.openBeside("chat", "ide");
      else windowState.openSolo("ide");
      if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
      await openIDETarget(target, { activate: false });
    } else {
      await openIDETarget(target);
    }
    const tab = workspaces
      .tabs()
      .find((candidate) => candidate.view === "ide" && candidate.changeID === changeID);
    if (signals.selectedProjectID() !== projectID || !tab?.workspaceID) return;
    signals.setIDENavigation({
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
    const existing = workspaces
      .tabs()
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
      if (activate) workspaceActions.activateWorkspaceTab(existing);
      return;
    }
    const projectID = signals.selectedProjectID();
    const tabID = `preview:${target.id}`;
    const previewTab: WorkspaceTab = {
      id: tabID,
      view: "preview",
      label: t("desktop.previewTabLabel", { label: target.label }),
      ...(target.attemptId ? { attemptID: target.attemptId } : {}),
      ...(target.appChannel ? { appChannel: target.appChannel } : {}),
    };
    if (activate) workspaceActions.openWorkspaceTab(previewTab);
    else workspaceActions.upsertBackgroundTab(previewTab);
    if (target.attemptId) return;
    const stagingProjectID = target.projectId;
    if (!stagingProjectID) return;
    preparingPreviews.add(tabID);
    try {
      await mutate(
        async () => {
          const attempt = await serverCall(ensureStaging({ data: [stagingProjectID] }));
          workspaces.update(
            {
              id: tabID,
              view: "preview",
              label: t("desktop.previewTabLabel", { label: target.label }),
              attemptID: attempt.id,
              ...(target.appChannel ? { appChannel: target.appChannel } : {}),
            },
            projectID,
          );
          await reads.refreshServerState();
        },
        () => signals.selectedProjectID() === projectID,
        `runtime:${tabID}`,
      );
    } finally {
      preparingPreviews.delete(tabID);
    }
  }

  async function retryMainPreview(tab: WorkspaceTab) {
    const projectID = signals.selectedProjectID();
    if (!projectID || preparingPreviews.has(tab.id)) return;
    const original = signals
      .attempts()
      .find((attempt) => attempt.id === tab.attemptID && attempt.projectId === projectID);
    if (tab.view !== "preview" || !retryableMainPreview(original, projectID))
      throw new Error(t("desktop.errMainPreviewNotSettled"));
    preparingPreviews.add(tab.id);
    try {
      // Keep the failed view and its cause until this command has returned its
      // recorded Attempt. Unknown starts are observed by ensureStaging itself.
      const attempt = await serverCall(ensureStaging({ data: [projectID] }));
      workspaces.update(
        {
          id: tab.id,
          view: "preview",
          label: tab.label,
          attemptID: attempt.id,
          ...(tab.appChannel ? { appChannel: tab.appChannel } : {}),
        },
        projectID,
      );
      await reads.refreshServerState();
    } finally {
      preparingPreviews.delete(tab.id);
    }
  }

  function ticketPreviewTarget(changeID: string | undefined) {
    if (!changeID) return undefined;
    const owned = new Set(
      signals
        .attempts()
        .filter(
          (attempt) =>
            attempt.projectId === signals.selectedProjectID() &&
            attempt.changeId === changeID &&
            attempt.state === "ready",
        )
        .map((attempt) => attempt.id),
    );
    return agentState
      .previewTargets()
      .find((target) => target.attemptId && owned.has(target.attemptId) && target.appChannel);
  }

  function openDevelopmentPreview(
    attemptID: string,
    process: string,
    label: string,
    options?: { activate?: boolean },
  ): string | undefined {
    const attempt = signals
      .attempts()
      .find(
        (candidate) =>
          candidate.id === attemptID &&
          candidate.projectId === signals.selectedProjectID() &&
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
    if (options?.activate === false) workspaceActions.upsertBackgroundTab(tab);
    else workspaceActions.openWorkspaceTab(tab);
    return tab.id;
  }

  return {
    openIDETarget,
    openIDEFile,
    openChatActivity,
    openPreviewTarget,
    retryMainPreview,
    ticketPreviewTarget,
    openDevelopmentPreview,
  };
}

// One loader per developer-only chunk, shared by the lazy components and the idle prefetch.
export const loadRuntimeWorkspace = async () => {
  const [, mod] = await Promise.all([
    ensureI18nNamespaces("workspace"),
    import("../../coding/runtime/runtime-workspace"),
  ]);
  return mod;
};
export const loadDeveloperIDEWorkspace = async () => {
  const [, mod] = await Promise.all([
    ensureI18nNamespaces("workspace"),
    import("../../coding/workspace/developer-ide-workspace"),
  ]);
  return mod;
};

export const LazyRuntimeWorkspaceTabs = lazy(async () => ({
  default: (await loadRuntimeWorkspace()).RuntimeWorkspaceTabs,
}));

export const LazyDeveloperIDEWorkspace = lazy(async () => ({
  default: (await loadDeveloperIDEWorkspace()).DeveloperIDEWorkspace,
}));

export function prefetchDeveloperWorkspaceChunks() {
  void loadRuntimeWorkspace().catch(() => undefined);
  void loadDeveloperIDEWorkspace().catch(() => undefined);
}
