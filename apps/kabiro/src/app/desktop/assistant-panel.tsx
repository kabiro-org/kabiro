import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import { conversationQuestion } from "../../agents/conversations/conversation-components";
import { CodingThreadView } from "../../coding/workspace/coding-thread-view";
import { createPersonalCodingController } from "../../coding/workspace/personal-coding-state";
import { ticketReference } from "../../planning/projects/contracts";
import { createChangeEffect } from "../../shared/change-effect";
import { type TranslationKey, t } from "../i18n/client";
import { Button } from "../ui/button";
import { NotificationBadge } from "../ui/feedback";
import { Icon, type IconName } from "../ui/icon";
import { HEADER_TRIGGER_CHEVRON_CLASS, Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import { WindowChromeBar, WindowControlCluster } from "../ui/workspace-chrome";
import { interviewReplyLabel, resolveChatHeaderIdentity } from "./assistant-presentation";
import { AssistantThread } from "./assistant-thread";
import { changeStatusLabel } from "./chat-primitives";
import {
  buildComposerContextEntries,
  buildContextualStarters,
  buildOrchestratorSlashActions,
  companionDraftScope,
  resolvePassiveContextItem,
} from "./companion-context";
import {
  CompanionActivityBanner,
  CompanionComposer,
  CompanionThreadSwitcher,
  enqueueOrchestratorMessage,
  interviewQuestionPlaceholder,
  notificationToBanner,
  useCompanionSurface,
} from "./companion-shared";
import {
  activeOrchestratorConversationId,
  type InterviewReplyTarget,
  isRunningProjectChange,
  resolveSmartFollowTarget,
  useDesktopShell,
} from "./desktop-space-state";
import { buildAgentHint, latestAgentToolActivity } from "./kabiro-agent-state";
import { TopDock } from "./top-dock";

const CHANGE_STATE_KEYS: Readonly<Record<string, TranslationKey>> = {
  starting: "common.stateStarting",
  active: "common.stateActive",
  cancelled: "common.stateCancelled",
  failed: "common.stateFailed",
  stopped: "common.stateStopped",
  delivering: "desktop.changeStateDelivering",
  delivered: "desktop.changeStateDelivered",
};
const formatTokenCount = (n: number) =>
  n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);

