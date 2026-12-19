import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, onSettled, Show } from "solid-js";
import type { AgentMessage } from "../../agents/agent/contracts";
import { retryableMainPreview } from "../../coding/runtime/client";
import type { AppPreview, RuntimeAttempt, RuntimeDockTarget } from "../../coding/runtime/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import {
  ensureChangeSource,
  ensurePersonalSource,
  ensureStaging,
  ensureWorkspaceSource,
} from "../../platform/server-functions/coding";
import { plainErrorMessage } from "../../shared/command-error";
import { developerIDEOrigin } from "../../shared/runtime-origins";
import { type WorkspaceTab, workspaceTabRuntimeURL } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import { definePanel, PaneBoundary } from "../ui/feedback";
import { Icon } from "../ui/icon";
import {
  type RuntimeContextStatusTone,
  type RuntimePickerItem,
  type RuntimePickerSection,
  type SplitPaneSlot,
  setActiveIDEFile,
  useDesktopActions,
  useDesktopAssistant,
  useDesktopLayout,
  useDesktopProject,
  useDesktopSession,
} from "./desktop-space-state";
import type { KabiroWorkspaceCommandsDependencies } from "./kabiro-workspace-commands";
import { RuntimeContextPicker } from "./runtime-context-picker";
import { WindowHeader } from "./window-header";

export const LazyRuntimeWorkspaceTabs = definePanel(
  async () => (await import("../../coding/runtime/runtime-workspace")).RuntimeWorkspaceTabs,
);
const LazyDeveloperIDEWorkspace = definePanel(
  async () =>
    (await import("../../coding/workspace/developer-ide-workspace")).DeveloperIDEWorkspace,
);

const matchesPreviewTarget = (tab: WorkspaceTab, target: RuntimeDockTarget | undefined): boolean =>
  Boolean(
    target &&
      (tab.id === `preview:${target.id}` ||
        (target.attemptId &&
          tab.attemptID === target.attemptId &&
          tab.appChannel === target.appChannel)),
  );

