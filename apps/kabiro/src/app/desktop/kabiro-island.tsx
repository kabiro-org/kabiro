import { useSearch } from "@tanstack/solid-router";
import { bindLayer } from "@ui-sdk/core";
import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, Errored, For, Show } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { AssistantThread } from "./assistant-thread";
import { changeStatusLabel } from "./chat-primitives";
import { buildOrchestratorSlashActions, companionDraftScope } from "./companion-context";
import {
  CompanionActivityBanner,
  type CompanionBannerActivity,
  CompanionComposer,
  CompanionThreadSwitcher,
  notificationToBanner,
  ticketTitleFor,
  useCompanionSurface,
} from "./companion-shared";
import { ContextChip, contextItemKey } from "./context-chip";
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

export function KabiroIsland(props: { hiddenForModal?: boolean | undefined }) {
  const s = useDesktopShell();
  const rootSearch = useSearch({ from: "__root__" });
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  let islandHostEl: HTMLDivElement | undefined;

  const epicDialogOpen = () =>
    Boolean(
      s.planning.selectedEpicID() &&
        (s.windowState.desktopSpace() === "board" || rootSearch().beside === "board"),
    );
  const visible = () =>
    Boolean(
      s.selectedProjectID() &&
        !s.windowState.agentOpen() &&
        !props.hiddenForModal &&
        !epicDialogOpen() &&
        !["settings", "trash", "ide"].includes(s.windowState.desktopSpace()),
    );
  const mode = () => s.store.islandMode;
  const setMode = (next: "idle" | "peek") =>
    s.setStore((st) => {
      st.islandMode = next;
    });
  const surface = useCompanionSurface({
    shell: s,
    surface: "island",
    canConsumeComposerRequest: visible,
  });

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
  const activeReply = createMemo(() => surface.activeReply(mode() === "peek"));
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
    return build
      ? {
          tone: "info",
          badge: ticketReference(build.id),
          label: changeStatusLabel({
            state: build.state as never,
            deliveryState: (build.deliveryState ?? null) as never,
            buildTurnState: (build.buildTurnState ?? null) as never,
          }),
          pulse: true,
          onOpen: () => s.nav.selectTicket(build.id),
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
        onOpen: () => void s.inbox.open(waiting),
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

  const currentPeekTitle = () => {
    const tid = s.assistantTicketID();
    if (!tid) return s.conversationState.current()?.title?.trim() || t("desktop.kabiroAssistant");
    const title = ticketTitleFor(s, tid);
    return title ? `${ticketReference(tid)} · ${title}` : ticketReference(tid);
  };
  const islandContextEntries = createMemo(() => surface.contextEntries(activeIslandTicketID()));
  const placeholderText = () =>
    surface.placeholder({
      replyQuestion: activeReply()?.question,
      activeTicketID: activeIslandTicketID(),
      contextItems: islandContextEntries(),
    });
  const submitIslandText = (raw: string) =>
    surface.submit(raw, { reply: activeReply(), targetTicketID: activeIslandTicketID() });
  const activeOrchId = () =>
    activeOrchestratorConversationId(s.store.session, s.conversationState.current());

  return (
    <Show when={visible()}>
      <div
        class="kabiro-island-host pointer-events-none fixed right-3 bottom-3 left-[calc(var(--top-dock-height)+var(--desktop-gutter)*2+8px)] z-[var(--layer-topbar)] flex flex-col items-center justify-end gap-1.5 px-2 max-[640px]:inset-x-0 max-[640px]:bottom-2.5 max-[640px]:px-2"
        data-island-mode={mode()}
        ref={(el) => {
          islandHostEl = el;
        }}
      >
        <Show when={mode() === "idle" && islandContextEntries().length > 0}>
          <div class="kabiro-island-context-bubbles pointer-events-auto flex w-[min(540px,100%)] flex-wrap items-center gap-1.5 px-1">
            <For each={islandContextEntries()} keyed={(c) => contextItemKey(c.item)}>
              {(entry) => (
                <ContextChip
                  item={entry().item}
                  passive={entry().passive}
                  floating
                  onClear={() => {
                    const key = contextItemKey(entry().item);
                    s.studio.dismissPassiveContext(key);
                    s.studio.removePinnedContextItem(key);
                  }}
                />
              )}
            </For>
          </div>
        </Show>

        <div
          class={[
            "kabiro-island-shell pointer-events-auto flex flex-col overflow-hidden border border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] text-ink shadow-float [backdrop-filter:var(--backdrop-popover)] animate-[island-bloom-in_var(--duration-normal)_var(--ease-spring)] focus-within:border-line-accent focus-within:bg-chrome-hover focus-within:shadow-[var(--shadow-float),var(--shadow-selection-ring)]",
            mode() === "idle"
              ? "w-[min(540px,100%)] rounded-xl"
              : "w-[min(640px,100%)] rounded-window",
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
            formClass="kabiro-island-capsule"
            name="island-message"
            ariaLabel={t("desktop.askOrchestratorAria")}
            placeholder={placeholderText()}
            disabled={s.assistantContextLoading() || !s.selectedProjectID()}
            busy={s.assistantPending()}
            contextItems={mode() === "peek" ? islandContextEntries() : []}
            peopleMentions={Boolean(activeIslandTicketID())}
            attachments={{
              scopeKey: companionDraftScope(s),
              privacy: activeIslandTicketID() ? "send" : "personal",
            }}
            slashActions={buildOrchestratorSlashActions(s)}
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
