import { createEffect, createMemo, createSignal, Show } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import { workspaceTabRuntimeURL } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import { PaneBoundary } from "../ui/feedback";
import { Icon } from "../ui/icon";
import {
  browserWarmupEnvironment,
  type RuntimeContextOption,
  type RuntimeContextStatusTone,
  type RuntimeContextSubOption,
  type SplitPaneSlot,
  scheduleWarmup,
  setActiveIDEFile,
} from "./desktop-space-state";
import { useDesktopWorkspace } from "./kabiro-view-models";
import { RuntimeContextPicker } from "./runtime-context-picker";
import {
  LazyDeveloperIDEWorkspace as DeveloperIDEWorkspace,
  prefetchDeveloperWorkspaceChunks,
  LazyRuntimeWorkspaceTabs as RuntimeWorkspaceTabs,
} from "./runtime-navigation";
import { WindowHeader } from "./window-header";

function splitChannelLabel(label: string): { channel?: string; title: string } {
  const separator = label.indexOf(" · ");
  if (separator <= 0) return { title: label };
  const channel = label.slice(0, separator).trim();
  const title = label.slice(separator + 3).trim();
  return title ? { channel, title } : { title: label };
}

function ExternalLinkAction(props: { href: string | undefined; ariaLabel: string }) {
  return (
    <Show when={props.href}>
      {(url) => (
        <a
          class="workspace-action"
          data-icon-only="true"
          aria-label={props.ariaLabel}
          title={t("desktop.openInNewTab")}
          href={url()}
          target="_blank"
          rel="noopener noreferrer"
        >
          <Icon name="external" />
        </a>
      )}
    </Show>
  );
}