function CompanionSidebarHeader(p: {
  switcherOpen: boolean;
  onSwitcherOpenChange: (open: boolean) => void;
  ticketImplementationSelected: boolean;
  coding: ReturnType<typeof createPersonalCodingController>;
  runningBuilds: ReturnType<typeof useCompanionSurface>["runningBuilds"];
  split?: boolean | undefined;
  onExpand?: (() => void) | undefined;
  onReturnToStage?: (() => void) | undefined;
  onClose: () => void;
}) {
  const s = useDesktopShell();
  const target = () => s.store.chatTarget;
  const isCoding = () => target().kind === "coding";
  const companionVisible = () => {
    const tgt = target();
    return Boolean(
      p.split &&
        tgt.kind === "ticket" &&
        s.windowState.desktopSpace() === "ticket" &&
        s.selectedTicketID() === tgt.ticketID,
    );
  };
  const headerIdentity = createMemo(() => {
    const tgt = target();
    if (tgt.kind === "coding") {
      const curId = p.coding.view()?.sessionId;
      const title =
        p.coding
          .sessions()
          .find((x) => x.id === curId)
          ?.title?.trim() || t("desktop.adeCodingThread");
      const branch = p.coding.view()?.branch ?? undefined;
      return {
        icon: "ide" as const,
        ref: undefined,
        title,
        subtitle: branch,
        subtitleMono: Boolean(branch),
      };
    }
    const tid = s.assistantTicketID();
    const ticketTitle = tid
      ? s.detail()?.ticket.id === tid
        ? s.detail()?.ticket.title
        : s.board.ticketIndex().byID.get(tid)?.title
      : undefined;
    return resolveChatHeaderIdentity({
      target: tgt,
      companionVisible: companionVisible(),
      ticketRef: tgt.kind === "ticket" ? ticketReference(tgt.ticketID) : undefined,
      ticketTitle,
      ticketImplementationSelected: p.ticketImplementationSelected,
    });
  });

  const reviewInbox = createMemo(() => {
    const [tid, pid] = [s.assistantTicketID(), s.selectedProjectID()];
    return tid
      ? s.inbox
          .allNeedsYou()
          .find((i) => i.target === "review" && i.ticketId === tid && (!pid || i.projectId === pid))
      : undefined;
  });
  const runningTicketStatus = createMemo(() => {
    const tid = s.assistantTicketID();
    const change = tid ? s.changes().find((c) => c.id === tid) : undefined;
    return change && isRunningProjectChange(change, s.selectedProjectID())
      ? (latestAgentToolActivity(s.agentState.agent().messages) ?? changeStatusLabel(change))
      : undefined;
  });
  const crossReturn = () => {
    const ret = s.store.crossProjectReturn;
    return ret && ret.projectID !== s.selectedProjectID() ? ret : undefined;
  };
  const menuItems = createMemo(() => {
    const items: Array<{
      value: string;
      icon: IconName;
      label: string;
      onSelect: () => void;
      disabled?: boolean;
    }> = [];
    const tid = s.assistantTicketID();
    if (target().kind === "ticket" && !companionVisible() && !reviewInbox() && tid)
      items.push({
        value: "open-ticket",
        icon: "external",
        label: t("desktop.openTicket"),
        onSelect: () => s.nav.selectTicket(tid),
      });
    const orchId =
      target().kind === "orchestrator"
        ? activeOrchestratorConversationId(s.store.session, s.conversationState.current())
        : undefined;
    if (orchId)
      items.push({
        value: "settle",
        icon: "check",
        label: t("desktop.islandSettle"),
        onSelect: () => void s.commands.space.settleSession(orchId, true),
      });
    const tokens = isCoding() ? (p.coding.view()?.contextTokens ?? 0) : 0;
    if (tokens > 0)
      items.push({
        value: "compact",
        icon: "collapse-all",
        label: `${t("desktop.slashActionCompactLabel")} (${formatTokenCount(tokens)})`,
        disabled: !p.coding.isAvailable() || p.coding.isWorking(),
        onSelect: () => void p.coding.compactSession(),
      });
    if (p.split && p.onExpand)
      items.push({
        value: "expand",
        icon: "expand-window",
        label: t("desktop.expandToFullWidth"),
        onSelect: () => p.onExpand?.(),
      });
    if (!p.split && p.onReturnToStage)
      items.push({
        value: "stage",
        icon: "agent-panel",
        label: t("desktop.backToStage", { stage: t("desktop.home") }),
        onSelect: () => p.onReturnToStage?.(),
      });
    return items;
  });
  const backTip = () =>
    t(
      s.windowState.desktopSpace() === "ide"
        ? "desktop.backToCoding"
        : "desktop.backToOrchestrator",
    );
  const newLabel = () => t(isCoding() ? "desktop.workspaceNewSession" : "desktop.islandNewSession");

  return (
    <WindowChromeBar
      start={
        <div class="chat-header-start flex min-w-0 items-center gap-1">
          {target().kind !== "orchestrator" &&
            !(isCoding() && s.windowState.desktopSpace() === "ide") && (
              <Button
                variant="icon"
                size="sm"
                class="chat-header-back rounded-pill text-ink-muted hover:text-ink"
                aria-label={backTip()}
                data-tip={backTip()}
                data-tip-speed="quick"
                onClick={() =>
                  void s.commands.space.selectChatTarget(
                    s.windowState.desktopSpace() === "ide"
                      ? { kind: "coding" }
                      : { kind: "orchestrator" },
                    { openDock: true },
                  )
                }
              >
                <Icon name="arrow-left" />
              </Button>
            )}
          <CompanionThreadSwitcher
            surface="sidebar"
            open={p.switcherOpen}
            onOpenChange={p.onSwitcherOpenChange}
            runningBuilds={p.runningBuilds()}
            coding={p.coding}
            trigger={
              <>
                {headerIdentity().ref && (
                  <span class="chat-header-back-ref flex-none font-mono text-xs text-river-deep">
                    {headerIdentity().ref}
                  </span>
                )}
                <span class="chat-header-title-stack flex min-w-0 flex-1 flex-col">
                  <strong class="chat-header-title min-w-0 truncate text-sm font-semibold leading-tight text-ink">
                    {headerIdentity().title}
                  </strong>
                  {(runningTicketStatus() ?? headerIdentity().subtitle) && (
                    <span
                      class={[
                        "chat-header-subtitle truncate text-xs leading-tight text-ink-muted",
                        runningTicketStatus()
                          ? "text-shimmer"
                          : headerIdentity().subtitleMono
                            ? "font-mono"
                            : "",
                      ]}
                    >
                      {runningTicketStatus() ?? headerIdentity().subtitle}
                    </span>
                  )}
                </span>
                <NotificationBadge count={s.inbox.allNeedsYou().length} />
                <span class={HEADER_TRIGGER_CHEVRON_CLASS} aria-hidden="true">
                  <Icon name="chevron" />
                </span>
              </>
            }
          />
          {crossReturn() && (
            <button
              type="button"
              class="chat-cross-return inline-flex h-6 max-w-[120px] flex-none cursor-pointer items-center gap-1 rounded-pill border border-line-subtle bg-subpane px-2 text-xs font-medium text-ink-muted transition-colors hover:border-line-accent hover:bg-accent hover:text-river-deep [&_svg]:size-3"
              data-tip={t("desktop.backToProject", { project: crossReturn()?.projectName ?? "" })}
              onClick={() => {
                const back = crossReturn();
                if (!back) return;
                s.setStore((st) => {
                  st.crossProjectReturn = undefined;
                });
                void Promise.resolve(s.nav.selectProject(back.projectID)).then(() =>
                  s.commands.space.selectChatTarget(back.target, {
                    openDock: true,
                    projectID: back.projectID,
                  }),
                );
              }}
            >
              <Icon name="arrow-left" />
              <span class="truncate">{crossReturn()?.projectName}</span>
            </button>
          )}
        </div>
      }
      actions={
        <div class="chat-header-actions flex flex-none items-center gap-0.5">
          {reviewInbox() && (
            <Button
              variant="primary"
              size="xs"
              class="h-7 min-h-7 rounded-pill px-2.5 text-xs"
              onClick={() => {
                const item = reviewInbox();
                if (item) void s.inbox.open(item, false);
              }}
            >
              {t("common.review")}
            </Button>
          )}
          {(target().kind === "orchestrator" || isCoding()) && (
            <Button
              variant="icon"
              size="sm"
              class="rounded-pill text-ink-muted hover:text-ink"
              aria-label={newLabel()}
              data-tip={newLabel()}
              data-tip-speed="quick"
              disabled={isCoding() && !p.coding.isAvailable()}
              onClick={() =>
                isCoding()
                  ? void p.coding.newSession()
                  : s.commands.space.startNewSession({ dock: true })
              }
            >
              <Icon name="plus" />
            </Button>
          )}
          {menuItems().length > 0 && (
            <Menu>
              <MenuTrigger
                type="button"
                class="inline-grid size-7 min-h-7 min-w-7 cursor-pointer place-items-center rounded-pill border-0 bg-transparent text-ink-muted transition-colors hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
                aria-label={t("common.moreActions")}
              >
                <Icon name="more" />
              </MenuTrigger>
              <MenuContent side="bottom" align="end" sideOffset={6} class="w-48">
                <For each={menuItems()} keyed={(m) => m.value}>
                  {(item) => (
                    <MenuItem
                      value={item().value}
                      disabled={Boolean(item().disabled)}
                      onSelect={() => item().onSelect()}
                    >
                      <Icon name={item().icon} />
                      <span>{item().label}</span>
                    </MenuItem>
                  )}
                </For>
              </MenuContent>
            </Menu>
          )}
        </div>
      }
      windowControls={
        <WindowControlCluster
          hasActions={Boolean(
            reviewInbox() || menuItems().length > 0 || target().kind !== "ticket",
          )}
          onClose={p.onClose}
          closeLabel={`${t("desktop.returnToIsland")} (${formatShortcut("mod+j")})`}
        />
      }
    />
  );
}

