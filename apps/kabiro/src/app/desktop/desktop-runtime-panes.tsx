import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, lazy, Show } from "solid-js";
import type { AgentMessage } from "../../agents/agent/contracts";
import { retryableMainPreview } from "../../coding/runtime/client";
import type { RuntimeDockTarget } from "../../coding/runtime/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import {
  ensureChangeSource,
  ensurePersonalSource,
  ensureStaging,
  ensureWorkspaceSource,
} from "../../platform/server-functions/coding";
import { plainErrorMessage } from "../../shared/command-error";
import { type WorkspaceTab, workspaceTabRuntimeURL } from "../../shared/workspace-tabs";
import { ensureI18nNamespaces, t } from "../i18n/client";
import { PaneBoundary } from "../ui/feedback";
import { Icon } from "../ui/icon";
import {
  type RuntimeContextOption,
  type RuntimeContextStatusTone,
  type RuntimeContextSubOption,
  type SplitPaneSlot,
  setActiveIDEFile,
  useDesktopWorkspace,
} from "./desktop-space-state";
import type { KabiroWorkspaceCommandsDependencies } from "./kabiro-workspace-commands";
import { RuntimeContextPicker } from "./runtime-context-picker";
import { WindowHeader } from "./window-header";

export const LazyRuntimeWorkspaceTabs = lazy(async () => {
  const [, mod] = await Promise.all([
    ensureI18nNamespaces("workspace"),
    import("../../coding/runtime/runtime-workspace"),
  ]);
  return { default: mod.RuntimeWorkspaceTabs };
});
const LazyDeveloperIDEWorkspace = lazy(async () => {
  const [, mod] = await Promise.all([
    ensureI18nNamespaces("workspace"),
    import("../../coding/workspace/developer-ide-workspace"),
  ]);
  return { default: mod.DeveloperIDEWorkspace };
});
const DeveloperIDEWorkspace = LazyDeveloperIDEWorkspace;
const RuntimeWorkspaceTabs = LazyRuntimeWorkspaceTabs;

