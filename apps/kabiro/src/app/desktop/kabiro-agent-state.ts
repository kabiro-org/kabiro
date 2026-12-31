import { createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { type AgentView, mergeIncrementalMessages } from "../../agents/agent/contracts";
import { createAgentFollower } from "../../agents/agent/follow-agent";
import type { AppPreview, RuntimeAttempt, RuntimeDockTarget } from "../../coding/runtime/contracts";
import { runtimeStateLabel } from "../../coding/runtime/runtime-workspace-state";
import { ticketReference } from "../../planning/projects/contracts";
import { rpc } from "../../platform/rpc/client";
import { createAsyncRead } from "../realtime/reads";
import { createChangeEffect } from "../../shared/change-effect";
import { type TranslationKey, t } from "../i18n/client";
import { TERMINAL_CHANGE_STATES } from "./desktop-space-state";
import type { DesktopCore } from "./kabiro";

const STATUS_KEYS: Record<AgentView["state"], TranslationKey> = {
  idle: "desktop.stageReadyForBuild",
  starting: "desktop.agentStatusStarting",
  working: "desktop.agentStatusWorking",
  waiting: "desktop.agentStatusWaiting",
  stopped: "common.stopped",
  failed: "common.chatActivityFailed",
  committed: "desktop.agentStatusCommitted",
};
const EMPTY_KEYS: Record<AgentView["state"], TranslationKey> = {
  idle: "desktop.agentEmptyIdle",
  starting: "desktop.agentEmptyStarting",
  working: "desktop.agentEmptyWorking",
  waiting: "desktop.agentEmptyWaiting",
  failed: "desktop.agentEmptyFailed",
  stopped: "desktop.agentEmptyStopped",
  committed: "desktop.agentEmptyCommitted",
};

export const buildAgentNeedsStart = (v: AgentView) =>
  v.state === "idle" ||
  (v.state === "failed" && !(v.turn?.state === "failed" && v.sessionAvailable)) ||
  (v.state === "stopped" && !v.sessionAvailable);

export function buildAgentHint(v: AgentView) {
  const review = v.turn?.purpose === "review";
  if (v.state === "working")
    return t(
      review
        ? v.runtimeConnected
          ? "desktop.agentHintReviewWorking"
          : "desktop.agentHintReviewReconnecting"
        : v.runtimeConnected
          ? "desktop.agentHintWorking"
          : "desktop.agentHintWorkingReconnecting",
    );
  if (v.state === "committed")
    return t(review ? "desktop.agentHintReviewFinished" : "desktop.agentHintCommitted");
  if (v.state === "stopped")
    return t(
      v.sessionAvailable
        ? "desktop.agentHintStoppedResumable"
        : "desktop.agentHintStoppedBeforeStart",
    );
  if (v.state === "failed")
    return t(
      review
        ? "desktop.agentHintReviewFailed"
        : !buildAgentNeedsStart(v)
          ? "desktop.agentHintFailedContinuable"
          : STATUS_KEYS.failed,
    );
  return t(STATUS_KEYS[v.state]);
}

export const buildAgentEmptyMessage = (v: AgentView) =>
  t(v.turn?.purpose === "review" ? "desktop.agentEmptyReview" : EMPTY_KEYS[v.state]);
export const buildAgentActivityStopped = (v: AgentView) =>
  v.state === "stopped" && v.runtimeState === "stopped";

const TODO_TOOL_RE = /(?:^|_)(?:todowrite|todo_write|update_plan)$/;
export function latestAgentToolActivity(messages: AgentView["messages"]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== "tool" || TODO_TOOL_RE.test(msg.activity?.name?.trim().toLowerCase() ?? ""))
      continue;
    const text = msg.text.trim();
    if (text) return text;
  }
  return undefined;
}

const idleAgentView: AgentView = {
  state: "idle",
  messages: [],
  messagesAvailable: true,
  sessionAvailable: false,
  runtimeConnected: false,
};

export type TypedRuntimeTarget = RuntimeDockTarget & {
  readonly kind: "personal" | "change" | "staging" | "development";
  readonly tabID: string;
  readonly envTitle: string;
  readonly channelLabel?: string | undefined;
};

export const defaultPersonalTarget = (projectId: string, main = false): TypedRuntimeTarget => ({
  kind: "personal",
  id: `personal:${projectId}`,
  tabID: `ide:personal:${projectId}`,
  label: t(main ? "desktop.myWorkspaceMain" : "desktop.myWorkspaceLower"),
  envTitle: t("desktop.myWorkspace"),
  detail: t("desktop.startsOrResumesCompute"),
  projectId,
});

export const defaultStagingTarget = (
  projectId: string,
  staging?: RuntimeAttempt,
  main = false,
): TypedRuntimeTarget => ({
  kind: "staging",
  id: `staging:${projectId}`,
  tabID: `preview:staging:${projectId}`,
  label: t(main ? "desktop.liveAppMain" : "desktop.staging"),
  envTitle: t("desktop.liveApp"),
  detail: staging ? runtimeStateLabel(staging.state) : t("desktop.opensWhenSelected"),
  ...(staging ? { attemptId: staging.id } : { projectId }),
});

