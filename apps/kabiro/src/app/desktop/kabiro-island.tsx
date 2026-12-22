import { bindLayer } from "@ui-sdk/core";
import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import {
  createMemo,
  createSignal,
  Errored,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import type { ConversationEntry, InterviewQuestion } from "#domain/conversation";
import { requirementContentInput } from "#domain/requirement";
import { asRecord } from "#domain/schema-primitives";
import { AgentBlockers } from "../../agents/agent/configuration";
import { interviewOptions } from "../../agents/conversations/client";
import { conversationQuestion } from "../../agents/conversations/conversation-components";
import { InlineCodeText } from "../../agents/conversations/conversation-message-parts";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import { VoiceInputButton } from "../../integrations/voice/voice-input";
import { ticketReference } from "../../planning/projects/contracts";
import { formatRequirementMarkdown } from "../../planning/tickets/ticket-workspace-draft";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { browserOnline } from "../realtime/reads";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  composerKeyDown,
  hasOpenDialog,
  resizeComposer,
} from "../ui/client";
import { Icon } from "../ui/icon";
import { AssistantThread } from "./assistant-thread";
import {
  ChatInput,
  changeStatusLabel,
  dictateIntoTextarea,
  STOP_PILL_CLASS,
  setTextareaValue,
  useDraftText,
} from "./chat-primitives";
import {
  type IslandNotification,
  isRunningProjectChange,
  useDesktopShell,
} from "./desktop-space-state";
import { StudioFocusChip } from "./studio-focus-chip";

function IslandNotificationBar(props: { pulse: IslandNotification; onDismiss: () => void }) {
  return (
    <div
      class={[
        "kabiro-island-pulse pointer-events-auto glass-popover flex w-[min(560px,100%)] items-center justify-between gap-3 rounded-pill px-3.5 py-2 text-sm shadow-window animate-[glass-materialize_var(--duration-fast)_var(--ease-enter)]",
        props.pulse.tone === "danger"
          ? "border-line-danger bg-danger-surface text-danger"
          : "border-glass-border-strong text-ink",
      ]}
      role={props.pulse.tone === "danger" ? "alert" : "status"}
    >
      <div class="flex min-w-0 flex-1 items-center gap-2">
        <span
          class={[
            "size-2 flex-none rounded-full",
            props.pulse.tone === "danger"
              ? "bg-danger"
              : props.pulse.tone === "success"
                ? "bg-success"
                : "bg-river-deep",
          ]}
          aria-hidden="true"
        />
        <Show when={props.pulse.badge}>
          {(b) => (
            <span class="flex-none font-mono text-xs font-semibold text-river-deep">{b()}</span>
          )}
        </Show>
        <span class="min-w-0 truncate font-medium">{props.pulse.title}</span>
        <Show when={props.pulse.subtitle}>
          {(sub) => (
            <span class="hidden min-w-0 truncate text-xs text-ink-muted sm:inline">· {sub()}</span>
          )}
        </Show>
      </div>
      <div class="flex flex-none items-center gap-1.5">
        <Show when={props.pulse.onOpen}>
          {(open) => (
            <Button
              variant="primary"
              size="xs"
              class="h-7 min-h-7 rounded-pill px-2.5 text-xs"
              onClick={() => {
                const run = open();
                props.onDismiss();
                run();
              }}
            >
              {t("desktop.openNotificationAction")}
            </Button>
          )}
        </Show>
        <Button
          variant="icon"
          size="xs"
          class="size-6 min-h-0 min-w-0 rounded-full text-ink-muted hover:text-ink"
          aria-label={t("common.dismiss")}
          onClick={props.onDismiss}
        >
          <Icon name="close" />
        </Button>
      </div>
    </div>
  );
}

function IslandPeekHeader(props: {
  title: string;
  canSettle: boolean;
  onAllSessions: () => void;
  onSettle: () => void;
  onDockLeft: () => void;
  onClose: () => void;
}) {
  return (
    <header class="flex h-10 flex-none items-center justify-between gap-3 border-b border-line-subtle/65 px-4">
      <button
        type="button"
        class="min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-xs font-semibold text-ink-muted transition-colors hover:text-ink"
        data-tip={t("desktop.islandAllSessions")}
        onClick={() => props.onAllSessions()}
      >
        {props.title}
      </button>
      <div class="flex flex-none items-center gap-1.5">
        <Show when={props.canSettle}>
          <Button
            variant="ghost"
            size="xs"
            class="h-6 min-h-6 rounded-pill px-2 text-xs text-ink-muted hover:text-success"
            data-tip={t("desktop.islandSettleSessionTip")}
            onClick={props.onSettle}
          >
            <Icon name="check" />
            <span>{t("desktop.islandSettle")}</span>
          </Button>
        </Show>
        <Button
          variant="icon"
          size="xs"
          class="size-6 min-h-0 min-w-0 rounded-pill text-ink-muted hover:text-ink"
          aria-label={t("desktop.islandDockLeft")}
          data-tip={t("desktop.islandDockLeft")}
          data-tip-kbd={formatShortcut("mod+j")}
          onClick={props.onDockLeft}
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
          onClick={props.onClose}
        >
          <Icon name="chevron" />
        </Button>
      </div>
    </header>
  );
}

function IslandEarlierStrip(props: { count: number; onReveal: () => void }) {
  return (
    <Show when={props.count > 0}>
      <button
        type="button"
        class="flex w-full cursor-pointer items-center justify-center gap-1.5 border-0 border-b border-line-subtle/55 bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] px-4 py-1.5 text-xs font-medium text-ink-faint transition-colors hover:bg-row-hover hover:text-ink"
        onClick={() => props.onReveal()}
      >
        <span aria-hidden="true">↑</span>
        <span>{t("desktop.islandEarlierMessages", { count: props.count })}</span>
      </button>
    </Show>
  );
}

