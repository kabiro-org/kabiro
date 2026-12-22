import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Show } from "solid-js";
import type { AgentMessage } from "../../agents/agent/contracts";
import {
  IDEChromeCenterPill,
  IDEChromeLayoutToggles,
  type IDEChromeState,
} from "../../coding/ide/ide-chrome";
import { retryableMainPreview } from "../../coding/runtime/client";
import {
  type PreviewPaneTarget,
  previewRuntimeURL,
} from "../../coding/runtime/runtime-workspace-state";
import { openLocalConnect } from "../../coding/workspace/client";
import { ticketReference } from "../../planning/projects/contracts";
import { rpc } from "../../platform/rpc/client";
import { plainErrorMessage } from "../../shared/command-error";
import { type TranslationKey, t } from "../i18n/client";
import { definePanel, PaneBoundary } from "../ui/feedback";
import { Icon } from "../ui/icon";
import { ChoiceSelect } from "../ui/select";
import {
  type IDEPaneState,
  type PreviewPaneState,
  type SplitPaneSlot,
  useDesktopShell,
} from "./desktop-space-state";
import type { TypedRuntimeTarget } from "./kabiro-agent-state";
import type { KabiroWorkspaceCommandsDependencies } from "./kabiro-workspace-commands";
import { WindowHeader } from "./window-header";

export const LazyRuntimePreviewPane = definePanel(
  async () => (await import("../../coding/runtime/runtime-workspace")).RuntimePreviewPane,
);
const LazyDeveloperIDEWorkspace = definePanel(
  async () =>
    (await import("../../coding/workspace/developer-ide-workspace")).DeveloperIDEWorkspace,
);

const matchesPreview = (
  pane: PreviewPaneState | undefined,
  target: TypedRuntimeTarget | undefined,
) =>
  Boolean(
    pane &&
      target &&
      (pane.id === target.tabID ||
        (target.attemptId &&
          pane.attemptID === target.attemptId &&
          pane.appChannel === target.appChannel)),
  );