export function DesktopRuntimePanes(props: {
  slotFor: (pane: SplitPaneSlot) => "primary" | "secondary" | undefined;
  paneVisible: (pane: SplitPaneSlot) => boolean;
  isSplit: () => boolean;
  ticketRef: () => string;
  projectName: () => string;
  hasTicketPreview: () => boolean;
  hasTicketIDE: () => boolean;
  onClosePane: (slot: SplitPaneSlot) => void;
  onHeaderContextMenu: (event: MouseEvent, slot: SplitPaneSlot) => void;
}) {
  const {
    bootstrap,
    core: { signals, permissions, workspaces, windowState, pending, setError },
    agentState,
    presentation,
    controllers: { workspaceActions },
    commands: { runtimeNavigation },
  } = useDesktopWorkspace();
  const space = () => windowState.desktopSpace();

  type ScopedTargetPin = { readonly scopeKey: string; readonly targetID: string };

  const idePinScopeKey = createMemo(() => {
    const active = windowState.activeWorkspaceTab();
    const ticketMode =
      space() === "ticket" && windowState.hasPane("ide")
        ? windowState.hasPane("preview")
          ? "split-ide-preview"
          : "ide"
        : "";
    return `${signals.selectedProjectID() ?? ""}|${presentation.selectedChange()?.id ?? ""}|${active?.view === "ide" ? active.id : ""}|${ticketMode}`;
  });

  const previewPinScopeKey = createMemo(() => {
    const active = windowState.activeWorkspaceTab();
    const ticketMode =
      space() === "ticket" && windowState.hasPane("preview")
        ? windowState.hasPane("ide")
          ? "split-ide-preview"
          : "preview"
        : "";
    return `${signals.selectedProjectID() ?? ""}|${presentation.selectedChange()?.id ?? ""}|${active?.view === "preview" ? active.id : ""}|${ticketMode}`;
  });

  const [pinnedIDETarget, setPinnedIDETarget] = createSignal<ScopedTargetPin | undefined>();
  const [pinnedPreviewTarget, setPinnedPreviewTarget] = createSignal<ScopedTargetPin | undefined>();
  const [ideFocusLogs, setIDEFocusLogs] = createSignal<
    { id: string; process?: string | undefined } | undefined
  >();

  const pinnedIDETargetID = createMemo(() => {
    const pin = pinnedIDETarget();
    return pin && pin.scopeKey === idePinScopeKey() ? pin.targetID : undefined;
  });

  const pinnedPreviewTargetID = createMemo(() => {
    const pin = pinnedPreviewTarget();
    return pin && pin.scopeKey === previewPinScopeKey() ? pin.targetID : undefined;
  });

  const [idleWarm, setIdleWarm] = createSignal(false);
  createChangeEffect(
    () => ({ developer: permissions.canDevelopProject(), warm: idleWarm() }),
    ({ developer, warm }) => {
      if (!developer || warm) return;
      return scheduleWarmup({
        prefetch: prefetchDeveloperWorkspaceChunks,
        warm: () => setIdleWarm(true),
        environment: browserWarmupEnvironment(),
      });
    },
  );

  const [ideMounted, setIDEMounted] = createSignal(false);
  createEffect(
    () =>
      props.paneVisible("ide") ||
      workspaces.tabs().some((tab) => tab.view === "ide") ||
      (idleWarm() && permissions.canDevelopProject()),
    (wanted) => {
      if (wanted) setIDEMounted(true);
    },
  );

  // Pre-warm an already-running Main Preview iframe silently after the page's first idle tick so
  // clicking Preview reveals an already-hydrated page immediately (never starts stopped runtimes).
  const prewarmedPreviewKeys = new Set<string>();
  createChangeEffect(
    () =>
      [
        idleWarm(),
        signals.selectedProjectID(),
        signals.attempts(),
        agentState.previewTargets(),
      ] as const,
    ([warm, projectID, attempts, targets]) => {
      if (!warm || !projectID) return;
      const readyStaging = attempts.find(
        (attempt) =>
          attempt.projectId === projectID &&
          attempt.runtimeKind === "staging" &&
          attempt.currentStaging &&
          attempt.state === "ready",
      );
      if (!readyStaging) return;
      const key = `${projectID}:${readyStaging.id}`;
      if (prewarmedPreviewKeys.has(key)) return;
      const stagingTargets = targets.filter(
        (candidate) =>
          candidate.attemptId === readyStaging.id && candidate.id.startsWith("staging:"),
      );
      const target =
        stagingTargets.find((candidate) => !candidate.appChannel) ??
        stagingTargets.find((candidate) => candidate.appChannel === "app") ??
        stagingTargets[0];
      if (!target) return;
      prewarmedPreviewKeys.add(key);
      void runtimeNavigation.openPreviewTarget(target, { activate: false });
    },
  );

  // Only attach a workspace during background IDE shell warmup if that personal workspace is
  // already ready — never race with a paused/resuming gVisor snapshot.
  const prewarmIDEWorkspaceID = () => {
    const projectID = signals.selectedProjectID();
    return signals
      .attempts()
      .find(
        (attempt) =>
          attempt.projectId === projectID &&
          attempt.runtimeKind === "personal" &&
          attempt.state === "ready" &&
          Boolean(attempt.workspaceId),
      )?.workspaceId;
  };

  const hasMountedPreview = () => workspaces.tabs().some((tab) => tab.view === "preview");
  const [previewMounted, setPreviewMounted] = createSignal(false);
  createEffect(
    () => props.paneVisible("preview") || hasMountedPreview(),
    (wanted) => {
      if (wanted) setPreviewMounted(true);
    },
  );

  // Unified IDE tab resolution: respects explicit pane context pick, active IDE tab, or Ticket context.
  const resolvedIDETab = createMemo(() => {
    const projectID = signals.selectedProjectID();
    const tabs = workspaces.tabs();
    const pinned = pinnedIDETargetID();
    if (pinned) {
      const pinnedTab = tabs.find((tab) => tab.view === "ide" && tab.id === `ide:${pinned}`);
      if (pinnedTab) return pinnedTab;
    }
    const active = windowState.activeWorkspaceTab();
    if (active?.view === "ide") return active;
    if (space() === "ticket") {
      const changeID = presentation.selectedChange()?.id;
      if (changeID) {
        const ticketTab = tabs.find((tab) => tab.view === "ide" && tab.changeID === changeID);
        if (ticketTab) return ticketTab;
      }
    }
    if (!projectID) return undefined;
    return (
      tabs.find((tab) => tab.id === `ide:personal:${projectID}`) ??
      tabs.find((tab) => tab.view === "ide")
    );
  });

  // Unified Preview tab resolution: respects explicit pane context pick, active Preview tab, or Ticket context.
  const resolvedPreviewTab = createMemo(() => {
    const projectID = signals.selectedProjectID();
    const tabs = workspaces.tabs();
    const pinned = pinnedPreviewTargetID();
    if (pinned) {
      const target = agentState.previewTargets().find((candidate) => candidate.id === pinned);
      const pinnedTab = tabs.find(
        (tab) =>
          tab.view === "preview" &&
          (tab.id === pinned ||
            tab.id === `preview:${pinned}` ||
            Boolean(
              target?.attemptId &&
                tab.attemptID === target.attemptId &&
                tab.appChannel === target.appChannel,
            )),
      );
      if (pinnedTab) return pinnedTab;
    }
    const active = windowState.activeWorkspaceTab();
    if (active?.view === "preview") return active;
    if (space() === "ticket") {
      const target = runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id);
      if (target) {
        const ticketPreview = tabs.find(
          (tab) =>
            tab.view === "preview" &&
            (tab.id === `preview:${target.id}` ||
              Boolean(
                target.attemptId &&
                  tab.attemptID === target.attemptId &&
                  tab.appChannel === target.appChannel,
              )),
        );
        if (ticketPreview) return ticketPreview;
      }
    }
    if (!projectID) return undefined;
    return (
      tabs.find(
        (tab) => tab.view === "preview" && tab.id.startsWith(`preview:staging:${projectID}`),
      ) ?? tabs.find((tab) => tab.view === "preview")
    );
  });

  const ideExternalURL = () => {
    const tab = resolvedIDETab();
    return tab ? workspaceTabRuntimeURL(tab) : undefined;
  };
  const previewExternalURL = () => {
    const tab = resolvedPreviewTab();
    return tab ? workspaceTabRuntimeURL(tab) : undefined;
  };

  const selectedIDETargetID = createMemo(() => {
    const tab = resolvedIDETab();
    const targets = agentState.ideTargets();
    if (!tab) return targets[0]?.id ?? "";
    const stripped = tab.id.startsWith("ide:") ? tab.id.slice(4) : tab.id;
    const matched =
      targets.find((target) => target.id === stripped) ??
      (tab.changeID ? targets.find((target) => target.changeId === tab.changeID) : undefined) ??
      (tab.workspaceID
        ? targets.find((target) => target.workspaceId === tab.workspaceID)
        : undefined);
    return matched?.id ?? stripped;
  });

  const selectedPreviewTargetID = createMemo(() => {
    const tab = resolvedPreviewTab();
    const targets = agentState.previewTargets();
    if (!tab) return targets[0]?.id ?? "";
    const stripped = tab.id.startsWith("preview:") ? tab.id.slice(8) : tab.id;
    const matched =
      targets.find((target) => target.id === stripped) ??
      targets.find(
        (target) =>
          target.attemptId &&
          tab.attemptID === target.attemptId &&
          tab.appChannel === target.appChannel,
      ) ??
      (stripped.startsWith("staging:")
        ? targets.find((target) => target.id.startsWith("staging:"))
        : undefined);
    return matched?.id ?? stripped;
  });

  const ideContextOptions = createMemo<RuntimeContextOption[]>(() => {
    const changes = signals.changes();
    return agentState.ideTargets().map((target) => {
      if (!target.changeId) {
        return {
          id: target.id,
          label: t("desktop.myWorkspace"),
          triggerLabel: t("desktop.myWorkspaceMain"),
          badge: "main",
          detail: target.detail,
          group: "project",
        };
      }
      const change = changes.find((candidate) => candidate.id === target.changeId);
      const ref = change ? ticketReference(change.ticketId) : undefined;
      return {
        id: target.id,
        label: target.label,
        triggerLabel: target.label,
        badge: ref,
        detail: target.detail,
        group: "ticket",
      };
    });
  });

  const previewEnvironmentKey = (target: { id: string; attemptId?: string }) =>
    target.id.startsWith("staging:")
      ? "env:staging"
      : target.attemptId
        ? `env:attempt:${target.attemptId}`
        : `env:target:${target.id}`;

  const previewAppPillLabel = (target: { id: string; label: string; appChannel?: string }) => {
    if (target.id.startsWith("staging:")) return target.label;
    const { channel, title } = splitChannelLabel(target.label);
    if (channel) return channel;
    if (target.appChannel && target.appChannel !== "app") {
      return target.appChannel.replace(/^app-/, "").replaceAll("-", " ");
    }
    return title === "My Workspace" || title === t("desktop.myWorkspace") ? "App" : title;
  };

  const selectedPreviewTarget = createMemo(() => {
    const id = selectedPreviewTargetID();
    const targets = agentState.previewTargets();
    return targets.find((candidate) => candidate.id === id) ?? targets[0];
  });

  const previewStatusTone = (state: string | undefined): RuntimeContextStatusTone | undefined => {
    if (!state) return undefined;
    if (state === "running" || state === "ready") return "success";
    if (state === "failed" || state === "stopped") return "danger";
    return "warning";
  };

  const previewContextOptions = createMemo<RuntimeContextOption[]>(() => {
    const targets = agentState.previewTargets();
    const attempts = signals.attempts();
    const changes = signals.changes();
    const previews = signals.appPreviews();
    const grouped = new Map<string, (typeof targets)[number][]>();
    for (const target of targets) {
      const key = previewEnvironmentKey(target);
      const list = grouped.get(key);
      if (list) list.push(target);
      else grouped.set(key, [target]);
    }

    const toSubOptions = (envTargets: (typeof targets)[number][]): RuntimeContextSubOption[] =>
      envTargets.map((target) => {
        const preview = previews.find(
          (item) =>
            item.channel === target.appChannel &&
            (target.attemptId ? item.attemptID === target.attemptId : !item.attemptID),
        );
        return {
          id: target.id,
          label: previewAppPillLabel(target),
          badge: preview?.port ? `:${preview.port}` : undefined,
          statusTone: previewStatusTone(preview?.process?.state ?? preview?.state),
        };
      });

    const options: RuntimeContextOption[] = [];
    for (const [envKey, envTargets] of grouped) {
      const first = envTargets[0];
      if (!first) continue;
      const children = toSubOptions(envTargets);
      const appCountDetail =
        envTargets.length > 1 ? t("desktop.appCount", { count: envTargets.length }) : first.detail;
      if (envKey === "env:staging") {
        options.push({
          id: envKey,
          label: t("desktop.liveApp"),
          triggerLabel: t("desktop.liveAppMain"),
          badge: "main",
          detail: appCountDetail,
          group: "project",
          children,
        });
        continue;
      }
      const attempt = first.attemptId
        ? attempts.find((candidate) => candidate.id === first.attemptId)
        : undefined;
      const { title } = splitChannelLabel(first.label);
      if (attempt?.changeId) {
        const change = changes.find((candidate) => candidate.id === attempt.changeId);
        const ref = change ? ticketReference(change.ticketId) : undefined;
        options.push({
          id: envKey,
          label: title,
          triggerLabel: title,
          badge: ref,
          detail: appCountDetail,
          group: "ticket",
          children,
        });
        continue;
      }
      if (attempt?.workspaceKind === "personal") {
        options.push({
          id: envKey,
          label: t("desktop.myWorkspace"),
          triggerLabel: t("desktop.myWorkspaceDev"),
          badge: "dev",
          detail: appCountDetail,
          group: "project",
          children,
        });
        continue;
      }
      options.push({
        id: envKey,
        label: title,
        triggerLabel: title,
        detail: appCountDetail,
        group: "other",
        children,
      });
    }
    return options;
  });

  const ideFallbackLabel = () => {
    const label = resolvedIDETab()?.label;
    if (!label) return undefined;
    const prefix = `${t("desktop.ide")} · `;
    if (label.startsWith(prefix)) return label.slice(prefix.length);
    return label.startsWith("IDE · ") ? label.slice(6) : label;
  };

  const previewFallbackLabel = () => {
    const label = resolvedPreviewTab()?.label;
    if (!label) return undefined;
    const prefix = `${t("common.preview")} · `;
    if (label.startsWith(prefix)) return label.slice(prefix.length);
    return label.startsWith("Preview · ") ? label.slice(10) : label;
  };

  function enterSplitIDEPreview() {
    windowState.openBeside("ide", "preview");
  }

  function selectIDETarget(targetID: string) {
    const target = agentState.ideTargets().find((candidate) => candidate.id === targetID);
    if (!target) return;
    const shouldActivate = windowState.activeWorkspaceTab()?.view === "ide";
    void runtimeNavigation.openIDETarget(target, { activate: shouldActivate });
    if (target.changeId) {
      const change = signals.changes().find((candidate) => candidate.id === target.changeId);
      if (change) workspaceActions.selectTicket(change.ticketId);
    }
    setPinnedIDETarget({ scopeKey: idePinScopeKey(), targetID: target.id });
  }

  function selectPreviewTarget(targetID: string) {
    const targets = agentState.previewTargets();
    const direct = targets.find((candidate) => candidate.id === targetID);
    const currentChannel = selectedPreviewTarget()?.appChannel;
    const target =
      direct ??
      targets.find(
        (candidate) =>
          previewEnvironmentKey(candidate) === targetID && candidate.appChannel === currentChannel,
      ) ??
      targets.find(
        (candidate) =>
          previewEnvironmentKey(candidate) === targetID && candidate.appChannel === "app",
      ) ??
      targets.find((candidate) => previewEnvironmentKey(candidate) === targetID);
    if (!target) return;
    const shouldActivate = windowState.activeWorkspaceTab()?.view === "preview";
    void runtimeNavigation.openPreviewTarget(target, { activate: shouldActivate });
    setPinnedPreviewTarget({ scopeKey: previewPinScopeKey(), targetID: target.id });
  }

  function openLogsInIDE(process?: string) {
    if (!permissions.canDevelopProject()) return;
    setIDEMounted(true);
    setIDEFocusLogs({ id: crypto.randomUUID(), process });
    enterSplitIDEPreview();
  }

  return (
    <>
      {/* Unified IDE Window (Project main + Ticket branches via frosted glass context pill) */}
      <section
        class="tiled-split-pane workspace-window workspace-window-ide"
        data-slot={props.slotFor("ide")}
        data-prewarming={!props.paneVisible("ide") && ideMounted() ? "true" : undefined}
        aria-label={t("desktop.ide")}
        aria-hidden={!props.paneVisible("ide") ? "true" : undefined}
        hidden={!props.paneVisible("ide") && !ideMounted()}
        inert={!props.paneVisible("ide")}
      >
        <WindowHeader
          slot="ide"
          icon="ide"
          title={t("desktop.ide")}
          leading={
            <Show when={ideContextOptions().length > 0}>
              <RuntimeContextPicker
                ariaLabel={t("desktop.ideContextAria")}
                options={ideContextOptions()}
                selectedID={selectedIDETargetID()}
                fallbackLabel={ideFallbackLabel()}
                singleOptionNote={t("desktop.ideSingleOptionNote")}
                onSelect={selectIDETarget}
              />
            </Show>
          }
          actions={
            <ExternalLinkAction href={ideExternalURL()} ariaLabel={t("desktop.openIdeNewTab")} />
          }
          split={props.isSplit()}
          draggable={props.isSplit()}
          onSwap={props.isSplit() ? windowState.swapPanes : undefined}
          onClose={() => props.onClosePane("ide")}
          closeLabel={t("desktop.closeIde")}
          onContextMenu={(event) => props.onHeaderContextMenu(event, "ide")}
        />
        <div class="workspace-view-body runtime-pane-body flex min-h-0 min-w-0 flex-1 flex-col [&>.runtime-workspace-tab]:flex [&>.runtime-workspace-tab]:min-h-0 [&>.runtime-workspace-tab]:min-w-0 [&>.runtime-workspace-tab]:flex-1 [&>.runtime-workspace-tab[hidden]]:hidden">
          <Show when={ideMounted()}>
            <PaneBoundary>
              <DeveloperIDEWorkspace
                userID={bootstrap.session.user.id}
                projectID={signals.selectedProjectID()}
                allowed={permissions.canDevelopProject()}
                preparingSelection={windowState.projectMenuOpen()}
                workspaceID={
                  resolvedIDETab()?.workspaceID ??
                  (idleWarm() ? prewarmIDEWorkspaceID() : undefined)
                }
                preparationFailure={resolvedIDETab()?.preparationFailure}
                onRetrySelection={() => {
                  const tab = resolvedIDETab();
                  const target = agentState
                    .ideTargets()
                    .find((item) => `ide:${item.id}` === tab?.id);
                  if (target) {
                    setPinnedIDETarget({ scopeKey: idePinScopeKey(), targetID: target.id });
                    void runtimeNavigation.openIDETarget(target, {
                      activate: windowState.activeWorkspaceTab()?.view === "ide",
                    });
                  }
                }}
                onStartSelection={async () => {
                  const target = agentState.ideTargets().find((item) => !item.changeId);
                  if (target) {
                    setPinnedIDETarget({ scopeKey: idePinScopeKey(), targetID: target.id });
                    await runtimeNavigation.openIDETarget(target, {
                      activate: windowState.activeWorkspaceTab()?.view === "ide",
                    });
                  }
                }}
                active={props.paneVisible("ide")}
                onDevelopmentPreview={(message) => {
                  const tabID = runtimeNavigation.openDevelopmentPreview(
                    message.attemptID,
                    message.process,
                    message.label,
                    { activate: false },
                  );
                  if (!tabID) return;
                  enterSplitIDEPreview();
                  setPinnedPreviewTarget({ scopeKey: previewPinScopeKey(), targetID: tabID });
                }}
                navigation={signals.ideNavigation()}
                onNavigationOutcome={(id, error) => {
                  signals.setIDENavigation((current) => (current?.id === id ? undefined : current));
                  if (error) setError(plainErrorMessage(error));
                }}
                focusServiceLogs={ideFocusLogs()}
                onFocusServiceLogsHandled={(id) =>
                  setIDEFocusLogs((current) => (current?.id === id ? undefined : current))
                }
                onActiveFile={(workspaceID, path) =>
                  setActiveIDEFile(path ? { workspaceID, path } : undefined)
                }
                onSubmitTicket={() => {
                  const changeID = resolvedIDETab()?.changeID;
                  const change = changeID
                    ? signals.changes().find((candidate) => candidate.id === changeID)
                    : undefined;
                  if (change) {
                    workspaceActions.selectTicket(change.ticketId);
                    windowState.dockChat();
                  }
                }}
              />
            </PaneBoundary>
          </Show>
        </div>
      </section>

      {/* Unified Preview Window (Live App main + Ticket branch previews via frosted glass context pill) */}
      <section
        class="tiled-split-pane workspace-window workspace-window-preview"
        data-slot={props.slotFor("preview")}
        data-prewarming={!props.paneVisible("preview") && hasMountedPreview() ? "true" : undefined}
        aria-label={t("common.preview")}
        aria-hidden={!props.paneVisible("preview") ? "true" : undefined}
        hidden={!props.paneVisible("preview") && !hasMountedPreview()}
        inert={!props.paneVisible("preview")}
      >
        <WindowHeader
          slot="preview"
          icon="preview"
          title={t("common.preview")}
          leading={
            <Show when={previewContextOptions().length > 0}>
              <RuntimeContextPicker
                ariaLabel={t("desktop.previewContextAria")}
                subMenuAriaLabel={t("desktop.previewAppsAria")}
                options={previewContextOptions()}
                selectedID={selectedPreviewTargetID()}
                fallbackLabel={previewFallbackLabel()}
                singleOptionNote={t("desktop.previewSingleOptionNote")}
                onSelect={selectPreviewTarget}
              />
            </Show>
          }
          actions={
            <ExternalLinkAction
              href={previewExternalURL()}
              ariaLabel={t("desktop.openPreviewNewTab")}
            />
          }
          split={props.isSplit()}
          draggable={props.isSplit()}
          onSwap={props.isSplit() ? windowState.swapPanes : undefined}
          onClose={() => props.onClosePane("preview")}
          closeLabel={t("desktop.closePreview")}
          onContextMenu={(event) => props.onHeaderContextMenu(event, "preview")}
        />
        <div class="workspace-view-body runtime-pane-body flex min-h-0 min-w-0 flex-1 flex-col [&>.runtime-workspace-tab]:flex [&>.runtime-workspace-tab]:min-h-0 [&>.runtime-workspace-tab]:min-w-0 [&>.runtime-workspace-tab]:flex-1 [&>.runtime-workspace-tab[hidden]]:hidden">
          <Show when={previewMounted()}>
            <PaneBoundary>
              <RuntimeWorkspaceTabs
                projectID={signals.selectedProjectID() ?? ""}
                tabs={workspaces.tabs()}
                activeTabID={props.paneVisible("preview") ? resolvedPreviewTab()?.id : undefined}
                prewarm={idleWarm()}
                attempts={signals.attempts()}
                previews={signals.appPreviews()}
                pending={pending()}
                userID={bootstrap.session.user.id}
                canDevelop={permissions.canDevelopProject()}
                onRetryMainPreview={runtimeNavigation.retryMainPreview}
                onViewLogsInIDE={permissions.canDevelopProject() ? openLogsInIDE : undefined}
                onOpenTicket={(changeID) => {
                  const change = signals
                    .changes()
                    .find(
                      (candidate) =>
                        candidate.id === changeID &&
                        candidate.projectId === signals.selectedProjectID(),
                    );
                  if (change) workspaceActions.selectTicket(change.ticketId);
                }}
              />
            </PaneBoundary>
          </Show>
        </div>
      </section>
    </>
  );
}
