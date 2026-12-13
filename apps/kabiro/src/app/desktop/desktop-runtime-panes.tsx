import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, Show } from "solid-js";
import type { RuntimeDockTarget } from "../../coding/runtime/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import { type WorkspaceTab, workspaceTabRuntimeURL } from "../../shared/workspace-tabs";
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

function stripPaneLabelPrefix(
  label: string | undefined,
  localizedPrefix: string,
  englishPrefix: string,
): string | undefined {
  if (!label) return undefined;
  const prefix = `${localizedPrefix} · `;
  if (label.startsWith(prefix)) return label.slice(prefix.length);
  return label.startsWith(englishPrefix) ? label.slice(englishPrefix.length) : label;
}

function createStickyMount(wanted: () => boolean) {
  const [mounted, setMounted] = createSignal(false);
  createEffect(wanted, (shouldMount) => {
    if (shouldMount) setMounted(true);
  });
  return { mounted, forceMount: () => setMounted(true) };
}

function previewEnvironmentKey(target: { id: string; attemptId?: string }) {
  if (target.id.startsWith("staging:")) return "env:staging";
  return target.attemptId ? `env:attempt:${target.attemptId}` : `env:target:${target.id}`;
}

function previewStatusTone(state: string | undefined): RuntimeContextStatusTone | undefined {
  if (!state) return undefined;
  if (state === "running" || state === "ready") return "success";
  if (state === "failed" || state === "stopped") return "danger";
  return "warning";
}

function previewAppPillLabel(target: { id: string; label: string; appChannel?: string }) {
  if (target.id.startsWith("staging:")) return target.label;
  const { channel, title } = splitChannelLabel(target.label);
  if (channel) return channel;
  if (target.appChannel && target.appChannel !== "app") {
    return target.appChannel.replace(/^app-/, "").replaceAll("-", " ");
  }
  return title === "My Workspace" || title === t("desktop.myWorkspace") ? "App" : title;
}

function matchesPreviewTarget(tab: WorkspaceTab, target: RuntimeDockTarget | undefined): boolean {
  if (!target) return false;
  return (
    tab.id === `preview:${target.id}` ||
    Boolean(
      target.attemptId &&
        tab.attemptID === target.attemptId &&
        tab.appChannel === target.appChannel,
    )
  );
}