export function appPreviewTarget(
  projectId: string,
  preview: AppPreview,
  staging: RuntimeAttempt | undefined,
): TypedRuntimeTarget {
  const staged = !preview.attemptID || preview.attemptID === staging?.id;
  const id = staged
    ? `staging:${projectId}:${preview.channel}`
    : `app:${preview.attemptID}:${preview.channel}`;
  const sep = preview.label.indexOf(" · ");
  const hasPrefix = sep > 0 && preview.label.slice(sep + 3).trim().length > 0;
  return {
    kind: staged ? "staging" : "development",
    id,
    tabID: `preview:${id}`,
    label: preview.label,
    envTitle: hasPrefix ? preview.label.slice(sep + 3).trim() : preview.label,
    ...(hasPrefix ? { channelLabel: preview.label.slice(0, sep).trim() } : {}),
    detail: !preview.attemptID
      ? t("desktop.startsWhenSelected")
      : staged
        ? runtimeStateLabel(staging?.state ?? preview.state)
        : t("common.development"),
    ...(preview.attemptID ? { attemptId: preview.attemptID } : { projectId }),
    appChannel: preview.channel,
  };
}

export function createKabiroAgentState(deps: { core: DesktopCore; sessionUserID: () => string }) {
  const c = deps.core;
  const [snapshots, setSnapshots] = createSignal<ReadonlyMap<string, AgentView>>(new Map());
  const activeIDs = () => [
    ...new Set(
      [c.selectedTicketID(), c.assistantTicketID()].filter((id): id is string => Boolean(id)),
    ),
  ];
  const readAborts = new Map<string, AbortController>();
  const agentFollower = createAgentFollower();
  const resetReadAbort = (changeID: string) => {
    readAborts.get(changeID)?.abort();
    const controller = new AbortController();
    readAborts.set(changeID, controller);
    return controller.signal;
  };
  createChangeEffect(
    () => [c.selectedProjectID(), ...activeIDs()],
    ([projectID, ...ids], previous) => {
      const projectChanged = previous && previous[0] !== projectID;
      const active = new Set(projectChanged ? [] : ids);
      for (const [id, controller] of readAborts) {
        if (active.has(id)) continue;
        controller.abort();
        readAborts.delete(id);
      }
      setSnapshots((previous) => new Map([...previous].filter(([id]) => active.has(id))));
    },
  );
  onCleanup(() => {
    for (const controller of readAborts.values()) controller.abort();
  });
  const agent = (changeID = c.assistantTicketID() ?? c.selectedTicketID()) =>
    (changeID && snapshots().get(changeID)) || idleAgentView;

  function publishAgentView(
    changeID: string,
    view: AgentView,
    options?: { readSignal?: AbortSignal; historyRequested?: boolean },
  ) {
    if (options?.readSignal?.aborted || !activeIDs().includes(changeID)) return;
    if (!options?.readSignal) resetReadAbort(changeID);
    const hist = options?.historyRequested ?? true;
    setSnapshots((previous) => {
      const prev = previous.get(changeID);
      const mergedMessages =
        (!hist || !view.messagesAvailable) && prev
          ? prev.messages
          : mergeIncrementalMessages(
              prev?.messages,
              view.messages,
              view.afterMessageId,
              view.incremental,
            );
      return new Map([
        ...previous,
        [
          changeID,
          {
            ...view,
            incremental: undefined,
            afterMessageId: undefined,
            messagesAvailable: !hist && prev ? prev.messagesAvailable : view.messagesAvailable,
            messages: mergedMessages,
            hasMoreMessages:
              (view.incremental || !hist || mergedMessages.length > view.messages.length) && prev
                ? prev.hasMoreMessages
                : view.hasMoreMessages,
            olderCursor:
              (view.incremental || !hist || mergedMessages.length > view.messages.length) && prev
                ? prev.olderCursor
                : view.olderCursor,
            ...(!hist && prev?.admittedMessages ? { admittedMessages: prev.admittedMessages } : {}),
          },
        ],
      ]);
    });
    const target =
      hist && view.messagesAvailable ? agentFollower.next(changeID, view.messages) : undefined;
    const ide = untrack(c.panes.ide);
    if (
      target &&
      untrack(c.permissions.canDevelopProject) &&
      untrack(c.windowState.desktopSpace) === "ide" &&
      ide?.changeID === changeID &&
      ide.workspaceID &&
      !untrack(() => c.store.ideNavigation)
    )
      c.setStore((s) => {
        s.ideNavigation = {
          id: crypto.randomUUID(),
          workspaceID: ide.workspaceID ?? "",
          path: target.path,
          kind: "follow",
          ...(target.line ? { line: target.line } : {}),
        };
      });
  }

  let olderRequest: { changeId: string; beforeCursor: string } | undefined;
  const olderQuery = createAsyncRead({
    scope: c.selectedProjectID,
    fetch: async (_projectID, signal) => {
      const request = olderRequest;
      olderRequest = undefined;
      if (!request) return undefined;
      const readSignal = readAborts.get(request.changeId)?.signal;
      const view = await rpc.getAgentView({ ...request, history: true }, signal);
      return { ...request, view, readSignal };
    },
    onSuccess: (page) => {
      if (!page || page.readSignal?.aborted || !activeIDs().includes(page.changeId)) return;
      setSnapshots((previous) => {
        const current = previous.get(page.changeId);
        if (!current) return previous;
        return new Map([
          ...previous,
          [
            page.changeId,
            {
              ...current,
              hasMoreMessages: page.view.hasMoreMessages,
              olderCursor: page.view.olderCursor,
              messages: [
                ...page.view.messages,
                ...current.messages.filter((m) => !page.view.messages.some((n) => n.id === m.id)),
              ],
            },
          ],
        ]);
      });
    },
    fallbackError: "",
  });

  const ideTargets = createMemo<TypedRuntimeTarget[]>(() => {
    const project = c.board.selectedProject();
    if (!project || !c.permissions.canDevelopProject() || c.lifecycleProjectID() !== project.id)
      return [];
    const [userId, byId, changesByID] = [
      deps.sessionUserID(),
      c.board.ticketIndex().byID,
      new Map(c.changes().map((ch) => [ch.id, ch])),
    ];
    const titleFor = (id: string) => byId.get(id)?.title ?? ticketReference(id);
    let hasPersonal = false;
    const liveIDs = new Set<string>();
    const targets: TypedRuntimeTarget[] = c
      .attempts()
      .filter(
        (a) =>
          a.projectId === project.id &&
          (a.runtimeKind === "personal" || a.runtimeKind === "ticket") &&
          (a.workspaceKind !== "personal" || a.ownerUserId === userId) &&
          (a.state === "starting" || a.state === "ready"),
      )
      .map((a): TypedRuntimeTarget => {
        const isPersonal = a.workspaceKind === "personal";
        hasPersonal ||= isPersonal;
        if (a.changeId) liveIDs.add(a.changeId);
        const id = isPersonal ? `personal:${project.id}` : `change:${a.changeId}`;
        const label = isPersonal
          ? t("desktop.myWorkspaceLower")
          : a.changeId && changesByID.has(a.changeId)
            ? titleFor(a.changeId)
            : t("desktop.ticket");
        return {
          kind: isPersonal ? "personal" : "change",
          id,
          tabID: `ide:${id}`,
          label,
          envTitle: label,
          detail: runtimeStateLabel(a.state),
          attemptId: a.id,
          ...(a.changeId ? { changeId: a.changeId } : {}),
        };
      });
    if (!hasPersonal) targets.unshift(defaultPersonalTarget(project.id));
    for (const ch of c.changes()) {
      if (ch.projectId !== project.id || TERMINAL_CHANGE_STATES.has(ch.state) || liveIDs.has(ch.id))
        continue;
      const label = titleFor(ch.id);
      targets.push({
        kind: "change",
        id: `change:${ch.id}`,
        tabID: `ide:change:${ch.id}`,
        label,
        envTitle: label,
        detail: t("desktop.openSource"),
        changeId: ch.id,
      });
    }
    return targets;
  });

  const previewTargets = createMemo<TypedRuntimeTarget[]>(() => {
    const project = c.board.selectedProject();
    if (!project || c.lifecycleProjectID() !== project.id) return [];
    const staging = c.board.stagingRuntimeFor(project.id);
    const list = c.appPreviews().filter((p) => p.projectID === project.id);
    const hasStaged = list.some((p) => !p.attemptID || p.attemptID === staging?.id);
    const targets = [
      ...(hasStaged ? [] : [defaultStagingTarget(project.id, staging)]),
      ...list.map((p) => appPreviewTarget(project.id, p, staging)),
    ];
    return targets.length ? targets : [defaultStagingTarget(project.id)];
  });

  return {
    agent,
    observedAgentChangeID: () => {
      const id = c.assistantTicketID() ?? c.selectedTicketID();
      return id && snapshots().has(id) ? id : undefined;
    },
    agentViewLoaded: (changeID: string) => snapshots().has(changeID),
    currentReadSignal: (changeID: string) =>
      readAborts.get(changeID)?.signal ?? resetReadAbort(changeID),
    agentCommandScope: (
      kind: string,
      identity: string | null | undefined = c.assistantTicketID(),
      projectID = c.selectedProjectID(),
    ) => `${c.userID}:${JSON.stringify([projectID, kind, identity ?? null])}`,
    publishAgentView,
    async loadOlderMessages(changeId: string | undefined) {
      const beforeCursor = changeId ? agent(changeId).olderCursor : undefined;
      if (!changeId || !beforeCursor || olderQuery.loading()) return;
      olderRequest = { changeId, beforeCursor };
      await olderQuery.reload();
      if (olderQuery.error()) throw new Error(olderQuery.error());
    },
    resetAgentView() {
      for (const controller of readAborts.values()) controller.abort();
      readAborts.clear();
      setSnapshots(new Map());
      agentFollower.next(undefined, []);
    },
    ideTargets,
    previewTargets,
  };
}
