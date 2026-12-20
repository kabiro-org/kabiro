import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Show } from "solid-js";
import type { AgentMessage } from "../../agents/agent/contracts";
import { retryableMainPreview } from "../../coding/runtime/client";
import { ticketReference } from "../../planning/projects/contracts";
import {
  ensureChangeSource,
  ensurePersonalSource,
  ensureStaging,
  ensureWorkspaceSource,
} from "../../platform/server-functions/coding";
import { plainErrorMessage } from "../../shared/command-error";
import { type WorkspaceTab, workspaceTabRuntimeURL } from "../../shared/workspace-tabs";
import { type TranslationKey, t } from "../i18n/client";
import { definePanel, PaneBoundary } from "../ui/feedback";
import { Icon } from "../ui/icon";
import { ChoiceSelect } from "../ui/select";
import { type SplitPaneSlot, useDesktopShell } from "./desktop-space-state";
import type { TypedRuntimeTarget } from "./kabiro-agent-state";
import type { KabiroWorkspaceCommandsDependencies } from "./kabiro-workspace-commands";
import { WindowHeader } from "./window-header";

export const LazyRuntimeWorkspaceTabs = definePanel(
  async () => (await import("../../coding/runtime/runtime-workspace")).RuntimeWorkspaceTabs,
);
const LazyDeveloperIDEWorkspace = definePanel(
  async () =>
    (await import("../../coding/workspace/developer-ide-workspace")).DeveloperIDEWorkspace,
);

const matchesPreview = (tab: WorkspaceTab, target: TypedRuntimeTarget | undefined) =>
  Boolean(
    target &&
      (tab.id === target.tabID ||
        (target.attemptId &&
          tab.attemptID === target.attemptId &&
          tab.appChannel === target.appChannel)),
  );

