import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Show, untrack } from "solid-js";
import type { AgentMessage } from "../../agents/agent/contracts";
import {
  IDEChromeCenterPill,
  IDEChromeLayoutToggles,
  type IDEChromeState,
} from "../../coding/ide/ide-chrome";
import {
  closedPreviewPort,
  formatPreviewElementPrompt,
  type PreviewPaneTarget,
  retryableMainPreview,
} from "../../coding/runtime/runtime-workspace-state";
import { openLocalConnect } from "../../coding/workspace/client";
import { ticketReference } from "../../planning/projects/contracts";
import { rpc } from "../../platform/rpc/client";
import { createWorkspaceTabChannel } from "../../shared/browser-storage";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { type TranslationKey, t } from "../i18n/client";
import { standalonePreviewURL } from "../navigation/params";
import { definePanel, PaneBoundary } from "../ui/feedback";
import { Icon } from "../ui/icon";
import { ChoiceSelect } from "../ui/select";
import { StageWindowDragContext, type StageWindowDragHandler } from "../ui/workspace-chrome";
import {
  type IDEPaneState,
  type PreviewPaneState,
  type StageRegion,
  useDesktopShell,
} from "./desktop-space-state";
import { defaultPersonalTarget, type TypedRuntimeTarget } from "./kabiro-agent-state";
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
  const { core: c, agentState, nav, reads } = deps;
  type Preparation = { projectID: string | undefined; paneID: string };
  let idePreparation: Preparation | undefined;
  let previewPreparation: Preparation | undefined;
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

  async function openIDETarget(
    target: TypedRuntimeTarget,
    options?: {
      activate?: boolean;
      navigation?: Omit<NonNullable<typeof c.store.ideNavigation>, "id" | "workspaceID">;
    },
  ) {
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
    const preparation = { projectID, paneID: target.tabID };
    idePreparation = preparation;
    const ownsSelection = () =>
      idePreparation === preparation &&
      c.selectedProjectID() === projectID &&
      c.panes.ide()?.id === preparation.paneID;
    c.panes.setIDE(opening, projectID);
    if (activate) void nav.openPane("ide");
    await c.mutate(
      async () => {
        const source = await (target.workspaceId
          ? rpc.ensureWorkspaceSource(target.workspaceId)
          : target.changeId
            ? rpc.ensureChangeSource(target.changeId)
            : rpc.ensurePersonalSource(projectID)
        ).catch((cause: unknown) => {
          if (ownsSelection())
            c.panes.setIDE(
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
        if (!ownsSelection()) return;
        c.panes.setIDE({ ...baseIDE, workspaceID: source.workspaceID }, projectID);
        if (options?.navigation?.path) setIDENav(projectID, source.workspaceID, options.navigation);
        if (source.workspaceID !== workspaceID) await reads.refreshLifecycleState();
      },
      ownsSelection,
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
      ((previewPreparation?.projectID === projectID &&
        previewPreparation?.paneID === existing.id) ||
        (target.attemptId
          ? existing.attemptID === target.attemptId
          : Boolean(existing.attemptID) || (!target.projectId && Boolean(existing.appChannel))))
    ) {
      if (activate) {
        c.panes.setPreview(existing, projectID);
        void nav.openPane("preview");
      }
      return;
    }
    const previewPane: PreviewPaneState = {
      id: target.tabID,
      label: t("desktop.previewTabLabel", { label: target.label }),
      ...(target.attemptId ? { attemptID: target.attemptId } : {}),
      ...(target.appChannel ? { appChannel: target.appChannel } : {}),
    };
    c.panes.setPreview(previewPane, projectID);
    const preparation = { projectID, paneID: target.tabID };
    previewPreparation = preparation;
    const ownsSelection = () =>
      previewPreparation === preparation &&
      c.selectedProjectID() === projectID &&
      c.panes.preview()?.id === preparation.paneID;
    if (activate) void nav.openPane("preview");
    if (target.attemptId || !target.projectId) {
      previewPreparation = undefined;
      return;
    }
    const stagingProjectID = target.projectId;
    try {
      await c.mutate(
        async () => {
          const attempt = await rpc.ensureStaging(stagingProjectID);
          if (!ownsSelection()) return;
          c.panes.setPreview({ ...previewPane, attemptID: attempt.id }, projectID);
          await reads.refreshLifecycleState();
        },
        ownsSelection,
        `runtime:${target.tabID}`,
      );
    } finally {
      if (previewPreparation === preparation) previewPreparation = undefined;
    }
  }

  return {
    openIDETarget,
    openPreviewTarget,
    async openIDEFile(filePath: string, line?: number) {
      const projectID = c.selectedProjectID();
      if (!c.permissions.canDevelopProject() || !projectID) return;
      const target =
        agentState.ideTargets().find((e) => e.kind === "personal") ??
        defaultPersonalTarget(projectID, true);
      const path = filePath.replace(/^\/+/, "").trim();
      await openIDETarget(target, {
        ...(path
          ? {
              navigation: {
                path,
                kind: "file" as const,
                ...(line && line > 0 ? { line } : {}),
              },
            }
          : {}),
      });
    },
    async openChatActivity(changeID: string, message: AgentMessage, kind: "file" | "diff") {
      const [nav, projectID] = [message.activity?.navigation, c.selectedProjectID()];
      const target = agentState.ideTargets().find((t0) => t0.changeId === changeID);
      if (!nav || !projectID || !changeID || !target || !c.permissions.canDevelopProject()) return;
      await openIDETarget(target, {
        navigation: {
          path: nav.path,
          kind,
          ...(nav.line ? { line: nav.line } : {}),
        },
      });
    },
    async retryMainPreview(preview: PreviewPaneTarget) {
      const projectID = c.selectedProjectID();
      const pane = c.panes.preview();
      if (!projectID || !pane || pane.id !== preview.id || previewPreparation?.paneID === pane.id)
        return;
      if (
        !retryableMainPreview(
          c.attempts().find((a) => a.id === preview.attemptID && a.projectId === projectID),
          projectID,
        )
      )
        throw new Error(t("desktop.errMainPreviewNotSettled"));
      const preparation = { projectID, paneID: pane.id };
      previewPreparation = preparation;
      const ownsSelection = () =>
        previewPreparation === preparation &&
        c.selectedProjectID() === projectID &&
        c.panes.preview()?.id === preparation.paneID;
      try {
        await c.mutate(
          async () => {
            const attempt = await rpc.ensureStaging(projectID);
            if (!ownsSelection()) return;
            c.panes.setPreview({ ...pane, attemptID: attempt.id }, projectID);
            await reads.refreshLifecycleState();
          },
          ownsSelection,
          `runtime:${pane.id}`,
        );
      } finally {
        if (previewPreparation === preparation) previewPreparation = undefined;
      }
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
      c.panes.setPreview({
        id: `preview:workspace:${attempt.workspaceId}:${process}`,
        label: t("desktop.developmentTabLabel", { label }),
        attemptID,
        appChannel: process,
      });
      if (activate) void nav.openPane("preview");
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

const PREWARMING_CLASS =
  "data-[prewarming=true]:pointer-events-none data-[prewarming=true]:invisible data-[prewarming=true]:fixed data-[prewarming=true]:inset-[4rem_1rem_1rem_1rem] data-[prewarming=true]:-z-10 data-[prewarming=true]:h-auto data-[prewarming=true]:w-auto data-[prewarming=true]:animate-none data-[prewarming=true]:opacity-0";

type PaneHostProps = {
  stageVisible: (pane: "ide" | "preview") => boolean;
  stageOrder: (pane: "ide" | "preview") => string;
  onCloseStage: (slot?: "ide" | "preview") => void;
  createWindowDragHandler: (region: StageRegion) => StageWindowDragHandler;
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
  children: JSX.Element;
}) {
  const visible = () => props.host.stageVisible(props.slot);
  const meta = () => PANE_META[props.slot];
  const dragHandler = props.host.createWindowDragHandler(props.slot);
  return (
    <StageWindowDragContext value={dragHandler}>
      <section
        class={`workspace-window workspace-window-${props.slot} ${props.host.stageOrder(props.slot)} ${PREWARMING_CLASS} [&[hidden]]:hidden`}
        data-prewarming={!visible() && props.prewarming ? "true" : undefined}
        aria-label={t(meta().title)}
        aria-hidden={!visible() ? "true" : undefined}
        hidden={!visible() && !props.prewarming}
        inert={!visible()}
      >
        <WindowHeader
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
          onClose={() => props.host.onCloseStage(props.slot)}
          closeLabel={t(meta().close)}
        />
        <div class="workspace-view-body runtime-pane-body flex min-h-0 min-w-0 flex-1 flex-col [&>.runtime-workspace-tab]:flex [&>.runtime-workspace-tab]:min-h-0 [&>.runtime-workspace-tab]:min-w-0 [&>.runtime-workspace-tab]:flex-1 [&>.runtime-workspace-tab[hidden]]:hidden">
          <Show when={props.mounted}>
            <PaneBoundary>{props.children}</PaneBoundary>
          </Show>
        </div>
      </section>
    </StageWindowDragContext>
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
    Boolean(prev || ideForced() || props.stageVisible("ide") || s.panes.ide()),
  );
  const previewMounted = createMemo<boolean>((prev) =>
    Boolean(prev || props.stageVisible("preview") || s.panes.preview()),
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

  createChangeEffect(
    () =>
      [
        props.stageVisible("ide"),
        props.stageVisible("preview"),
        s.selectedProjectID(),
        ideTarget(),
        previewTarget(),
        s.permissions.canDevelopProject(),
      ] as const,
    ([ideVisible, previewVisible, pid, nextIDE, nextPreview, canDevelop]) => {
      if (!pid) return;
      if (ideVisible && !untrack(s.panes.ide) && canDevelop && nextIDE)
        void s.commands.runtime.openIDETarget(nextIDE, { activate: false });
      if (previewVisible && !untrack(s.panes.preview) && nextPreview)
        void s.commands.runtime.openPreviewTarget(nextPreview, { activate: false });
    },
  );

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
  const syncCompanionToIDE = (target: TypedRuntimeTarget) => {
    s.setStore((st) => {
      st.chatTarget =
        target.kind === "change" && target.changeId
          ? { kind: "ticket", ticketID: target.changeId }
          : { kind: "coding" };
    });
  };
  const openSelectedIDE = (target: TypedRuntimeTarget) => {
    syncCompanionToIDE(target);
    return s.commands.runtime.openIDETarget(target, {
      activate: s.windowState.desktopSpace() === "ide",
    });
  };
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
    const ticketID = s.panes.ide()?.ticketID ?? s.panes.ide()?.changeID;
    s.setStore((st) => {
      st.chatTarget = ticketID ? { kind: "ticket", ticketID } : { kind: "coding" };
    });
    s.windowState.dockChat(openOnlyIfClosed ? { openOnlyIfClosed: true } : undefined);
  };

  createChangeEffect(
    () => (s.permissions.canDevelopProject() ? s.personalWorkspaceID() : undefined),
    (wsID) => {
      if (!wsID) return;
      const ch = createWorkspaceTabChannel(wsID);
      const stop = ch.listen("desktop", (msg) => {
        if (msg.projectId !== s.selectedProjectID() || msg.workspaceId !== s.personalWorkspaceID())
          return false;
        if (msg.kind === "preview-element-picked") {
          const stale = s.ideBridge()?.draftRequest();
          if (stale) s.ideBridge()?.consumeDraftRequest(stale.seq);
          s.setStore((st) => {
            st.chatTarget = { kind: "coding" };
          });
          s.windowState.dockChat({ openOnlyIfClosed: true });
          s.requestCodingDraft(msg.prompt);
          return true;
        }
        if (msg.kind === "open-service-logs") {
          setIDEForced(true);
          setIDEFocusLogs({ id: crypto.randomUUID(), process: msg.process });
          void s.commands.space.openPersonalIDE();
          return true;
        }
        return false;
      });
      return () => {
        stop();
        ch.close();
      };
    },
  );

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
                working={s.coding.isWorking()}
                dirtyCount={s.coding.view()?.dirtyFiles.length ?? 0}
                needsYouCount={s.inbox.allNeedsYou().length}
                onOpen={() => dockCoding()}
              />
            )}
            <IDEChromeLayoutToggles chrome={ideChrome()} />
          </div>
        }
        hasExtraActions={Boolean(ideChrome()?.ready || !s.windowState.agentOpen())}
        externalURL={idePopoutURL()}
      >
        <LazyDeveloperIDEWorkspace
          projectID={s.selectedProjectID()}
          allowed={s.permissions.canDevelopProject()}
          workspaceID={s.panes.ide()?.workspaceID ?? s.personalWorkspaceID()}
          preparationFailure={s.panes.ide()?.preparationFailure}
          onRetrySelection={() => {
            const target = ideTarget();
            if (target) void openSelectedIDE(target);
          }}
          active={props.stageVisible("ide")}
          onDevelopmentPreview={(msg) =>
            s.commands.runtime.openDevelopmentPreview(msg.attemptID, msg.process, msg.label, {
              activate: true,
            })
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
          onRegisterBridge={(next, expected) =>
            s.setIdeBridge((cur) =>
              next === undefined && expected && cur !== expected ? cur : next,
            )
          }
          onFocusCompanion={() => {
            const stale = s.codingDraftRequest();
            if (stale) s.consumeCodingDraft(stale.seq);
            dockCoding(true);
          }}
        />
      </RuntimePaneShell>

      <RuntimePaneShell
        slot="preview"
        host={props}
        prewarming={Boolean(s.panes.preview())}
        mounted={previewMounted()}
        options={previewOptions()}
        selectedID={
          previewTarget()?.id ?? (s.panes.preview() ? "" : (previewOptions()[0]?.value ?? ""))
        }
        onSelect={(id) => {
          const target = s.agentState.previewTargets().find((t0) => t0.id === id);
          if (target)
            void s.commands.runtime.openPreviewTarget(target, {
              activate: s.windowState.desktopSpace() === "preview",
            });
        }}
        externalURL={
          s.selectedProjectID() &&
          s.appPreviewsLoaded() &&
          s.panes.preview() &&
          closedPreviewPort(s.panes.preview(), s.appPreviews()) === undefined
            ? standalonePreviewURL(
                s.selectedProjectID() as string,
                s.panes.preview() as PreviewPaneState,
              )
            : undefined
        }
      >
        <LazyRuntimePreviewPane
          projectID={s.selectedProjectID() ?? ""}
          preview={s.panes.preview()}
          active={props.stageVisible("preview")}
          prewarm={false}
          attempts={s.attempts()}
          previews={s.appPreviews()}
          previewsLoaded={s.appPreviewsLoaded()}
          pending={s.pending()}
          userID={s.bootstrap.session.user.id}
          canDevelop={s.permissions.canDevelopProject()}
          onRetryMainPreview={s.commands.runtime.retryMainPreview}
          onPickElementForAgent={
            s.permissions.canDevelopProject()
              ? (picked) => {
                  const stale = s.ideBridge()?.draftRequest();
                  if (stale) s.ideBridge()?.consumeDraftRequest(stale.seq);
                  dockCoding(true);
                  s.requestCodingDraft(formatPreviewElementPrompt(picked));
                }
              : undefined
          }
          onViewLogsInIDE={
            s.permissions.canDevelopProject()
              ? (process?: string) => {
                  setIDEForced(true);
                  setIDEFocusLogs({ id: crypto.randomUUID(), process });
                  void s.commands.space.openPersonalIDE();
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
