import { bindLayer } from "@ui-sdk/core";
import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, Errored, Show } from "solid-js";
import { conversationQuestion } from "../../agents/conversations/conversation-components";
import { ticketReference } from "../../planning/projects/contracts";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { AssistantThread } from "./assistant-thread";
import { changeStatusLabel } from "./chat-primitives";
import {
  buildComposerContextEntries,
  buildContextualStarters,
  buildOrchestratorSlashActions,
  companionDraftScope,
  normalizeContextEntries,
} from "./companion-context";
import {
  CompanionActivityBanner,
  type CompanionBannerActivity,
  CompanionComposer,
  CompanionThreadSwitcher,
  enqueueOrchestratorMessage,
  interviewQuestionPlaceholder,
  notificationToBanner,
  useCompanionSurface,
} from "./companion-shared";
import { activeOrchestratorConversationId, useDesktopShell } from "./desktop-space-state";

const islandTriggerClass = (open: boolean, needsCount: number, live: boolean) =>
  `kabiro-island-trigger relative inline-flex h-7 min-h-7 flex-none cursor-pointer items-center justify-center gap-1.5 rounded-pill border px-2 text-xs font-semibold transition-[background-color,border-color,color,scale] duration-150 ease-standard active:scale-[var(--glass-press-scale)] [&_svg]:size-3.5 ${
    open
      ? "border-line-accent bg-accent-strong text-river-deep"
      : needsCount > 0
        ? "border-warning/45 bg-warning-soft text-warning"
        : live
          ? "border-line-accent bg-accent text-river-deep"
          : "border-transparent bg-transparent text-ink-muted hover:border-line-subtle hover:bg-row-hover hover:text-ink"
  }`;

