import { createEffect, createMemo, createSignal, For, lazy, Show, untrack } from "solid-js";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { ticketReference } from "../projects/ticket-content";
import { PaneBoundary } from "../ui/feedback";
import { Tabs, TabsList, TabsTab } from "../ui/tabs";
import { WorkspaceSharingBar } from "../workspace/workspace-sharing";
import type { AvailableWorkspace } from "../workspace/workspace-sharing-state";
import {
  loadDeveloperIDEWorkspace,
  loadRuntimeWorkspace,
  prefetchDeveloperWorkspaceChunks,
} from "../workspace-chunks";
import { workspaceTabRuntimeURL } from "../workspace-tabs";
import { browserWarmupEnvironment, scheduleWarmup } from "../workspace-warmup";
import type { SplitPaneSlot } from "./desktop-space-state";
import type { DocumentWindowModel } from "./kabiro-view-models";
import { setActiveIDEContext, setActiveIDEFile } from "./ide-coding-bridge";
import { type RuntimeContextOption, RuntimeContextPicker } from "./runtime-context-picker";
import { WindowHeader } from "./window-header";

const RuntimeWorkspaceTabs = lazy(async () => ({
  default: (await loadRuntimeWorkspace()).RuntimeWorkspaceTabs,
}));
const DeveloperIDEWorkspace = lazy(async () => ({
  default: (await loadDeveloperIDEWorkspace()).DeveloperIDEWorkspace,
}));

function splitChannelLabel(label: string): { channel?: string; title: string } {
  const separator = label.indexOf(" · ");
  if (separator <= 0) return { title: label };
  const channel = label.slice(0, separator).trim();
  const title = label.slice(separator + 3).trim();
  return title ? { channel, title } : { title: label };
}

