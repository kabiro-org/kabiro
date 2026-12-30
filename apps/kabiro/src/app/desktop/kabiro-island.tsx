import { useSearch } from "@tanstack/solid-router";
import { bindLayer } from "@ui-sdk/core";
import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, Errored, For, Show } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { BOARD_CARD_MIME } from "../../planning/tickets/ticket-board";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { AssistantThread } from "./assistant-thread";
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
import { useDesktopShell } from "./desktop-space-state";

const islandTriggerClass = (open: boolean, needsCount: number) =>
  `kabiro-island-trigger relative inline-flex h-7 min-h-7 flex-none cursor-pointer items-center justify-center gap-1.5 rounded-pill border px-2 text-xs font-semibold transition-[background-color,border-color,color,scale] duration-150 ease-standard active:scale-[var(--glass-press-scale)] [&_svg]:size-3.5 ${
    open
      ? "border-line-accent bg-accent-strong text-river-deep"
      : needsCount > 0
        ? "border-warning/45 bg-warning-soft text-warning"
        : "border-transparent bg-transparent text-ink-muted hover:border-line-subtle hover:bg-row-hover hover:text-ink"
  }`;

const hasBoardCardDrag = (e: DragEvent) =>
  Boolean(
    e.dataTransfer?.types &&
      [...e.dataTransfer.types].some((v) => v.toLowerCase() === BOARD_CARD_MIME),
  );