function IslandThinkingSurface(props: { label: string; steps?: readonly string[] | undefined }) {
  return (
    <div
      class="kabiro-island-thinking flex flex-col gap-2.5 px-5 py-4"
      role="status"
      aria-busy="true"
    >
      <div class="flex items-center gap-2.5">
        <span
          class="size-2 flex-none rounded-full bg-river-deep animate-pulse motion-reduce:animate-none"
          aria-hidden="true"
        />
        <span class="text-shimmer text-sm font-medium">{props.label}</span>
      </div>
      <Show when={(props.steps?.length ?? 0) > 0}>
        <div class="flex flex-wrap gap-1.5">
          <For
            each={(props.steps ?? [])
              .slice(-6)
              .map((text, idx) => ({ key: `${idx}:${text}`, text }))}
            keyed={(s) => s.key}
          >
            {(s) => (
              <span class="inline-flex items-center rounded-pill border border-line-subtle/80 bg-chrome/60 px-2.5 py-0.5 font-mono text-xs text-ink-muted">
                {s().text}
              </span>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

function IslandProposalSurface(props: {
  kind: "spec" | "epic";
  title: string;
  summary: string;
  ctaLabel: string;
  pending: boolean;
  onOpen: () => void;
}) {
  return (
    <div class="kabiro-island-proposal flex flex-col gap-3 px-5 py-4">
      <div class="grid gap-1">
        <span class="font-mono text-xs font-semibold uppercase tracking-[0.05em] text-river-deep">
          {t(props.kind === "epic" ? "common.chatEpicProposal" : "common.chatSpecProposal")}
        </span>
        <h3 class="m-0 text-md font-semibold leading-[1.35] text-ink">{props.title}</h3>
        <Show when={props.summary}>
          <p class="m-0 line-clamp-3 text-sm leading-[1.5] text-ink-muted">
            <InlineCodeText text={props.summary} />
          </p>
        </Show>
      </div>
      <div class="flex items-center justify-end">
        <Button variant="primary" size="sm" disabled={props.pending} onClick={props.onOpen}>
          <span>{props.ctaLabel}</span>
          <span aria-hidden="true">→</span>
        </Button>
      </div>
    </div>
  );
}

function parseLatestIslandProposal(
  entry: ConversationEntry | undefined,
  ticketsById: Map<string, { id: string }>,
) {
  const payload = entry?.payload;
  if (!entry || !payload || typeof payload !== "object") return undefined;
  const ep = asRecord(payload["epicProposal"]);
  if (ep && typeof ep["title"] === "string" && ep["title"].trim()) {
    return {
      entry,
      kind: "epic" as const,
      title: ep["title"].trim(),
      summary: typeof ep["summary"] === "string" ? ep["summary"].trim() : "",
      ctaLabel: t("common.chatReviewEpic"),
    };
  }
  if (entry.kind !== "requirement") return undefined;
  const rawTicket = asRecord(payload["ticket"]);
  const title =
    (typeof rawTicket?.["title"] === "string" && rawTicket["title"].trim()) ||
    t("common.chatProposedSpecification");
  const req = requirementContentInput.safeParse(payload["requirement"]);
  const summary =
    (req.success ? req.data.summary.trim() : "") ||
    (typeof rawTicket?.["description"] === "string" ? rawTicket["description"].trim() : "");
  const existingId =
    (typeof payload["ticketId"] === "string" && payload["ticketId"]) ||
    (ticketsById.has(entry.id) ? entry.id : undefined);
  return {
    entry,
    kind: "spec" as const,
    title,
    summary,
    existingId,
    ctaLabel: t(existingId ? "common.chatOpenSpec" : "common.chatReviewCreateTicket"),
  };
}

function IslandQuestionSurface(props: {
  entryID: string;
  prompt: string;
  context?: string | undefined;
  question: InterviewQuestion;
  pending: boolean;
  onSubmit: (answer: { selectedOptionIds: string[]; customText: string }) => void;
}) {
  const choices = createMemo(() => interviewOptions(props.question));
  const [selected, setSelected] = createSignal<string[]>(() => {
    void props.entryID;
    return [];
  });
  const toggleOption = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || props.pending || hasOpenDialog())
        return;
      const el = e.target as HTMLElement | null;
      if (
        el &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          el.tagName === "SELECT" ||
          el.isContentEditable)
      )
        return;
      const num = Number(e.key);
      if (!Number.isInteger(num) || num < 1 || num > 8) return;
      const q = props.question;
      if (q.type !== "single-select") return;
      const opt = q.options[num - 1];
      if (!opt) return;
      e.preventDefault();
      props.onSubmit({ selectedOptionIds: [opt.id], customText: "" });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  return (
    <div class="kabiro-island-question flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div class="grid gap-1.5 px-5 pt-4 pb-3.5">
        <Show when={props.context && props.context !== props.prompt}>
          <p class="m-0 line-clamp-2 text-xs leading-[1.5] text-ink-muted">
            <InlineCodeText text={props.context ?? ""} />
          </p>
        </Show>
        <p class="m-0 text-[15px] font-semibold leading-[1.4] text-ink">
          <InlineCodeText text={props.prompt} />
        </p>
      </div>
      <Show when={choices()}>
        {(opts) => (
          <Show
            when={props.question.type === "multi-select"}
            fallback={
              <div class="divide-y divide-line-subtle/55 border-t border-line-subtle/60">
                <For each={opts().options} keyed={(o) => o.id}>
                  {(o, idx) => (
                    <button
                      type="button"
                      class="group/qopt flex w-full cursor-pointer items-center gap-3.5 border-0 bg-transparent px-5 py-3 text-left transition-colors duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-river-soft/45 active:not-disabled:scale-[0.995]"
                      disabled={props.pending}
                      onClick={() =>
                        props.onSubmit({ selectedOptionIds: [o().id], customText: "" })
                      }
                    >
                      <span
                        class="inline-grid size-5 flex-none place-items-center rounded-xs border border-line-subtle bg-chrome/70 font-mono text-xs font-medium text-ink-faint select-none group-hover/qopt:border-line-accent group-hover/qopt:text-river-deep"
                        aria-hidden="true"
                      >
                        {idx() + 1}
                      </span>
                      <span class="grid min-w-0 flex-1 gap-0.5">
                        <span class="text-sm font-medium leading-[1.35] text-ink">
                          <InlineCodeText text={o().label} />
                        </span>
                        <Show when={o().description}>
                          {(desc) => (
                            <span class="text-xs leading-[1.4] text-ink-muted">
                              <InlineCodeText text={desc()} />
                            </span>
                          )}
                        </Show>
                      </span>
                      <span
                        class="flex-none text-xs text-ink-faint transition-transform duration-150 group-hover/qopt:translate-x-0.5 group-hover/qopt:text-river-deep"
                        aria-hidden="true"
                      >
                        →
                      </span>
                    </button>
                  )}
                </For>
              </div>
            }
          >
            <div class="grid gap-2 border-t border-line-subtle/65 px-4 py-2.5">
              <div class="grid gap-1.5">
                <For each={opts().options} keyed={(o) => o.id}>
                  {(o) => (
                    <label class="flex cursor-pointer items-start gap-2.5 rounded-sm px-1.5 py-1 transition-colors hover:bg-river-soft/40">
                      <Checkbox
                        checked={selected().includes(o().id)}
                        disabled={props.pending}
                        onCheckedChange={() => toggleOption(o().id)}
                      />
                      <span class="grid min-w-0 flex-1 gap-0.5">
                        <span class="text-sm font-medium text-ink">
                          <InlineCodeText text={o().label} />
                        </span>
                        <Show when={o().description}>
                          {(desc) => (
                            <span class="text-xs text-ink-muted">
                              <InlineCodeText text={desc()} />
                            </span>
                          )}
                        </Show>
                      </span>
                    </label>
                  )}
                </For>
              </div>
              <div class="flex justify-end">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={props.pending || selected().length === 0}
                  onClick={() => props.onSubmit({ selectedOptionIds: selected(), customText: "" })}
                >
                  {t("common.chatSendAnswer")}
                </Button>
              </div>
            </div>
          </Show>
        )}
      </Show>
    </div>
  );
}

function IslandLeitstand(props: {
  filterQuery: string;
  onDockLeft: () => void;
  onClose: () => void;
}) {
  const shell = useDesktopShell();
  const { selectedProjectID, inbox, changes, board, sessions, commands, nav } = shell;
  const [settledOpen, setSettledOpen] = createSignal(false);
  const needle = () => props.filterQuery.trim().toLowerCase();
  const matches = (...parts: Array<string | undefined>) => {
    const q = needle();
    return !q || parts.some((p) => p?.toLowerCase().includes(q));
  };
  const needsYouItems = createMemo(() =>
    inbox
      .allNeedsYou()
      .filter((i) =>
        matches(
          i.title,
          i.ticketTitle,
          i.preview,
          i.projectName,
          i.ticketId ? ticketReference(i.ticketId) : "",
        ),
      ),
  );
  const activeSessions = createMemo(() =>
    sessions().filter((s) => !s.settledAt && matches(s.title, s.preview)),
  );
  const settledSessions = createMemo(() =>
    sessions().filter((s) => Boolean(s.settledAt) && matches(s.title, s.preview)),
  );
  const runningBuilds = createMemo(() => {
    const pid = selectedProjectID();
    const byId = board.ticketIndex().byID;
    return changes()
      .filter((c) => isRunningProjectChange(c, pid))
      .map((change) => ({ change, ticket: byId.get(change.id) }))
      .filter((b) => matches(b.ticket?.title, ticketReference(b.change.id)));
  });

  return (
    <>
      <header class="flex h-11 flex-none items-center justify-between gap-2 border-b border-line-subtle/65 px-4">
        <strong class="text-sm font-semibold text-ink">{t("desktop.kabiroAssistant")}</strong>
        <div class="flex flex-none items-center gap-1.5">
          <Button
            variant="quiet"
            size="xs"
            class="h-7 min-h-7 rounded-pill px-2.5 text-xs"
            onClick={() => commands.space.startNewSession()}
          >
            <Icon name="plus" />
            <span>{t("desktop.islandNewSession")}</span>
          </Button>
          <Button
            variant="icon"
            size="xs"
            class="size-7 min-h-0 min-w-0 rounded-pill text-ink-muted hover:text-ink"
            aria-label={t("desktop.islandDockLeft")}
            data-tip={t("desktop.islandDockLeft")}
            data-tip-kbd={formatShortcut("mod+j")}
            onClick={props.onDockLeft}
          >
            <Icon name="agent-panel" />
          </Button>
          <Button
            variant="icon"
            size="xs"
            class="size-7 min-h-0 min-w-0 rounded-pill text-ink-muted hover:text-ink"
            aria-label={t("desktop.islandCollapseAria")}
            data-tip={t("desktop.islandCollapseAria")}
            data-tip-kbd="Esc"
            onClick={props.onClose}
          >
            <Icon name="chevron" />
          </Button>
        </div>
      </header>
      <div class="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto p-3">
        <Show when={needsYouItems().length > 0}>
          <div class="grid gap-1">
            <span class="px-2 font-mono text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-faint">
              {t("desktop.islandGroupNeedsYou", { count: needsYouItems().length })}
            </span>
            <For each={needsYouItems().slice(0, 8)} keyed={(item) => item.id}>
              {(item) => {
                const isReview = () => item().target === "review";
                const cross = () =>
                  Boolean(selectedProjectID() && item().projectId !== selectedProjectID());
                return (
                  <button
                    type="button"
                    class="flex w-full cursor-pointer items-center gap-2.5 rounded-sm border-0 bg-transparent px-2.5 py-2 text-left transition-colors hover:bg-row-hover"
                    onClick={() => {
                      if (cross()) void inbox.openCrossProject(item(), false);
                      else void inbox.open(item(), false);
                    }}
                  >
                    <span
                      class={[
                        "size-2 flex-none rounded-full",
                        isReview() ? "bg-success" : "bg-warning",
                      ]}
                      aria-hidden="true"
                    />
                    <span class="grid min-w-0 flex-1 gap-0.5">
                      <span class="flex min-w-0 items-center gap-1.5 text-sm font-medium text-ink">
                        <Show when={item().ticketId}>
                          {(tid) => (
                            <span class="flex-none font-mono text-xs text-river-deep">
                              {ticketReference(tid())}
                            </span>
                          )}
                        </Show>
                        <span class="min-w-0 truncate">{item().ticketTitle || item().title}</span>
                      </span>
                      <span class="truncate text-xs text-ink-muted">
                        {cross() ? `${item().projectName} · ` : ""}
                        {item().preview.trim() ||
                          t(isReview() ? "desktop.readyToReview" : "common.actionNeeded")}
                      </span>
                    </span>
                    <span class="flex-none text-xs text-ink-faint" aria-hidden="true">
                      →
                    </span>
                  </button>
                );
              }}
            </For>
          </div>
        </Show>

        <div class="grid gap-1">
          <span class="px-2 font-mono text-xs font-semibold uppercase tracking-[0.05em] text-ink-faint">
            {t("desktop.islandGroupActiveCount", {
              count: activeSessions().length + runningBuilds().length,
            })}
          </span>
          <Show
            when={activeSessions().length > 0 || runningBuilds().length > 0}
            fallback={
              <p class="m-0 px-2.5 py-2 text-xs text-ink-muted">
                {t("desktop.islandNoActiveSessions")}
              </p>
            }
          >
            <For each={runningBuilds()} keyed={(b) => b.change.id}>
              {(b) => (
                <button
                  type="button"
                  class="flex w-full cursor-pointer items-center gap-2.5 rounded-sm border-0 bg-transparent px-2.5 py-2 text-left transition-colors hover:bg-row-hover"
                  onClick={() => {
                    props.onClose();
                    nav.selectTicket(b().change.id);
                  }}
                >
                  <span
                    class="size-2 flex-none rounded-full bg-river-deep animate-pulse motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                  <span class="grid min-w-0 flex-1 gap-0.5">
                    <span class="flex min-w-0 items-center gap-1.5 text-sm font-medium text-ink">
                      <span class="flex-none font-mono text-xs text-river-deep">
                        {ticketReference(b().change.id)}
                      </span>
                      <span class="min-w-0 truncate">
                        {b().ticket?.title ?? t("desktop.activeBuild")}
                      </span>
                    </span>
                    <span class="text-shimmer truncate text-xs">
                      {changeStatusLabel(b().change)}
                    </span>
                  </span>
                </button>
              )}
            </For>
            <For each={activeSessions()} keyed={(s) => s.id}>
              {(s) => (
                <div class="group/srow flex items-center gap-1 rounded-sm transition-colors hover:bg-row-hover">
                  <button
                    type="button"
                    class="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 border-0 bg-transparent px-2.5 py-2 text-left"
                    onClick={() => void commands.space.selectSession(s().id)}
                  >
                    <span
                      class={[
                        "size-2 flex-none rounded-full",
                        s().running
                          ? "bg-river-deep animate-pulse motion-reduce:animate-none"
                          : s().needsReply
                            ? "bg-warning"
                            : "bg-line-strong",
                      ]}
                      aria-hidden="true"
                    />
                    <span class="grid min-w-0 flex-1 gap-0.5">
                      <span class="truncate text-sm font-medium text-ink">
                        {s().title || t("desktop.islandUntitledSession")}
                      </span>
                      <Show when={s().preview}>
                        {(prev) => <span class="truncate text-xs text-ink-muted">{prev()}</span>}
                      </Show>
                    </span>
                  </button>
                  <Button
                    variant="icon"
                    size="xs"
                    class="mr-1 size-7 min-h-0 min-w-0 rounded-pill text-ink-faint opacity-0 transition-opacity group-hover/srow:opacity-100 focus-visible:opacity-100 hover:text-success"
                    aria-label={t("desktop.islandSettleSessionTip")}
                    data-tip={t("desktop.islandSettle")}
                    onClick={(e) => {
                      e.stopPropagation();
                      void commands.space.settleSession(s().id, true);
                    }}
                  >
                    <Icon name="check" />
                  </Button>
                </div>
              )}
            </For>
          </Show>
        </div>

        <Show when={settledSessions().length > 0}>
          <div class="grid gap-1 border-t border-line-subtle pt-2">
            <button
              type="button"
              class="flex w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent px-2 py-1 text-left font-mono text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-faint hover:text-ink-muted [&_svg]:size-3"
              aria-expanded={settledOpen() ? "true" : "false"}
              onClick={() => setSettledOpen((v) => !v)}
            >
              <Icon name={settledOpen() ? "chevron" : "chevron-right"} />
              <span>{t("desktop.islandGroupSettled", { count: settledSessions().length })}</span>
            </button>
            <Show when={settledOpen()}>
              <For each={settledSessions()} keyed={(s) => s.id}>
                {(s) => (
                  <button
                    type="button"
                    class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-ink-muted transition-colors hover:bg-row-hover hover:text-ink"
                    onClick={() => void commands.space.selectSession(s().id)}
                  >
                    <span class="min-w-0 truncate">
                      {s().title || t("desktop.islandUntitledSession")}
                    </span>
                    <span class="flex-none text-ink-faint">→</span>
                  </button>
                )}
              </For>
            </Show>
          </div>
        </Show>
      </div>
    </>
  );
}

function resolveIslandPlaceholder(o: {
  leitstandOpen: boolean;
  replyQuestion: InterviewQuestion | undefined;
  idleProgress: string | undefined;
  studioFocusLabel: string | undefined;
  hasTicketContext: boolean;
  projectName: string | undefined;
}): string {
  if (o.leitstandOpen) return t("desktop.islandLeitstandPlaceholder");
  if (o.replyQuestion)
    return o.replyQuestion.type === "free-text"
      ? o.replyQuestion.placeholder || t("desktop.writeYourAnswerPlaceholder")
      : t("desktop.customAnswerPlaceholder");
  if (o.idleProgress) return o.idleProgress;
  if (o.studioFocusLabel)
    return t("desktop.askAboutContextPlaceholder", { label: o.studioFocusLabel });
  if (o.hasTicketContext) return t("desktop.placeholderClarifyTicket");
  return o.projectName
    ? t("desktop.askProjectPlaceholder", { project: o.projectName })
    : t("desktop.askOrchestratorPlaceholder");
}

function IslandContextStrip(props: {
  ticketID: string | undefined;
  ticketTitle: string | undefined;
  waitingQuestion: boolean;
  studioFocus: ReturnType<ReturnType<typeof useDesktopShell>["studio"]["activeStudioFocus"]>;
  onAnswerWaiting: () => void;
  onDismissTicket: (tid: string) => void;
  onClearStudio: () => void;
}) {
  return (
    <Show when={props.ticketID || props.studioFocus}>
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle/70 bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] px-3.5 py-1.5">
        <Show
          when={props.ticketID && props.waitingQuestion}
          fallback={
            <div class="flex flex-wrap items-center gap-1.5">
              <Show when={props.ticketID}>
                {(tid) => (
                  <span class="inline-flex max-w-full items-center gap-1.5 rounded-pill border border-line-accent/55 bg-accent py-0.5 pr-1.5 pl-2.5 text-xs font-medium text-ink">
                    <span class="font-mono text-river-deep">{ticketReference(tid())}</span>
                    <Show when={props.ticketTitle}>
                      {(title) => (
                        <span class="max-w-[200px] truncate text-ink-muted">· {title()}</span>
                      )}
                    </Show>
                    <button
                      type="button"
                      class="inline-grid size-4 min-h-0 flex-none cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted hover:bg-chrome-hover hover:text-ink [&_svg]:size-2.5"
                      aria-label={t("desktop.clearFocus")}
                      onClick={() => props.onDismissTicket(tid())}
                    >
                      <Icon name="close" />
                    </button>
                  </span>
                )}
              </Show>
              <Show when={!props.ticketID ? props.studioFocus : undefined}>
                {(focus) => <StudioFocusChip focus={focus()} onClear={props.onClearStudio} />}
              </Show>
            </div>
          }
        >
          <span class="inline-flex items-center gap-2 text-xs font-medium text-warning">
            <span class="size-2 flex-none rounded-full bg-warning" aria-hidden="true" />
            <span>
              {t("desktop.islandQuestionWaiting", {
                ref: ticketReference(props.ticketID ?? ""),
              })}
            </span>
          </span>
          <Button
            variant="quiet"
            size="xs"
            class="h-6 min-h-6 rounded-pill border-warning/40 bg-warning-soft px-2.5 text-xs font-semibold text-warning hover:bg-warning hover:text-ink-inverse"
            onClick={props.onAnswerWaiting}
          >
            <span>{t("desktop.islandAnswerQuestion")}</span>
            <span aria-hidden="true">→</span>
          </Button>
        </Show>
      </div>
    </Show>
  );
}

function IslandTriggerButton(props: {
  mode: "idle" | "peek" | "leitstand";
  needsYouCount: number;
  anyLiveWork: boolean;
  tip: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      class={[
        "kabiro-island-trigger relative inline-flex h-8 min-h-8 flex-none cursor-pointer items-center justify-center gap-1.5 rounded-pill border px-2.5 text-xs font-semibold transition-[background-color,border-color,color,scale] duration-150 ease-standard active:scale-[var(--glass-press-scale)] [&_svg]:size-3.5",
        props.mode === "leitstand"
          ? "border-line-accent bg-accent-strong text-river-deep"
          : props.needsYouCount > 0
            ? "border-warning/45 bg-warning-soft text-warning"
            : props.anyLiveWork
              ? "border-line-accent bg-accent text-river-deep"
              : "border-transparent bg-transparent text-ink-muted hover:border-line-subtle hover:bg-row-hover hover:text-ink",
      ]}
      aria-label={t("desktop.islandLeitstandAria")}
      aria-expanded={props.mode === "leitstand" ? "true" : "false"}
      data-tip={props.tip}
      data-tip-kbd={formatShortcut("mod+j")}
      onClick={() => props.onClick()}
    >
      <Icon
        name="agent"
        weight={props.mode !== "idle" || props.anyLiveWork ? "duotone" : "regular"}
      />
      <Show when={props.needsYouCount > 0}>
        <span class="font-sans text-xs font-semibold tabular-nums whitespace-nowrap">
          <span class="max-[520px]:hidden">
            {t("desktop.islandWaitingCount", { count: props.needsYouCount })}
          </span>
          <span class="hidden max-[520px]:inline font-mono">{props.needsYouCount}</span>
        </span>
      </Show>
      <Show when={props.needsYouCount === 0 && props.anyLiveWork}>
        <span
          class="size-1.5 rounded-full bg-river-deep animate-pulse motion-reduce:animate-none"
          aria-hidden="true"
        />
      </Show>
    </button>
  );
}

export function KabiroIsland() {
  const shell = useDesktopShell();
  const {
    store,
    setStore,
    selectedProjectID,
    selectedTicketID,
    assistantTicketID,
    detail,
    board,
    windowState,
    inbox,
    changes,
    sessions,
    studio,
    conversationState,
    conversationScopeKey,
    assistantPending,
    assistantContextLoading,
    presentation,
    composerRequest,
    consumeComposerRequest,
    commands,
  } = shell;

  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const [interim, setInterim] = createSignal("");
  const [dismissedTicketChip, setDismissedTicketChip] = createSignal<string | undefined>();
  const [showHistory, setShowHistory] = createSignal(false);
  const [dragOffset, setDragOffset] = createSignal<{ x: number; y: number; dockReady: boolean }>();
  let islandHostEl: HTMLDivElement | undefined;

  const compactSpace = () => ["settings", "trash", "ide"].includes(windowState.desktopSpace());
  const visible = () => Boolean(selectedProjectID() && !windowState.agentOpen());
  const mode = () => store.islandMode;
  const compactPillOnly = () => compactSpace() && mode() === "idle";
  const setMode = (next: "idle" | "peek" | "leitstand") =>
    setStore((s) => {
      s.islandMode = next;
      if (next === "idle" && !untrack(assistantPending)) {
        s.activeSessionID = undefined;
        s.creatingSession = false;
      }
    });

  createChangeEffect(
    () => [selectedProjectID(), windowState.desktopSpace(), selectedTicketID()] as const,
    ([, space]) => {
      setDismissedTicketChip(undefined);
      if (space !== "system" && untrack(studio.activeStudioFocus))
        studio.setActiveStudioFocus(undefined);
    },
    { defer: true },
  );

  let unbindLayer: (() => void) | undefined;
  onCleanup(() => unbindLayer?.());
  createChangeEffect(
    () => visible() && mode() !== "idle",
    (open) => {
      unbindLayer?.();
      unbindLayer = undefined;
      if (!open || !islandHostEl) return;
      unbindLayer = bindLayer(islandHostEl, {
        onDismiss: () => {
          if (mode() === "peek" && showHistory() && hasNativeSurface()) {
            setShowHistory(false);
            return;
          }
          setShowHistory(false);
          setMode("idle");
        },
      });
    },
  );

  const contextualTicketID = createMemo(() => {
    if (windowState.desktopSpace() !== "ticket") return undefined;
    const tid = selectedTicketID();
    return tid && tid !== dismissedTicketChip() ? tid : undefined;
  });

  const activeReply = createMemo(() => {
    if (mode() !== "peek" || !presentation.pendingInterview()) return undefined;
    const entry = presentation.currentInterviewQuestion();
    const question = entry ? conversationQuestion(entry) : undefined;
    if (!entry || !question) return undefined;
    const rawMsg =
      typeof entry.payload["message"] === "string" ? entry.payload["message"].trim() : "";
    return { entryID: entry.id, prompt: entry.body, context: rawMsg || undefined, question };
  });
  const latestProposal = createMemo(() => {
    if (mode() !== "peek" || activeReply() || assistantPending()) return undefined;
    const last = presentation.visibleConversation().at(-1);
    const entry = last?.kind === "conversation" ? last.entry : undefined;
    return parseLatestIslandProposal(entry, board.ticketIndex().byID);
  });
  const activeThinking = createMemo(() => {
    if (mode() !== "peek" || !assistantPending() || conversationState.provisional())
      return undefined;
    const p = conversationState.liveProgress() ?? conversationState.current()?.turn?.progress;
    return { label: p?.step || t("desktop.progressPreparing"), steps: p?.steps };
  });
  const hasNativeSurface = () => Boolean(activeReply() || latestProposal() || activeThinking());
  const openIslandProposal = (prop: NonNullable<ReturnType<typeof latestProposal>>) => {
    if (prop.kind === "epic") {
      const ticketID = assistantTicketID();
      shell.nav.openEphemeral({
        id: `epic-proposal:${prop.entry.id}`,
        view: "epic-proposal",
        label: prop.title,
        proposalID: prop.entry.id,
        ...(ticketID ? { ticketID } : {}),
      });
      setMode("idle");
      return;
    }
    if (prop.existingId) {
      shell.nav.selectTicket(prop.existingId);
      setMode("idle");
      return;
    }
    const rawTicket = asRecord(prop.entry.payload["ticket"]);
    const req = requirementContentInput.safeParse(prop.entry.payload["requirement"]);
    const desc = [
      typeof rawTicket?.["description"] === "string" ? rawTicket["description"].trim() : "",
      req.success ? formatRequirementMarkdown(req.data).trim() : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const convId = conversationState.current()?.id;
    commands.project.openTicketDraft({
      id: prop.entry.id,
      title: prop.title,
      description: desc.slice(0, 10_000),
      ...(convId ? { conversationId: convId } : {}),
    });
    setMode("idle");
  };

  const draftScope = () =>
    contextualTicketID()
      ? `island:ticket:${contextualTicketID()}`
      : `island:project:${selectedProjectID() ?? "none"}:${store.activeSessionID ?? "new"}`;
  const [draft, setDraft] = useDraftText(draftScope);

  const needsYouCount = () => inbox.allNeedsYou().length;
  const runningBuild = createMemo(() => {
    const pid = selectedProjectID();
    return changes().find((c) => isRunningProjectChange(c, pid));
  });
  const anyLiveWork = () =>
    assistantPending() ||
    Boolean(runningBuild()) ||
    sessions().some((s) => !s.settledAt && s.running);

  const liveProgressText = () => {
    if (assistantPending()) {
      const p = conversationState.liveProgress() ?? conversationState.current()?.turn?.progress;
      return p?.step || t("desktop.progressPreparing");
    }
    const build = runningBuild();
    return build ? `${ticketReference(build.id)} · ${changeStatusLabel(build)}` : undefined;
  };

  let handledSeq = 0;
  createChangeEffect(
    () => [composerRequest(), textareaEl(), visible()] as const,
    ([req, el, shown]) => {
      if (!req || req.seq === handledSeq || !el?.isConnected || !shown) return;
      handledSeq = req.seq;
      consumeComposerRequest(req.seq);
      if (req.text && (req.replace || !untrack(draft).trim())) {
        setDraft(req.text);
        setTextareaValue(el, req.text, { moveCaretToEnd: Boolean(req.replace) });
      }
      if (req.focus && !el.disabled) el.focus({ preventScroll: true });
    },
  );

  const clearInput = () => {
    setDraft("");
    setInterim("");
    const el = textareaEl();
    if (el) {
      setTextareaValue(el, "");
      el.form?.reset();
    }
  };

  const dockLeft = (fromLeitstand = false) => {
    setStore((s) => {
      s.islandMode = "idle";
      if (fromLeitstand) s.chatTarget = { kind: "orchestrator" };
    });
    windowState.dockChat();
  };

  const onShellPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || window.innerWidth <= 640) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, input, textarea, select, label, [role='tab']")) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let dragging = false;
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!dragging && Math.hypot(dx, dy) < 16) return;
      dragging = true;
      const dockReady = dx < -96 || ev.clientX < 280;
      setDragOffset({
        x: Math.max(-420, Math.min(180, dx)),
        y: Math.max(-180, Math.min(60, dy)),
        dockReady,
      });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      const offset = untrack(dragOffset);
      setDragOffset(undefined);
      if (offset?.dockReady) dockLeft(mode() === "leitstand");
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
    window.addEventListener("pointercancel", onUp, { once: true });
  };

  const runSlashCommand = (raw: string): boolean => {
    if (raw === "/new") {
      clearInput();
      commands.space.startNewSession();
      return true;
    }
    if (raw === "/ticket") {
      clearInput();
      commands.project.openTicketDraft();
      return true;
    }
    if (raw === "/settle") {
      clearInput();
      const id = store.activeSessionID ?? conversationState.current()?.id;
      if (id && !assistantTicketID()) void commands.space.settleSession(id, true);
      return true;
    }
    return false;
  };

  const handleSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    const raw = draft().trim();
    if (!raw || !browserOnline() || assistantPending() || assistantContextLoading()) return;
    if (runSlashCommand(raw)) return;
    const reply = activeReply();
    if (reply) {
      clearInput();
      void commands.conversation.submitInterviewAnswer(reply.entryID, reply.question, {
        selectedOptionIds: [],
        customText: raw,
      });
      return;
    }
    const ctxTicket = contextualTicketID();
    const wasIdle = mode() === "idle" || mode() === "leitstand";
    clearInput();
    if (ctxTicket) {
      setStore((s) => {
        s.chatTarget = { kind: "ticket", ticketID: ctxTicket };
        s.islandMode = "peek";
      });
      void commands.conversation.sendProjectMessage(raw, undefined, undefined, undefined, {
        ticketId: ctxTicket,
      });
      return;
    }
    const startFresh = wasIdle || store.creatingSession;
    const nextSessionID = startFresh ? crypto.randomUUID() : store.activeSessionID;
    setStore((s) => {
      s.chatTarget = { kind: "orchestrator" };
      if (startFresh) {
        s.activeSessionID = nextSessionID;
        s.creatingSession = true;
      }
      s.islandMode = "peek";
    });
    if (startFresh) conversationState.replace(undefined);
    void commands.conversation.sendProjectMessage(raw, undefined, undefined, undefined, {
      ticketId: null,
      ...(startFresh ? { createNew: true, conversationId: nextSessionID } : {}),
    });
  };

  const currentPeekTitle = () => {
    const tid = assistantTicketID();
    if (tid) {
      const tk = detail()?.ticket.id === tid ? detail()?.ticket : board.ticketIndex().byID.get(tid);
      return tk ? `${ticketReference(tid)} · ${tk.title}` : ticketReference(tid);
    }
    return conversationState.current()?.title?.trim() || t("desktop.kabiroAssistant");
  };

  const waitingItemForCurrentTicket = createMemo(() => {
    const tid = contextualTicketID();
    return tid
      ? inbox.allNeedsYou().find((i) => i.ticketId === tid && i.target === "conversation")
      : undefined;
  });

  const earlierCount = () => Math.max(0, presentation.visibleConversation().length - 1);

  const placeholderText = () =>
    resolveIslandPlaceholder({
      leitstandOpen: mode() === "leitstand",
      replyQuestion: activeReply()?.question,
      idleProgress: mode() === "idle" ? liveProgressText() : undefined,
      studioFocusLabel: contextualTicketID() ? undefined : studio.activeStudioFocus()?.label,
      hasTicketContext: Boolean(contextualTicketID()),
      projectName: board.selectedProject()?.name,
    });

  return (
    <Show when={visible()}>
      <div
        class="kabiro-island-host pointer-events-none fixed right-3 bottom-3.5 left-[72px] z-[var(--layer-topbar)] flex flex-col items-center justify-end gap-2 px-2 max-[640px]:inset-x-0 max-[640px]:bottom-2.5 max-[640px]:px-2"
        data-island-mode={mode()}
        ref={(el) => {
          islandHostEl = el;
        }}
      >
        <Show when={store.islandNotification}>
          {(pulse) => (
            <IslandNotificationBar
              pulse={pulse()}
              onDismiss={() =>
                setStore((s) => {
                  s.islandNotification = undefined;
                })
              }
            />
          )}
        </Show>

        <Show when={interim()}>
          {(live) => (
            <div
              class="glass-chrome pointer-events-auto max-w-[min(560px,100%)] rounded-pill px-3 py-1 text-xs text-ink-muted"
              aria-live="polite"
            >
              <span>{live()}</span>
            </div>
          )}
        </Show>

        {/* Glowing Left-Edge Liquid Glass Dock Halo while dragging Island left */}
        <Show when={dragOffset()}>
          {(drag) => (
            <div
              class={[
                "pointer-events-none fixed top-2.5 bottom-2.5 left-[62px] z-[64] flex w-[340px] items-center justify-center rounded-r-window border transition-[opacity,background-color,border-color,transform] duration-150 ease-standard [backdrop-filter:blur(12px)]",
                drag().dockReady
                  ? "border-line-accent bg-[color-mix(in_srgb,var(--color-river-deep)_16%,var(--material-chrome))] opacity-100 shadow-float"
                  : "border-dashed border-glass-border-strong bg-[color-mix(in_srgb,var(--material-chrome)_32%,transparent)] opacity-75",
              ]}
              aria-hidden="true"
            >
              <span class="glass-chrome inline-flex items-center gap-2 rounded-pill px-3.5 py-1.5 text-xs font-semibold text-river-deep shadow-control">
                <Icon name="agent-panel" />
                <span>{t("desktop.islandDropToDock")}</span>
              </span>
            </div>
          )}
        </Show>

        {/* Compact Centered Pill in IDE / Settings / Trash (shrinks in place at the exact Dynamic Island anchor!) */}
        <Show
          when={!compactPillOnly()}
          fallback={
            <div class="pointer-events-auto self-center max-[640px]:hidden">
              <div class="kabiro-island-shell flex items-center rounded-pill border border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] p-1 shadow-float [backdrop-filter:var(--backdrop-popover)] animate-[island-bloom-in_220ms_cubic-bezier(0.22,1,0.36,1)]">
                <IslandTriggerButton
                  mode={mode()}
                  needsYouCount={needsYouCount()}
                  anyLiveWork={anyLiveWork()}
                  tip={liveProgressText() ?? t("desktop.islandLeitstandTip")}
                  onClick={() => setMode("leitstand")}
                />
              </div>
            </div>
          }
        >
          {/* ONE unified Liquid Glass Dynamic Island vessel — Peek & Leitstand morph smoothly out of this same body */}
          <div
            class={[
              "kabiro-island-shell pointer-events-auto flex w-[min(640px,100%)] flex-col overflow-hidden border border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] text-ink shadow-float [backdrop-filter:var(--backdrop-popover)] animate-[island-bloom-in_220ms_cubic-bezier(0.22,1,0.36,1)] focus-within:border-line-accent focus-within:bg-chrome-hover focus-within:shadow-[var(--shadow-float),var(--shadow-selection-ring)]",
              mode() === "idle" ? "rounded-xl" : "rounded-window",
              dragOffset() ? "cursor-grabbing select-none" : "",
            ]}
            data-island-mode={mode()}
            style={
              dragOffset()
                ? {
                    transform: `translate3d(${dragOffset()?.x ?? 0}px, ${dragOffset()?.y ?? 0}px, 0) scale(0.985)`,
                    transition: "none",
                  }
                : undefined
            }
            onPointerDown={onShellPointerDown}
          >
            <div class="kabiro-island-drawer" data-open={mode() !== "idle" ? "true" : "false"}>
              <div class="min-h-0 overflow-hidden">
                <Show when={mode() !== "idle"}>
                  <section
                    class="kabiro-island-sheet flex max-h-[min(54vh,460px)] flex-col overflow-hidden border-b border-line-subtle/75"
                    aria-label={
                      mode() === "leitstand"
                        ? t("desktop.islandLeitstandAria")
                        : t("desktop.kabiroAssistant")
                    }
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
                      <Show
                        when={mode() === "leitstand"}
                        fallback={
                          <>
                            <IslandPeekHeader
                              title={currentPeekTitle()}
                              canSettle={Boolean(
                                !hasNativeSurface() &&
                                  !assistantTicketID() &&
                                  (store.activeSessionID || conversationState.current()?.id),
                              )}
                              onAllSessions={() => {
                                setShowHistory(false);
                                setMode("leitstand");
                              }}
                              onSettle={() => {
                                const id = store.activeSessionID ?? conversationState.current()?.id;
                                if (id) void commands.space.settleSession(id, true);
                              }}
                              onDockLeft={() => dockLeft(false)}
                              onClose={() => {
                                setShowHistory(false);
                                setMode("idle");
                              }}
                            />
                            <Show
                              when={!showHistory() && activeThinking()}
                              fallback={
                                <Show
                                  when={!showHistory() && activeReply()}
                                  fallback={
                                    <Show
                                      when={!showHistory() && latestProposal()}
                                      fallback={
                                        <div class="flex min-h-0 flex-1 flex-col">
                                          <Show when={showHistory() && hasNativeSurface()}>
                                            <button
                                              type="button"
                                              class="flex w-full flex-none cursor-pointer items-center justify-center gap-1.5 border-0 border-b border-line-subtle/55 bg-[color-mix(in_srgb,var(--color-ink)_2%,transparent)] px-4 py-1.5 text-xs font-medium text-river-deep transition-colors hover:bg-row-hover"
                                              onClick={() => setShowHistory(false)}
                                            >
                                              <span aria-hidden="true">↓</span>
                                              <span>{t("desktop.islandBackToCurrent")}</span>
                                            </button>
                                          </Show>
                                          <div class="flex min-h-0 flex-1 flex-col [&_.agent-messages]:[mask-image:linear-gradient(to_bottom,transparent,black_18px)]">
                                            <AssistantThread coding={undefined} />
                                          </div>
                                        </div>
                                      }
                                    >
                                      {(prop) => (
                                        <>
                                          <IslandEarlierStrip
                                            count={earlierCount()}
                                            onReveal={() => setShowHistory(true)}
                                          />
                                          <IslandProposalSurface
                                            kind={prop().kind}
                                            title={prop().title}
                                            summary={prop().summary}
                                            ctaLabel={prop().ctaLabel}
                                            pending={assistantPending()}
                                            onOpen={() => openIslandProposal(prop())}
                                          />
                                        </>
                                      )}
                                    </Show>
                                  }
                                >
                                  {(reply) => (
                                    <>
                                      <IslandEarlierStrip
                                        count={earlierCount()}
                                        onReveal={() => setShowHistory(true)}
                                      />
                                      <IslandQuestionSurface
                                        entryID={reply().entryID}
                                        prompt={reply().prompt}
                                        context={reply().context}
                                        question={reply().question}
                                        pending={assistantPending()}
                                        onSubmit={(ans) =>
                                          void commands.conversation.submitInterviewAnswer(
                                            reply().entryID,
                                            reply().question,
                                            ans,
                                          )
                                        }
                                      />
                                    </>
                                  )}
                                </Show>
                              }
                            >
                              {(thinking) => (
                                <IslandThinkingSurface
                                  label={thinking().label}
                                  steps={thinking().steps}
                                />
                              )}
                            </Show>
                          </>
                        }
                      >
                        <IslandLeitstand
                          filterQuery={draft()}
                          onDockLeft={() => dockLeft(true)}
                          onClose={() => setMode("idle")}
                        />
                      </Show>
                    </Errored>
                  </section>
                </Show>
              </div>
            </div>

            <form
              class="kabiro-island-capsule flex w-full flex-col"
              aria-label={t("desktop.askOrchestratorAria")}
              onSubmit={handleSubmit}
            >
              <AgentBlockers
                projectID={selectedProjectID()}
                mode={presentation.conversationMode()}
                settingsOpen={windowState.desktopSpace() === "settings"}
                onSettings={() => shell.nav.openSettings()}
                turn={conversationState.current()?.turn}
              />
              <Show when={mode() === "idle"}>
                <IslandContextStrip
                  ticketID={contextualTicketID()}
                  ticketTitle={
                    contextualTicketID() && detail()?.ticket.id === contextualTicketID()
                      ? detail()?.ticket.title
                      : undefined
                  }
                  waitingQuestion={Boolean(waitingItemForCurrentTicket())}
                  studioFocus={studio.activeStudioFocus()}
                  onAnswerWaiting={() => {
                    const item = waitingItemForCurrentTicket();
                    if (item) void inbox.open(item, false);
                  }}
                  onDismissTicket={(tid) => setDismissedTicketChip(tid)}
                  onClearStudio={() => studio.setActiveStudioFocus(undefined)}
                />
              </Show>

              <div class="flex w-full min-w-0 items-center gap-2 px-2 py-1.5">
                <IslandTriggerButton
                  mode={mode()}
                  needsYouCount={needsYouCount()}
                  anyLiveWork={anyLiveWork()}
                  tip={liveProgressText() ?? t("desktop.islandLeitstandTip")}
                  onClick={() => setMode(mode() === "leitstand" ? "idle" : "leitstand")}
                />

                <div class="min-w-0 flex-1 [&_.attachment-insert]:flex [&_.attachment-insert]:items-center [&_.attachment-insert]:gap-1.5 [&_.attachment-text-entry]:min-w-0 [&_.attachment-text-entry]:flex-1 [&_.attachment-toolbar]:flex-none">
                  <ChatInput
                    name="island-message"
                    replaceClass
                    class={`${COMPOSER_TEXTAREA_CLASS} min-h-8 py-1 text-md`}
                    ariaLabel={t("desktop.askOrchestratorAria")}
                    placeholder={placeholderText()}
                    disabled={assistantContextLoading() || !selectedProjectID()}
                    value={draft()}
                    attachments={{
                      scopeKey: draftScope(),
                      privacy: contextualTicketID() ? "send" : "personal",
                    }}
                    onValueChange={(next) => {
                      setDraft(next);
                      const el = textareaEl();
                      if (el) resizeComposer(el);
                    }}
                    onKeyDown={composerKeyDown}
                    ref={setTextareaEl}
                  />
                  <ChatSkillPicker
                    projectID={selectedProjectID()}
                    workType="planning"
                    scope={conversationScopeKey()}
                    textarea={textareaEl}
                    disabled={assistantPending()}
                  />
                </div>

                <div class="flex flex-none items-center gap-1.5">
                  <VoiceInputButton
                    compact
                    disabled={assistantPending() || !selectedProjectID()}
                    contextHint={
                      board.selectedProject()?.name
                        ? t("voice.contextHintProject", {
                            project: board.selectedProject()?.name ?? "",
                          })
                        : t("voice.contextHintDefault")
                    }
                    onTranscript={(tr) => {
                      setInterim("");
                      dictateIntoTextarea(textareaEl(), tr, {
                        fallback: draft(),
                        onValue: setDraft,
                      });
                    }}
                    onInterim={setInterim}
                  />
                  <Show
                    when={!assistantPending()}
                    fallback={
                      <button
                        type="button"
                        class={STOP_PILL_CLASS}
                        aria-label={t("desktop.stopResponse")}
                        data-tip={t("desktop.stopResponse")}
                        onClick={() => void commands.conversation.stopProjectTurn()}
                      >
                        <Icon name="stop" />
                        <span class="sr-only">{t("desktop.stopResponse")}</span>
                      </button>
                    }
                  >
                    <button
                      type="submit"
                      class={COMPOSER_PRIMARY_BUTTON_CLASS}
                      aria-label={t("desktop.sendMessage")}
                      data-tip={t("desktop.sendMessage")}
                      data-tip-kbd="Enter"
                      disabled={!draft().trim() || !browserOnline() || !selectedProjectID()}
                    >
                      <Icon name="send" />
                      <span class="sr-only">{t("common.send")}</span>
                    </button>
                  </Show>
                </div>
              </div>
            </form>
          </div>
        </Show>
      </div>
    </Show>
  );
}
