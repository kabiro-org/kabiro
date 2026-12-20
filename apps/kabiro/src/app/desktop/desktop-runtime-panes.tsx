import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Show } from "solid-js";
import type { AgentMessage } from "../../agents/agent/contracts";
import { retryableMainPreview } from "../../coding/runtime/client";
import type { AppPreview, RuntimeAttempt } from "../../coding/runtime/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import {
  ensureChangeSource,
  ensurePersonalSource,
  ensureStaging,
  ensureWorkspaceSource,
} from "../../platform/server-functions/coding";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { developerIDEOrigin } from "../../shared/runtime-origins";
import { type WorkspaceTab, workspaceTabRuntimeURL } from "../../shared/workspace-tabs";
import { type TranslationKey, t } from "../i18n/client";
import { definePanel, PaneBoundary } from "../ui/feedback";
import { Icon } from "../ui/icon";
import {
  type RuntimeContextStatusTone,
  type RuntimePickerItem,
  type RuntimePickerSection,
  type SplitPaneSlot,
  useDesktopAssistant,
  useDesktopShell,
} from "./desktop-space-state";
import type { TypedRuntimeTarget } from "./kabiro-agent-state";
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

const matchesPreviewTarget = (tab: WorkspaceTab, target: TypedRuntimeTarget | undefined) =>
  Boolean(
    target &&
      (tab.id === target.tabID ||
        (target.attemptId &&
          tab.attemptID === target.attemptId &&
          tab.appChannel === target.appChannel)),
  );