function externalURLFor(tab: WorkspaceTab | undefined): string | undefined {
  return tab ? workspaceTabRuntimeURL(tab) : undefined;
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

function RuntimePaneShell(props: {
  slot: "ide" | "preview";
  windowSlot: "primary" | "secondary" | undefined;
  visible: boolean;
  prewarming: boolean;
  mounted: boolean;
  title: string;
  pickerAriaLabel: string;
  pickerSubMenuAriaLabel?: string | undefined;
  options: readonly RuntimeContextOption[];
  selectedID: string;
  fallbackLabel: string | undefined;
  singleOptionNote: string;
  onSelect: (id: string) => void;
  externalURL: string | undefined;
  externalAriaLabel: string;
  isSplit: boolean;
  onSwap: (() => void) | undefined;
  onClose: () => void;
  closeLabel: string;
  onHeaderContextMenu: (event: MouseEvent) => void;
  children: JSX.Element;
}) {
  return (
    <section
      class={`tiled-split-pane workspace-window workspace-window-${props.slot}`}
      data-slot={props.windowSlot}
      data-prewarming={!props.visible && props.prewarming ? "true" : undefined}
      aria-label={props.title}
      aria-hidden={!props.visible ? "true" : undefined}
      hidden={!props.visible && !props.prewarming}
      inert={!props.visible}
    >
      <WindowHeader
        slot={props.slot}
        icon={props.slot}
        title={props.title}
        leading={
          <Show when={props.options.length > 0}>
            <RuntimeContextPicker
              ariaLabel={props.pickerAriaLabel}
              subMenuAriaLabel={props.pickerSubMenuAriaLabel}
              options={props.options}
              selectedID={props.selectedID}
              fallbackLabel={props.fallbackLabel}
              singleOptionNote={props.singleOptionNote}
              onSelect={props.onSelect}
            />
          </Show>
        }
        actions={
          <ExternalLinkAction href={props.externalURL} ariaLabel={props.externalAriaLabel} />
        }
        split={props.isSplit}
        draggable={props.isSplit}
        onSwap={props.isSplit ? props.onSwap : undefined}
        onClose={props.onClose}
        closeLabel={props.closeLabel}
        onContextMenu={props.onHeaderContextMenu}
      />
      <div class="workspace-view-body runtime-pane-body flex min-h-0 min-w-0 flex-1 flex-col [&>.runtime-workspace-tab]:flex [&>.runtime-workspace-tab]:min-h-0 [&>.runtime-workspace-tab]:min-w-0 [&>.runtime-workspace-tab]:flex-1 [&>.runtime-workspace-tab[hidden]]:hidden">
        <Show when={props.mounted}>
          <PaneBoundary>{props.children}</PaneBoundary>
        </Show>
      </div>
    </section>
  );
}

export function DesktopRuntimePanes(props: {
  slotFor: (pane: SplitPaneSlot) => "primary" | "secondary" | undefined;
  paneVisible: (pane: SplitPaneSlot) => boolean;
  isSplit: () => boolean;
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

  function createScopedPanePin(kind: "ide" | "preview") {
    const other = kind === "ide" ? "preview" : "ide";
    const scopeKey = createMemo(() => {
      const active = windowState.activeWorkspaceTab();
      const ticketMode =
        space() === "ticket" && windowState.hasPane(kind)
          ? windowState.hasPane(other)
            ? "split-ide-preview"
            : kind
          : "";
      return `${signals.selectedProjectID() ?? ""}|${presentation.selectedChange()?.id ?? ""}|${active?.view === kind ? active.id : ""}|${ticketMode}`;
    });
    const [pin, setPin] = createSignal<{ readonly scopeKey: string; readonly targetID: string }>();
    const targetID = createMemo(() => {
      const current = pin();
      return current && current.scopeKey === scopeKey() ? current.targetID : undefined;
    });
    return {
      targetID,
      setTargetID: (id: string) => setPin({ scopeKey: scopeKey(), targetID: id }),
    };
  }

  function resolveRuntimePaneTab(
    kind: "ide" | "preview",
    matchers: {
      pinned: (tab: WorkspaceTab, pinnedID: string) => boolean;
      ticket: (tab: WorkspaceTab) => boolean;
      projectDefault: (tab: WorkspaceTab, projectID: string) => boolean;
    },
    pinnedID: string | undefined,
  ): WorkspaceTab | undefined {
    const tabs = workspaces.tabs();
    if (pinnedID) {
      const pinnedTab = tabs.find((tab) => tab.view === kind && matchers.pinned(tab, pinnedID));
      if (pinnedTab) return pinnedTab;
    }
    const active = windowState.activeWorkspaceTab();
    if (active?.view === kind) return active;
    if (space() === "ticket") {
      const ticketTab = tabs.find((tab) => tab.view === kind && matchers.ticket(tab));
      if (ticketTab) return ticketTab;
    }
    const projectID = signals.selectedProjectID();
    if (!projectID) return undefined;
    return (
      tabs.find((tab) => tab.view === kind && matchers.projectDefault(tab, projectID)) ??
      tabs.find((tab) => tab.view === kind)
    );
  }

  const idePin = createScopedPanePin("ide");
  const previewPin = createScopedPanePin("preview");
  const [ideFocusLogs, setIDEFocusLogs] = createSignal<
    { id: string; process?: string | undefined } | undefined
  >();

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

  const ideMount = createStickyMount(
    () =>
      props.paneVisible("ide") ||
      workspaces.tabs().some((tab) => tab.view === "ide") ||
      (idleWarm() && permissions.canDevelopProject()),
  );
  const hasMountedPreview = () => workspaces.tabs().some((tab) => tab.view === "preview");
  const previewMount = createStickyMount(() => props.paneVisible("preview") || hasMountedPreview());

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

  // Unified IDE & Preview tab resolution: explicit pane context pick -> active tab -> Ticket context -> Project default.
  const resolvedIDETab = createMemo(() => {
    const changeID = presentation.selectedChange()?.id;
    return resolveRuntimePaneTab(
      "ide",
      {
        pinned: (tab, pinnedID) => tab.id === `ide:${pinnedID}`,
        ticket: (tab) => Boolean(changeID && tab.changeID === changeID),
        projectDefault: (tab, projectID) => tab.id === `ide:personal:${projectID}`,
      },
      idePin.targetID(),
    );
  });

  const resolvedPreviewTab = createMemo(() => {
    const pinnedID = previewPin.targetID();
    const pinnedTarget = pinnedID
      ? agentState.previewTargets().find((candidate) => candidate.id === pinnedID)
      : undefined;
    const ticketTarget =
      space() === "ticket"
        ? runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id)
        : undefined;
    return resolveRuntimePaneTab(
      "preview",
      {
        pinned: (tab, id) => tab.id === id || matchesPreviewTarget(tab, pinnedTarget),
        ticket: (tab) => matchesPreviewTarget(tab, ticketTarget),
        projectDefault: (tab, projectID) => tab.id.startsWith(`preview:staging:${projectID}`),
      },
      pinnedID,
    );
  });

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
      return {
        id: target.id,
        label: target.label,
        triggerLabel: target.label,
        badge: change ? ticketReference(change.ticketId) : undefined,
        detail: target.detail,
        group: "ticket",
      };
    });
  });

  const selectedPreviewTarget = createMemo(() => {
    const id = selectedPreviewTargetID();
    const targets = agentState.previewTargets();
    return targets.find((candidate) => candidate.id === id) ?? targets[0];
  });

  const previewContextOptions = createMemo<RuntimeContextOption[]>(() => {
    const targets = agentState.previewTargets();
    const attempts = signals.attempts();
    const changes = signals.changes();
    const previews = signals.appPreviews();
    const grouped = new Map<string, RuntimeDockTarget[]>();
    for (const target of targets) {
      const key = previewEnvironmentKey(target);
      const list = grouped.get(key);
      if (list) list.push(target);
      else grouped.set(key, [target]);
    }

    const toSubOptions = (envTargets: RuntimeDockTarget[]): RuntimeContextSubOption[] =>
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
      const detail =
        envTargets.length > 1 ? t("desktop.appCount", { count: envTargets.length }) : first.detail;
      const attempt = first.attemptId
        ? attempts.find((candidate) => candidate.id === first.attemptId)
        : undefined;
      const { title } = splitChannelLabel(first.label);
      const meta: Pick<RuntimeContextOption, "label" | "triggerLabel" | "badge" | "group"> =
        envKey === "env:staging"
          ? {
              label: t("desktop.liveApp"),
              triggerLabel: t("desktop.liveAppMain"),
              badge: "main",
              group: "project",
            }
          : attempt?.changeId
            ? {
                label: title,
                triggerLabel: title,
                badge: (() => {
                  const change = changes.find((candidate) => candidate.id === attempt.changeId);
                  return change ? ticketReference(change.ticketId) : undefined;
                })(),
                group: "ticket",
              }
            : attempt?.workspaceKind === "personal"
              ? {
                  label: t("desktop.myWorkspace"),
                  triggerLabel: t("desktop.myWorkspaceDev"),
                  badge: "dev",
                  group: "project",
                }
              : { label: title, triggerLabel: title, group: "other" };
      options.push({ id: envKey, ...meta, detail, children });
    }
    return options;
  });

  function enterSplitIDEPreview() {
    windowState.openBeside("ide", "preview");
  }

  function openPinnedIDETarget(target: RuntimeDockTarget) {
    idePin.setTargetID(target.id);
    return runtimeNavigation.openIDETarget(target, {
      activate: windowState.activeWorkspaceTab()?.view === "ide",
    });
  }

  function selectIDETarget(targetID: string) {
    const target = agentState.ideTargets().find((candidate) => candidate.id === targetID);
    if (!target) return;
    void openPinnedIDETarget(target);
    if (target.changeId) {
      const change = signals.changes().find((candidate) => candidate.id === target.changeId);
      if (change) workspaceActions.selectTicket(change.ticketId);
    }
  }

  function selectPreviewTarget(targetID: string) {
    const targets = agentState.previewTargets();
    const currentChannel = selectedPreviewTarget()?.appChannel;
    const target =
      targets.find((candidate) => candidate.id === targetID) ??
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
    void runtimeNavigation.openPreviewTarget(target, {
      activate: windowState.activeWorkspaceTab()?.view === "preview",
    });
    previewPin.setTargetID(target.id);
  }

  function openLogsInIDE(process?: string) {
    if (!permissions.canDevelopProject()) return;
    ideMount.forceMount();
    setIDEFocusLogs({ id: crypto.randomUUID(), process });
    enterSplitIDEPreview();
  }

  return (
    <>
      <RuntimePaneShell
        slot="ide"
        windowSlot={props.slotFor("ide")}
        visible={props.paneVisible("ide")}
        prewarming={ideMount.mounted()}
        mounted={ideMount.mounted()}
        title={t("desktop.ide")}
        pickerAriaLabel={t("desktop.ideContextAria")}
        options={ideContextOptions()}
        selectedID={selectedIDETargetID()}
        fallbackLabel={stripPaneLabelPrefix(resolvedIDETab()?.label, t("desktop.ide"), "IDE · ")}
        singleOptionNote={t("desktop.ideSingleOptionNote")}
        onSelect={selectIDETarget}
        externalURL={externalURLFor(resolvedIDETab())}
        externalAriaLabel={t("desktop.openIdeNewTab")}
        isSplit={props.isSplit()}
        onSwap={windowState.swapPanes}
        onClose={() => props.onClosePane("ide")}
        closeLabel={t("desktop.closeIde")}
        onHeaderContextMenu={(event) => props.onHeaderContextMenu(event, "ide")}
      >
        <DeveloperIDEWorkspace
          userID={bootstrap.session.user.id}
          projectID={signals.selectedProjectID()}
          allowed={permissions.canDevelopProject()}
          preparingSelection={windowState.projectMenuOpen()}
          workspaceID={
            resolvedIDETab()?.workspaceID ?? (idleWarm() ? prewarmIDEWorkspaceID() : undefined)
          }
          preparationFailure={resolvedIDETab()?.preparationFailure}
          onRetrySelection={() => {
            const tab = resolvedIDETab();
            const target = agentState.ideTargets().find((item) => `ide:${item.id}` === tab?.id);
            if (target) void openPinnedIDETarget(target);
          }}
          onStartSelection={async () => {
            const target = agentState.ideTargets().find((item) => !item.changeId);
            if (target) await openPinnedIDETarget(target);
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
            previewPin.setTargetID(tabID);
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
      </RuntimePaneShell>

      <RuntimePaneShell
        slot="preview"
        windowSlot={props.slotFor("preview")}
        visible={props.paneVisible("preview")}
        prewarming={hasMountedPreview()}
        mounted={previewMount.mounted()}
        title={t("common.preview")}
        pickerAriaLabel={t("desktop.previewContextAria")}
        pickerSubMenuAriaLabel={t("desktop.previewAppsAria")}
        options={previewContextOptions()}
        selectedID={selectedPreviewTargetID()}
        fallbackLabel={stripPaneLabelPrefix(
          resolvedPreviewTab()?.label,
          t("common.preview"),
          "Preview · ",
        )}
        singleOptionNote={t("desktop.previewSingleOptionNote")}
        onSelect={selectPreviewTarget}
        externalURL={externalURLFor(resolvedPreviewTab())}
        externalAriaLabel={t("desktop.openPreviewNewTab")}
        isSplit={props.isSplit()}
        onSwap={windowState.swapPanes}
        onClose={() => props.onClosePane("preview")}
        closeLabel={t("desktop.closePreview")}
        onHeaderContextMenu={(event) => props.onHeaderContextMenu(event, "preview")}
      >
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
                  candidate.id === changeID && candidate.projectId === signals.selectedProjectID(),
              );
            if (change) workspaceActions.selectTicket(change.ticketId);
          }}
        />
      </RuntimePaneShell>
    </>
  );
}
