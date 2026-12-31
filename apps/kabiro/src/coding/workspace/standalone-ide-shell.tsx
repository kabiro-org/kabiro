import { formatShortcut, useShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, Loading, onCleanup, Show } from "solid-js";
import {
  CompanionSwitcherTrigger,
  StandaloneConversationPane,
  type StandaloneConversationTarget,
  ThreadVisibilityBadge,
} from "../../app/desktop/companion-shared";
import { CompanionCollapsedPill, ThreadSwitcher } from "../../app/desktop/thread-switcher";
import { createConversationListRead } from "../../app/desktop/reads";
import { t } from "../../app/i18n/client";
import { standalonePreviewURL } from "../../app/navigation/params";
import { createAsyncRead } from "../../app/realtime/reads";
import { hasOpenDialog } from "../../app/ui/client";
import { definePanel } from "../../app/ui/feedback";
import { Icon, IconBox } from "../../app/ui/icon";
import { resolvedTheme, setThemePreference } from "../../app/ui/theme";
import { KabiroToastHost } from "../../app/ui/toast";
import { SmartTooltipHost } from "../../app/ui/tooltip";
import { WindowChromeBar, WindowControlCluster } from "../../app/ui/workspace-chrome";
import { createInboxClient } from "../../planning/inbox/client";
import type { ProjectSummary } from "../../planning/projects/contracts";
import { rpc } from "../../platform/rpc/client";
import { createWorkspaceTabChannel } from "../../shared/browser-storage";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import {
  IDEChromeCenterPill,
  IDEChromeLayoutToggles,
  type IDEChromeState,
  IDEIconBtn,
} from "../ide/ide-chrome";
import { clampCompanionWidth, DEFAULT_COMPANION_WIDTH } from "../ide/ide-client";
import { COMPANION_WIDTH_KEY, ResizeHandle, readJSON, writeJSON } from "../ide/ide-workspace-ui";
import {
  closedPreviewPort,
  formatPreviewElementPrompt,
  type PreviewPaneTarget,
} from "../runtime/runtime-workspace-state";
import { CodingThreadView } from "./coding-thread-view";
import { DeveloperIDEWorkspace, type IDECompanionBridge } from "./developer-ide-workspace";
import type { ActivityNavigationRequest } from "./ide-messages";
import { createPersonalCodingController } from "./personal-coding-state";

const LocalIDEDialog = definePanel(async () => (await import("./local-ide-dialog")).LocalIDEDialog);
const RuntimePreviewPane = definePanel(
  async () => (await import("../runtime/runtime-workspace-preview")).RuntimePreviewPane,
);

type ThreadTarget = { readonly kind: "coding" } | StandaloneConversationTarget;
type StandalonePreviewTarget = PreviewPaneTarget & { readonly label: string };

const openExternal = (url: string) => window.open(url, "_blank", "noopener,noreferrer");
const openTicketUrl = (pid: string, tid: string) =>
  openExternal(`/projects/${encodeURIComponent(pid)}/tickets/${encodeURIComponent(tid)}`);