export function createRuntimeNavigation(dependencies: KabiroWorkspaceCommandsDependencies) {
  const { signals, workspaces, windowState, permissions, mutate } = dependencies.core;
  const { agentState, presentation } = dependencies;
  const { workspaceActions, reads } = dependencies.controllers;
  const preparingPreviews = new Set<string>();

  const openTab = (tab: WorkspaceTab, activate = true) =>
    activate ? workspaceActions.openWorkspaceTab(tab) : workspaceActions.upsertBackgroundTab(tab);

  async function withPreviewLock<T>(tabID: string, task: () => Promise<T>): Promise<T> {
    preparingPreviews.add(tabID);
    try {
      return await task();
    } finally {
      preparingPreviews.delete(tabID);
    }
  }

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
    openTab(opening, options?.activate !== false);
    await mutate(
      async () => {
        const source = await (target.workspaceId
          ? ensureWorkspaceSource({ data: target.workspaceId })
          : target.changeId
            ? ensureChangeSource({ data: target.changeId })
            : ensurePersonalSource({ data: projectID })
        ).catch((cause: unknown) => {
          const failure =
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("desktop.errWorkspaceFilesFailed");
          workspaces.update({ ...opening, preparationFailure: failure }, projectID);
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
      .find((tab) => tab.view === "preview" && matchesPreviewTarget(tab, target));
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
    openTab(previewTab, activate);
    if (target.attemptId || !target.projectId) return;
    const stagingProjectID = target.projectId;
    await withPreviewLock(tabID, () =>
      mutate(
        async () => {
          const attempt = await ensureStaging({ data: stagingProjectID });
          workspaces.update({ ...previewTab, attemptID: attempt.id }, projectID);
          await reads.refreshServerState();
        },
        () => signals.selectedProjectID() === projectID,
        `runtime:${tabID}`,
      ),
    );
  }

  return {
    openIDETarget,
    async openIDEFile(filePath: string, line?: number) {
      const projectID = signals.selectedProjectID();
      const target = agentState.ideTargets().find((e) => !e.changeId) ?? agentState.ideTargets()[0];
      if (!permissions.canDevelopProject() || !projectID || !target) return;
      await openIDETarget(target);
      const tab = workspaces.tabs().find((c) => c.id === `ide:${target.id}`);
      const path = filePath.replace(/^\/+/, "").trim();
      if (signals.selectedProjectID() === projectID && tab?.workspaceID && path)
        signals.setIDENavigation({
          id: crypto.randomUUID(),
          workspaceID: tab.workspaceID,
          path,
          kind: "file",
          ...(line && line > 0 ? { line } : {}),
        });
    },
    async openChatActivity(message: AgentMessage, kind: "file" | "diff") {
      const nav = message.activity?.navigation;
      const projectID = signals.selectedProjectID();
      const changeID = presentation.selectedChange()?.id;
      const target = agentState.ideTargets().find((c) => c.changeId === changeID);
      if (!nav || !projectID || !changeID || !target || !permissions.canDevelopProject()) return;
      if (windowState.activeWorkspaceTab()?.view === "ticket") {
        if (windowState.agentOpen()) windowState.openBeside("chat", "ide");
        else windowState.openSolo("ide");
        if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
        await openIDETarget(target, { activate: false });
      } else await openIDETarget(target);
      const tab = workspaces.tabs().find((c) => c.view === "ide" && c.changeID === changeID);
      if (signals.selectedProjectID() === projectID && tab?.workspaceID)
        signals.setIDENavigation({
          id: crypto.randomUUID(),
          workspaceID: tab.workspaceID,
          path: nav.path,
          kind,
          ...(nav.diff ? { diff: nav.diff } : {}),
          ...(nav.truncated ? { truncated: true } : {}),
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
      await withPreviewLock(tab.id, async () => {
        const attempt = await ensureStaging({ data: projectID });
        workspaces.update({ ...tab, attemptID: attempt.id }, projectID);
        await reads.refreshServerState();
      });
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
      const tab: WorkspaceTab = {
        id: `preview:workspace:${attempt.workspaceId}:${process}`,
        view: "preview",
        label: t("desktop.developmentTabLabel", { label }),
        attemptID,
        appChannel: process,
      };
      openTab(tab, options?.activate !== false);
      return tab.id;
    },
  };
}

type GroupKey = "project" | "ticket" | "other";
const GROUP_LABELS: Record<GroupKey, () => string> = {
  project: () => t("desktop.runtimeGroupProject"),
  ticket: () => t("desktop.runtimeGroupTickets"),
  other: () => t("desktop.runtimeGroupOther"),
};

function splitChannelLabel(label: string): { channel?: string; title: string } {
  const sep = label.indexOf(" · ");
  if (sep <= 0) return { title: label };
  const title = label.slice(sep + 3).trim();
  return title ? { channel: label.slice(0, sep).trim(), title } : { title: label };
}

const stripPrefix = (label: string | undefined, loc: string, en: string) =>
  !label
    ? undefined
    : label.startsWith(`${loc} · `)
      ? label.slice(loc.length + 3)
      : label.startsWith(en)
        ? label.slice(en.length)
        : label;

const previewEnvKey = (t: { id: string; attemptId?: string }) =>
  t.id.startsWith("staging:")
    ? "env:staging"
    : t.attemptId
      ? `env:attempt:${t.attemptId}`
      : `env:target:${t.id}`;

const previewStatusTone = (state: string | undefined): RuntimeContextStatusTone | undefined =>
  !state
    ? undefined
    : state === "running" || state === "ready"
      ? "success"
      : state === "failed" || state === "stopped"
        ? "danger"
        : "warning";

function previewAppPillLabel(target: { id: string; label: string; appChannel?: string }) {
  if (target.id.startsWith("staging:")) return target.label;
  const { channel, title } = splitChannelLabel(target.label);
  if (channel) return channel;
  if (target.appChannel && target.appChannel !== "app")
    return target.appChannel.replace(/^app-/, "").replaceAll("-", " ");
  return title === "My Workspace" || title === t("desktop.myWorkspace") ? "App" : title;
}

function buildIDEPickerSections(
  targets: readonly RuntimeDockTarget[],
  changes: readonly { id: string; ticketId: string }[],
): RuntimePickerSection[] {
  const [project, ticket]: [RuntimePickerItem[], RuntimePickerItem[]] = [[], []];
  for (const target of targets) {
    if (!target.changeId)
      project.push({
        id: target.id,
        label: t("desktop.myWorkspace"),
        triggerLabel: t("desktop.myWorkspaceMain"),
        badge: "main",
        detail: target.detail,
      });
    else {
      const change = changes.find((c) => c.id === target.changeId);
      const badge = change ? ticketReference(change.ticketId) : undefined;
      ticket.push({
        id: target.id,
        label: target.label,
        badge,
        triggerBadge: badge,
        detail: target.detail,
      });
    }
  }
  return [
    ...(project.length ? [{ key: "project", label: GROUP_LABELS.project(), items: project }] : []),
    ...(ticket.length ? [{ key: "ticket", label: GROUP_LABELS.ticket(), items: ticket }] : []),
  ];
}

function resolvePreviewEnvMeta(
  envKey: string,
  first: RuntimeDockTarget,
  attempts: readonly RuntimeAttempt[],
  changes: readonly { id: string; ticketId: string }[],
): { group: GroupKey; label: string; triggerLabel: string; badge?: string | undefined } {
  const attempt = first.attemptId ? attempts.find((c) => c.id === first.attemptId) : undefined;
  const { title } = splitChannelLabel(first.label);
  if (envKey === "env:staging")
    return {
      group: "project",
      label: t("desktop.liveApp"),
      triggerLabel: t("desktop.liveAppMain"),
      badge: "main",
    };
  if (attempt?.changeId) {
    const change = changes.find((c) => c.id === attempt.changeId);
    return {
      group: "ticket",
      label: title,
      triggerLabel: title,
      badge: change ? ticketReference(change.ticketId) : undefined,
    };
  }
  if (attempt?.workspaceKind === "personal")
    return {
      group: "project",
      label: t("desktop.myWorkspace"),
      triggerLabel: t("desktop.myWorkspaceDev"),
      badge: "dev",
    };
  return { group: "other", label: title, triggerLabel: title };
}

function buildPreviewPickerSections(
  targets: readonly RuntimeDockTarget[],
  attempts: readonly RuntimeAttempt[],
  changes: readonly { id: string; ticketId: string }[],
  previews: readonly AppPreview[],
): RuntimePickerSection[] {
  const grouped = new Map<string, RuntimeDockTarget[]>();
  for (const target of targets) {
    const key = previewEnvKey(target);
    const list = grouped.get(key) ?? [];
    list.push(target);
    grouped.set(key, list);
  }
  const singles: Record<GroupKey, RuntimePickerItem[]> = { project: [], ticket: [], other: [] };
  const multi: Record<GroupKey, RuntimePickerSection[]> = { project: [], ticket: [], other: [] };
  const statusFor = (target: RuntimeDockTarget) => {
    const hit = previews.find(
      (i) =>
        i.channel === target.appChannel &&
        (target.attemptId ? i.attemptID === target.attemptId : !i.attemptID),
    );
    return {
      portBadge: hit?.port ? `:${hit.port}` : undefined,
      statusTone: previewStatusTone(hit?.process?.state ?? hit?.state),
    };
  };

  for (const [envKey, envTargets] of grouped) {
    const first = envTargets[0];
    if (!first) continue;
    const meta = resolvePreviewEnvMeta(envKey, first, attempts, changes);
    const triggerBadge = meta.group !== "project" ? meta.badge : undefined;
    if (envTargets.length === 1) {
      singles[meta.group].push({
        id: first.id,
        label: meta.label,
        triggerLabel: meta.triggerLabel,
        badge: meta.badge,
        triggerBadge,
        detail: first.detail,
        ...statusFor(first),
      });
    } else {
      multi[meta.group].push({
        key: `env:${envKey}`,
        label: meta.label,
        badge: meta.badge,
        detail: t("desktop.appCount", { count: envTargets.length }),
        items: envTargets.map((target) => {
          const subLabel = previewAppPillLabel(target);
          return {
            id: target.id,
            label: subLabel,
            triggerLabel: meta.label,
            triggerSubLabel: subLabel,
            triggerBadge,
            ...statusFor(target),
          };
        }),
      });
    }
  }
  return (["project", "ticket", "other"] as const).flatMap((k) => [
    ...(singles[k].length ? [{ key: k, label: GROUP_LABELS[k](), items: singles[k] }] : []),
    ...multi[k],
  ]);
}

function resolveSelectedTargetID(
  tab: WorkspaceTab | undefined,
  prefix: string,
  targets: readonly RuntimeDockTarget[],
  fallbackMatch: (target: RuntimeDockTarget, tab: WorkspaceTab, stripped: string) => boolean,
): string {
  if (!tab) return targets[0]?.id ?? "";
  const stripped = tab.id.startsWith(prefix) ? tab.id.slice(prefix.length) : tab.id;
  return (
    targets.find((c) => c.id === stripped)?.id ??
    targets.find((c) => fallbackMatch(c, tab, stripped))?.id ??
    stripped
  );
}

interface PaneHostProps {
  slotFor: (pane: SplitPaneSlot) => "primary" | "secondary" | undefined;
  paneVisible: (pane: SplitPaneSlot) => boolean;
  isSplit: () => boolean;
  onClosePane: (slot: SplitPaneSlot) => void;
  onHeaderContextMenu: (event: MouseEvent, slot: SplitPaneSlot) => void;
}

function RuntimePaneShell(props: {
  slot: "ide" | "preview";
  host: PaneHostProps;
  prewarming: boolean;
  mounted: boolean;
  title: string;
  pickerAriaLabel: string;
  sections: readonly RuntimePickerSection[];
  selectedID: string;
  fallbackLabel: string | undefined;
  singleOptionNote: string;
  onSelect: (id: string) => void;
  externalURL: string | undefined;
  externalAriaLabel: string;
  onSwap: () => void;
  closeLabel: string;
  children: JSX.Element;
}) {
  const visible = () => props.host.paneVisible(props.slot);
  const split = () => props.host.isSplit();
  return (
    <section
      class={`tiled-split-pane workspace-window workspace-window-${props.slot}`}
      data-slot={props.host.slotFor(props.slot)}
      data-prewarming={!visible() && props.prewarming ? "true" : undefined}
      aria-label={props.title}
      aria-hidden={!visible() ? "true" : undefined}
      hidden={!visible() && !props.prewarming}
      inert={!visible()}
    >
      <WindowHeader
        slot={props.slot}
        icon={props.slot}
        title={props.title}
        context={
          <Show when={props.sections.length > 0}>
            <RuntimeContextPicker
              ariaLabel={props.pickerAriaLabel}
              sections={props.sections}
              selectedID={props.selectedID}
              fallbackLabel={props.fallbackLabel}
              singleOptionNote={props.singleOptionNote}
              onSelect={props.onSelect}
            />
          </Show>
        }
        actions={
          <Show when={props.externalURL}>
            {(url) => (
              <a
                class="workspace-action"
                data-icon-only="true"
                aria-label={props.externalAriaLabel}
                title={t("desktop.openInNewTab")}
                href={url()}
                target="_blank"
                rel="noopener noreferrer"
              >
                <Icon name="external" />
              </a>
            )}
          </Show>
        }
        hasActions={Boolean(props.externalURL)}
        split={split()}
        draggable={split()}
        onSwap={split() ? props.onSwap : undefined}
        onClose={() => props.host.onClosePane(props.slot)}
        closeLabel={props.closeLabel}
        onContextMenu={(e) => props.host.onHeaderContextMenu(e, props.slot)}
      />
      <div class="workspace-view-body runtime-pane-body flex min-h-0 min-w-0 flex-1 flex-col [&>.runtime-workspace-tab]:flex [&>.runtime-workspace-tab]:min-h-0 [&>.runtime-workspace-tab]:min-w-0 [&>.runtime-workspace-tab]:flex-1 [&>.runtime-workspace-tab[hidden]]:hidden">
        <Show when={props.mounted}>
          <PaneBoundary>{props.children}</PaneBoundary>
        </Show>
      </div>
    </section>
  );
}

export function DesktopRuntimePanes(props: PaneHostProps) {
  const { bootstrap, permissions } = useDesktopSession();
  const { signals } = useDesktopProject();
  const { workspaces, windowState } = useDesktopLayout();
  const { agentState, presentation } = useDesktopAssistant();
  const {
    derived,
    pending,
    setError,
    controllers: { workspaceActions },
    commands: { runtimeNavigation },
  } = useDesktopActions();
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
    return {
      targetID: createMemo(() => (pin()?.scopeKey === scopeKey() ? pin()?.targetID : undefined)),
      setTargetID: (id: string) => setPin({ scopeKey: scopeKey(), targetID: id }),
    };
  }

  function resolvePaneTab(
    kind: "ide" | "preview",
    matchers: {
      pinned: (tab: WorkspaceTab, pinnedID: string) => boolean;
      ticket: (tab: WorkspaceTab) => boolean;
      projectDefault: (tab: WorkspaceTab, projectID: string) => boolean;
    },
    pinnedID: string | undefined,
  ): WorkspaceTab | undefined {
    const tabs = workspaces.tabs().filter((tab) => tab.view === kind);
    const pinnedTab = pinnedID ? tabs.find((tab) => matchers.pinned(tab, pinnedID)) : undefined;
    if (pinnedTab) return pinnedTab;
    const active = windowState.activeWorkspaceTab();
    if (active?.view === kind) return active;
    if (space() === "ticket") {
      const ticketTab = tabs.find(matchers.ticket);
      if (ticketTab) return ticketTab;
    }
    const projectID = signals.selectedProjectID();
    return projectID
      ? (tabs.find((tab) => matchers.projectDefault(tab, projectID)) ?? tabs[0])
      : undefined;
  }

  const idePin = createScopedPanePin("ide");
  const previewPin = createScopedPanePin("preview");
  const [ideFocusLogs, setIDEFocusLogs] = createSignal<{
    id: string;
    process?: string | undefined;
  }>();
  const [ideForced, setIDEForced] = createSignal(false);
  const hasMountedPreview = () => workspaces.tabs().some((tab) => tab.view === "preview");
  const ideMounted = createMemo<boolean>((prev) =>
    Boolean(
      prev ||
        ideForced() ||
        props.paneVisible("ide") ||
        workspaces.tabs().some((c) => c.view === "ide"),
    ),
  );

  // Idle-prewarm the stateless Static Theia IDE shell + TLS connection once a Developer
  // opens a project, so clicking "IDE" flips from offscreen to visible in <50ms without
  // starting any AI inference.
  onSettled(() => {
    if (
      typeof window === "undefined" ||
      !permissions.canDevelopProject() ||
      !signals.selectedProjectID() ||
      ideMounted()
    )
      return;
    const origin = developerIDEOrigin(window.location.origin, bootstrap.session.user.id);
    if (!document.head.querySelector(`link[rel="preconnect"][href="${origin}"]`)) {
      const link = document.createElement("link");
      link.rel = "preconnect";
      link.href = origin;
      document.head.append(link);
    }
    const trigger = () => setIDEForced(true);
    if (typeof window.requestIdleCallback === "function") {
      const handle = window.requestIdleCallback(trigger, { timeout: 600 });
      return () => window.cancelIdleCallback(handle);
    }
    const timer = setTimeout(trigger, 250);
    return () => clearTimeout(timer);
  });
  const previewMounted = createMemo<boolean>((prev) =>
    Boolean(prev || props.paneVisible("preview") || hasMountedPreview()),
  );

  const resolvedIDETab = createMemo(() => {
    const changeID = presentation.selectedChange()?.id;
    return resolvePaneTab(
      "ide",
      {
        pinned: (tab, id) => tab.id === `ide:${id}`,
        ticket: (tab) => Boolean(changeID && tab.changeID === changeID),
        projectDefault: (tab, pid) => tab.id === `ide:personal:${pid}`,
      },
      idePin.targetID(),
    );
  });
  const resolvedPreviewTab = createMemo(() => {
    const pinnedID = previewPin.targetID();
    const pinnedTarget = pinnedID
      ? agentState.previewTargets().find((c) => c.id === pinnedID)
      : undefined;
    const ticketTarget =
      space() === "ticket"
        ? runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id)
        : undefined;
    return resolvePaneTab(
      "preview",
      {
        pinned: (tab, id) => tab.id === id || matchesPreviewTarget(tab, pinnedTarget),
        ticket: (tab) => matchesPreviewTarget(tab, ticketTarget),
        projectDefault: (tab, pid) => tab.id.startsWith(`preview:staging:${pid}`),
      },
      pinnedID,
    );
  });

  const selectedIDETargetID = createMemo(() =>
    resolveSelectedTargetID(resolvedIDETab(), "ide:", agentState.ideTargets(), (target, tab) =>
      Boolean(
        (tab.changeID && target.changeId === tab.changeID) ||
          (tab.workspaceID && target.workspaceId === tab.workspaceID),
      ),
    ),
  );
  const selectedPreviewTargetID = createMemo(() =>
    resolveSelectedTargetID(
      resolvedPreviewTab(),
      "preview:",
      agentState.previewTargets(),
      (target, tab, stripped) =>
        Boolean(
          (target.attemptId &&
            tab.attemptID === target.attemptId &&
            tab.appChannel === target.appChannel) ||
            (stripped.startsWith("staging:") && target.id.startsWith("staging:")),
        ),
    ),
  );
  const ideSections = createMemo(() =>
    buildIDEPickerSections(agentState.ideTargets(), signals.changes()),
  );
  const previewSections = createMemo(() =>
    buildPreviewPickerSections(
      agentState.previewTargets(),
      signals.attempts(),
      signals.changes(),
      signals.appPreviews(),
    ),
  );

  const tabURL = (tab: WorkspaceTab | undefined) => (tab ? workspaceTabRuntimeURL(tab) : undefined);
  const openPinnedIDETarget = (target: RuntimeDockTarget) => {
    idePin.setTargetID(target.id);
    return runtimeNavigation.openIDETarget(target, {
      activate: windowState.activeWorkspaceTab()?.view === "ide",
    });
  };

  return (
    <>
      <RuntimePaneShell
        slot="ide"
        host={props}
        prewarming={ideMounted()}
        mounted={ideMounted()}
        title={t("desktop.ide")}
        pickerAriaLabel={t("desktop.ideContextAria")}
        sections={ideSections()}
        selectedID={selectedIDETargetID()}
        fallbackLabel={stripPrefix(resolvedIDETab()?.label, t("desktop.ide"), "IDE · ")}
        singleOptionNote={t("desktop.ideSingleOptionNote")}
        onSelect={(id) => {
          const target = agentState.ideTargets().find((c) => c.id === id);
          if (target) void openPinnedIDETarget(target);
        }}
        externalURL={tabURL(resolvedIDETab())}
        externalAriaLabel={t("desktop.openIdeNewTab")}
        onSwap={windowState.swapPanes}
        closeLabel={t("desktop.closeIde")}
      >
        <LazyDeveloperIDEWorkspace
          userID={bootstrap.session.user.id}
          projectID={signals.selectedProjectID()}
          allowed={permissions.canDevelopProject()}
          preparingSelection={windowState.projectMenuOpen()}
          workspaceID={resolvedIDETab()?.workspaceID ?? derived.personalWorkspaceID()}
          preparationFailure={resolvedIDETab()?.preparationFailure}
          onRetrySelection={() => {
            const tab = resolvedIDETab();
            const target = agentState.ideTargets().find((i) => `ide:${i.id}` === tab?.id);
            if (target) void openPinnedIDETarget(target);
          }}
          onStartSelection={async () => {
            const target = agentState.ideTargets().find((i) => !i.changeId);
            if (target) await openPinnedIDETarget(target);
          }}
          active={props.paneVisible("ide")}
          onDevelopmentPreview={(msg) => {
            const tabID = runtimeNavigation.openDevelopmentPreview(
              msg.attemptID,
              msg.process,
              msg.label,
              { activate: false },
            );
            if (!tabID) return;
            windowState.openBeside("ide", "preview");
            previewPin.setTargetID(tabID);
          }}
          navigation={signals.ideNavigation()}
          onNavigationOutcome={(id, err) => {
            signals.setIDENavigation((cur) => (cur?.id === id ? undefined : cur));
            if (err) setError(plainErrorMessage(err));
          }}
          focusServiceLogs={ideFocusLogs()}
          onFocusServiceLogsHandled={(id) =>
            setIDEFocusLogs((cur) => (cur?.id === id ? undefined : cur))
          }
          onActiveFile={(workspaceID, path) =>
            setActiveIDEFile(path ? { workspaceID, path } : undefined)
          }
          onSubmitTicket={() => {
            const changeID = resolvedIDETab()?.changeID;
            const change = changeID ? signals.changes().find((c) => c.id === changeID) : undefined;
            if (change) {
              workspaceActions.selectTicket(change.ticketId);
              windowState.dockChat();
            }
          }}
        />
      </RuntimePaneShell>

      <RuntimePaneShell
        slot="preview"
        host={props}
        prewarming={hasMountedPreview()}
        mounted={previewMounted()}
        title={t("common.preview")}
        pickerAriaLabel={t("desktop.previewContextAria")}
        sections={previewSections()}
        selectedID={selectedPreviewTargetID()}
        fallbackLabel={stripPrefix(resolvedPreviewTab()?.label, t("common.preview"), "Preview · ")}
        singleOptionNote={t("desktop.previewSingleOptionNote")}
        onSelect={(id) => {
          const target = agentState.previewTargets().find((c) => c.id === id);
          if (!target) return;
          void runtimeNavigation.openPreviewTarget(target, {
            activate: windowState.activeWorkspaceTab()?.view === "preview",
          });
          previewPin.setTargetID(target.id);
        }}
        externalURL={tabURL(resolvedPreviewTab())}
        externalAriaLabel={t("desktop.openPreviewNewTab")}
        onSwap={windowState.swapPanes}
        closeLabel={t("desktop.closePreview")}
      >
        <LazyRuntimeWorkspaceTabs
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
          onViewLogsInIDE={
            permissions.canDevelopProject()
              ? (process?: string) => {
                  setIDEForced(true);
                  setIDEFocusLogs({ id: crypto.randomUUID(), process });
                  windowState.openBeside("ide", "preview");
                }
              : undefined
          }
          onOpenTicket={(changeID) => {
            const change = signals
              .changes()
              .find((c) => c.id === changeID && c.projectId === signals.selectedProjectID());
            if (change) workspaceActions.selectTicket(change.ticketId);
          }}
        />
      </RuntimePaneShell>
    </>
  );
}