export function createRuntimeNavigation(deps: KabiroWorkspaceCommandsDependencies) {
  const {
    store,
    setStore,
    selectedProjectID,
    changes,
    attempts,
    panes,
    windowState,
    permissions,
    mutate,
  } = deps.core;
  const { agentState, presentation, reads } = deps;
  const preparing = new Set<string>();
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
    if (selectedProjectID() === pid && wsID && nav.path)
      setStore((s) => {
        s.ideNavigation = { id: crypto.randomUUID(), workspaceID: wsID, ...nav };
      });
  };

  async function openIDETarget(target: TypedRuntimeTarget, options?: { activate?: boolean }) {
    const projectID = selectedProjectID();
    if (!permissions.canDevelopProject() || !projectID) return;
    const activate = options?.activate !== false;
    const change = target.changeId ? changes().find((c) => c.id === target.changeId) : undefined;
    const curIDE = panes.ide();
    const workspaceID =
      (curIDE?.id === target.tabID ? curIDE.workspaceID : undefined) ??
      (!target.changeId ? panes.personalWorkspaceID() : undefined) ??
      target.workspaceId;
    const baseIDE: IDEPaneState = {
      id: target.tabID,
      label: t("desktop.ideTabLabel", { label: target.label }),
      ...(target.attemptId ? { attemptID: target.attemptId } : {}),
      ...(target.changeId ? { changeID: target.changeId } : {}),
      ...(change ? { ticketID: change.id } : {}),
    };
    const opening: IDEPaneState = { ...baseIDE, ...(workspaceID ? { workspaceID } : {}) };
    panes.setIDE(opening, activate, projectID);
    if (activate) windowState.openStageTab("ide");
    await mutate(
      async () => {
        const source = await (target.workspaceId
          ? rpc.ensureWorkspaceSource(target.workspaceId)
          : target.changeId
            ? rpc.ensureChangeSource(target.changeId)
            : rpc.ensurePersonalSource(projectID)
        ).catch((cause: unknown) => {
          panes.setIDE(
            {
              ...opening,
              preparationFailure:
                cause instanceof Error
                  ? plainErrorMessage(cause.message)
                  : t("desktop.errWorkspaceFilesFailed"),
            },
            false,
            projectID,
          );
          throw cause;
        });
        panes.setIDE({ ...baseIDE, workspaceID: source.workspaceID }, false, projectID);
        if (source.workspaceID !== workspaceID) await reads.refreshLifecycleState();
      },
      () => selectedProjectID() === projectID,
      `runtime:${target.tabID}`,
    );
  }

  async function openPreviewTarget(target: TypedRuntimeTarget, options?: { activate?: boolean }) {
    const activate = options?.activate !== false;
    const projectID = selectedProjectID();
    const existing = panes.preview();
    if (
      existing &&
      matchesPreview(existing, target) &&
      (preparing.has(existing.id) ||
        (target.attemptId
          ? existing.attemptID === target.attemptId
          : Boolean(existing.attemptID) || (!target.projectId && Boolean(existing.appChannel))))
    ) {
      if (activate) {
        panes.setPreview(existing, true, projectID);
        windowState.openStageTab("preview");
      }
      return;
    }
    const previewPane: PreviewPaneState = {
      id: target.tabID,
      label: t("desktop.previewTabLabel", { label: target.label }),
      ...(target.attemptId ? { attemptID: target.attemptId } : {}),
      ...(target.appChannel ? { appChannel: target.appChannel } : {}),
    };
    panes.setPreview(previewPane, activate, projectID);
    if (activate) windowState.openStageTab("preview");
    if (target.attemptId || !target.projectId) return;
    const stagingProjectID = target.projectId;
    await withLock(target.tabID, () =>
      mutate(
        async () => {
          const attempt = await rpc.ensureStaging(stagingProjectID);
          panes.setPreview({ ...previewPane, attemptID: attempt.id }, false, projectID);
          await reads.refreshLifecycleState();
        },
        () => selectedProjectID() === projectID,
        `runtime:${target.tabID}`,
      ),
    );
  }

  return {
    openIDETarget,
    openPreviewTarget,
    async openIDEFile(filePath: string, line?: number) {
      const projectID = selectedProjectID();
      const target =
        agentState.ideTargets().find((e) => e.kind === "personal") ?? agentState.ideTargets()[0];
      if (!permissions.canDevelopProject() || !projectID || !target) return;
      await openIDETarget(target);
      setIDENav(projectID, panes.ide()?.workspaceID, {
        path: filePath.replace(/^\/+/, "").trim(),
        kind: "file",
        ...(line && line > 0 ? { line } : {}),
      });
    },
    async openChatActivity(message: AgentMessage, kind: "file" | "diff") {
      const [nav, projectID, changeID] = [
        message.activity?.navigation,
        selectedProjectID(),
        presentation.selectedChange()?.id,
      ];
      const target = agentState.ideTargets().find((c) => c.changeId === changeID);
      if (!nav || !projectID || !changeID || !target || !permissions.canDevelopProject()) return;
      if (windowState.desktopSpace() === "ticket") {
        if (windowState.agentOpen()) windowState.openBeside("chat", "ide");
        else windowState.openSolo("ide");
        if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
        await openIDETarget(target, { activate: false });
      } else await openIDETarget(target);
      const ide = panes.ide();
      setIDENav(projectID, ide?.changeID === changeID ? ide.workspaceID : undefined, {
        path: nav.path,
        kind,
        ...(nav.diff ? { diff: nav.diff } : {}),
        ...(nav.truncated ? { truncated: true } : {}),
      });
    },
    async retryMainPreview(preview: PreviewPaneTarget) {
      const projectID = selectedProjectID();
      const lockID = preview.id ?? `preview:staging:${projectID ?? ""}`;
      if (!projectID || preparing.has(lockID)) return;
      const original = attempts().find(
        (a) => a.id === preview.attemptID && a.projectId === projectID,
      );
      if (!retryableMainPreview(original, projectID))
        throw new Error(t("desktop.errMainPreviewNotSettled"));
      await withLock(lockID, async () => {
        const attempt = await rpc.ensureStaging(projectID);
        const cur = panes.preview();
        if (cur) panes.setPreview({ ...cur, attemptID: attempt.id }, false, projectID);
        await reads.refreshLifecycleState();
      });
    },
    ticketPreviewTarget(changeID: string | undefined): TypedRuntimeTarget | undefined {
      if (!changeID) return undefined;
      const owned = new Set(
        attempts()
          .filter(
            (a) =>
              a.projectId === selectedProjectID() && a.changeId === changeID && a.state === "ready",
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
    ): boolean {
      const attempt = attempts().find(
        (c) =>
          c.id === attemptID &&
          c.projectId === selectedProjectID() &&
          c.state === "ready" &&
          c.workspaceId !== null,
      );
      if (!attempt) return false;
      const activate = options?.activate !== false;
      panes.setPreview(
        {
          id: `preview:workspace:${attempt.workspaceId}:${process}`,
          label: t("desktop.developmentTabLabel", { label }),
          attemptID,
          appChannel: process,
        },
        activate,
      );
      if (activate) windowState.openStageTab("preview");
      return true;
    },
  };
}

const PANE_META: Record<
  "ide" | "preview",
  {
    readonly title: TranslationKey;
    readonly picker: TranslationKey;
    readonly external?: TranslationKey;
    readonly close: TranslationKey;
  }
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
  center?: JSX.Element;
  extraActions?: JSX.Element;
  hasExtraActions?: boolean | undefined;
  externalURL: string | undefined;
  onSwap: () => void;
  children: JSX.Element;
}) {
  const visible = () => props.host.paneVisible(props.slot);
  const split = () => props.host.isSplit();
  const meta = () => PANE_META[props.slot];
  const hasActions = () => Boolean(props.externalURL || props.hasExtraActions);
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
        center={props.center}
        actions={
          <>
            {props.extraActions}
            <Show when={props.externalURL}>
              {(url) => (
                <a
                  class="workspace-action"
                  data-icon-only="true"
                  aria-label={t(meta().external ?? "desktop.openInNewTab")}
                  data-tip={t(meta().external ?? "desktop.openInNewTab")}
                  data-tip-speed="quick"
                  href={url()}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Icon name="external" />
                </a>
              )}
            </Show>
          </>
        }
        hasActions={hasActions()}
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
    panes,
    windowState,
    personalWorkspaceID,
    pending,
    setError,
    selectedProjectID,
    nav,
    agentState,
    requestComposer,
    commands: { runtime, space },
  } = useDesktopShell();

  const [ideFocusLogs, setIDEFocusLogs] = createSignal<{
    id: string;
    process?: string | undefined;
  }>();
  const [ideForced, setIDEForced] = createSignal(false);
  const [ideChrome, setIDEChrome] = createSignal<IDEChromeState | undefined>(undefined);

  const ideMounted = createMemo<boolean>((prev) =>
    Boolean(prev || ideForced() || props.paneVisible("ide") || panes.ide()),
  );
  const previewMounted = createMemo<boolean>((prev) =>
    Boolean(prev || props.paneVisible("preview") || panes.preview()),
  );

  const ideTarget = createMemo(() => {
    const cur = panes.ide();
    const targets = agentState.ideTargets();
    if (!cur) return targets[0];
    return (
      targets.find((c) => c.tabID === cur.id) ??
      targets.find(
        (c) =>
          (cur.changeID && c.changeId === cur.changeID) ||
          (cur.workspaceID && c.workspaceId === cur.workspaceID),
      )
    );
  });

  const previewTarget = createMemo(() => {
    const cur = panes.preview();
    const targets = agentState.previewTargets();
    const pid = selectedProjectID();
    if (!cur) return targets[0];
    return (
      targets.find((c) => c.tabID === cur.id) ??
      targets.find(
        (c) =>
          matchesPreview(cur, c) ||
          (c.kind === "staging" && pid && cur.id.startsWith(`preview:staging:${pid}`)),
      )
    );
  });

  const formatOptions = (
    targets: readonly TypedRuntimeTarget[],
    mainKind: "personal" | "staging",
    mainLabel: TranslationKey,
  ) =>
    targets.map((target) => {
      const changeID =
        target.changeId ??
        (target.attemptId
          ? attempts().find((a) => a.id === target.attemptId)?.changeId
          : undefined);
      const ch = changeID ? changes().find((c) => c.id === changeID) : undefined;
      return {
        value: target.id,
        label:
          target.kind === mainKind
            ? t(mainLabel)
            : ch
              ? `${ticketReference(ch.id)} · ${target.label}`
              : target.label,
      };
    });

  const ideOptions = createMemo(() =>
    formatOptions(agentState.ideTargets(), "personal", "desktop.myWorkspaceMain"),
  );
  const previewOptions = createMemo(() =>
    formatOptions(agentState.previewTargets(), "staging", "desktop.liveAppMain"),
  );

  const openSelectedIDE = (target: TypedRuntimeTarget) =>
    runtime.openIDETarget(target, { activate: windowState.desktopSpace() === "ide" });

  const idePopoutURL = createMemo(() => {
    const pid = selectedProjectID();
    const wsID = panes.ide()?.workspaceID ?? personalWorkspaceID();
    if (!pid || !wsID) return undefined;
    const qs = new URLSearchParams({ workspace: wsID });
    const file = ideChrome()?.activeFile;
    if (file) qs.set("file", file);
    return `/projects/${encodeURIComponent(pid)}/ide?${qs.toString()}`;
  });

  return (
    <>
      <RuntimePaneShell
        slot="ide"
        host={props}
        prewarming={ideMounted()}
        mounted={ideMounted()}
        options={ideOptions()}
        selectedID={ideTarget()?.id ?? ideOptions()[0]?.value ?? ""}
        onSelect={(id) => {
          const target = agentState.ideTargets().find((c) => c.id === id);
          if (target) void openSelectedIDE(target);
        }}
        center={<IDEChromeCenterPill chrome={ideChrome()} />}
        extraActions={<IDEChromeLayoutToggles chrome={ideChrome()} />}
        hasExtraActions={Boolean(ideChrome()?.ready)}
        externalURL={idePopoutURL()}
        onSwap={windowState.swapPanes}
      >
        <LazyDeveloperIDEWorkspace
          projectID={selectedProjectID()}
          allowed={permissions.canDevelopProject()}
          preparingSelection={windowState.projectMenuOpen()}
          workspaceID={panes.ide()?.workspaceID ?? personalWorkspaceID()}
          preparationFailure={panes.ide()?.preparationFailure}
          onRetrySelection={() => {
            const target = ideTarget();
            if (target) void openSelectedIDE(target);
          }}
          active={props.paneVisible("ide")}
          onDevelopmentPreview={(msg) => {
            if (
              runtime.openDevelopmentPreview(msg.attemptID, msg.process, msg.label, {
                activate: false,
              })
            )
              windowState.openBeside("ide", "preview");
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
          onChromeState={setIDEChrome}
          onOpenLocalIDE={() => {
            const wsID = panes.ide()?.workspaceID ?? personalWorkspaceID();
            openLocalConnect({
              workspaceID: wsID,
              projectID: selectedProjectID(),
              label: ideTarget()?.label,
            });
          }}
          onConfigureRuntime={() => {
            void space.selectChatTarget({ kind: "orchestrator" }, { openDock: true }).then(() => {
              requestComposer({
                text: t("workspace.ideConfigureRuntimePrompt"),
                replace: true,
                focus: true,
              });
            });
          }}
          onAskCoding={(prompt) => {
            void space.selectChatTarget({ kind: "coding" }, { openDock: true }).then(() => {
              requestComposer({ text: prompt, replace: false, focus: true });
            });
          }}
        />
      </RuntimePaneShell>

      <RuntimePaneShell
        slot="preview"
        host={props}
        prewarming={Boolean(panes.preview())}
        mounted={previewMounted()}
        options={previewOptions()}
        selectedID={previewTarget()?.id ?? previewOptions()[0]?.value ?? ""}
        onSelect={(id) => {
          const target = agentState.previewTargets().find((c) => c.id === id);
          if (target)
            void runtime.openPreviewTarget(target, {
              activate: windowState.desktopSpace() === "preview",
            });
        }}
        externalURL={(() => {
          const p = panes.preview();
          return p ? previewRuntimeURL(p) : undefined;
        })()}
        onSwap={windowState.swapPanes}
      >
        <LazyRuntimePreviewPane
          projectID={selectedProjectID() ?? ""}
          preview={panes.preview()}
          active={props.paneVisible("preview")}
          prewarm={false}
          attempts={attempts()}
          previews={appPreviews()}
          pending={pending()}
          userID={bootstrap.session.user.id}
          canDevelop={permissions.canDevelopProject()}
          onRetryMainPreview={runtime.retryMainPreview}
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
              (c) => c.id === changeID && c.projectId === selectedProjectID(),
            );
            if (change) nav.selectTicket(change.id);
          }}
        />
      </RuntimePaneShell>
    </>
  );
}