export function DesktopRuntimePanes(props: {
  model: DocumentWindowModel;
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
  const doc = untrack(() => props.model);
  const space = () => doc.desktopSpace();

  const [pinnedIDETargetID, setPinnedIDETargetID] = createSignal<string | undefined>();
  const [pinnedPreviewTargetID, setPinnedPreviewTargetID] = createSignal<string | undefined>();
  const [sharedWorkspaces, setSharedWorkspaces] = createSignal<readonly AvailableWorkspace[]>([]);
  const [ideFocusLogs, setIDEFocusLogs] = createSignal<
    { id: string; process?: string | undefined } | undefined
  >();

  // Reset per-pane context pins when switching project or active ticket change.
  createEffect(
    () => [doc.selectedProjectID(), doc.selectedChange()?.id] as const,
    () => {
      setPinnedIDETargetID(undefined);
      setPinnedPreviewTargetID(undefined);
    },
  );

  // Sync per-pane pins when an external action activates an IDE or Preview tab directly.
  createEffect(
    () => [doc.activeWorkspaceTab()?.id, doc.activeWorkspaceTab()?.view] as const,
    ([, view]) => {
      if (view === "ide") setPinnedIDETargetID(undefined);
      if (view === "preview") setPinnedPreviewTargetID(undefined);
    },
  );

  // Follow explicit Ticket-level IDE/Preview actions.
  createEffect(
    () => [space(), doc.ticketArtifactMode()] as const,
    ([currentSpace, artifactMode]) => {
      if (currentSpace !== "ticket") return;
      if (artifactMode === "ide" || artifactMode === "split-ide-preview") {
        setPinnedIDETargetID(undefined);
      }
      if (artifactMode === "preview" || artifactMode === "split-ide-preview") {
        setPinnedPreviewTargetID(undefined);
      }
    },
  );

  const [idleWarm, setIdleWarm] = createSignal(false);
  createEffect(
    () => ({ developer: doc.canDevelopProject(), warm: idleWarm() }),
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
      doc.workspaceTabs().some((tab) => tab.view === "ide") ||
      (idleWarm() && doc.canDevelopProject()),
    (wanted) => {
      if (wanted) setIDEMounted(true);
    },
  );

  // Unified IDE tab resolution: respects explicit pane context pick, active IDE tab, or Ticket context.
  const resolvedIDETab = createMemo(() => {
    const projectID = doc.selectedProjectID();
    const tabs = doc.workspaceTabs();
    const pinned = pinnedIDETargetID();
    if (pinned) {
      const pinnedTab = tabs.find((tab) => tab.view === "ide" && tab.id === `ide:${pinned}`);
      if (pinnedTab) return pinnedTab;
    }
    const active = doc.activeWorkspaceTab();
    if (active?.view === "ide") return active;
    if (space() === "ticket") {
      const changeID = doc.selectedChange()?.id;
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
    const projectID = doc.selectedProjectID();
    const tabs = doc.workspaceTabs();
    const pinned = pinnedPreviewTargetID();
    if (pinned) {
      const target = doc.previewTargets().find((candidate) => candidate.id === pinned);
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
    const active = doc.activeWorkspaceTab();
    if (active?.view === "preview") return active;
    if (space() === "ticket") {
      const target = doc.ticketPreviewTarget(doc.selectedChange()?.id);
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

  // Keep IDE <-> Coding Agent bridge in 1:1 sync while the IDE pane is visible.
  createEffect(
    () => [props.paneVisible("ide"), resolvedIDETab(), doc.changes()] as const,
    ([visible, tab, changes]) => {
      if (!visible) {
        setActiveIDEContext(undefined);
        return;
      }
      const change = tab?.changeID
        ? changes.find((candidate) => candidate.id === tab.changeID)
        : undefined;
      setActiveIDEContext({
        workspaceID: tab?.workspaceID,
        kind: change ? "ticket" : "personal",
        ticketID: change?.ticketId,
        label: change ? ticketReference(change.ticketId) : t("desktop.myWorkspace"),
      });
    },
  );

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
    const targets = doc.ideTargets();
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
    const targets = doc.previewTargets();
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
    const changes = doc.changes();
    const baseOptions: RuntimeContextOption[] = doc.ideTargets().map((target) => {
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
    const knownWorkspaceIDs = new Set(
      doc
        .ideTargets()
        .map((target) => target.workspaceId)
        .filter((id): id is string => Boolean(id)),
    );
    const userID = doc.bootstrap.session.user.id;
    const sharedOptions: RuntimeContextOption[] = sharedWorkspaces()
      .filter((row) => row.ownerID !== userID && !knownWorkspaceIDs.has(row.workspaceID))
      .map((row) => ({
        id: `shared:${row.workspaceID}`,
        label:
          row.kind === "ticket" ? row.name : t("desktop.sharedWorkspaceOf", { name: row.name }),
        triggerLabel:
          row.kind === "ticket" ? row.name : t("desktop.sharedWorkspaceOf", { name: row.name }),
        badge: t("desktop.badgeShared"),
        detail: t("desktop.sharedSource"),
        group: "ticket",
      }));
    return [...baseOptions, ...sharedOptions];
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
    const targets = doc.previewTargets();
    return targets.find((candidate) => candidate.id === id) ?? targets[0];
  });

  const selectedPreviewEnvKey = createMemo(() => {
    const current = selectedPreviewTarget();
    return current ? previewEnvironmentKey(current) : "";
  });

  const previewEnvironmentApps = createMemo(() => {
    const envKey = selectedPreviewEnvKey();
    if (!envKey) return [];
    const previews = doc.appPreviews();
    return doc
      .previewTargets()
      .filter((target) => previewEnvironmentKey(target) === envKey)
      .map((target) => {
        const preview = previews.find(
          (item) =>
            item.channel === target.appChannel &&
            (target.attemptId ? item.attemptID === target.attemptId : !item.attemptID),
        );
        return {
          id: target.id,
          label: previewAppPillLabel(target),
          channel: target.appChannel ?? "app",
          state: preview?.process?.state ?? preview?.state,
        };
      });
  });

  const previewContextOptions = createMemo<RuntimeContextOption[]>(() => {
    const targets = doc.previewTargets();
    const attempts = doc.attempts();
    const changes = doc.changes();
    const grouped = new Map<string, (typeof targets)[number][]>();
    for (const target of targets) {
      const key = previewEnvironmentKey(target);
      const list = grouped.get(key);
      if (list) list.push(target);
      else grouped.set(key, [target]);
    }

    const options: RuntimeContextOption[] = [];
    for (const [envKey, envTargets] of grouped) {
      const first = envTargets[0];
      if (!first) continue;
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
        });
        continue;
      }
      options.push({
        id: envKey,
        label: title,
        triggerLabel: title,
        detail: appCountDetail,
        group: "other",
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
    const prefix = `${t("desktop.preview")} · `;
    if (label.startsWith(prefix)) return label.slice(prefix.length);
    return label.startsWith("Preview · ") ? label.slice(10) : label;
  };

  function selectIDETarget(targetID: string) {
    if (targetID.startsWith("shared:")) {
      const workspaceID = targetID.slice("shared:".length);
      const shared = sharedWorkspaces().find((row) => row.workspaceID === workspaceID);
      if (!shared) return;
      setPinnedIDETargetID(targetID);
      void doc.openIDETarget(
        {
          id: targetID,
          label:
            shared.kind === "ticket"
              ? shared.name
              : t("desktop.sharedWorkspaceOf", { name: shared.name }),
          detail: t("desktop.sharedSource"),
          workspaceId: shared.workspaceID,
        },
        { activate: doc.activeWorkspaceTab()?.view === "ide" },
      );
      return;
    }
    const target = doc.ideTargets().find((candidate) => candidate.id === targetID);
    if (!target) return;
    setPinnedIDETargetID(target.id);
    const shouldActivate = doc.activeWorkspaceTab()?.view === "ide";
    void doc.openIDETarget(target, { activate: shouldActivate });
    if (target.changeId) {
      const change = doc.changes().find((candidate) => candidate.id === target.changeId);
      if (change) doc.selectTicket(change.ticketId);
    }
  }

  function selectPreviewTarget(targetID: string) {
    const targets = doc.previewTargets();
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
    setPinnedPreviewTargetID(target.id);
    const shouldActivate = doc.activeWorkspaceTab()?.view === "preview";
    void doc.openPreviewTarget(target, { activate: shouldActivate });
  }

  function openLogsInIDE(process?: string) {
    if (!doc.canDevelopProject()) return;
    setIDEMounted(true);
    setIDEFocusLogs({ id: crypto.randomUUID(), process });
    doc.setSecondaryPane(null);
    doc.setPanesSwapped(false);
    if (space() === "ticket") {
      doc.setTicketChatOpen(false);
      doc.setTicketArtifactMode("split-ide-preview");
    } else {
      doc.setRuntimeSplit("ide-preview");
    }
  }

  return (
    <>
      {/* Unified IDE Window (Project main + Ticket branches via frosted glass context pill) */}
      <section
        class="tiled-split-pane workspace-window workspace-window-ide"
        data-slot={props.slotFor("ide")}
        aria-label={t("desktop.ide")}
        hidden={!props.paneVisible("ide")}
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
            <>
              <Show when={ideMounted() && props.paneVisible("ide") && doc.canDevelopProject()}>
                <WorkspaceSharingBar
                  compact
                  projectID={doc.selectedProjectID()}
                  workspaceID={resolvedIDETab()?.workspaceID}
                  userID={doc.bootstrap.session.user.id}
                  onAvailableWorkspaces={setSharedWorkspaces}
                  onOpen={(workspace) => {
                    const sharedID = `shared:${workspace.workspaceID}`;
                    setPinnedIDETargetID(sharedID);
                    return doc.openIDETarget(
                      {
                        id: sharedID,
                        label:
                          workspace.kind === "ticket"
                            ? workspace.name
                            : t("desktop.sharedWorkspaceOf", { name: workspace.name }),
                        detail: t("desktop.sharedSource"),
                        workspaceId: workspace.workspaceID,
                      },
                      { activate: doc.activeWorkspaceTab()?.view === "ide" },
                    );
                  }}
                />
              </Show>
              <Show when={ideExternalURL()}>
                {(url) => (
                  <a
                    class="workspace-action"
                    data-icon-only="true"
                    aria-label={t("desktop.openIdeNewTab")}
                    title={t("desktop.openInNewTab")}
                    href={url()}
                    target="_blank"
                    rel="noopener"
                  >
                    <Icon name="external" />
                  </a>
                )}
              </Show>
            </>
          }
          split={props.isSplit()}
          onSwap={doc.swapPanes}
          onClose={() => props.onClosePane("ide")}
          closeLabel={t("desktop.closeIde")}
          onContextMenu={(event) => props.onHeaderContextMenu(event, "ide")}
        />
        <div class="workspace-view-body runtime-pane-body flex min-h-0 min-w-0 flex-1 flex-col [&>.runtime-workspace-tab]:flex [&>.runtime-workspace-tab]:min-h-0 [&>.runtime-workspace-tab]:min-w-0 [&>.runtime-workspace-tab]:flex-1 [&>.runtime-workspace-tab[hidden]]:hidden">
          <Show when={ideMounted()}>
            <PaneBoundary>
              <DeveloperIDEWorkspace
                userID={doc.bootstrap.session.user.id}
                projectID={doc.selectedProjectID()}
                allowed={doc.canDevelopProject()}
                preparingSelection={doc.projectMenuOpen()}
                workspaceID={resolvedIDETab()?.workspaceID}
                preparationFailure={resolvedIDETab()?.preparationFailure}
                onRetrySelection={() => {
                  const tab = resolvedIDETab();
                  const target = doc.ideTargets().find((item) => `ide:${item.id}` === tab?.id);
                  if (target) {
                    setPinnedIDETargetID(target.id);
                    void doc.openIDETarget(target, {
                      activate: doc.activeWorkspaceTab()?.view === "ide",
                    });
                  }
                }}
                onStartSelection={async () => {
                  const target = doc.ideTargets().find((item) => !item.changeId);
                  if (target) {
                    setPinnedIDETargetID(target.id);
                    await doc.openIDETarget(target, {
                      activate: doc.activeWorkspaceTab()?.view === "ide",
                    });
                  }
                }}
                active={props.paneVisible("ide")}
                onDevelopmentPreview={(message) => {
                  const tabID = doc.openDevelopmentPreview(
                    message.attemptID,
                    message.process,
                    message.label,
                    { activate: false },
                  );
                  if (!tabID) return;
                  setPinnedPreviewTargetID(tabID);
                  doc.setSecondaryPane(null);
                  doc.setPanesSwapped(false);
                  if (space() === "ticket") {
                    doc.setTicketChatOpen(false);
                    doc.setTicketArtifactMode("split-ide-preview");
                  } else {
                    doc.setRuntimeSplit("ide-preview");
                  }
                }}
                navigation={doc.ideNavigation()}
                onNavigationOutcome={(id, error) => {
                  doc.setIDENavigation((current) => (current?.id === id ? undefined : current));
                  if (error) doc.setError(plainErrorMessage(error));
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
                    ? doc.changes().find((candidate) => candidate.id === changeID)
                    : undefined;
                  if (change) {
                    doc.selectTicket(change.ticketId);
                    doc.setTicketChatOpen(true);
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
        aria-label={t("desktop.preview")}
        hidden={!props.paneVisible("preview")}
        inert={!props.paneVisible("preview")}
      >
        <WindowHeader
          slot="preview"
          icon="preview"
          title={t("desktop.preview")}
          leading={
            <div class="order-2 flex min-w-0 items-center gap-1.5">
              <Show when={previewContextOptions().length > 0}>
                <RuntimeContextPicker
                  ariaLabel={t("desktop.previewContextAria")}
                  options={previewContextOptions()}
                  selectedID={selectedPreviewEnvKey()}
                  fallbackLabel={previewFallbackLabel()}
                  singleOptionNote={t("desktop.previewSingleOptionNote")}
                  onSelect={selectPreviewTarget}
                />
              </Show>
              <Show when={previewEnvironmentApps().length > 1}>
                <Tabs
                  class="min-w-0"
                  value={selectedPreviewTargetID() || null}
                  onValueChange={(next) => {
                    if (next) selectPreviewTarget(next);
                  }}
                >
                  <TabsList
                    class="runtime-app-switcher flex min-w-0 overflow-x-auto rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_45%,transparent)] p-0.5"
                    aria-label={t("desktop.previewAppsAria")}
                  >
                    <For each={previewEnvironmentApps()}>
                      {(app) => {
                        const dotClass = () =>
                          app.state === "running" || app.state === "ready"
                            ? "bg-success"
                            : app.state === "failed" || app.state === "stopped"
                              ? "bg-danger"
                              : "bg-warning";
                        return (
                          <TabsTab
                            value={app.id}
                            class="inline-flex h-[22px] flex-none items-center gap-1.5 rounded-pill border-0 bg-transparent px-2 text-[11.5px] font-medium whitespace-nowrap text-ink-muted transition-colors hover:text-ink aria-selected:bg-segment-active aria-selected:text-ink aria-selected:shadow-segment-active"
                          >
                            <span
                              class={`size-1.5 flex-none rounded-pill ${dotClass()}`}
                              aria-hidden="true"
                            />
                            <span>{app.label}</span>
                          </TabsTab>
                        );
                      }}
                    </For>
                  </TabsList>
                </Tabs>
              </Show>
            </div>
          }
          actions={
            <Show when={previewExternalURL()}>
              {(url) => (
                <a
                  class="workspace-action"
                  data-icon-only="true"
                  aria-label={t("desktop.openPreviewNewTab")}
                  title={t("desktop.openInNewTab")}
                  href={url()}
                  target="_blank"
                  rel="noopener"
                >
                  <Icon name="external" />
                </a>
              )}
            </Show>
          }
          split={props.isSplit()}
          onSwap={doc.swapPanes}
          onClose={() => props.onClosePane("preview")}
          closeLabel={t("desktop.closePreview")}
          onContextMenu={(event) => props.onHeaderContextMenu(event, "preview")}
        />
        <div class="workspace-view-body runtime-pane-body flex min-h-0 min-w-0 flex-1 flex-col [&>.runtime-workspace-tab]:flex [&>.runtime-workspace-tab]:min-h-0 [&>.runtime-workspace-tab]:min-w-0 [&>.runtime-workspace-tab]:flex-1 [&>.runtime-workspace-tab[hidden]]:hidden">
          <PaneBoundary>
            <RuntimeWorkspaceTabs
              projectID={doc.selectedProjectID() ?? ""}
              tabs={doc.workspaceTabs()}
              activeTabID={props.paneVisible("preview") ? resolvedPreviewTab()?.id : undefined}
              attempts={doc.attempts()}
              previews={doc.appPreviews()}
              pending={doc.pending()}
              userID={doc.bootstrap.session.user.id}
              canDevelop={doc.canDevelopProject()}
              onRetryMainPreview={doc.retryMainPreview}
              onViewLogsInIDE={doc.canDevelopProject() ? openLogsInIDE : undefined}
              onOpenTicket={(changeID) => {
                const change = doc
                  .changes()
                  .find(
                    (candidate) =>
                      candidate.id === changeID && candidate.projectId === doc.selectedProjectID(),
                  );
                if (change) doc.selectTicket(change.ticketId);
              }}
            />
          </PaneBoundary>
        </div>
      </section>
    </>
  );
}