export function createRuntimeNavigation(deps: KabiroWorkspaceCommandsDependencies) {
  const { store, setStore, changes, attempts, workspaces, windowState, permissions, mutate } =
    deps.core;
  const { agentState, presentation } = deps;
  const { workspaceActions, reads } = deps.controllers;
  const preparing = new Set<string>();
  const openTab = (tab: WorkspaceTab, activate = true) =>
    activate ? workspaceActions.openWorkspaceTab(tab) : workspaceActions.upsertBackgroundTab(tab);
  const withLock = async <T,>(id: string, task: () => Promise<T>): Promise<T> => {
    preparing.add(id);
    try {
      return await task();
    } finally {
      preparing.delete(id);
    }
  };
  const setIDENav = (
    pid: string,
    wsID: string | undefined,
    nav: Omit<NonNullable<typeof store.ideNavigation>, "id" | "workspaceID">,
  ) => {
    if (store.selectedProjectID === pid && wsID && nav.path)
      setStore((s) => {
        s.ideNavigation = { id: crypto.randomUUID(), workspaceID: wsID, ...nav };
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
      .find((tab) => tab.view === "preview" && matchesPreview(tab, target));
    if (
      existing &&
      (preparing.has(existing.id) ||
        (target.attemptId
          ? existing.attemptID === target.attemptId
          : Boolean(existing.attemptID) || (!target.projectId && Boolean(existing.appChannel))))
    ) {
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
    await withLock(target.tabID, () =>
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
      if (!projectID || preparing.has(tab.id)) return;
      const original = attempts().find((a) => a.id === tab.attemptID && a.projectId === projectID);
      if (tab.view !== "preview" || !retryableMainPreview(original, projectID))
        throw new Error(t("desktop.errMainPreviewNotSettled"));
      await withLock(tab.id, async () => {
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

const PANE_META: Record<
  "ide" | "preview",
  Record<"title" | "picker" | "external" | "close", TranslationKey>
> = {
  ide: {
    title: "desktop.ide",
    picker: "desktop.ideContextAria",
    external: "desktop.openIdeNewTab",
    close: "desktop.closeIde",
  },
  preview: {
    title: "common.preview",
    picker: "desktop.previewContextAria",
    external: "desktop.openPreviewNewTab",
    close: "desktop.closePreview",
  },
};

type PaneHostProps = {
  slotFor: (pane: SplitPaneSlot) => "primary" | "secondary" | undefined;
  paneVisible: (pane: SplitPaneSlot) => boolean;
  isSplit: () => boolean;
  onClosePane: (slot: SplitPaneSlot) => void;
};

function RuntimePaneShell(props: {
  slot: "ide" | "preview";
  host: PaneHostProps;
  prewarming: boolean;
  mounted: boolean;
  options: readonly { value: string; label: string }[];
  selectedID: string;
  onSelect: (id: string) => void;
  tab: WorkspaceTab | undefined;
  onSwap: () => void;
  children: JSX.Element;
}) {
  const visible = () => props.host.paneVisible(props.slot);
  const split = () => props.host.isSplit();
  const meta = () => PANE_META[props.slot];
  const externalURL = () => (props.tab ? workspaceTabRuntimeURL(props.tab) : undefined);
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
          <Show when={props.options.length > 0}>
            <ChoiceSelect
              variant="ghost"
              size="compact"
              class="max-w-[260px]"
              aria-label={t(meta().picker)}
              value={props.selectedID}
              options={props.options}
              onChange={props.onSelect}
            />
          </Show>
        }
        actions={
          <Show when={externalURL()}>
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
        hasActions={Boolean(externalURL())}
        split={split()}
        draggable={split()}
        onSwap={split() ? props.onSwap : undefined}
        onClose={() => props.host.onClosePane(props.slot)}
        closeLabel={t(meta().close)}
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
    personalWorkspaceID,
    pending,
    setError,
    workspaceActions,
    agentState,
    presentation,
    commands: { runtimeNavigation },
  } = useDesktopShell();
  const space = () => windowState.desktopSpace();

  const createPin = (kind: "ide" | "preview") => {
    const scopeKey = () => {
      const active = windowState.activeWorkspaceTab();
      return `${store.selectedProjectID ?? ""}|${presentation.selectedChange()?.id ?? ""}|${active?.view === kind ? active.id : ""}|${space() === "ticket" ? "t" : ""}`;
    };
    const [pin, setPin] = createSignal<{ k: string; id: string }>();
    return {
      id: () => (pin()?.k === scopeKey() ? pin()?.id : undefined),
      set: (id: string) => setPin({ k: scopeKey(), id }),
    };
  };

  const [idePin, previewPin] = [createPin("ide"), createPin("preview")];
  const [ideFocusLogs, setIDEFocusLogs] = createSignal<{
    id: string;
    process?: string | undefined;
  }>();
  const [ideForced, setIDEForced] = createSignal(false);
  const hasPreview = () => workspaces.tabs().some((tab) => tab.view === "preview");
  const ideMounted = createMemo<boolean>((prev) =>
    Boolean(
      prev ||
        ideForced() ||
        props.paneVisible("ide") ||
        workspaces.tabs().some((c) => c.view === "ide"),
    ),
  );
  const previewMounted = createMemo<boolean>((prev) =>
    Boolean(prev || props.paneVisible("preview") || hasPreview()),
  );

  const pickTab = (
    kind: "ide" | "preview",
    pinned: (t: WorkspaceTab) => boolean,
    ticket: (t: WorkspaceTab) => boolean,
    def: (t: WorkspaceTab, pid: string) => boolean,
  ) => {
    const tabs = workspaces.tabs().filter((t) => t.view === kind);
    const active = windowState.activeWorkspaceTab();
    const pid = store.selectedProjectID;
    return (
      tabs.find(pinned) ??
      (active?.view === kind ? active : undefined) ??
      (space() === "ticket" ? tabs.find(ticket) : undefined) ??
      (pid ? (tabs.find((t) => def(t, pid)) ?? tabs[0]) : undefined)
    );
  };

  const resolvedIDETab = createMemo(() => {
    const [changeID, pinID] = [presentation.selectedChange()?.id, idePin.id()];
    const pinT = pinID ? agentState.ideTargets().find((c) => c.id === pinID) : undefined;
    const personal = agentState.ideTargets().find((c) => c.kind === "personal");
    return pickTab(
      "ide",
      (t) => Boolean(pinID && (t.id === pinT?.tabID || t.id === pinID)),
      (t) => Boolean(changeID && t.changeID === changeID),
      (t, pid) => t.id === personal?.tabID || t.id === `ide:personal:${pid}`,
    );
  });
  const resolvedPreviewTab = createMemo(() => {
    const pinID = previewPin.id();
    const pinT = pinID ? agentState.previewTargets().find((c) => c.id === pinID) : undefined;
    const ticketT =
      space() === "ticket"
        ? runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id)
        : undefined;
    const staging = agentState.previewTargets().find((c) => c.kind === "staging");
    return pickTab(
      "preview",
      (t) => Boolean(pinID && (t.id === pinID || matchesPreview(t, pinT))),
      (t) => matchesPreview(t, ticketT),
      (t, pid) => t.id === staging?.tabID || t.id.startsWith(`preview:staging:${pid}`),
    );
  });

  const matchedIDE = createMemo(() => {
    const [tab, targets] = [resolvedIDETab(), agentState.ideTargets()];
    return !tab
      ? targets[0]
      : (targets.find((c) => c.tabID === tab.id) ??
          targets.find(
            (c) =>
              (tab.changeID && c.changeId === tab.changeID) ||
              (tab.workspaceID && c.workspaceId === tab.workspaceID),
          ));
  });
  const matchedPreview = createMemo(() => {
    const [tab, targets] = [resolvedPreviewTab(), agentState.previewTargets()];
    return !tab
      ? targets[0]
      : (targets.find((c) => c.tabID === tab.id) ??
          targets.find(
            (c) =>
              (c.attemptId && tab.attemptID === c.attemptId && tab.appChannel === c.appChannel) ||
              (c.kind === "staging" &&
                store.selectedProjectID &&
                tab.id.startsWith(`preview:staging:${store.selectedProjectID}`)),
          ));
  });

  const ideOptions = createMemo(() =>
    agentState.ideTargets().map((target) => {
      const ch = target.changeId ? changes().find((c) => c.id === target.changeId) : undefined;
      return {
        value: target.id,
        label:
          target.kind === "personal"
            ? t("desktop.myWorkspaceMain")
            : ch
              ? `${ticketReference(ch.ticketId)} · ${target.label}`
              : target.label,
      };
    }),
  );
  const previewOptions = createMemo(() =>
    agentState.previewTargets().map((target) => {
      const att = target.attemptId ? attempts().find((a) => a.id === target.attemptId) : undefined;
      const ch = att?.changeId ? changes().find((c) => c.id === att.changeId) : undefined;
      return {
        value: target.id,
        label:
          target.kind === "staging"
            ? t("desktop.liveAppMain")
            : ch
              ? `${ticketReference(ch.ticketId)} · ${target.label}`
              : target.label,
      };
    }),
  );

  const openPinnedIDE = (target: TypedRuntimeTarget) => {
    idePin.set(target.id);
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
        options={ideOptions()}
        selectedID={matchedIDE()?.id ?? ideOptions()[0]?.value ?? ""}
        onSelect={(id) => {
          const target = agentState.ideTargets().find((c) => c.id === id);
          if (target) void openPinnedIDE(target);
        }}
        tab={resolvedIDETab()}
        onSwap={windowState.swapPanes}
      >
        <LazyDeveloperIDEWorkspace
          userID={bootstrap.session.user.id}
          projectID={store.selectedProjectID}
          allowed={permissions.canDevelopProject()}
          preparingSelection={windowState.projectMenuOpen()}
          workspaceID={resolvedIDETab()?.workspaceID ?? personalWorkspaceID()}
          preparationFailure={resolvedIDETab()?.preparationFailure}
          onRetrySelection={() => {
            const target = matchedIDE();
            if (target) void openPinnedIDE(target);
          }}
          onStartSelection={async () => {
            const target = agentState.ideTargets().find((i) => i.kind === "personal");
            if (target) await openPinnedIDE(target);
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
            previewPin.set(tabID);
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
        prewarming={hasPreview()}
        mounted={previewMounted()}
        options={previewOptions()}
        selectedID={matchedPreview()?.id ?? previewOptions()[0]?.value ?? ""}
        onSelect={(id) => {
          const target = agentState.previewTargets().find((c) => c.id === id);
          if (!target) return;
          void runtimeNavigation.openPreviewTarget(target, {
            activate: windowState.activeWorkspaceTab()?.view === "preview",
          });
          previewPin.set(target.id);
        }}
        tab={resolvedPreviewTab()}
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