export function AssistantPanel(p: {
  split?: boolean | undefined;
  showSidebarDock?: boolean | undefined;
  onOpenShortcuts?: (() => void) | undefined;
  onExpand?: (() => void) | undefined;
  onReturnToStage?: (() => void) | undefined;
  onCloseWindow?: () => void;
}) {
  const s = useDesktopShell();
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [skippedEntryID, setSkippedEntryID] = createSignal<string | undefined>();

  const coding = createPersonalCodingController(
    {
      projectID: s.selectedProjectID,
      workspaceID: () =>
        (s.store.chatTarget.kind === "coding" ? s.store.chatTarget.workspaceID : undefined) ??
        s.panes.ide()?.workspaceID ??
        s.studio.studioWorkspaceID(),
      enabled: s.permissions.canDevelopProject,
      onWakeWorkspace: () => {
        const changeID = s.panes.ide()?.changeID;
        if (changeID) void s.commands.space.openTicketIDE(false, changeID);
        else s.studio.wakePersonalWorkspace();
      },
    },
    () =>
      Boolean(
        s.permissions.canDevelopProject() &&
          (s.windowState.hasPane("ide") ||
            (s.windowState.agentOpen() && s.store.chatTarget.kind === "coding")),
      ),
  );

  createChangeEffect(
    () => [coding.isWorking(), coding.view()?.dirtyFiles.length ?? 0] as const,
    ([working, dirtyCount]) => s.setCodingStatus({ working, dirtyCount }),
  );
  createChangeEffect(
    () => coding.isWorking(),
    (working, prev) => prev && !working && s.ideBridge()?.onAgentTurnComplete(),
    { defer: true },
  );

  const isCodingTarget = () => s.store.chatTarget.kind === "coding";
  const isBuild = () => !isCodingTarget() && s.presentation.conversationMode() === "build";
  const surface = useCompanionSurface({
    shell: s,
    canConsumeComposerRequest: () =>
      s.windowState.agentOpen() && !s.assistantContextLoading() && !isCodingTarget(),
  });

  const activeReply = createMemo<InterviewReplyTarget | undefined>(() => {
    if (isCodingTarget() || isBuild() || !s.presentation.pendingInterview()) return undefined;
    const entry = s.presentation.currentInterviewQuestion();
    const question = entry ? conversationQuestion(entry) : undefined;
    return entry && question
      ? {
          entryID: entry.id,
          question,
          label: interviewReplyLabel(entry.body),
          selectedOptionIds: surface.multiSelection()[entry.id] ?? [],
        }
      : undefined;
  });
  const effectiveReply = () => {
    const r = activeReply();
    return r && r.entryID !== skippedEntryID() ? r : undefined;
  };

  createChangeEffect(
    () => ({
      splitOpen: Boolean(p.split && s.windowState.agentOpen() && !s.windowState.narrowViewport()),
      space: s.windowState.desktopSpace(),
      ticketID: s.selectedTicketID(),
    }),
    (cur) => {
      if (!cur.splitOpen) return;
      const currentTarget = untrack(() => s.store.chatTarget);
      const next = resolveSmartFollowTarget({
        splitChatOpen: cur.splitOpen,
        space: cur.space,
        selectedTicketID: cur.ticketID,
        currentTarget,
        hasUnsentDraft: Boolean(
          untrack(() =>
            currentTarget.kind === "coding" ? (coding.draft() ?? "") : surface.draft(),
          ).trim(),
        ),
        hasActiveReply: Boolean(untrack(activeReply)),
        hasActiveStream: untrack(() => s.assistantPending() || coding.isWorking()),
      });
      if (next) void s.commands.space.selectChatTarget(next, { openDock: false });
    },
    { defer: true },
  );

  const turnBusy = () => (isBuild() ? s.presentation.agentTurnBusy() : s.assistantPending());
  const stopShownAt = createMemo<number>((prev = 0) =>
    isBuild() && s.presentation.agentTurnBusy() ? prev || Date.now() : 0,
  );
  const isStartBuild = () => isBuild() && !s.presentation.canPromptBuild();
  const showForm = () =>
    !isBuild() || (s.permissions.canDevelopProject() && s.presentation.agentCanRun());

  const submitBuild = (rawText: string) => {
    if (
      !s.permissions.canDevelopProject() ||
      s.board.blockersFor(s.assistantTicketID() ?? "").length > 0
    )
      return;
    if (isStartBuild()) {
      if (!s.modelRelayConfigured()) return;
      surface.clearInput();
      return void s.commands.coding.startAgent(rawText || undefined);
    }
    if (!rawText) return;
    if (s.presentation.agentTurnBusy()) {
      if (s.composerQueue.enqueue(surface.queueScope(), { text: rawText, isBuild: true }))
        surface.clearInput();
      return;
    }
    void s.commands.coding.sendBuildText(rawText, () => surface.clearInput(rawText));
  };
  const submitText = (rawText: string) => {
    if (isBuild()) return submitBuild(rawText);
    const reply = effectiveReply();
    if (reply) return surface.submitInterviewReply(reply.entryID, reply.question, rawText);
    if (!rawText) return;
    if (s.assistantPending()) return enqueueOrchestratorMessage(s, surface, rawText);
    setSkippedEntryID(undefined);
    void s.commands.conversation.sendProjectMessage(rawText, undefined, undefined, () =>
      surface.clearInput(rawText),
    );
  };

  const readOnlyNotice = () => {
    const ch = s.presentation.threadChange();
    if (
      !s.permissions.canDevelopProject() &&
      isBuild() &&
      ch &&
      isRunningProjectChange(ch, ch.projectId)
    )
      return t("desktop.contributorBuildObservingNotice");
    if (s.permissions.canDevelopProject() && ch?.state === "starting")
      return t("desktop.branchPendingNotice");
    return t("desktop.ticketReadOnlyNotice", {
      state: t((ch?.state ? CHANGE_STATE_KEYS[ch.state] : undefined) ?? "desktop.stateUnavailable"),
    });
  };
  const placeholder = () => {
    if (isStartBuild()) return t("desktop.placeholderBuildStartGuidance");
    if (isBuild())
      return t(
        s.agentState.agent().state === "failed"
          ? "desktop.placeholderBuildFailed"
          : "desktop.placeholderBuildDefault",
      );
    const reply = effectiveReply();
    if (reply) return interviewQuestionPlaceholder(reply.question);
    const passive = !s.assistantTicketID() ? resolvePassiveContextItem(s) : undefined;
    return passive && !s.studio.isPassiveDismissed(`${passive.kind}:${passive.id}`)
      ? t("desktop.askAboutContextPlaceholder", { label: passive.label })
      : s.presentation.conversationPlaceholder();
  };
  const onStop = () => {
    if (!isBuild()) return void s.commands.conversation.stopProjectTurn();
    if (Date.now() - stopShownAt() >= 350) void s.commands.coding.stopAgent();
  };
  const onClose = () =>
    p.onCloseWindow
      ? p.onCloseWindow()
      : s.windowState.narrowViewport()
        ? s.windowState.setNarrowSplitPane("primary")
        : s.windowState.closeChat();
  const composerDisabled = () =>
    isBuild()
      ? s.pending() || s.assistantContextLoading()
      : s.assistantContextLoading() || !s.board.selectedProject();
  const showReadOnlyNotice = () =>
    isBuild() &&
    (!s.permissions.canDevelopProject() ||
      (s.presentation.agentViewLoaded() && !s.presentation.agentCanRun()));
  const replyBanner = () => {
    const r = effectiveReply();
    return r ? { label: r.label, onSkip: () => setSkippedEntryID(r.entryID) } : undefined;
  };
  const composerAttachments = () =>
    effectiveReply()
      ? undefined
      : {
          scopeKey: companionDraftScope(s),
          privacy: (s.assistantTicketID() ? "send" : "personal") as "send" | "personal",
        };
  const buildPrimaryAction = () => {
    if (!isStartBuild()) return undefined;
    const state = s.agentState.agent().state;
    return {
      icon: "play" as const,
      label: t(state === "failed" ? "common.retry" : "common.start"),
      ariaLabel: t(
        state === "failed" ? "desktop.retryImplementation" : "desktop.startImplementation",
      ),
      title: s.modelRelayConfigured()
        ? buildAgentHint(s.agentState.agent())
        : t("desktop.connectModelBeforeImplement"),
      disabled:
        s.pending() ||
        s.assistantContextLoading() ||
        !s.presentation.agentViewLoaded() ||
        !s.modelRelayConfigured() ||
        s.board.blockersFor(s.assistantTicketID() ?? "").length > 0,
    };
  };

  return (
    <section
      class={[
        "agent-panel chat-surface",
        s.assistantTicketID() ? "chat-surface-ticket" : "chat-surface-full",
        "flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-transparent",
      ]}
      data-companion-mode={isCodingTarget() ? "coding" : isBuild() ? "build" : "plan"}
      aria-label={t("desktop.orchestratorChatAria")}
    >
      {p.showSidebarDock && <TopDock variant="sidebar-bar" onOpenShortcuts={p.onOpenShortcuts} />}
      <CompanionSidebarHeader
        switcherOpen={switcherOpen()}
        onSwitcherOpenChange={setSwitcherOpen}
        ticketImplementationSelected={Boolean(
          s.assistantTicketID() && s.assistantTicketID() === s.presentation.threadChange()?.id,
        )}
        coding={coding}
        runningBuilds={surface.runningBuilds}
        split={p.split}
        onExpand={p.onExpand}
        onReturnToStage={p.onReturnToStage}
        onClose={onClose}
      />
      <Show when={notificationToBanner(s)}>
        {(act) => <CompanionActivityBanner activity={act()} />}
      </Show>
      <Show
        when={!isCodingTarget()}
        fallback={
          <CodingThreadView
            coding={coding}
            projectID={s.selectedProjectID()}
            activeFile={s.ideBridge()?.activeFile()}
            workspaceFiles={s.ideBridge()?.workspaceFiles()}
            extraMentionItems={surface.mentionItems()}
            draftRequest={s.ideBridge()?.draftRequest()}
            onConsumeDraftRequest={(seq) => s.ideBridge()?.consumeDraftRequest(seq)}
            onOpenFile={
              s.ideBridge()
                ? (path, line, opts) => s.ideBridge()?.openFile(path, line, opts)
                : undefined
            }
            onOpenTicket={(tid) => s.nav.selectTicket(tid)}
            onAgentTurnComplete={() => s.ideBridge()?.onAgentTurnComplete()}
          />
        }
      >
        <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
          <AssistantThread
            multiSelection={surface.multiSelection()}
            onMultiSelectionChange={surface.setMultiFor}
          />
        </div>
        <Show
          when={showForm()}
          fallback={
            showReadOnlyNotice() ? (
              <p class="agent-unavailable mx-2 mb-2 rounded-md border border-line-subtle bg-subpane px-3 py-2 text-xs leading-[1.45] text-ink-muted">
                {readOnlyNotice()}
              </p>
            ) : null
          }
        >
          <CompanionComposer
            surface="sidebar"
            controller={surface}
            formClass={isBuild() ? "build-composer" : "conversation-composer"}
            name={isBuild() ? "prompt" : "message"}
            ariaLabel={t(
              effectiveReply() ? "common.chatCustomAnswerAria" : "desktop.messageConversationAria",
            )}
            placeholder={placeholder()}
            disabled={composerDisabled()}
            busy={turnBusy()}
            isBuild={isBuild()}
            contextItems={
              isCodingTarget() || isBuild()
                ? []
                : buildComposerContextEntries(s, !s.assistantTicketID())
            }
            peopleMentions={Boolean(s.assistantTicketID())}
            attachments={composerAttachments()}
            slashActions={isBuild() ? [] : buildOrchestratorSlashActions(s, { dock: true })}
            starterChips={!isBuild() && !s.assistantTicketID() ? buildContextualStarters(s) : []}
            replyBanner={replyBanner()}
            allowEmptySubmit={Boolean(
              isStartBuild() || (effectiveReply()?.selectedOptionIds.length ?? 0) > 0,
            )}
            primaryAction={buildPrimaryAction()}
            onSubmit={submitText}
            onStop={onStop}
            stopDisabled={isBuild() ? s.pending() : false}
            stopAriaLabel={t(isBuild() ? "desktop.stopCoding" : "desktop.stopResponse")}
          />
        </Show>
      </Show>
    </section>
  );
}
