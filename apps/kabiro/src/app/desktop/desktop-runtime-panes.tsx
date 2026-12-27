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
import { CompanionCollapsedPill } from "./thread-switcher";
import { WindowHeader } from "./window-header";

export const LazyRuntimePreviewPane = definePanel(
  async () => (await import("../../coding/runtime/runtime-workspace-preview")).RuntimePreviewPane,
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
  const { core: c, agentState, presentation, reads } = deps;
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
    nav: Omit<NonNullable<typeof c.store.ideNavigation>, "id" | "workspaceID">,
  ) => {
    if (c.selectedProjectID() === pid && wsID && nav.path)
      c.setStore((s) => {
        s.ideNavigation = { id: crypto.randomUUID(), workspaceID: wsID, ...nav };
      });
  };

  async function openIDETarget(target: TypedRuntimeTarget, options?: { activate?: boolean }) {
    const projectID = c.selectedProjectID();
    if (!c.permissions.canDevelopProject() || !projectID) return;
    const activate = options?.activate !== false;
    const change = target.changeId
      ? c.changes().find((ch) => ch.id === target.changeId)
      : undefined;
    const curIDE = c.panes.ide();
    const workspaceID =
      (curIDE?.id === target.tabID ? curIDE.workspaceID : undefined) ??
      (!target.changeId ? c.panes.personalWorkspaceID() : undefined) ??
      target.workspaceId;
    const baseIDE: IDEPaneState = {
      id: target.tabID,
      label: t("desktop.ideTabLabel", { label: target.label }),
      ...(target.attemptId ? { attemptID: target.attemptId } : {}),
      ...(target.changeId ? { changeID: target.changeId } : {}),
      ...(change ? { ticketID: change.id } : {}),
    };
    const opening: IDEPaneState = { ...baseIDE, ...(workspaceID ? { workspaceID } : {}) };
    c.panes.setIDE(opening, activate, projectID);
    if (activate) c.windowState.openStageTab("ide");
    await c.mutate(
      async () => {
        const source = await (target.workspaceId
          ? rpc.ensureWorkspaceSource(target.workspaceId)
          : target.changeId
            ? rpc.ensureChangeSource(target.changeId)
            : rpc.ensurePersonalSource(projectID)
        ).catch((cause: unknown) => {
          c.panes.setIDE(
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
        c.panes.setIDE({ ...baseIDE, workspaceID: source.workspaceID }, false, projectID);
        if (source.workspaceID !== workspaceID) await reads.refreshLifecycleState();
      },
      () => c.selectedProjectID() === projectID,
      `runtime:${target.tabID}`,
    );
  }

  async function openPreviewTarget(target: TypedRuntimeTarget, options?: { activate?: boolean }) {
    const [activate, projectID, existing] = [
      options?.activate !== false,
      c.selectedProjectID(),
      c.panes.preview(),
    ];
    if (
      existing &&
      matchesPreview(existing, target) &&
      (preparing.has(existing.id) ||
        (target.attemptId
          ? existing.attemptID === target.attemptId
          : Boolean(existing.attemptID) || (!target.projectId && Boolean(existing.appChannel))))
    ) {
      if (activate) {
        c.panes.setPreview(existing, true, projectID);
        c.windowState.openStageTab("preview");
      }
      return;
    }
    const previewPane: PreviewPaneState = {
      id: target.tabID,
      label: t("desktop.previewTabLabel", { label: target.label }),
      ...(target.attemptId ? { attemptID: target.attemptId } : {}),
      ...(target.appChannel ? { appChannel: target.appChannel } : {}),
    };
    c.panes.setPreview(previewPane, activate, projectID);
    if (activate) c.windowState.openStageTab("preview");
    if (target.attemptId || !target.projectId) return;
    const stagingProjectID = target.projectId;
    await withLock(target.tabID, () =>
      c.mutate(
        async () => {
          const attempt = await rpc.ensureStaging(stagingProjectID);
          c.panes.setPreview({ ...previewPane, attemptID: attempt.id }, false, projectID);
          await reads.refreshLifecycleState();
        },
        () => c.selectedProjectID() === projectID,
        `runtime:${target.tabID}`,
      ),
    );
  }

  return {
    openIDETarget,
    openPreviewTarget,
    async openIDEFile(filePath: string, line?: number) {
      const projectID = c.selectedProjectID();
      const target =
        agentState.ideTargets().find((e) => e.kind === "personal") ?? agentState.ideTargets()[0];
      if (!c.permissions.canDevelopProject() || !projectID || !target) return;
      await openIDETarget(target);
      setIDENav(projectID, c.panes.ide()?.workspaceID, {
        path: filePath.replace(/^\/+/, "").trim(),
        kind: "file",
        ...(line && line > 0 ? { line } : {}),
      });
    },
    async openChatActivity(message: AgentMessage, kind: "file" | "diff") {
      const [nav, projectID, changeID] = [
        message.activity?.navigation,
        c.selectedProjectID(),
        presentation.selectedChange()?.id,
      ];
      const target = agentState.ideTargets().find((t0) => t0.changeId === changeID);
      if (!nav || !projectID || !changeID || !target || !c.permissions.canDevelopProject()) return;
      if (c.windowState.desktopSpace() === "ticket") {
        if (c.windowState.agentOpen()) c.windowState.openBeside("chat", "ide");
        else c.windowState.openSolo("ide");
        if (c.windowState.narrowViewport()) c.windowState.setNarrowSplitPane("primary");
        await openIDETarget(target, { activate: false });
      } else await openIDETarget(target);
      const ide = c.panes.ide();
      setIDENav(projectID, ide?.changeID === changeID ? ide.workspaceID : undefined, {
        path: nav.path,
        kind,
        ...(nav.diff ? { diff: nav.diff } : {}),
        ...(nav.truncated ? { truncated: true } : {}),
      });
    },
    async retryMainPreview(preview: PreviewPaneTarget) {
      const projectID = c.selectedProjectID();
      const lockID = preview.id ?? `preview:staging:${projectID ?? ""}`;
      if (!projectID || preparing.has(lockID)) return;
      if (
        !retryableMainPreview(
          c.attempts().find((a) => a.id === preview.attemptID && a.projectId === projectID),
          projectID,
        )
      )
        throw new Error(t("desktop.errMainPreviewNotSettled"));
      await withLock(lockID, async () => {
        const attempt = await rpc.ensureStaging(projectID);
        const cur = c.panes.preview();
        if (cur) c.panes.setPreview({ ...cur, attemptID: attempt.id }, false, projectID);
        await reads.refreshLifecycleState();
      });
    },
    ticketPreviewTarget(changeID: string | undefined): TypedRuntimeTarget | undefined {
      if (!changeID) return undefined;
      const owned = new Set(
        c
          .attempts()
          .filter(
            (a) =>
              a.projectId === c.selectedProjectID() &&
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
    ): boolean {
      const attempt = c
        .attempts()
        .find(
          (a) =>
            a.id === attemptID &&
            a.projectId === c.selectedProjectID() &&
            a.state === "ready" &&
            a.workspaceId !== null,
        );
      if (!attempt) return false;
      const activate = options?.activate !== false;
      c.panes.setPreview(
        {
          id: `preview:workspace:${attempt.workspaceId}:${process}`,
          label: t("desktop.developmentTabLabel", { label }),
          attemptID,
          appChannel: process,
        },
        activate,
      );
      if (activate) c.windowState.openStageTab("preview");
      return true;
    },
  };
}

const PANE_META = {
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
} as const satisfies Record<"ide" | "preview", Record<string, TranslationKey>>;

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
          props.options.length > 0 ? (
            <ChoiceSelect
              variant="ghost"
              size="compact"
              class="max-w-[260px]"
              aria-label={t(meta().picker)}
              value={props.selectedID}
              options={props.options}
              onChange={props.onSelect}
            />
          ) : undefined
        }
        center={props.center}
        actions={
          <>
            {props.extraActions}
            {props.externalURL && (
              <a
                class="workspace-action"
                data-icon-only="true"
                aria-label={t(meta().external)}
                data-tip={t(meta().external)}
                data-tip-speed="quick"
                href={props.externalURL}
                target="_blank"
                rel="noopener noreferrer"
              >
                <Icon name="external" />
              </a>
            )}
          </>
        }
        hasActions={Boolean(props.externalURL || props.hasExtraActions)}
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
  const s = useDesktopShell();
  const [ideFocusLogs, setIDEFocusLogs] = createSignal<{
    id: string;
    process?: string | undefined;
  }>();
  const [ideForced, setIDEForced] = createSignal(false);
  const [ideChrome, setIDEChrome] = createSignal<IDEChromeState | undefined>(undefined);
  const ideMounted = createMemo<boolean>((prev) =>
    Boolean(prev || ideForced() || props.paneVisible("ide") || s.panes.ide()),
  );
  const previewMounted = createMemo<boolean>((prev) =>
    Boolean(prev || props.paneVisible("preview") || s.panes.preview()),
  );

  const ideTarget = createMemo(() => {
    const [cur, targets] = [s.panes.ide(), s.agentState.ideTargets()];
    return !cur
      ? targets[0]
      : (targets.find((t0) => t0.tabID === cur.id) ??
          targets.find(
            (t0) =>
              (cur.changeID && t0.changeId === cur.changeID) ||
              (cur.workspaceID && t0.workspaceId === cur.workspaceID),
          ));
  });
  const previewTarget = createMemo(() => {
    const [cur, targets, pid] = [
      s.panes.preview(),
      s.agentState.previewTargets(),
      s.selectedProjectID(),
    ];
    return !cur
      ? targets[0]
      : (targets.find((t0) => t0.tabID === cur.id) ??
          targets.find(
            (t0) =>
              matchesPreview(cur, t0) ||
              (t0.kind === "staging" && pid && cur.id.startsWith(`preview:staging:${pid}`)),
          ));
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
          ? s.attempts().find((a) => a.id === target.attemptId)?.changeId
          : undefined);
      const ch = changeID ? s.changes().find((c) => c.id === changeID) : undefined;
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
    formatOptions(s.agentState.ideTargets(), "personal", "desktop.myWorkspaceMain"),
  );
  const previewOptions = createMemo(() =>
    formatOptions(s.agentState.previewTargets(), "staging", "desktop.liveAppMain"),
  );
  const openSelectedIDE = (target: TypedRuntimeTarget) =>
    s.commands.runtime.openIDETarget(target, { activate: s.windowState.desktopSpace() === "ide" });
  const idePopoutURL = createMemo(() => {
    const [pid, wsID] = [
      s.selectedProjectID(),
      s.panes.ide()?.workspaceID ?? s.personalWorkspaceID(),
    ];
    if (!pid || !wsID) return undefined;
    const qs = new URLSearchParams({ workspace: wsID });
    if (ideChrome()?.activeFile) qs.set("file", ideChrome()?.activeFile ?? "");
    return `/projects/${encodeURIComponent(pid)}/ide?${qs.toString()}`;
  });
  const dockCoding = (openOnlyIfClosed = false) => {
    s.setStore((st) => {
      st.chatTarget = { kind: "coding" };
    });
    s.windowState.dockChat(openOnlyIfClosed ? { openOnlyIfClosed: true } : undefined);
  };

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
          const target = s.agentState.ideTargets().find((t0) => t0.id === id);
          if (target) void openSelectedIDE(target);
        }}
        center={<IDEChromeCenterPill chrome={ideChrome()} />}
        extraActions={
          <div class="flex items-center gap-1">
            {!s.windowState.agentOpen() && (
              <CompanionCollapsedPill
                working={s.codingStatus().working}
                dirtyCount={s.codingStatus().dirtyCount}
                needsYouCount={s.inbox.allNeedsYou().length}
                onOpen={() => dockCoding()}
              />
            )}
            <IDEChromeLayoutToggles chrome={ideChrome()} />
          </div>
        }
        hasExtraActions={Boolean(ideChrome()?.ready || !s.windowState.agentOpen())}
        externalURL={idePopoutURL()}
        onSwap={s.windowState.swapPanes}
      >
        <LazyDeveloperIDEWorkspace
          projectID={s.selectedProjectID()}
          allowed={s.permissions.canDevelopProject()}
          preparingSelection={s.windowState.projectMenuOpen()}
          workspaceID={s.panes.ide()?.workspaceID ?? s.personalWorkspaceID()}
          preparationFailure={s.panes.ide()?.preparationFailure}
          onRetrySelection={() => {
            const target = ideTarget();
            if (target) void openSelectedIDE(target);
          }}
          active={props.paneVisible("ide")}
          onDevelopmentPreview={(msg) =>
            s.commands.runtime.openDevelopmentPreview(msg.attemptID, msg.process, msg.label, {
              activate: false,
            }) && s.windowState.openBeside("ide", "preview")
          }
          navigation={s.store.ideNavigation}
          onNavigationOutcome={(id, err) => {
            s.setStore((st) => {
              if (st.ideNavigation?.id === id) st.ideNavigation = undefined;
            });
            if (err) s.setError(plainErrorMessage(err));
          }}
          focusServiceLogs={ideFocusLogs()}
          onFocusServiceLogsHandled={(id) =>
            setIDEFocusLogs((cur) => (cur?.id === id ? undefined : cur))
          }
          onChromeState={setIDEChrome}
          onOpenLocalIDE={() =>
            openLocalConnect({
              workspaceID: s.panes.ide()?.workspaceID ?? s.personalWorkspaceID(),
              projectID: s.selectedProjectID(),
              label: ideTarget()?.label,
            })
          }
          onConfigureRuntime={() =>
            void s.commands.space
              .selectChatTarget({ kind: "orchestrator" }, { openDock: true })
              .then(() =>
                s.requestComposer({
                  text: t("workspace.ideConfigureRuntimePrompt"),
                  replace: true,
                  focus: true,
                }),
              )
          }
          onOpenTicket={(tid) => s.nav.selectTicket(tid)}
          onRegisterBridge={(next, expected) =>
            s.setIdeBridge((cur) =>
              next === undefined && expected && cur !== expected ? cur : next,
            )
          }
          onFocusCompanion={() => dockCoding(true)}
        />
      </RuntimePaneShell>

      <RuntimePaneShell
        slot="preview"
        host={props}
        prewarming={Boolean(s.panes.preview())}
        mounted={previewMounted()}
        options={previewOptions()}
        selectedID={previewTarget()?.id ?? previewOptions()[0]?.value ?? ""}
        onSelect={(id) => {
          const target = s.agentState.previewTargets().find((t0) => t0.id === id);
          if (target)
            void s.commands.runtime.openPreviewTarget(target, {
              activate: s.windowState.desktopSpace() === "preview",
            });
        }}
        externalURL={
          s.panes.preview() ? previewRuntimeURL(s.panes.preview() as PreviewPaneState) : undefined
        }
        onSwap={s.windowState.swapPanes}
      >
        <LazyRuntimePreviewPane
          projectID={s.selectedProjectID() ?? ""}
          preview={s.panes.preview()}
          active={props.paneVisible("preview")}
          prewarm={false}
          attempts={s.attempts()}
          previews={s.appPreviews()}
          pending={s.pending()}
          userID={s.bootstrap.session.user.id}
          canDevelop={s.permissions.canDevelopProject()}
          onRetryMainPreview={s.commands.runtime.retryMainPreview}
          onViewLogsInIDE={
            s.permissions.canDevelopProject()
              ? (process?: string) => {
                  setIDEForced(true);
                  setIDEFocusLogs({ id: crypto.randomUUID(), process });
                  s.windowState.openBeside("ide", "preview");
                }
              : undefined
          }
          onOpenTicket={(changeID) => {
            const ch = s
              .changes()
              .find((c) => c.id === changeID && c.projectId === s.selectedProjectID());
            if (ch) s.nav.selectTicket(ch.id);
          }}
        />
      </RuntimePaneShell>
    </>
  );
}
