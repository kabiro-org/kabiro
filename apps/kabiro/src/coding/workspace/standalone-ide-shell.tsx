import { formatShortcut, useShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, For, Loading, Show } from "solid-js";
import { type InterviewQuestion, unansweredClarification } from "#domain/conversation";
import { streamConversation } from "../../agents/conversations/client";
import { ConversationEntryCard } from "../../agents/conversations/conversation-components";
import { ChatMessageBubble } from "../../agents/conversations/conversation-message-parts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import {
  ChatScrollViewport,
  ChatWorkingBubble,
  useDraftText,
} from "../../app/desktop/chat-primitives";
import { conversationScopePayload } from "../../app/desktop/conversation-commands";
import {
  conversationScopeKey,
  createConversationState,
} from "../../app/desktop/conversation-state";
import { KabiroComposer } from "../../app/desktop/kabiro-composer";
import { CompanionCollapsedPill, ThreadSwitcher } from "../../app/desktop/thread-switcher";
import { resolvedLocale, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { definePanel, NotificationBadge } from "../../app/ui/feedback";
import { Icon, IconBox } from "../../app/ui/icon";
import { HEADER_TRIGGER_CHEVRON_CLASS } from "../../app/ui/menu";
import { resolvedTheme, setThemePreference } from "../../app/ui/theme";
import { KabiroToastHost } from "../../app/ui/toast";
import { SmartTooltipHost } from "../../app/ui/tooltip";
import { WindowChromeBar, WindowControlCluster } from "../../app/ui/workspace-chrome";
import { createInboxClient } from "../../planning/inbox/client";
import type { ProjectSummary } from "../../planning/projects/contracts";
import { isActiveTurnState } from "../../planning/tickets/client";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import {
  IDEChromeCenterPill,
  IDEChromeLayoutToggles,
  type IDEChromeState,
  IDEIconBtn,
} from "../ide/ide-chrome";
import { previewRuntimeURL } from "../runtime/runtime-workspace-state";
import { CodingThreadView } from "./coding-thread-view";
import { DeveloperIDEWorkspace, type IDECompanionBridge } from "./developer-ide-workspace";
import type { ActivityNavigationRequest } from "./ide-messages";
import { createPersonalCodingController } from "./personal-coding-state";

const LocalIDEDialog = definePanel(async () => (await import("./local-ide-dialog")).LocalIDEDialog);

type ThreadTarget =
  | { readonly kind: "coding" }
  | {
      readonly kind: "orchestrator";
      readonly sessionID?: string | undefined;
      readonly createNew?: boolean | undefined;
    }
  | { readonly kind: "ticket"; readonly ticketID: string };

const openExternal = (url: string) => window.open(url, "_blank", "noopener,noreferrer");
const openTicketUrl = (pid: string, tid: string) =>
  openExternal(`/projects/${encodeURIComponent(pid)}/tickets/${encodeURIComponent(tid)}`);

export function StandaloneIDEShell(props: {
  projectID: string;
  project?: ProjectSummary | undefined;
  initialWorkspaceID?: string | undefined;
  initialFile?: string | undefined;
  allowed: boolean;
}) {
  const [workspaceID, setWorkspaceID] = createSignal(props.initialWorkspaceID);
  const [prepFailure, setPrepFailure] = createSignal<string | undefined>();
  const [chrome, setChrome] = createSignal<IDEChromeState | undefined>();
  const [nav, setNav] = createSignal<ActivityNavigationRequest | undefined>();
  const [localIDEOpen, setLocalIDEOpen] = createSignal(false);
  const [companionOpen, setCompanionOpen] = createSignal(true);
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [bridge, setBridge] = createSignal<IDECompanionBridge | undefined>();
  const [target, setTarget] = createSignal<ThreadTarget>({ kind: "coding" });
  const [orchError, setOrchError] = createSignal("");
  let appliedInitialKey: string | undefined;

  const inbox = createInboxClient();
  const needsYou = () => (inbox.view()?.items ?? []).filter((i) => i.needsAction);
  const sessionsQuery = createAsyncRead({
    scope: () => props.projectID || undefined,
    readSource: (projectId) => ({
      projectId,
      scope: "conversation" as const,
      resourceId: projectId,
    }),
    fetch: (projectId, signal) => rpc.listConversations(projectId, signal),
    fallbackError: "",
  });

  const convScope = createMemo(() => {
    const tgt = target();
    if (tgt.kind === "coding" || (tgt.kind === "orchestrator" && tgt.createNew)) return undefined;
    return {
      projectId: props.projectID,
      ticketId: tgt.kind === "ticket" ? tgt.ticketID : undefined,
      conversationId: tgt.kind === "orchestrator" ? tgt.sessionID : undefined,
    };
  });
  const convQuery = createAsyncRead<
    ConversationView | null,
    NonNullable<ReturnType<typeof convScope>>
  >({
    scope: convScope,
    readSource: (sc) => ({
      projectId: sc.projectId,
      scope: "conversation" as const,
      resourceId: sc.ticketId ?? sc.conversationId ?? sc.projectId,
    }),
    fetch: (sc, signal) =>
      rpc.getConversation(
        {
          projectId: sc.projectId,
          input: conversationScopePayload(sc.ticketId, sc.conversationId),
        },
        signal,
      ),
    fallbackError: "",
  });

  const scopeKey = createMemo(() => {
    const tgt = target();
    return tgt.kind === "coding"
      ? "coding"
      : conversationScopeKey(
          props.projectID,
          tgt.kind === "ticket" ? tgt.ticketID : undefined,
          tgt.kind === "orchestrator" ? tgt.sessionID : undefined,
        );
  });
  const convState = createConversationState({
    scopeKey,
    current: () => convQuery.data() ?? undefined,
    setCurrent: (v) => convQuery.mutate(v ?? null),
    onEntry: () => {},
  });
  const [orchDraft, setOrchDraft] = useDraftText(scopeKey);
  const orchBusy = () =>
    Boolean(convState.activeStreamTurnId()) || isActiveTurnState(convQuery.data()?.turn?.state);

  const ensureWorkspace = () => {
    if (!props.allowed || !props.projectID) return;
    setPrepFailure(undefined);
    void (
      props.initialWorkspaceID
        ? rpc.ensureWorkspaceSource(props.initialWorkspaceID)
        : rpc.ensurePersonalSource(props.projectID)
    )
      .then((res) => setWorkspaceID(res.workspaceID))
      .catch((c: unknown) =>
        setPrepFailure(
          c instanceof Error ? plainErrorMessage(c.message) : "Could not open workspace.",
        ),
      );
  };

  const coding = createPersonalCodingController(
    {
      projectID: () => props.projectID,
      workspaceID,
      enabled: () => props.allowed,
      onWakeWorkspace: ensureWorkspace,
    },
    () => props.allowed,
  );

  createChangeEffect(
    () => coding.isWorking(),
    (w, prev) => prev && !w && bridge()?.onAgentTurnComplete(),
    { defer: true },
  );
  useShortcut("mod+j", () => setCompanionOpen((v) => !v), {
    allowInInput: true,
    when: () =>
      !localIDEOpen() &&
      !(document.activeElement instanceof HTMLElement && document.activeElement.closest(".xterm")),
  });
  createChangeEffect(
    () => `${props.projectID}:${props.initialWorkspaceID ?? ""}:${props.allowed ? "1" : "0"}`,
    () => {
      setWorkspaceID(props.initialWorkspaceID);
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

  const rpcScope = (tgt: Exclude<ThreadTarget, { kind: "coding" }>) =>
    conversationScopePayload(
      tgt.kind === "ticket" ? tgt.ticketID : undefined,
      tgt.kind === "orchestrator" ? tgt.sessionID : undefined,
    );

  async function streamTurn(
    startKey: string,
    invoke: (signal: AbortSignal) => ReturnType<typeof rpc.sendConversationMessage>,
    opts?: {
      userText?: string;
      commandId?: string;
      onAdmitted?: () => void;
      onResult?: (r: ConversationView) => void;
    },
  ) {
    setOrchError("");
    let turnId: string | undefined;
    const ac = new AbortController();
    const detach = convState.trackStream(ac, () => turnId);
    if (opts?.userText && opts.commandId)
      convState.publishProvisionalUserMessage(startKey, {
        commandId: opts.commandId,
        text: opts.userText,
        createdAt: new Date().toISOString(),
        state: "sending",
      });
    try {
      const result = await streamConversation(invoke, { signal: ac.signal }, (ev) => {
        if (ev.type === "admitted") {
          turnId = ev.turnId;
          opts?.onAdmitted?.();
        } else if (ev.type === "answer" && turnId)
          convState.publishProvisional(startKey, turnId, ev.text);
        else if (ev.type === "complete") convState.clearProvisional(startKey, turnId);
      });
      if (opts?.commandId) convState.clearProvisionalUserMessage(startKey, opts.commandId);
      if (scopeKey() === startKey) {
        opts?.onResult?.(result);
        convState.publish(result);
      }
      void sessionsQuery.reload();
    } catch (c) {
      if (opts?.commandId) convState.clearProvisionalUserMessage(startKey, opts.commandId);
      if (!ac.signal.aborted)
        setOrchError(
          c instanceof Error ? plainErrorMessage(c.message) : t("desktop.errSavedAgentFailed"),
        );
    } finally {
      convState.clearProvisional(startKey, turnId);
      detach();
    }
  }

  async function sendOrch(text: string) {
    const tgt = target();
    if (tgt.kind === "coding" || !text || orchBusy()) return;
    const creatingNew = tgt.kind === "orchestrator" && Boolean(tgt.createNew);
    const commandId = crypto.randomUUID();
    const scope = creatingNew
      ? { createNew: true, conversationId: tgt.sessionID ?? crypto.randomUUID() }
      : rpcScope(tgt);
    await streamTurn(
      scopeKey(),
      (signal) =>
        rpc.sendConversationMessage(
          { id: props.projectID, input: { commandId, text, locale: resolvedLocale(), ...scope } },
          signal,
        ),
      {
        userText: text,
        commandId,
        onAdmitted: () => setOrchDraft(""),
        onResult: (r) =>
          creatingNew && r.id && setTarget({ kind: "orchestrator", sessionID: r.id }),
      },
    );
  }

  async function answerQ(
    questionEntryId: string,
    answer: { selectedOptionIds: string[]; customText: string },
  ) {
    const tgt = target();
    if (tgt.kind === "coding" || orchBusy()) return;
    await streamTurn(scopeKey(), (signal) =>
      rpc.answerConversationQuestion(
        {
          id: props.projectID,
          input: {
            commandId: crypto.randomUUID(),
            questionEntryId,
            answer,
            locale: resolvedLocale(),
            ...rpcScope(tgt),
          },
        },
        signal,
      ),
    );
  }

  async function stopTurn() {
    const [tgt, turnId] = [target(), convQuery.data()?.turn?.id ?? convState.activeStreamTurnId()];
    if (!turnId || tgt.kind === "coding") return;
    try {
      const res = await rpc.stopConversationTurn({
        id: props.projectID,
        input: { turnId, ...rpcScope(tgt) },
      });
      convState.clearProvisional(scopeKey(), turnId);
      convState.publish(res);
    } catch (c) {
      setOrchError(
        c instanceof Error ? plainErrorMessage(c.message) : t("desktop.errSavedAgentStopped"),
      );
    }
  }

  const answersMap = createMemo(() => {
    const map = new Map<string, { summary: string; selectedOptionIds: string[] }>();
    for (const e of convQuery.data()?.entries ?? []) {
      if (e.kind !== "answer" || !e.inReplyToEntryId || map.has(e.inReplyToEntryId)) continue;
      const raw = e.payload["selectedOptionIds"];
      map.set(e.inReplyToEntryId, {
        summary: e.body,
        selectedOptionIds: Array.isArray(raw)
          ? raw.filter((v): v is string => typeof v === "string")
          : [],
      });
    }
    return map;
  });
  const activeQuestion = createMemo(() => unansweredClarification(convQuery.data()?.entries ?? []));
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
      : convQuery.data()?.title?.trim() || t("desktop.kabiroAssistant");
  });

  return (
    <main class="flex h-dvh w-screen flex-row gap-[var(--desktop-gutter)] overflow-hidden bg-[var(--color-paper-cool)] p-[var(--desktop-gutter)] text-ink">
      <Show when={props.allowed && companionOpen()}>
        <aside
          data-companion-mode={target().kind === "coding" ? "coding" : "plan"}
          class="stage-pane-chat flex h-full w-[min(380px,36vw)] min-w-[320px] flex-none flex-col overflow-hidden rounded-window border border-glass-border bg-chrome [background-image:var(--glass-sheen)] shadow-float [backdrop-filter:var(--backdrop-popover)]"
        >
          <WindowChromeBar
            start={
              <div class="chat-header-start flex min-w-0 items-center gap-1">
                <Show when={target().kind !== "coding"}>
                  <IDEIconBtn
                    size="sm"
                    icon="arrow-left"
                    label={t("desktop.backToCoding")}
                    class="rounded-pill text-ink-muted hover:text-ink"
                    onClick={() => setTarget({ kind: "coding" })}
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
                  orchestratorSessions={sessionsQuery.data() ?? []}
                  codingSessions={coding.sessions()}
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
                    <>
                      <span class="flex min-w-0 flex-1 flex-col">
                        <strong class="min-w-0 truncate text-sm font-semibold leading-tight text-ink">
                          {headerTitle()}
                        </strong>
                        <Show when={target().kind === "coding" && coding.view()?.branch}>
                          {(br) => (
                            <span class="truncate font-mono text-xs leading-tight text-ink-muted">
                              {br()}
                            </span>
                          )}
                        </Show>
                      </span>
                      <NotificationBadge count={needsYou().length} />
                      <span class={HEADER_TRIGGER_CHEVRON_CLASS} aria-hidden="true">
                        <Icon name="chevron" />
                      </span>
                    </>
                  }
                />
              </div>
            }
            actions={
              <IDEIconBtn
                size="sm"
                icon="plus"
                label={t(
                  target().kind === "coding"
                    ? "desktop.workspaceNewSession"
                    : "desktop.islandNewSession",
                )}
                class="rounded-pill text-ink-muted hover:text-ink"
                onClick={() => (target().kind === "coding" ? void coding.newSession() : newOrch())}
              />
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
              <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
                <ChatScrollViewport resetKey={scopeKey()} ariaLive="polite">
                  <For
                    each={
                      target().kind === "orchestrator" &&
                      (target() as { createNew?: boolean }).createNew
                        ? []
                        : (convQuery.data()?.entries ?? [])
                    }
                    keyed={(e) => e.id}
                  >
                    {(entry) => (
                      <ConversationEntryCard
                        entry={entry()}
                        answered={answersMap().has(entry().id)}
                        answerSummary={answersMap().get(entry().id)?.summary}
                        selectedOptionIds={answersMap().get(entry().id)?.selectedOptionIds}
                        requirementApproved={false}
                        requirementCurrent={true}
                        requirementVisible={false}
                        pending={orchBusy()}
                        answerStorageKey={`standalone-interview:${entry().id}`}
                        canAnswer={activeQuestion()?.id === entry().id}
                        onResume={() => void sendOrch(t("common.continue"))}
                        onAnswer={(ev, q: InterviewQuestion) => {
                          ev.preventDefault();
                          const d = new FormData(ev.currentTarget as HTMLFormElement);
                          void answerQ(entry().id, {
                            selectedOptionIds:
                              q.type === "free-text" ? [] : d.getAll("option").map(String),
                            customText: String(d.get("custom") ?? "").trim(),
                          });
                        }}
                        onQuickAnswer={(_q, a) => void answerQ(entry().id, a)}
                        onReviewRequirements={() => {
                          const tid = entry().payload["ticketId"];
                          if (typeof tid === "string") openTicketUrl(props.projectID, tid);
                          else openExternal(`/projects/${encodeURIComponent(props.projectID)}`);
                        }}
                        onCitation={(c) =>
                          c.source === "ticket" && openTicketUrl(props.projectID, c.id)
                        }
                      />
                    )}
                  </For>
                  <For each={convState.provisionalUserMessages()} keyed={(m) => m.commandId}>
                    {(m) => <ChatMessageBubble sender="user" text={m().text} showCopy={false} />}
                  </For>
                  <Show when={convState.provisional()}>
                    {(p) => (
                      <ChatMessageBubble
                        sender="assistant"
                        text={p().text}
                        streaming
                        showCopy={false}
                      />
                    )}
                  </Show>
                  <Show when={orchBusy() && !convState.provisional()}>
                    <ChatWorkingBubble label={t("desktop.progressPreparing")} />
                  </Show>
                </ChatScrollViewport>
                <KabiroComposer
                  surface="sidebar"
                  ariaLabel={t("desktop.askOrchestratorAria")}
                  placeholder={t("desktop.askOrchestratorPlaceholder")}
                  draft={orchDraft()}
                  onDraftChange={setOrchDraft}
                  busy={orchBusy()}
                  error={orchError() || undefined}
                  onStop={() => void stopTurn()}
                  onSubmit={(text) => void sendOrch(text)}
                />
              </div>
            }
          >
            <CodingThreadView
              coding={coding}
              projectID={props.projectID}
              activeFile={bridge()?.activeFile()}
              workspaceFiles={bridge()?.workspaceFiles()}
              draftRequest={bridge()?.draftRequest()}
              onConsumeDraftRequest={(seq) => bridge()?.consumeDraftRequest(seq)}
              onOpenFile={
                bridge() ? (path, line, opts) => bridge()?.openFile(path, line, opts) : undefined
              }
              onOpenTicket={(tid) => openTicketUrl(props.projectID, tid)}
              onAgentTurnComplete={() => bridge()?.onAgentTurnComplete()}
            />
          </Show>
        </aside>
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
            navigation={nav()}
            onNavigationOutcome={(id) => nav()?.id === id && setNav(undefined)}
            onChromeState={setChrome}
            onOpenLocalIDE={() => setLocalIDEOpen(true)}
            onDevelopmentPreview={(m) => {
              const u = previewRuntimeURL({ attemptID: m.attemptID, appChannel: m.process });
              if (u) openExternal(u);
            }}
            onOpenTicket={(tid) => openTicketUrl(props.projectID, tid)}
            onRegisterBridge={(next, expected) =>
              setBridge((cur) => (next === undefined && expected && cur !== expected ? cur : next))
            }
            onFocusCompanion={() => {
              setTarget({ kind: "coding" });
              setCompanionOpen(true);
            }}
          />
        </div>
      </section>

      <Show when={localIDEOpen()}>
        <Loading fallback={null}>
          <LocalIDEDialog
            open={localIDEOpen()}
            target={{
              projectID: props.projectID,
              workspaceID: workspaceID(),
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