export function createRuntimeNavigation(dependencies: KabiroWorkspaceCommandsDependencies) {
  const { store, setStore, changes, attempts, workspaces, windowState, permissions, mutate } =
    dependencies.core;
  const { agentState, presentation } = dependencies;
  const { workspaceActions, reads } = dependencies.controllers;
  const preparingPreviews = new Set<string>();

  const openTab = (tab: WorkspaceTab, activate = true) =>
    activate ? workspaceActions.openWorkspaceTab(tab) : workspaceActions.upsertBackgroundTab(tab);
  const withPreviewLock = async <T,>(tabID: string, task: () => Promise<T>): Promise<T> => {
    preparingPreviews.add(tabID);
    try {
      return await task();
    } finally {
      preparingPreviews.delete(tabID);
    }
  };
  const setIDENav = (
    projectID: string,
    workspaceID: string | undefined,
    nav: Omit<NonNullable<typeof store.ideNavigation>, "id" | "workspaceID">,
  ) => {
    if (store.selectedProjectID === projectID && workspaceID && nav.path)
      setStore((s) => {
        s.ideNavigation = { id: crypto.randomUUID(), workspaceID, ...nav };
      });
  };

  async function openIDETarget(target: TypedRuntimeTarget, options?: { activate?: boolean }) {
    const projectID = store.selectedProjectID;
    if (!permissions.canDevelopProject() || !projectID) return;
    const change = target.changeId ? changes().find((c) => c.id === target.changeId) : undefined;
    const workspaceID =
      workspaces.tabs().find((tab) => tab.id === target.tabID)?.workspaceID ?? target.workspaceId;
    const baseTab = {
      id: target.tabID,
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
      () => store.selectedProjectID === projectID,
      `runtime:${target.tabID}`,
    );
  }

  async function openPreviewTarget(target: TypedRuntimeTarget, options?: { activate?: boolean }) {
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
    const projectID = store.selectedProjectID;
    const previewTab: WorkspaceTab = {
      id: target.tabID,
      view: "preview",
      label: t("desktop.previewTabLabel", { label: target.label }),
      ...(target.attemptId ? { attemptID: target.attemptId } : {}),
      ...(target.appChannel ? { appChannel: target.appChannel } : {}),
    };
    openTab(previewTab, activate);
    if (target.attemptId || !target.projectId) return;
    const stagingProjectID = target.projectId;
    await withPreviewLock(target.tabID, () =>
      mutate(
        async () => {
          const attempt = await ensureStaging({ data: stagingProjectID });
          workspaces.update({ ...previewTab, attemptID: attempt.id }, projectID);
          await reads.refreshServerState();
        },
        () => store.selectedProjectID === projectID,
        `runtime:${target.tabID}`,
      ),
    );
  }

  return {
    openIDETarget,
    openPreviewTarget,
    async openIDEFile(filePath: string, line?: number) {
      const projectID = store.selectedProjectID;
      const target =
        agentState.ideTargets().find((e) => e.kind === "personal") ?? agentState.ideTargets()[0];
      if (!permissions.canDevelopProject() || !projectID || !target) return;
      await openIDETarget(target);
      setIDENav(projectID, workspaces.tabs().find((c) => c.id === target.tabID)?.workspaceID, {
        path: filePath.replace(/^\/+/, "").trim(),
        kind: "file",
        ...(line && line > 0 ? { line } : {}),
      });
    },
    async openChatActivity(message: AgentMessage, kind: "file" | "diff") {
      const [nav, projectID, changeID] = [
        message.activity?.navigation,
        store.selectedProjectID,
        presentation.selectedChange()?.id,
      ];
      const target = agentState.ideTargets().find((c) => c.changeId === changeID);
      if (!nav || !projectID || !changeID || !target || !permissions.canDevelopProject()) return;
      if (windowState.activeWorkspaceTab()?.view === "ticket") {
        if (windowState.agentOpen()) windowState.openBeside("chat", "ide");
        else windowState.openSolo("ide");
        if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
        await openIDETarget(target, { activate: false });
      } else await openIDETarget(target);
      setIDENav(
        projectID,
        workspaces.tabs().find((c) => c.view === "ide" && c.changeID === changeID)?.workspaceID,
        {
          path: nav.path,
          kind,
          ...(nav.diff ? { diff: nav.diff } : {}),
          ...(nav.truncated ? { truncated: true } : {}),
        },
      );
    },
    async retryMainPreview(tab: WorkspaceTab) {
      const projectID = store.selectedProjectID;
      if (!projectID || preparingPreviews.has(tab.id)) return;
      const original = attempts().find((a) => a.id === tab.attemptID && a.projectId === projectID);
      if (tab.view !== "preview" || !retryableMainPreview(original, projectID))
        throw new Error(t("desktop.errMainPreviewNotSettled"));
      await withPreviewLock(tab.id, async () => {
        const attempt = await ensureStaging({ data: projectID });
        workspaces.update({ ...tab, attemptID: attempt.id }, projectID);
        await reads.refreshServerState();
      });
    },
    ticketPreviewTarget(changeID: string | undefined): TypedRuntimeTarget | undefined {
      if (!changeID) return undefined;
      const owned = new Set(
        attempts()
          .filter(
            (a) =>
              a.projectId === store.selectedProjectID &&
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
      const attempt = attempts().find(
        (c) =>
          c.id === attemptID &&
          c.projectId === store.selectedProjectID &&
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
const GROUP_LABEL_KEYS: Record<GroupKey, TranslationKey> = {
  project: "desktop.runtimeGroupProject",
  ticket: "desktop.runtimeGroupTickets",
  other: "desktop.runtimeGroupOther",
};
const PANE_META: Record<
  "ide" | "preview",
  Record<"title" | "picker" | "single" | "external" | "close", TranslationKey>
> = {
  ide: {
    title: "desktop.ide",
    picker: "desktop.ideContextAria",
    single: "desktop.ideSingleOptionNote",
    external: "desktop.openIdeNewTab",
    close: "desktop.closeIde",
  },
  preview: {
    title: "common.preview",
    picker: "desktop.previewContextAria",
    single: "desktop.previewSingleOptionNote",
    external: "desktop.openPreviewNewTab",
    close: "desktop.closePreview",
  },
};

const previewStatusTone = (state: string | undefined): RuntimeContextStatusTone | undefined =>
  !state
    ? undefined
    : state === "running" || state === "ready"
      ? "success"
      : state === "failed" || state === "stopped"
        ? "danger"
        : "warning";

function previewAppPillLabel(target: TypedRuntimeTarget) {
  if (target.kind === "staging") return target.label;
  if (target.channelLabel) return target.channelLabel;
  if (target.appChannel && target.appChannel !== "app")
    return target.appChannel.replace(/^app-/, "").replaceAll("-", " ");
  return target.envTitle === "My Workspace" || target.envTitle === t("desktop.myWorkspace")
    ? "App"
    : target.envTitle;
}

function buildIDEPickerSections(
  targets: readonly TypedRuntimeTarget[],
  changes: readonly { id: string; ticketId: string }[],
): RuntimePickerSection[] {
  const [project, ticket]: [RuntimePickerItem[], RuntimePickerItem[]] = [[], []];
  for (const target of targets) {
    if (target.kind === "personal")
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
    ...(project.length
      ? [{ key: "project", label: t(GROUP_LABEL_KEYS.project), items: project }]
      : []),
    ...(ticket.length ? [{ key: "ticket", label: t(GROUP_LABEL_KEYS.ticket), items: ticket }] : []),
  ];
}

function resolvePreviewEnvMeta(
  first: TypedRuntimeTarget,
  attempts: readonly RuntimeAttempt[],
  changes: readonly { id: string; ticketId: string }[],
): { group: GroupKey; label: string; triggerLabel: string; badge?: string | undefined } {
  if (first.kind === "staging")
    return {
      group: "project",
      label: t("desktop.liveApp"),
      triggerLabel: t("desktop.liveAppMain"),
      badge: "main",
    };
  const attempt = first.attemptId ? attempts.find((c) => c.id === first.attemptId) : undefined;
  if (attempt?.changeId) {
    const change = changes.find((c) => c.id === attempt.changeId);
    return {
      group: "ticket",
      label: first.envTitle,
      triggerLabel: first.envTitle,
      badge: change ? ticketReference(change.ticketId) : undefined,
    };
  }
  return attempt?.workspaceKind === "personal"
    ? {
        group: "project",
        label: t("desktop.myWorkspace"),
        triggerLabel: t("desktop.myWorkspaceDev"),
        badge: "dev",
      }
    : { group: "other", label: first.envTitle, triggerLabel: first.envTitle };
}

function buildPreviewPickerSections(
  targets: readonly TypedRuntimeTarget[],
  attempts: readonly RuntimeAttempt[],
  changes: readonly { id: string; ticketId: string }[],
  previews: readonly AppPreview[],
): RuntimePickerSection[] {
  const grouped = new Map<string, TypedRuntimeTarget[]>();
  for (const target of targets) {
    const key =
      target.kind === "staging"
        ? "env:staging"
        : target.attemptId
          ? `env:attempt:${target.attemptId}`
          : `env:target:${target.id}`;
    const list = grouped.get(key) ?? [];
    list.push(target);
    grouped.set(key, list);
  }
  const singles: Record<GroupKey, RuntimePickerItem[]> = { project: [], ticket: [], other: [] };
  const multi: Record<GroupKey, RuntimePickerSection[]> = { project: [], ticket: [], other: [] };
  const statusFor = (target: TypedRuntimeTarget) => {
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
    const meta = resolvePreviewEnvMeta(first, attempts, changes);
    const triggerBadge = meta.group !== "project" ? meta.badge : undefined;
    if (envTargets.length === 1)
      singles[meta.group].push({
        id: first.id,
        label: meta.label,
        triggerLabel: meta.triggerLabel,
        badge: meta.badge,
        triggerBadge,
        detail: first.detail,
        ...statusFor(first),
      });
    else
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
  return (["project", "ticket", "other"] as const).flatMap((k) => [
    ...(singles[k].length ? [{ key: k, label: t(GROUP_LABEL_KEYS[k]), items: singles[k] }] : []),
    ...multi[k],
  ]);
}

const matchTargetForTab = (
  tab: WorkspaceTab | undefined,
  targets: readonly TypedRuntimeTarget[],
  fallbackMatch: (target: TypedRuntimeTarget, tab: WorkspaceTab) => boolean,
) =>
  !tab
    ? targets[0]
    : (targets.find((c) => c.tabID === tab.id) ?? targets.find((c) => fallbackMatch(c, tab)));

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
  sections: readonly RuntimePickerSection[];
  selectedID: string;
  fallbackLabel: string | undefined;
  onSelect: (id: string) => void;
  externalURL: string | undefined;
  onSwap: () => void;
  children: JSX.Element;
}) {
  const visible = () => props.host.paneVisible(props.slot);
  const split = () => props.host.isSplit();
  const meta = () => PANE_META[props.slot];
  return (
    <section
      class={`tiled-split-pane workspace-window workspace-window-${props.slot}`}
      data-slot={props.host.slotFor(props.slot)}
      data-prewarming={!visible() && props.prewarming ? "true" : undefined}
      aria-label={t(meta().title)}
      aria-hidden={!visible() ? "true" : undefined}
      hidden={!visible() && !props.prewarming}
      inert={!visible()}
    >
      <WindowHeader
        slot={props.slot}
        icon={props.slot}
        title={t(meta().title)}
        context={
          <Show when={props.sections.length > 0}>
            <RuntimeContextPicker
              ariaLabel={t(meta().picker)}
              sections={props.sections}
              selectedID={props.selectedID}
              fallbackLabel={props.fallbackLabel}
              singleOptionNote={t(meta().single)}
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
                aria-label={t(meta().external)}
                data-tip={t("desktop.openInNewTab")}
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
        closeLabel={t(meta().close)}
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
  const {
    bootstrap,
    permissions,
    store,
    setStore,
    changes,
    attempts,
    appPreviews,
    workspaces,
    windowState,
    derived,
    pending,
    setError,
    controllers: { workspaceActions },
    commands: { runtimeNavigation },
  } = useDesktopShell();
  const { agentState, presentation } = useDesktopAssistant();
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
      return `${store.selectedProjectID ?? ""}|${presentation.selectedChange()?.id ?? ""}|${active?.view === kind ? active.id : ""}|${ticketMode}`;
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
    const projectID = store.selectedProjectID;
    return projectID
      ? (tabs.find((tab) => matchers.projectDefault(tab, projectID)) ?? tabs[0])
      : undefined;
  }

  const [idePin, previewPin] = [createScopedPanePin("ide"), createScopedPanePin("preview")];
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

  // Idle-prewarm the stateless Static Theia IDE shell + TLS connection once the Board has settled.
  createChangeEffect(
    () =>
      typeof window !== "undefined" &&
      !ideMounted() &&
      permissions.canDevelopProject() &&
      store.selectedProjectID
        ? store.selectedProjectID
        : undefined,
    (projectID) => {
      if (!projectID) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let idleHandle: number | undefined;
      const trigger = () => {
        const origin = developerIDEOrigin(window.location.origin, bootstrap.session.user.id);
        if (!document.head.querySelector(`link[rel="preconnect"][href="${origin}"]`))
          document.head.append(
            Object.assign(document.createElement("link"), { rel: "preconnect", href: origin }),
          );
        setIDEForced(true);
      };
      const scheduleIdle = () => {
        timer = setTimeout(() => {
          timer = undefined;
          if (typeof window.requestIdleCallback === "function") {
            idleHandle = window.requestIdleCallback(trigger, { timeout: 4_000 });
          } else {
            trigger();
          }
        }, 2_500);
      };
      if (document.readyState === "complete") {
        scheduleIdle();
      } else {
        window.addEventListener("load", scheduleIdle, { once: true });
      }
      return () => {
        window.removeEventListener("load", scheduleIdle);
        if (timer !== undefined) clearTimeout(timer);
        if (idleHandle !== undefined && typeof window.cancelIdleCallback === "function")
          window.cancelIdleCallback(idleHandle);
      };
    },
  );
  const previewMounted = createMemo<boolean>((prev) =>
    Boolean(prev || props.paneVisible("preview") || hasMountedPreview()),
  );

  const resolvedIDETab = createMemo(() => {
    const [changeID, pinnedID] = [presentation.selectedChange()?.id, idePin.targetID()];
    const pinnedTarget = pinnedID
      ? agentState.ideTargets().find((c) => c.id === pinnedID)
      : undefined;
    const personalTarget = agentState.ideTargets().find((c) => c.kind === "personal");
    return resolvePaneTab(
      "ide",
      {
        pinned: (tab, id) => tab.id === pinnedTarget?.tabID || tab.id === id,
        ticket: (tab) => Boolean(changeID && tab.changeID === changeID),
        projectDefault: (tab, pid) =>
          tab.id === personalTarget?.tabID || tab.id === `ide:personal:${pid}`,
      },
      pinnedID,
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
    const stagingTarget = agentState.previewTargets().find((c) => c.kind === "staging");
    return resolvePaneTab(
      "preview",
      {
        pinned: (tab, id) => tab.id === id || matchesPreviewTarget(tab, pinnedTarget),
        ticket: (tab) => matchesPreviewTarget(tab, ticketTarget),
        projectDefault: (tab, pid) =>
          tab.id === stagingTarget?.tabID || tab.id.startsWith(`preview:staging:${pid}`),
      },
      pinnedID,
    );
  });

  const matchedIDETarget = createMemo(() =>
    matchTargetForTab(resolvedIDETab(), agentState.ideTargets(), (target, tab) =>
      Boolean(
        (tab.changeID && target.changeId === tab.changeID) ||
          (tab.workspaceID && target.workspaceId === tab.workspaceID),
      ),
    ),
  );
  const matchedPreviewTarget = createMemo(() =>
    matchTargetForTab(resolvedPreviewTab(), agentState.previewTargets(), (target, tab) =>
      Boolean(
        (target.attemptId &&
          tab.attemptID === target.attemptId &&
          tab.appChannel === target.appChannel) ||
          (target.kind === "staging" &&
            Boolean(store.selectedProjectID) &&
            tab.id.startsWith(`preview:staging:${store.selectedProjectID}`)),
      ),
    ),
  );
  const ideSections = createMemo(() => buildIDEPickerSections(agentState.ideTargets(), changes()));
  const previewSections = createMemo(() =>
    buildPreviewPickerSections(agentState.previewTargets(), attempts(), changes(), appPreviews()),
  );
  const tabURL = (tab: WorkspaceTab | undefined) => (tab ? workspaceTabRuntimeURL(tab) : undefined);
  const openPinnedIDETarget = (target: TypedRuntimeTarget) => {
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
        sections={ideSections()}
        selectedID={matchedIDETarget()?.id ?? ""}
        fallbackLabel={matchedIDETarget()?.envTitle ?? resolvedIDETab()?.label}
        onSelect={(id) => {
          const target = agentState.ideTargets().find((c) => c.id === id);
          if (target) void openPinnedIDETarget(target);
        }}
        externalURL={tabURL(resolvedIDETab())}
        onSwap={windowState.swapPanes}
      >
        <LazyDeveloperIDEWorkspace
          userID={bootstrap.session.user.id}
          projectID={store.selectedProjectID}
          allowed={permissions.canDevelopProject()}
          preparingSelection={windowState.projectMenuOpen()}
          workspaceID={resolvedIDETab()?.workspaceID ?? derived.personalWorkspaceID()}
          preparationFailure={resolvedIDETab()?.preparationFailure}
          onRetrySelection={() => {
            const target = matchedIDETarget();
            if (target) void openPinnedIDETarget(target);
          }}
          onStartSelection={async () => {
            const target = agentState.ideTargets().find((i) => i.kind === "personal");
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
          navigation={store.ideNavigation}
          onNavigationOutcome={(id, err) => {
            setStore((s) => {
              if (s.ideNavigation?.id === id) s.ideNavigation = undefined;
            });
            if (err) setError(plainErrorMessage(err));
          }}
          focusServiceLogs={ideFocusLogs()}
          onFocusServiceLogsHandled={(id) =>
            setIDEFocusLogs((cur) => (cur?.id === id ? undefined : cur))
          }
          onActiveFile={(workspaceID, path) =>
            setStore((s) => {
              s.activeIDEFile = path ? { workspaceID, path } : undefined;
            })
          }
          onSubmitTicket={() => {
            const change = changes().find((c) => c.id === resolvedIDETab()?.changeID);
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
        sections={previewSections()}
        selectedID={matchedPreviewTarget()?.id ?? ""}
        fallbackLabel={matchedPreviewTarget()?.envTitle ?? resolvedPreviewTab()?.label}
        onSelect={(id) => {
          const target = agentState.previewTargets().find((c) => c.id === id);
          if (!target) return;
          void runtimeNavigation.openPreviewTarget(target, {
            activate: windowState.activeWorkspaceTab()?.view === "preview",
          });
          previewPin.setTargetID(target.id);
        }}
        externalURL={tabURL(resolvedPreviewTab())}
        onSwap={windowState.swapPanes}
      >
        <LazyRuntimeWorkspaceTabs
          projectID={store.selectedProjectID ?? ""}
          tabs={workspaces.tabs()}
          activeTabID={props.paneVisible("preview") ? resolvedPreviewTab()?.id : undefined}
          prewarm={false}
          attempts={attempts()}
          previews={appPreviews()}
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
            const change = changes().find(
              (c) => c.id === changeID && c.projectId === store.selectedProjectID,
            );
            if (change) workspaceActions.selectTicket(change.ticketId);
          }}
        />
      </RuntimePaneShell>
    </>
  );
}