export function createRuntimeNavigation(dependencies: KabiroWorkspaceCommandsDependencies) {
  const { signals, workspaces, windowState, permissions, mutate } = dependencies.core;
  const { agentState, presentation } = dependencies;
  const { workspaceActions, reads } = dependencies.controllers;
  const preparingPreviews = new Set<string>();

  async function openIDETarget(target: RuntimeDockTarget, options?: { activate?: boolean }) {
    const projectID = signals.selectedProjectID();
    if (!permissions.canDevelopProject() || !projectID) return;
    const tabID = `ide:${target.id}`;
    const change = target.changeId
      ? signals.changes().find((c) => c.id === target.changeId)
      : undefined;
    const workspaceID =
      workspaces.tabs().find((tab) => tab.id === tabID)?.workspaceID ?? target.workspaceId;
    const baseTab = {
      id: tabID,
      view: "ide" as const,
      label: t("desktop.ideTabLabel", { label: target.label }),
      ...(target.attemptId ? { attemptID: target.attemptId } : {}),
      ...(target.changeId ? { changeID: target.changeId } : {}),
      ...(change ? { ticketID: change.ticketId } : {}),
    };
    const opening: WorkspaceTab = { ...baseTab, ...(workspaceID ? { workspaceID } : {}) };
    if (options?.activate === false) workspaceActions.upsertBackgroundTab(opening);
    else workspaceActions.openWorkspaceTab(opening);
    await mutate(
      async () => {
        const source = await (target.workspaceId
          ? ensureWorkspaceSource({ data: [target.workspaceId] })
          : target.changeId
            ? ensureChangeSource({ data: [target.changeId] })
            : ensurePersonalSource({ data: [projectID] })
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
        workspaces.update({ ...baseTab, workspaceID: source.workspaceID }, projectID);
        if (source.workspaceID !== workspaceID) await reads.refreshServerState();
      },
      () => signals.selectedProjectID() === projectID,
      `runtime:${tabID}`,
    );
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
    if (target.attemptId || !target.projectId) return;
    const stagingProjectID = target.projectId;
    preparingPreviews.add(tabID);
    try {
      await mutate(
        async () => {
          const attempt = await ensureStaging({ data: [stagingProjectID] });
          workspaces.update({ ...previewTab, attemptID: attempt.id }, projectID);
          await reads.refreshServerState();
        },
        () => signals.selectedProjectID() === projectID,
        `runtime:${tabID}`,
      );
    } finally {
      preparingPreviews.delete(tabID);
    }
  }

  return {
    openIDETarget,
    async openIDEFile(filePath: string, line?: number) {
      const projectID = signals.selectedProjectID();
      const target =
        agentState.ideTargets().find((entry) => !entry.changeId) ?? agentState.ideTargets()[0];
      if (!permissions.canDevelopProject() || !projectID || !target) return;
      await openIDETarget(target);
      const tab = workspaces.tabs().find((c) => c.id === `ide:${target.id}`);
      const normalizedPath = filePath.replace(/^\/+/, "").trim();
      if (signals.selectedProjectID() !== projectID || !tab?.workspaceID || !normalizedPath) return;
      signals.setIDENavigation({
        id: crypto.randomUUID(),
        workspaceID: tab.workspaceID,
        path: normalizedPath,
        kind: "file",
        ...(line && line > 0 ? { line } : {}),
      });
    },
    async openChatActivity(message: AgentMessage, kind: "file" | "diff") {
      const navigation = message.activity?.navigation;
      const projectID = signals.selectedProjectID();
      const changeID = presentation.selectedChange()?.id;
      const target = agentState.ideTargets().find((c) => c.changeId === changeID);
      if (!navigation || !projectID || !changeID || !target || !permissions.canDevelopProject())
        return;
      if (windowState.activeWorkspaceTab()?.view === "ticket") {
        if (windowState.agentOpen()) windowState.openBeside("chat", "ide");
        else windowState.openSolo("ide");
        if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
        await openIDETarget(target, { activate: false });
      } else await openIDETarget(target);
      const tab = workspaces.tabs().find((c) => c.view === "ide" && c.changeID === changeID);
      if (signals.selectedProjectID() !== projectID || !tab?.workspaceID) return;
      signals.setIDENavigation({
        id: crypto.randomUUID(),
        workspaceID: tab.workspaceID,
        path: navigation.path,
        kind,
        ...(navigation.diff ? { diff: navigation.diff } : {}),
        ...(navigation.truncated ? { truncated: true } : {}),
      });
    },
    openPreviewTarget,
    async retryMainPreview(tab: WorkspaceTab) {
      const projectID = signals.selectedProjectID();
      if (!projectID || preparingPreviews.has(tab.id)) return;
      const original = signals
        .attempts()
        .find((a) => a.id === tab.attemptID && a.projectId === projectID);
      if (tab.view !== "preview" || !retryableMainPreview(original, projectID))
        throw new Error(t("desktop.errMainPreviewNotSettled"));
      preparingPreviews.add(tab.id);
      try {
        const attempt = await ensureStaging({ data: [projectID] });
        workspaces.update({ ...tab, attemptID: attempt.id }, projectID);
        await reads.refreshServerState();
      } finally {
        preparingPreviews.delete(tab.id);
      }
    },
    ticketPreviewTarget(changeID: string | undefined) {
      if (!changeID) return undefined;
      const owned = new Set(
        signals
          .attempts()
          .filter(
            (a) =>
              a.projectId === signals.selectedProjectID() &&
              a.changeId === changeID &&
              a.state === "ready",
          )
          .map((a) => a.id),
      );
      return agentState
        .previewTargets()
        .find((target) => target.attemptId && owned.has(target.attemptId) && target.appChannel);
    },
    openDevelopmentPreview(
      attemptID: string,
      process: string,
      label: string,
      options?: { activate?: boolean },
    ): string | undefined {
      const attempt = signals
        .attempts()
        .find(
          (c) =>
            c.id === attemptID &&
            c.projectId === signals.selectedProjectID() &&
            c.state === "ready" &&
            c.workspaceId !== null,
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
    },
  };
}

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
  const [forced, setForced] = createSignal(false);
  const mounted = createMemo<boolean>((prev) => Boolean(prev || forced() || wanted()));
  return { mounted, forceMount: () => setForced(true) };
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
        context={
          <Show when={props.options.length > 0}>
            <RuntimeContextPicker
              ariaLabel={props.pickerAriaLabel}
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
        hasActions={Boolean(props.externalURL)}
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

  const ideMount = createStickyMount(
    () => props.paneVisible("ide") || workspaces.tabs().some((tab) => tab.view === "ide"),
  );
  const hasMountedPreview = () => workspaces.tabs().some((tab) => tab.view === "preview");
  const previewMount = createStickyMount(() => props.paneVisible("preview") || hasMountedPreview());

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
          workspaceID={resolvedIDETab()?.workspaceID}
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
          prewarm={false}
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