export function KabiroIsland() {
  const s = useDesktopShell();
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  let islandHostEl: HTMLDivElement | undefined;

  const visible = () =>
    Boolean(
      s.selectedProjectID() &&
        !s.windowState.agentOpen() &&
        !["settings", "trash", "ide"].includes(s.windowState.desktopSpace()),
    );
  const mode = () => s.store.islandMode;
  const setMode = (next: "idle" | "peek") =>
    s.setStore((st) => {
      st.islandMode = next;
    });
  const surface = useCompanionSurface({ shell: s, canConsumeComposerRequest: visible });

  createChangeEffect(
    () => visible() && mode() === "peek",
    (open) =>
      open && islandHostEl
        ? bindLayer(islandHostEl, { onDismiss: () => setMode("idle") })
        : undefined,
  );

  const contextualTicketID = createMemo(() => {
    const tid = s.windowState.desktopSpace() === "ticket" ? s.selectedTicketID() : undefined;
    return tid && !s.studio.isPassiveDismissed(`ticket:${tid}`) ? tid : undefined;
  });
  const activeReply = createMemo(() => {
    if (mode() !== "peek" || !s.presentation.pendingInterview()) return undefined;
    const entry = s.presentation.currentInterviewQuestion();
    const question = entry ? conversationQuestion(entry) : undefined;
    return entry && question ? { entryID: entry.id, question } : undefined;
  });
  const needsYouItems = () => s.inbox.allNeedsYou();
  const anyLiveWork = () =>
    s.assistantPending() ||
    surface.runningBuilds().length > 0 ||
    s.sessions().some((x) => !x.settledAt && x.running);

  const idleActivity = (): CompanionBannerActivity | undefined => {
    if (s.assistantPending()) {
      const p = s.conversationState.liveProgress() ?? s.conversationState.current()?.turn?.progress;
      return {
        tone: "info",
        label: p?.step || t("desktop.progressPreparing"),
        pulse: true,
        onOpen: () => setMode("peek"),
      };
    }
    const build = surface.runningBuilds()[0];
    if (build)
      return {
        tone: "info",
        badge: ticketReference(build.id),
        label: changeStatusLabel({
          state: build.state as never,
          deliveryState: (build.deliveryState ?? null) as never,
          buildTurnState: (build.buildTurnState ?? null) as never,
        }),
        pulse: true,
        onOpen: () => s.nav.selectTicket(build.id),
      };
    const top = needsYouItems()[0];
    return top
      ? {
          tone: top.target === "review" ? "success" : "warning",
          badge: top.ticketId ? ticketReference(top.ticketId) : undefined,
          label: top.ticketTitle || top.title,
          actionLabel:
            needsYouItems().length > 1
              ? `+${needsYouItems().length - 1}`
              : t("desktop.openNotificationAction"),
          onOpen: () =>
            s.selectedProjectID() && top.projectId !== s.selectedProjectID()
              ? void s.inbox.openCrossProject(top, false)
              : void s.inbox.open(top, false),
        }
      : undefined;
  };

  const liveActivity = createMemo<CompanionBannerActivity | undefined>(() => {
    const notif = notificationToBanner(s);
    if (notif) return notif;
    const tid = contextualTicketID();
    const waiting = tid
      ? needsYouItems().find((i) => i.ticketId === tid && i.target === "conversation")
      : undefined;
    if (waiting && tid)
      return {
        tone: "warning",
        badge: ticketReference(tid),
        label: t("desktop.islandQuestionWaiting", { ref: ticketReference(tid) }),
        actionLabel: t("desktop.islandAnswerQuestion"),
        onOpen: () => void s.inbox.open(waiting, false),
      };
    return mode() === "idle" ? idleActivity() : undefined;
  });

  const dockLeft = () => {
    setMode("idle");
    s.windowState.dockChat();
  };
  const activeIslandTicketID = () =>
    mode() === "peek"
      ? s.store.chatTarget.kind === "ticket"
        ? s.store.chatTarget.ticketID
        : undefined
      : contextualTicketID();

  function submitIslandText(raw: string) {
    const reply = activeReply();
    if (reply) return surface.submitInterviewReply(reply.entryID, reply.question, raw);
    if (!raw) return;
    const targetTicket = activeIslandTicketID();
    if (s.assistantPending() && targetTicket === s.assistantTicketID())
      return enqueueOrchestratorMessage(s, surface, raw, targetTicket ?? null);
    const prevDraftScope = companionDraftScope(s);
    if (targetTicket) {
      const ch = s.changes().find((c) => c.id === targetTicket);
      const isTicketBuild =
        (s.assistantTicketID() === targetTicket && s.presentation.conversationMode() === "build") ||
        ch?.state === "active" ||
        ch?.state === "starting";
      s.setStore((st) => {
        st.chatTarget = { kind: "ticket", ticketID: targetTicket };
        st.islandMode = "peek";
      });
      return void (isTicketBuild
        ? s.commands.coding.sendBuildText(raw, () => surface.clearInput(raw))
        : s.commands.conversation.sendProjectMessage(
            raw,
            undefined,
            undefined,
            () => surface.clearInput(raw),
            { ticketId: targetTicket, prevDraftScope },
          ));
    }
    const startFresh = s.store.session.kind === "draft";
    const nextSessionID =
      s.store.session.kind === "draft"
        ? s.store.session.id
        : activeOrchestratorConversationId(s.store.session, s.conversationState.current());
    s.setStore((st) => {
      st.chatTarget = { kind: "orchestrator" };
      if (startFresh && nextSessionID) st.session = { kind: "draft", id: nextSessionID };
      st.islandMode = "peek";
    });
    if (startFresh) s.conversationState.replace(undefined);
    void s.commands.conversation.sendProjectMessage(
      raw,
      undefined,
      undefined,
      () => surface.clearInput(raw),
      {
        ticketId: null,
        prevDraftScope,
        ...(startFresh && nextSessionID
          ? { createNew: true, conversationId: nextSessionID }
          : nextSessionID
            ? { conversationId: nextSessionID }
            : {}),
      },
    );
  }

  const currentPeekTitle = () => {
    const tid = s.assistantTicketID();
    if (!tid) return s.conversationState.current()?.title?.trim() || t("desktop.kabiroAssistant");
    const tk =
      s.detail()?.ticket.id === tid ? s.detail()?.ticket : s.board.ticketIndex().byID.get(tid);
    return tk ? `${ticketReference(tid)} · ${tk.title}` : ticketReference(tid);
  };
  const islandContextEntries = createMemo(() => {
    const tid = activeIslandTicketID();
    if (!tid) return buildComposerContextEntries(s, true);
    const title =
      s.detail()?.ticket.id === tid
        ? s.detail()?.ticket.title
        : s.board.ticketIndex().byID.get(tid)?.title;
    return normalizeContextEntries([
      {
        item: {
          kind: "ticket" as const,
          id: tid,
          label: title ? `${ticketReference(tid)} · ${title}` : ticketReference(tid),
        },
        passive: true,
      },
      ...s.studio.pinnedContextItems().map((item) => ({ item, passive: false })),
    ]);
  });
  const placeholderText = () => {
    const q = activeReply()?.question;
    if (q) return interviewQuestionPlaceholder(q);
    const ctx = islandContextEntries()[0]?.item;
    if (ctx && ctx.kind !== "ticket")
      return t("desktop.askAboutContextPlaceholder", { label: ctx.label });
    if (activeIslandTicketID()) return t("desktop.placeholderClarifyTicket");
    const name = s.board.selectedProject()?.name;
    return name
      ? t("desktop.askProjectPlaceholder", { project: name })
      : t("desktop.askOrchestratorPlaceholder");
  };
  const activeOrchId = () =>
    activeOrchestratorConversationId(s.store.session, s.conversationState.current());

  return (
    <Show when={visible()}>
      <div
        class="kabiro-island-host pointer-events-none fixed right-3 bottom-3 left-[calc(var(--top-dock-height)+var(--desktop-gutter)*2+8px)] z-[var(--layer-topbar)] flex flex-col items-center justify-end gap-2 px-2 max-[640px]:inset-x-0 max-[640px]:bottom-2.5 max-[640px]:px-2"
        data-island-mode={mode()}
        ref={(el) => {
          islandHostEl = el;
        }}
      >
        <div
          class={[
            "kabiro-island-shell pointer-events-auto flex w-[min(640px,100%)] flex-col overflow-hidden border border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] text-ink shadow-float [backdrop-filter:var(--backdrop-popover)] animate-[island-bloom-in_var(--duration-normal)_var(--ease-spring)] focus-within:border-line-accent focus-within:bg-chrome-hover focus-within:shadow-[var(--shadow-float),var(--shadow-selection-ring)]",
            mode() === "idle" ? "rounded-xl" : "rounded-window",
          ]}
          data-island-mode={mode()}
        >
          <Show when={mode() === "idle" && liveActivity()}>
            {(act) => (
              <CompanionActivityBanner activity={act()} class="kabiro-island-live-activity" />
            )}
          </Show>
          <div class="kabiro-island-drawer" data-open={mode() === "peek" ? "true" : "false"}>
            <div class="min-h-0 overflow-hidden">
              <Show when={mode() === "peek"}>
                <section
                  class="kabiro-island-sheet flex max-h-[min(54vh,460px)] flex-col overflow-hidden border-b border-line-subtle/75"
                  aria-label={t("desktop.kabiroAssistant")}
                >
                  <Errored
                    fallback={(_err, retry) => (
                      <div class="flex items-center justify-between gap-3 px-4 py-3 text-xs text-ink-muted">
                        <span>{t("desktop.errConversationUpdatesUnavailable")}</span>
                        <Button variant="quiet" size="xs" onClick={retry}>
                          {t("common.retry")}
                        </Button>
                      </div>
                    )}
                  >
                    <header class="flex h-10 flex-none items-center justify-between gap-2.5 border-b border-line-subtle/65 px-3.5">
                      <button
                        type="button"
                        class="min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-xs font-semibold text-ink-muted transition-colors hover:text-ink"
                        data-tip={t("desktop.islandAllSessions")}
                        onClick={() => setSwitcherOpen(true)}
                      >
                        {currentPeekTitle()}
                      </button>
                      <div class="flex flex-none items-center gap-1.5">
                        {!s.assistantTicketID() && activeOrchId() && (
                          <Button
                            variant="ghost"
                            size="xs"
                            class="h-6 min-h-6 rounded-pill px-2 text-xs text-ink-muted hover:text-success"
                            data-tip={t("desktop.islandSettleSessionTip")}
                            onClick={() => {
                              const id = activeOrchId();
                              if (id) void s.commands.space.settleSession(id, true);
                            }}
                          >
                            <Icon name="check" />
                            <span>{t("desktop.islandSettle")}</span>
                          </Button>
                        )}
                        <Button
                          variant="icon"
                          size="xs"
                          class="size-6 min-h-0 min-w-0 rounded-pill text-ink-muted hover:text-ink"
                          aria-label={t("desktop.islandDockLeft")}
                          data-tip={t("desktop.islandDockLeft")}
                          data-tip-kbd={formatShortcut("mod+j")}
                          onClick={dockLeft}
                        >
                          <Icon name="agent-panel" />
                        </Button>
                        <Button
                          variant="icon"
                          size="xs"
                          class="size-6 min-h-0 min-w-0 rounded-pill text-ink-muted hover:text-ink"
                          aria-label={t("desktop.islandCollapseAria")}
                          data-tip={t("desktop.islandCollapseAria")}
                          data-tip-kbd="Esc"
                          onClick={() => setMode("idle")}
                        >
                          <Icon name="chevron" />
                        </Button>
                      </div>
                    </header>
                    <div class="flex min-h-0 flex-1 flex-col [&_.agent-messages]:[mask-image:linear-gradient(to_bottom,transparent,black_18px)]">
                      <AssistantThread
                        multiSelection={surface.multiSelection()}
                        onMultiSelectionChange={surface.setMultiFor}
                      />
                    </div>
                  </Errored>
                </section>
              </Show>
            </div>
          </div>

          <CompanionComposer
            surface="island"
            controller={surface}
            collapsible={mode() === "idle"}
            formClass="kabiro-island-capsule"
            name="island-message"
            ariaLabel={t("desktop.askOrchestratorAria")}
            placeholder={placeholderText()}
            disabled={s.assistantContextLoading() || !s.selectedProjectID()}
            busy={s.assistantPending()}
            contextItems={islandContextEntries()}
            peopleMentions={Boolean(activeIslandTicketID())}
            attachments={{
              scopeKey: companionDraftScope(s),
              privacy: activeIslandTicketID() ? "send" : "personal",
            }}
            slashActions={buildOrchestratorSlashActions(s)}
            starterChips={!activeIslandTicketID() ? buildContextualStarters(s) : []}
            leadingSlot={
              <CompanionThreadSwitcher
                surface="island"
                open={switcherOpen()}
                onOpenChange={setSwitcherOpen}
                runningBuilds={surface.runningBuilds()}
                onDockSidebar={dockLeft}
                triggerAriaLabel={t("desktop.companionSwitcherAria")}
                triggerTip={t("desktop.companionSwitcherTip")}
                triggerTipKbd={formatShortcut("mod+j")}
                triggerClass={islandTriggerClass(
                  switcherOpen(),
                  needsYouItems().length,
                  anyLiveWork(),
                )}
                trigger={
                  <>
                    <Icon
                      name="agent"
                      weight={mode() !== "idle" || anyLiveWork() ? "duotone" : "regular"}
                    />
                    {needsYouItems().length > 0 && (
                      <span class="font-mono text-xs font-semibold tabular-nums">
                        {needsYouItems().length}
                      </span>
                    )}
                    {needsYouItems().length === 0 && anyLiveWork() && (
                      <span
                        class="size-1.5 rounded-full bg-river-deep animate-pulse motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    )}
                  </>
                }
              />
            }
            allowEmptySubmit={Boolean(
              activeReply() &&
                (surface.multiSelection()[activeReply()?.entryID ?? ""]?.length ?? 0) > 0,
            )}
            onSubmit={submitIslandText}
            onStop={() => void s.commands.conversation.stopProjectTurn()}
            stopAriaLabel={t("desktop.stopResponse")}
          />
        </div>
      </div>
    </Show>
  );
}