export function StandaloneIDEShell(props: {
  projectID: string;
  userID?: string | undefined;
  userName?: string | undefined;
  project?: ProjectSummary | undefined;
  initialWorkspaceID?: string | undefined;
  initialFile?: string | undefined;
  allowed: boolean;
}) {
  const [workspaceID, setWorkspaceID] = createSignal(props.initialWorkspaceID);
  const [workspaceTicketID, setWorkspaceTicketID] = createSignal<string | undefined>();
  const [prepFailure, setPrepFailure] = createSignal<string | undefined>();
  const [chrome, setChrome] = createSignal<IDEChromeState | undefined>();
  const [nav, setNav] = createSignal<ActivityNavigationRequest | undefined>();
  const [focusLogs, setFocusLogs] = createSignal<
    { id: string; process?: string | undefined } | undefined
  >();
  const [previewTarget, setPreviewTarget] = createSignal<StandalonePreviewTarget | undefined>();
  const [previewDraftRequest, setPreviewDraftRequest] = createSignal<
    { readonly seq: number; readonly text: string } | undefined
  >();
  const [localIDEOpen, setLocalIDEOpen] = createSignal(false);
  const [companionOpen, setCompanionOpen] = createSignal(true);
  const [companionWidth, setCompanionWidth] = createSignal(
    clampCompanionWidth(readJSON<{ width?: number }>(COMPANION_WIDTH_KEY, {}).width),
  );
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [bridge, setBridge] = createSignal<IDECompanionBridge | undefined>();
  const [target, setTarget] = createSignal<ThreadTarget>({ kind: "coding" });
  const [convTitle, setConvTitle] = createSignal<string | undefined>();
  let appliedInitialKey: string | undefined;
  let nextPreviewDraftSeq = 0;
  let dragCleanup: (() => void) | undefined;
  let companionEl: HTMLElement | undefined;
  const updateCompanionWidth = (raw: number, persist = true) => {
    const next = clampCompanionWidth(raw);
    setCompanionWidth(next);
    if (persist) writeJSON(COMPANION_WIDTH_KEY, { width: next });
  };
  const beginCompanionResize = (e: PointerEvent) => {
    e.preventDefault();
    dragCleanup?.();
    const startX = e.clientX;
    const startWidth = companionEl?.getBoundingClientRect().width ?? companionWidth();
    let latest = clampCompanionWidth(startWidth);
    document.body.classList.add("select-none");
    const onMove = (ev: PointerEvent) => {
      latest = clampCompanionWidth(startWidth + (ev.clientX - startX));
      setCompanionWidth(latest);
    };
    const stop = () => {
      document.body.classList.remove("select-none");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      if (dragCleanup === stop) dragCleanup = undefined;
      writeJSON(COMPANION_WIDTH_KEY, { width: latest });
    };
    dragCleanup = stop;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  };
  onCleanup(() => dragCleanup?.());

  const inbox = createInboxClient();
  const needsYou = () => (inbox.view()?.items ?? []).filter((i) => i.needsAction);
  const sessionsQuery = createConversationListRead(() => props.projectID || undefined);
  const lifecycleQuery = createAsyncRead({
    scope: () => (previewTarget() && props.projectID ? props.projectID : undefined),
    readSource: (projectId) => ({
      projectId,
      scope: "lifecycle" as const,
      resourceId: projectId,
    }),
    fetch: (projectId, signal) => rpc.getProjectLifecycle(projectId, signal),
    fallbackError: "",
  });
  const previewExternalURL = createMemo(() => {
    const tgt = previewTarget();
    const lc = lifecycleQuery.data();
    return tgt && lc && closedPreviewPort(tgt, lc.previews ?? [], true) === undefined
      ? standalonePreviewURL(props.projectID, tgt)
      : undefined;
  });

  createChangeEffect(
    () => (props.allowed ? workspaceID() : undefined),
    (wsID) => {
      if (!wsID) return;
      const ch = createWorkspaceTabChannel(wsID);
      const stop = ch.listen("standalone-ide", (msg) => {
        if (msg.projectId !== props.projectID) return false;
        if (msg.kind === "preview-element-picked") {
          if (workspaceTicketID()) return false;
          const stale = bridge()?.draftRequest();
          if (stale) bridge()?.consumeDraftRequest(stale.seq);
          setTarget({ kind: "coding" });
          setCompanionOpen(true);
          setPreviewDraftRequest({ seq: ++nextPreviewDraftSeq, text: msg.prompt });
          return true;
        }
        if (msg.kind === "open-service-logs") {
          setFocusLogs({ id: crypto.randomUUID(), process: msg.process });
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

  let ensureSeq = 0;
  let shellDisposed = false;
  onCleanup(() => {
    shellDisposed = true;
  });

  const ensureWorkspace = () => {
    if (!props.allowed || !props.projectID) return;
    const seq = ++ensureSeq;
    setPrepFailure(undefined);
    void (
      props.initialWorkspaceID
        ? rpc.ensureWorkspaceSource(props.initialWorkspaceID)
        : rpc.ensurePersonalSource(props.projectID)
    )
      .then((res) => {
        if (shellDisposed || seq !== ensureSeq) return;
        setWorkspaceID(res.workspaceID);
        setWorkspaceTicketID(res.ticketID);
        if (res.ticketID) setTarget({ kind: "ticket", ticketID: res.ticketID });
      })
      .catch((c: unknown) => {
        if (shellDisposed || seq !== ensureSeq) return;
        setPrepFailure(
          c instanceof Error ? plainErrorMessage(c.message) : "Could not open workspace.",
        );
      });
  };

  const coding = createPersonalCodingController(
    {
      projectID: () => props.projectID,
      workspaceID,
      enabled: () => props.allowed && !workspaceTicketID(),
      onWakeWorkspace: ensureWorkspace,
    },
    () => props.allowed && !workspaceTicketID(),
  );

  createChangeEffect(
    () => ({ working: coding.isWorking(), key: coding.sessionKey() }),
    (cur, prev) =>
      prev?.working && !cur.working && prev.key === cur.key && bridge()?.onAgentTurnComplete(),
    { defer: true },
  );
  useShortcut("mod+j", () => setCompanionOpen((v) => !v), {
    allowInInput: true,
    when: () =>
      !localIDEOpen() &&
      !hasOpenDialog() &&
      !(document.activeElement instanceof HTMLElement && document.activeElement.closest(".xterm")),
  });
  createChangeEffect(
    () => `${props.projectID}:${props.initialWorkspaceID ?? ""}:${props.allowed ? "1" : "0"}`,
    () => {
      setWorkspaceID(props.initialWorkspaceID);
      setPreviewTarget(undefined);
      setPreviewDraftRequest(undefined);
      setFocusLogs(undefined);
      if (props.allowed) ensureWorkspace();
    },
  );
  createChangeEffect(workspaceID, (wsID) => {
    const k = `${props.projectID}:${props.initialFile ?? ""}`;
    if (!wsID || appliedInitialKey === k || !props.initialFile) return;
    appliedInitialKey = k;
    setNav({ id: crypto.randomUUID(), workspaceID: wsID, path: props.initialFile, kind: "file" });
  });
  createChangeEffect(
    () => chrome()?.activeFile,
    (file) => {
      const proj = props.project?.name;
      document.title = file
        ? `${file.split("/").pop()} · ${proj ?? "ADE"} · Kabiro`
        : `${proj ? `${proj} · ` : ""}ADE · Kabiro`;
    },
  );

  const newOrch = () =>
    setTarget({ kind: "orchestrator", sessionID: crypto.randomUUID(), createNew: true });
  const headerTitle = createMemo(() => {
    const tgt = target();
    if (tgt.kind === "coding")
      return (
        coding
          .sessions()
          .find((s) => s.id === coding.view()?.sessionId)
          ?.title?.trim() || t("desktop.adeCodingThread")
      );
    return tgt.kind === "orchestrator" && tgt.createNew
      ? t("desktop.islandNewSession")
      : convTitle() || t("desktop.kabiroAssistant");
  });

  return (
    <main class="flex h-dvh w-screen flex-row gap-[var(--desktop-gutter)] overflow-hidden bg-paper-cool p-[var(--desktop-gutter)] text-ink">
      <Show when={props.allowed && companionOpen()}>
        <aside
          ref={companionEl}
          data-companion-mode={
            target().kind === "coding" ? "coding" : workspaceTicketID() ? "build" : "plan"
          }
          class="stage-pane-chat glass-window flex h-full min-w-[320px] flex-none flex-col overflow-hidden bg-panel"
          style={{ width: `min(${companionWidth()}px, 48vw)` }}
        >
          <WindowChromeBar
            start={
              <div class="chat-header-start flex min-w-0 items-center gap-1">
                <Show
                  when={
                    workspaceTicketID()
                      ? target().kind !== "ticket" ||
                        (target() as { ticketID: string }).ticketID !== workspaceTicketID()
                      : target().kind !== "coding"
                  }
                >
                  <IDEIconBtn
                    size="sm"
                    icon="arrow-left"
                    label={t("desktop.backToCoding")}
                    class="rounded-pill text-ink-muted hover:text-ink"
                    onClick={() => {
                      const tid = workspaceTicketID();
                      setTarget(tid ? { kind: "ticket", ticketID: tid } : { kind: "coding" });
                    }}
                  />
                </Show>
                <ThreadSwitcher
                  open={switcherOpen()}
                  onOpenChange={setSwitcherOpen}
                  projectID={props.projectID}
                  projectName={props.project?.name}
                  activeKind={target().kind}
                  activeTicketID={
                    target().kind === "ticket"
                      ? (target() as { ticketID: string }).ticketID
                      : undefined
                  }
                  activeOrchestratorSessionID={
                    target().kind === "orchestrator"
                      ? (target() as { sessionID?: string }).sessionID
                      : undefined
                  }
                  activeCodingSessionID={coding.view()?.sessionId}
                  needsYou={needsYou()}
                  orchestratorSessions={sessionsQuery.data()?.sessions ?? []}
                  hasMoreOrchestratorSessions={sessionsQuery.data()?.hasMore}
                  onLoadOlderOrchestrator={sessionsQuery.loadOlder}
                  codingSessions={coding.sessions()}
                  hasMoreCodingSessions={coding.view()?.hasMoreSessions}
                  onLoadOlderCoding={coding.loadOlderSessions}
                  codingAvailable={coding.isAvailable()}
                  onSelectOrchestrator={(sessionID) =>
                    setTarget({ kind: "orchestrator", sessionID })
                  }
                  onNewOrchestrator={newOrch}
                  onSelectTicket={(ticketID) => setTarget({ kind: "ticket", ticketID })}
                  onSelectInboxItem={(item, cross) => {
                    if (cross)
                      item.ticketId
                        ? openTicketUrl(item.projectId, item.ticketId)
                        : openExternal(`/projects/${encodeURIComponent(item.projectId)}`);
                    else if (item.ticketId && item.target === "conversation")
                      setTarget({ kind: "ticket", ticketID: item.ticketId });
                    else if (item.ticketId) openTicketUrl(item.projectId, item.ticketId);
                    else setTarget({ kind: "orchestrator", sessionID: item.targetId ?? undefined });
                  }}
                  onSelectCoding={(id) => {
                    if (id) coding.selectSession(id);
                    setTarget({ kind: "coding" });
                  }}
                  onNewCoding={() => {
                    setTarget({ kind: "coding" });
                    void coding.newSession();
                  }}
                  onRenameCoding={(id, title) => void coding.renameSession(id, title)}
                  onDeleteCoding={(id) => void coding.deleteSession(id)}
                  trigger={
                    <CompanionSwitcherTrigger
                      title={headerTitle()}
                      subtitle={
                        target().kind === "coding"
                          ? (coding.view()?.branch ?? undefined)
                          : undefined
                      }
                      subtitleClass="font-mono"
                      badgeCount={needsYou().length}
                    />
                  }
                />
              </div>
            }
            actions={
              <div class="flex flex-none items-center gap-1">
                <ThreadVisibilityBadge
                  shared={target().kind === "ticket"}
                  currentUser={
                    props.userID ? { id: props.userID, name: props.userName ?? "You" } : undefined
                  }
                />
                <IDEIconBtn
                  size="sm"
                  icon="plus"
                  label={t(
                    target().kind === "coding"
                      ? "desktop.workspaceNewSession"
                      : "desktop.islandNewSession",
                  )}
                  class="rounded-pill text-ink-muted hover:text-ink"
                  onClick={() =>
                    target().kind === "coding" ? void coding.newSession() : newOrch()
                  }
                />
              </div>
            }
            windowControls={
              <WindowControlCluster
                hasActions
                onClose={() => setCompanionOpen(false)}
                closeLabel={`${t("common.close")} (${formatShortcut("mod+j")})`}
              />
            }
          />

          <Show
            when={target().kind === "coding"}
            fallback={
              <StandaloneConversationPane
                projectID={props.projectID}
                currentUserID={props.userID}
                target={target() as StandaloneConversationTarget}
                draftRequest={bridge()?.draftRequest()}
                onConsumeDraftRequest={(seq) => bridge()?.consumeDraftRequest(seq)}
                onBeforeSendPrompt={() => bridge()?.flushDirtyFiles()}
                onSessionCreated={(sessionID) => setTarget({ kind: "orchestrator", sessionID })}
                onSessionsChanged={() => void sessionsQuery.reload()}
                onTitleChange={setConvTitle}
                onOpenTicket={(tid) => openTicketUrl(props.projectID, tid)}
                onOpenProject={() =>
                  openExternal(`/projects/${encodeURIComponent(props.projectID)}`)
                }
                onOpenFile={
                  bridge() ? (path, line, opts) => bridge()?.openFile(path, line, opts) : undefined
                }
                onAgentTurnComplete={() => bridge()?.onAgentTurnComplete()}
              />
            }
          >
            <CodingThreadView
              coding={coding}
              projectID={props.projectID}
              activeFile={bridge()?.activeFile()}
              workspaceFiles={bridge()?.workspaceFiles()}
              autoFocus={!props.initialFile}
              draftRequest={previewDraftRequest() ?? bridge()?.draftRequest()}
              onConsumeDraftRequest={(seq) => {
                if (previewDraftRequest()?.seq === seq) setPreviewDraftRequest(undefined);
                else bridge()?.consumeDraftRequest(seq);
              }}
              onBeforeSendPrompt={() => bridge()?.flushDirtyFiles()}
              onOpenFile={
                bridge() ? (path, line, opts) => bridge()?.openFile(path, line, opts) : undefined
              }
              onOpenTicket={(tid) => openTicketUrl(props.projectID, tid)}
              onAgentTurnComplete={() => bridge()?.onAgentTurnComplete()}
            />
          </Show>
        </aside>
        <div class="-mx-[var(--desktop-gutter)] flex w-[var(--desktop-gutter)] flex-none items-stretch justify-center">
          <ResizeHandle
            orientation="vertical"
            label={t("workspace.ideResizeChat")}
            class="w-full after:bg-line-strong/35"
            onPointerDown={beginCompanionResize}
            onDblClick={() => updateCompanionWidth(DEFAULT_COMPANION_WIDTH)}
            onStep={(d) => updateCompanionWidth(companionWidth() + d * 24)}
          />
        </div>
      </Show>

      <section class="workspace-window flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <WindowChromeBar
          start={
            <>
              <IconBox name="ide" class="size-4 text-ink-muted [&_svg]:size-[15px]" />
              <strong class="truncate text-sm font-semibold text-ink">{t("desktop.ide")}</strong>
              <Show when={props.project?.name}>
                {(name) => (
                  <>
                    <span
                      class="flex-none select-none text-xs text-ink-faint/60"
                      aria-hidden="true"
                    >
                      /
                    </span>
                    <span class="truncate text-sm text-ink-muted">{name()}</span>
                  </>
                )}
              </Show>
            </>
          }
          center={<IDEChromeCenterPill chrome={chrome()} maxWidthClass="max-w-[min(420px,42vw)]" />}
          actions={
            <div class="flex items-center gap-1">
              <Show when={props.allowed && !companionOpen()}>
                <CompanionCollapsedPill
                  working={coding.isWorking()}
                  dirtyCount={coding.view()?.dirtyFiles.length ?? 0}
                  needsYouCount={needsYou().length}
                  onOpen={() => setCompanionOpen(true)}
                />
              </Show>
              <IDEChromeLayoutToggles chrome={chrome()} />
              <IDEIconBtn
                size="sm"
                icon={resolvedTheme() === "dark" ? "sun" : "moon"}
                label="Toggle theme"
                tip={t(resolvedTheme() === "dark" ? "common.light" : "common.dark")}
                onClick={() => setThemePreference(resolvedTheme() === "dark" ? "light" : "dark")}
              />
              <span class="mx-0.5 h-3.5 w-px flex-none bg-line-subtle" aria-hidden="true" />
              <a
                href={`/projects/${encodeURIComponent(props.projectID)}`}
                class="inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-pill border border-line-subtle bg-glass-subtle px-2.5 text-xs font-medium text-ink no-underline transition-colors hover:border-line-accent hover:text-river-deep [&_svg]:size-3.5"
              >
                <Icon name="arrow-left" />
                <span>{t("workspace.ideBackToKabiro")}</span>
              </a>
            </div>
          }
        />
        <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <DeveloperIDEWorkspace
            projectID={props.projectID}
            allowed={props.allowed}
            workspaceID={workspaceID()}
            preparationFailure={prepFailure()}
            onRetrySelection={ensureWorkspace}
            active={true}
            collapseSidebarOnPreview={true}
            navigation={nav()}
            onNavigationOutcome={(id) => nav()?.id === id && setNav(undefined)}
            focusServiceLogs={focusLogs()}
            onFocusServiceLogsHandled={(id) =>
              setFocusLogs((cur) => (cur?.id === id ? undefined : cur))
            }
            onChromeState={setChrome}
            onOpenLocalIDE={() => setLocalIDEOpen(true)}
            onDevelopmentPreview={(m) => {
              const appChannel = m.process || "app";
              setPreviewTarget({
                id: `${m.attemptID}:${appChannel}`,
                label: m.label || t("workspace.ideLivePreview"),
                attemptID: m.attemptID,
                appChannel,
              });
            }}
            onRegisterBridge={(next, expected) =>
              setBridge((cur) => (next === undefined && expected && cur !== expected ? cur : next))
            }
            onFocusCompanion={() => {
              setPreviewDraftRequest(undefined);
              const tid = workspaceTicketID();
              setTarget(tid ? { kind: "ticket", ticketID: tid } : { kind: "coding" });
              setCompanionOpen(true);
            }}
          />
        </div>
      </section>

      <Show when={previewTarget()}>
        {(pv) => (
          <section
            aria-label={t("common.preview")}
            class="workspace-window workspace-window-preview flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden lg:min-w-[340px]"
          >
            <WindowChromeBar
              start={
                <>
                  <IconBox name="preview" class="size-4 text-ink-muted [&_svg]:size-[15px]" />
                  <strong class="truncate text-sm font-semibold text-ink">
                    {t("common.preview")}
                  </strong>
                  <Show when={pv().label}>
                    {(label) => (
                      <>
                        <span
                          class="flex-none select-none text-xs text-ink-faint/60"
                          aria-hidden="true"
                        >
                          /
                        </span>
                        <span class="truncate text-sm text-ink-muted">{label()}</span>
                      </>
                    )}
                  </Show>
                </>
              }
              actions={
                <Show when={previewExternalURL()}>
                  {(url) => (
                    <a
                      class="workspace-action"
                      data-icon-only="true"
                      aria-label={t("desktop.openPreviewNewTab")}
                      data-tip={t("desktop.openPreviewNewTab")}
                      data-tip-speed="quick"
                      href={url()}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => setPreviewTarget(undefined)}
                    >
                      <Icon name="external" />
                    </a>
                  )}
                </Show>
              }
              windowControls={
                <WindowControlCluster
                  hasActions={Boolean(previewExternalURL())}
                  onClose={() => setPreviewTarget(undefined)}
                  closeLabel={t("common.close")}
                />
              }
            />
            <div class="workspace-view-body runtime-pane-body flex min-h-0 min-w-0 flex-1 flex-col [&>.runtime-workspace-tab]:flex [&>.runtime-workspace-tab]:min-h-0 [&>.runtime-workspace-tab]:min-w-0 [&>.runtime-workspace-tab]:flex-1 [&>.runtime-workspace-tab[hidden]]:hidden">
              <Loading fallback={null}>
                <RuntimePreviewPane
                  projectID={props.projectID}
                  preview={pv()}
                  active={true}
                  prewarm={false}
                  attempts={lifecycleQuery.data()?.attempts ?? []}
                  previews={lifecycleQuery.data()?.previews ?? []}
                  previewsLoaded={Boolean(lifecycleQuery.data())}
                  pending={lifecycleQuery.loading() && !lifecycleQuery.data()}
                  userID={props.userID ?? ""}
                  canDevelop={props.allowed}
                  onViewLogsInIDE={(process) => setFocusLogs({ id: crypto.randomUUID(), process })}
                  onPickElementForAgent={
                    props.allowed && !workspaceTicketID()
                      ? (picked) => {
                          const stale = bridge()?.draftRequest();
                          if (stale) bridge()?.consumeDraftRequest(stale.seq);
                          setTarget({ kind: "coding" });
                          setCompanionOpen(true);
                          setPreviewDraftRequest({
                            seq: ++nextPreviewDraftSeq,
                            text: formatPreviewElementPrompt(picked),
                          });
                        }
                      : undefined
                  }
                  onOpenTicket={(tid) => openTicketUrl(props.projectID, tid)}
                />
              </Loading>
            </div>
          </section>
        )}
      </Show>

      <Show when={localIDEOpen()}>
        <Loading fallback={null}>
          <LocalIDEDialog
            open={localIDEOpen()}
            target={{
              projectID: props.projectID,
              workspaceID: workspaceID(),
              ticketID: workspaceTicketID(),
              label: props.project?.name,
            }}
            onClose={() => setLocalIDEOpen(false)}
          />
        </Loading>
      </Show>
      <SmartTooltipHost />
      <KabiroToastHost />
    </main>
  );
}