export function KabiroIsland(props: { hiddenForModal?: boolean | undefined }) {
  const s = useDesktopShell();
  const rootSearch = useSearch({ from: "__root__" });
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [dropHover, setDropHover] = createSignal(false);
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

  const idleActivity = (): CompanionBannerActivity | undefined => {
    if (!s.assistantPending()) return undefined;
    const p = s.conversationState.liveProgress() ?? s.conversationState.current()?.turn?.progress;
    return {
      tone: "info",
      label: p?.step || t("desktop.progressPreparing"),
      pulse: true,
      onOpen: () => setMode("peek"),
    };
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
        label: t("desktop.islandQuestionWaiting", {
          ref: ticketTitleFor(s, tid)?.trim() || t("desktop.ticket"),
        }),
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
    return ticketTitleFor(s, tid)?.trim() || t("desktop.ticketChat");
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
  const [peekedScope, setPeekedScope] = createSignal<string | undefined>(undefined);
  createChangeEffect(
    () =>
      [
        mode(),
        s.conversationScopeKey(),
        s.conversationState.current()?.entries.length ?? 0,
        s.store.session.kind,
      ] as const,
    ([m, scope, count, sessionKind]) => {
      if (m === "peek" && count > 0) setPeekedScope(scope);
      else if (sessionKind === "draft" && count === 0) setPeekedScope(undefined);
    },
  );
  const hasHistory = () =>
    s.assistantPending() ||
    (s.conversationState.current()?.entries.length ?? 0) > 0 ||
    (s.store.session.kind !== "draft" &&
      (peekedScope() === s.conversationScopeKey() || s.sessions().some((x) => !x.settledAt)));

  const [showPeekHistory, setShowPeekHistory] = createSignal(false);
  createChangeEffect(
    () => [mode(), s.conversationScopeKey(), activeReply()?.entryID] as const,
    () => {
      setShowPeekHistory(false);
    },
  );
  const priorEntryCount = () =>
    Math.max(0, (s.conversationState.current()?.entries.length ?? 0) - 1);
  const focusedQuestionID = () =>
    mode() === "peek" && activeReply() && !showPeekHistory() && priorEntryCount() > 0
      ? activeReply()?.entryID
      : undefined;

  return (
    <Show when={visible()}>
      <div
        class={[
          "kabiro-island-host pointer-events-none fixed right-3 bottom-7 left-[calc(var(--top-dock-height)+var(--desktop-gutter)*2+8px)] z-[var(--layer-topbar)] flex flex-col items-center justify-end gap-1.5 px-2 transition-[opacity,scale] duration-[var(--duration-fast)] ease-standard max-[640px]:inset-x-0 max-[640px]:bottom-2.5 max-[640px]:px-2",
          s.dockSplitDrag() ? "scale-[0.98] opacity-15" : "",
        ]}
        data-island-mode={mode()}
        ref={(el) => {
          islandHostEl = el;
        }}
      >
        <Show when={islandContextEntries().length > 0}>
          <div
            class={[
              "kabiro-island-context-bubbles pointer-events-auto flex flex-wrap items-center gap-1.5 px-1 transition-[width] duration-[220ms] ease-sheet",
              mode() === "idle" ? "w-[min(540px,100%)]" : "w-[min(640px,100%)]",
            ]}
          >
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

        <section
          aria-label={t("desktop.kabiroAssistant")}
          class={[
            "kabiro-island-shell pointer-events-auto relative flex flex-col overflow-hidden rounded-window text-ink animate-[island-bloom-in_var(--duration-normal)_var(--ease-spring)] focus-within:border-line-accent/70",
            mode() === "idle"
              ? "glass-chrome w-[min(540px,100%)] focus-within:bg-chrome-hover"
              : "glass-sheet w-[min(640px,100%)]",
            dropHover()
              ? "scale-[1.018] border-line-accent bg-chrome-hover shadow-[var(--shadow-float),var(--shadow-selection-ring)]"
              : "",
          ]}
          data-island-mode={mode()}
          data-ai-working={s.assistantPending() ? "true" : undefined}
          data-drop-hover={dropHover() ? "true" : undefined}
          onDragOver={(e) => {
            if (!hasBoardCardDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
            if (!dropHover()) setDropHover(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dropHover())
              setDropHover(false);
          }}
          onDrop={(e) => {
            if (!hasBoardCardDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            setDropHover(false);
            const ticketId = e.dataTransfer?.getData(BOARD_CARD_MIME);
            const tk = ticketId ? s.board.ticketIndex().byID.get(ticketId) : undefined;
            if (!tk) return;
            s.studio.pinContextItem({
              kind: "ticket",
              id: tk.id,
              label: tk.title,
              subtitle: ticketReference(tk.id),
            });
            queueMicrotask(() =>
              islandHostEl?.querySelector<HTMLTextAreaElement>("textarea")?.focus(),
            );
          }}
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
                  class="kabiro-island-sheet flex max-h-[min(40vh,340px)] flex-col overflow-hidden border-b border-line-subtle/75"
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
                    <header class="flex h-9 flex-none items-center justify-between gap-2 px-3 pt-1">
                      <button
                        type="button"
                        class="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-pill border-0 bg-transparent px-1.5 py-0.5 text-left text-xs font-semibold text-ink-soft transition-colors hover:bg-row-hover hover:text-ink [&_svg]:size-3 [&_svg]:flex-none [&_svg]:text-ink-faint"
                        data-tip={t("desktop.islandAllSessions")}
                        onClick={() => setSwitcherOpen(true)}
                      >
                        <span class="truncate">{currentPeekTitle()}</span>
                        <Icon name="chevron" />
                      </button>
                      <div class="flex flex-none items-center gap-0.5">
                        <Show when={activeReply() && priorEntryCount() > 0}>
                          <Button
                            variant="ghost"
                            size="xs"
                            class="h-6 min-h-6 rounded-pill px-2 text-[11px] font-medium text-ink-muted hover:text-ink"
                            onClick={() => setShowPeekHistory((v) => !v)}
                          >
                            {showPeekHistory()
                              ? t("desktop.islandFocusQuestion")
                              : t("desktop.islandHistory")}
                          </Button>
                        </Show>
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
                    <div
                      class={[
                        "flex min-h-0 flex-1 flex-col",
                        focusedQuestionID()
                          ? "[&_.agent-message]:w-full [&_.agent-message]:max-w-full"
                          : "[&_.agent-messages]:[mask-image:linear-gradient(to_bottom,transparent,black_18px)]",
                      ]}
                    >
                      <AssistantThread
                        multiSelection={surface.multiSelection()}
                        onMultiSelectionChange={surface.setMultiFor}
                        focusEntryID={focusedQuestionID()}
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
            contextItems={[]}
            restoreContext={surface.dismissedPassiveContext(activeIslandTicketID())}
            peopleMentions={Boolean(activeIslandTicketID())}
            attachments={{
              scopeKey: companionDraftScope(s),
              privacy: activeIslandTicketID() ? "send" : "personal",
            }}
            slashActions={buildOrchestratorSlashActions(s)}
            leadingSlot={
              <>
                <CompanionThreadSwitcher
                  surface="island"
                  open={switcherOpen()}
                  onOpenChange={setSwitcherOpen}
                  runningBuilds={surface.runningBuilds()}
                  onDockSidebar={dockLeft}
                  triggerAriaLabel={t("desktop.companionSwitcherAria")}
                  triggerTip={t("desktop.companionSwitcherTip")}
                  triggerTipKbd={formatShortcut("mod+j")}
                  triggerClass={islandTriggerClass(switcherOpen(), needsYouItems().length)}
                  trigger={
                    <>
                      <Icon name="comment" />
                      {needsYouItems().length > 0 && (
                        <span class="font-mono text-xs font-semibold tabular-nums">
                          {needsYouItems().length}
                        </span>
                      )}
                    </>
                  }
                />
                <Show when={mode() === "idle" && hasHistory()}>
                  <Button
                    variant="icon"
                    size="xs"
                    class="kabiro-island-expand size-7 min-h-0 min-w-0 rounded-pill text-ink-muted hover:text-ink [&_svg]:rotate-180"
                    aria-label={t("desktop.islandExpandAria")}
                    data-tip={t("desktop.islandExpandAria")}
                    onClick={() => setMode("peek")}
                  >
                    <Icon name="chevron" />
                  </Button>
                </Show>
              </>
            }
            allowEmptySubmit={Boolean(
              activeReply() &&
                (surface.multiSelection()[activeReply()?.entryID ?? ""]?.length ?? 0) > 0,
            )}
            onSubmit={submitIslandText}
            onStop={() => void s.commands.conversation.stopProjectTurn()}
            stopAriaLabel={t("desktop.stopResponse")}
          />
        </section>
      </div>
    </Show>
  );
}
