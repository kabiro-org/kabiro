import { createMemo, createSignal, For, Match, Show, Switch, untrack } from "solid-js";
import {
  type ConversationEntry,
  type InterviewQuestion,
  interviewAnswerInput,
  interviewQuestionInput,
} from "#domain/conversation";
import { asRecord } from "#domain/schema-primitives";
import { formatPlural, t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { markdownHTML } from "../../planning/editor/client";
import { ticketReference } from "../../planning/projects/contracts";
import type { AgentMessage } from "../agent/contracts";
import {
  activeActivity,
  activityGroupState,
  activityGroupSummary,
  activityStatus,
  interviewOptions,
} from "./client";
import {
  ASSISTANT_BUBBLE_BASE,
  BUBBLE_TIME_CLASS,
  ChatMessageBubble,
  ConversationMessageBubble,
  conversationCitationRefs,
  delegateCitationClick,
  formatChatClock,
  InlineCodeText,
  MARKDOWN_BODY_CLASS,
  MessageCopy,
} from "./conversation-message-parts";

const ACTIVITY_NOTE_CLS =
  "activity-truncation mt-2 mb-0 mx-0 text-ink-muted text-xs leading-[var(--leading-body)]";
const ACTIVITY_PRE_CLS =
  "max-h-60 overflow-auto text-ink font-mono text-sm leading-[var(--leading-body)] whitespace-pre-wrap [overflow-wrap:anywhere]";
const ACTIVITY_NAV_CLS =
  "quiet-button p-1 border-transparent rounded-xs bg-transparent shadow-none text-xs translate-none hover:not-disabled:bg-accent max-[760px]:min-h-11 pointer-coarse:min-h-11";
const INTERVIEW_OPTIONS_CLS =
  "interview-options grid min-w-0 -mx-3 mt-1 mb-0 p-0 border-0 border-t border-line-subtle/80 divide-y divide-line-subtle/75 gap-0 [&>label]:grid [&>label]:grid-cols-[auto_minmax(0,1fr)] [&>label]:items-start [&>label]:gap-2 [&>label]:py-2 [&>label]:px-3 [&>label]:border-0 [&>label]:rounded-none [&>label]:bg-transparent [&>label]:cursor-pointer [&>label]:transition-colors [&>label]:duration-[var(--duration-fast)] [&>label:hover]:bg-river-soft/45 [&>label]:font-[inherit] [&>label]:tracking-normal [&>label]:normal-case max-[760px]:[&>label]:min-w-11 max-[760px]:[&>label]:min-h-11 pointer-coarse:[&>label]:min-w-11 pointer-coarse:[&>label]:min-h-11 [&_input]:size-[0.9rem] [&_input]:mt-0.5 [&_input]:mb-0 [&_input]:mx-0 [&_input]:p-0 [&_input]:accent-river-deep [&>label>span]:grid [&>label>span]:gap-0.5 [&>label>span]:text-sm [&_strong]:text-sm [&_strong]:font-medium [&_small]:text-ink-muted [&_small]:font-sans [&_small]:text-xs [&_small]:font-normal [&_small]:leading-[1.4] [&_small]:tracking-normal [&_small]:normal-case";
const CARD_BASE =
  "agent-message assistant group/msg relative min-w-0 shrink-0 grid box-border max-w-[90%] self-start first:mt-0 px-3 text-ink animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";
const CTA_PILL_CLS =
  "inline-flex cursor-pointer items-center gap-1 rounded-pill px-2.5 py-1 font-sans text-xs font-semibold leading-[1.3] transition-[background-color,color,border-color] duration-[var(--duration-fast)] ease-standard max-[760px]:min-h-10 pointer-coarse:min-h-10";
const COLLAPSIBLE_ERROR_TOOLS = new Set(["glob", "grep", "read", "list", "search"]);

const indicatorClass = (s: string | undefined) =>
  s === "completed"
    ? "bg-success shadow-[var(--shadow-success-ring)]"
    : s === "running" || s === "streaming"
      ? "bg-river-deep shadow-[var(--shadow-accent-ring)] animate-[activity-pulse_var(--duration-activity)_var(--ease-standard)_infinite] motion-reduce:animate-none"
      : s === "error"
        ? "bg-danger"
        : "bg-ink-faint";

const statusLabel = (
  status: string | undefined,
  state: NonNullable<AgentMessage["activity"]>["status"],
) =>
  t(
    status === "interrupted"
      ? "common.chatActivityInterrupted"
      : state === "completed"
        ? "common.done"
        : state === "error"
          ? "common.chatActivityFailed"
          : state === "pending"
            ? "common.chatActivityQueued"
            : "common.chatActivityRunning",
  );

export function conversationQuestion(entry: ConversationEntry): InterviewQuestion | undefined {
  const parsed = interviewQuestionInput.safeParse(entry.payload["question"]);
  return parsed.success ? parsed.data : undefined;
}

const CtaArrow = (p: { label: string }) => (
  <>
    <span>{p.label}</span>
    <span aria-hidden="true">→</span>
  </>
);

const FooterTime = (p: { time: string; fallback?: boolean }) => (
  <Show when={p.time} fallback={p.fallback ? <span /> : undefined}>
    {(time) => <time class="font-sans text-[10px] tabular-nums text-ink-faint/80">{time()}</time>}
  </Show>
);

const OptionLabel = (p: {
  label: string;
  description?: string;
  smallCls?: string;
  strongCls?: string;
}) => (
  <>
    <strong class={p.strongCls}>
      <InlineCodeText text={p.label} />
    </strong>
    <Show when={p.description}>
      {(d) => (
        <small class={p.smallCls}>
          <InlineCodeText text={d()} />
        </small>
      )}
    </Show>
  </>
);

export function ChangeAgentMessage(props: {
  message: AgentMessage;
  stopped?: boolean;
  onActivityToggle?: (open: boolean) => void;
  onNavigate?: ((message: AgentMessage, kind: "file" | "diff") => void) | undefined;
}) {
  return (
    <Show
      when={props.message.activity}
      fallback={
        <ChatMessageBubble
          sender={props.message.role}
          text={props.message.text}
          id={`coding-message-${props.message.id}`}
          copyScope={props.message.id}
          timestamp={props.message.at}
          showTime={props.message.role !== "tool"}
          truncated={props.message.truncated}
          actorLabel={t(
            props.message.role === "user" ? "common.chatActorYou" : "common.chatActorAssistant",
          )}
        />
      }
    >
      {(activity) => {
        const status = () => activityStatus(props.message, props.stopped);
        return (
          <Collapsible
            class={`agent-activity group/activity ${status()} shrink-0 min-w-0 rounded-xs bg-transparent`}
            onOpenChange={(o) => props.onActivityToggle?.(o)}
          >
            <CollapsibleTrigger
              class={`agent-activity-heading grid w-full grid-cols-[12px_minmax(0,1fr)_auto] items-center gap-1.5 min-h-6 max-[760px]:min-h-10 pointer-coarse:min-h-10 py-0.5 px-1.5 rounded-xs cursor-pointer leading-[1.25] hover:bg-card-hover/60 [&>svg]:size-3 [&>svg]:text-ink-faint [&>svg]:-rotate-90 group-data-[open]/activity:[&>svg]:rotate-0 focus-visible:outline-2 focus-visible:outline-river-deep focus-visible:outline-offset-1 ${status() === "error" ? "bg-danger-surface" : ""}`}
            >
              <Icon name="chevron" />
              <span class="activity-name sr-only">{activity().name}</span>
              <span
                class="activity-command min-w-0 overflow-hidden text-ink-muted font-mono text-[11.5px] leading-[1.3] text-ellipsis whitespace-nowrap"
                title={props.message.text}
              >
                {props.message.text}
              </span>
              <span class="activity-status inline-flex items-center gap-1 text-ink-faint font-sans text-[11px] leading-[1.2] whitespace-nowrap">
                <span
                  class={[
                    "activity-indicator size-[6px] flex-none rounded-full",
                    indicatorClass(status()),
                  ]}
                  aria-hidden="true"
                />
                {statusLabel(status(), activity().status)}
              </span>
            </CollapsibleTrigger>
            <CollapsiblePanel class="agent-activity-content mt-0.5 mb-1 ml-3 py-1.5 px-2.5 rounded-xs border border-line-subtle bg-code/80">
              <Show when={status() === "interrupted"}>
                <p class={ACTIVITY_NOTE_CLS} role="note">
                  {t("common.chatActivityInterruptedNote")}
                </p>
              </Show>
              <Show when={activity().navigation && props.onNavigate}>
                <div class="agent-activity-navigation flex flex-wrap gap-y-1 gap-x-3 mb-1.5">
                  <button
                    type="button"
                    class={ACTIVITY_NAV_CLS}
                    onClick={() => props.onNavigate?.(props.message, "file")}
                  >
                    {t("common.chatOpenFileInIde")}
                  </button>
                  <Show when={activity().navigation?.diff}>
                    <button
                      type="button"
                      class={ACTIVITY_NAV_CLS}
                      onClick={() => props.onNavigate?.(props.message, "diff")}
                    >
                      {t("common.chatOpenRecordedDiff")}
                    </button>
                  </Show>
                </div>
              </Show>
              <pre class={["activity-command-full m-0", ACTIVITY_PRE_CLS]}>
                {props.message.text}
              </pre>
              <Show when={activity().detail}>
                {(d) => (
                  <pre class={["activity-output mt-1.5 mb-0 mx-0", ACTIVITY_PRE_CLS]}>{d()}</pre>
                )}
              </Show>
              <Show when={activity().truncated}>
                <p class={ACTIVITY_NOTE_CLS} role="note">
                  {t("common.chatActivityTruncatedNote")}
                </p>
              </Show>
            </CollapsiblePanel>
          </Collapsible>
        );
      }}
    </Show>
  );
}

export function ChangeAgentActivityGroup(props: {
  messages: AgentMessage[];
  stopped?: boolean;
  onNavigate?: ((message: AgentMessage, kind: "file" | "diff") => void) | undefined;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const [opened, setOpened] = createSignal<ReadonlySet<string>>(new Set());
  const contentID = () =>
    `activity-group-${props.messages[0]?.id.replaceAll(/[^a-zA-Z0-9_-]/g, "-")}`;
  const isHidden = (m: AgentMessage) =>
    props.messages.length > 1 &&
    !expanded() &&
    !activeActivity(m, props.stopped) &&
    activityStatus(m, props.stopped) !== "interrupted" &&
    !(
      m.activity?.status === "error" && !COLLAPSIBLE_ERROR_TOOLS.has(m.activity.name.toLowerCase())
    ) &&
    !opened().has(m.id);

  return (
    <fieldset
      class="agent-activity-group min-w-0 m-0 p-0 border-0"
      aria-label={t("common.chatGroupedActivityAria")}
    >
      <Show when={props.messages.length > 1}>
        <button
          type="button"
          class="activity-group-toggle grid grid-cols-[12px_minmax(0,1fr)_auto] items-center gap-1.5 w-full min-h-6 max-[760px]:min-h-10 pointer-coarse:min-h-10 py-0.5 px-1.5 border-0 rounded-xs text-ink-faint bg-transparent text-left font-[inherit] text-[11.5px] cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-standard hover:bg-card-hover/60 hover:text-ink-muted focus-visible:outline-2 focus-visible:outline-river-deep focus-visible:outline-offset-1 [&>svg]:flex-none [&>svg]:size-3 [&>svg]:-rotate-90 aria-expanded:[&>svg]:rotate-0"
          aria-expanded={expanded() ? "true" : "false"}
          aria-controls={contentID()}
          onClick={() => setExpanded((v) => !v)}
        >
          <Icon name="chevron" />
          <span
            class="activity-group-summary min-w-0 overflow-hidden text-ellipsis whitespace-nowrap"
            title={activityGroupSummary(props.messages)}
          >
            {activityGroupSummary(props.messages)}
          </span>
          <span class="activity-group-state shrink-0 ms-auto text-[11px]">
            {activityGroupState(props.messages, props.stopped)}
          </span>
        </button>
      </Show>
      <div id={contentID()} class="activity-group-calls [&>[hidden]]:hidden">
        <For each={props.messages} keyed={(m) => m.id}>
          {(m) => (
            <div hidden={isHidden(m())}>
              <ChangeAgentMessage
                message={m()}
                stopped={props.stopped ?? false}
                onNavigate={props.onNavigate}
                onActivityToggle={(open) =>
                  setOpened((prev) => {
                    const next = new Set(prev);
                    if (open) next.add(m().id);
                    else next.delete(m().id);
                    return next;
                  })
                }
              />
            </div>
          )}
        </For>
      </div>
    </fieldset>
  );
}

function InterviewAnswerForm(props: {
  question: InterviewQuestion;
  pending: boolean;
  storageKey: string;
  onSubmit(event: SubmitEvent): void;
  onQuickAnswer?:
    | ((answer: { selectedOptionIds: string[]; customText: string }) => void)
    | undefined;
}) {
  const choices = createMemo(() => interviewOptions(props.question));
  const [selected, setSelected] = createSignal<string[]>(
    untrack(() => {
      try {
        return interviewAnswerInput
          .parse(JSON.parse(localStorage.getItem(props.storageKey) ?? "null"))
          .selectedOptionIds.filter((id) => !choices().customOptionIds.includes(id));
      } catch {
        return [];
      }
    }),
  );
  const choose = (id: string, checked: boolean) => {
    const ids = checked ? [...selected(), id] : selected().filter((v) => v !== id);
    setSelected(ids);
    try {
      localStorage.setItem(
        props.storageKey,
        JSON.stringify({ selectedOptionIds: ids, customText: "" }),
      );
    } catch {}
  };

  return (
    <Switch>
      <Match when={props.question.type === "free-text"}>{null}</Match>
      <Match when={props.question.type === "single-select" ? props.onQuickAnswer : undefined}>
        {(quick) => (
          <div class="interview-quick-choices -mx-3 -mb-2 mt-1 border-t border-line-subtle/80">
            <fieldset
              class="interview-choice-chips flex flex-col divide-y divide-line-subtle/75 m-0 p-0 border-0"
              aria-label={t("common.chatAnswerOptionsAria")}
            >
              <For each={choices().options} keyed={(o) => o.id}>
                {(o) => (
                  <button
                    type="button"
                    class="interview-choice-chip flex items-center justify-between gap-2 w-full py-2 px-3 max-[760px]:min-h-11 pointer-coarse:min-h-11 border-0 rounded-none bg-transparent text-ink text-left cursor-pointer transition-colors duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-river-soft/55 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus last:rounded-b-[14px]"
                    disabled={props.pending}
                    onClick={() => quick()({ selectedOptionIds: [o().id], customText: "" })}
                  >
                    <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                      <OptionLabel
                        label={o().label}
                        description={o().description}
                        strongCls="text-sm font-medium text-ink"
                        smallCls="text-xs text-ink-muted font-normal normal-case tracking-normal leading-[1.4]"
                      />
                    </span>
                    <span class="flex-none text-xs text-river-deep/70" aria-hidden="true">
                      →
                    </span>
                  </button>
                )}
              </For>
            </fieldset>
          </div>
        )}
      </Match>
      <Match when={props.question.type === "multi-select"}>
        <form
          class="interview-poll-form grid gap-2"
          onSubmit={(ev) => {
            ev.preventDefault();
            if (selected().length > 0 && props.onQuickAnswer)
              props.onQuickAnswer({ selectedOptionIds: selected(), customText: "" });
            else props.onSubmit(ev);
          }}
        >
          <fieldset class={INTERVIEW_OPTIONS_CLS} aria-label={t("common.chatAnswerOptionsAria")}>
            <For each={choices().options} keyed={(o) => o.id}>
              {(o) => (
                <label>
                  <Checkbox
                    name="option"
                    value={o().id}
                    checked={selected().includes(o().id)}
                    onCheckedChange={(c) => choose(o().id, c === true)}
                  />
                  <span>
                    <OptionLabel label={o().label} description={o().description} />
                  </span>
                </label>
              )}
            </For>
          </fieldset>
          <div class="interview-answer-actions flex flex-wrap items-center gap-2">
            <button
              type="submit"
              class="agent-control primary ms-auto inline-flex h-8 items-center justify-center gap-1.5 px-2 border border-transparent rounded-xs text-ink-inverse bg-river-deep text-sm max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11"
              disabled={props.pending || selected().length === 0}
            >
              {t("common.chatSendAnswer")}
            </button>
          </div>
        </form>
      </Match>
    </Switch>
  );
}

const trimStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");

function parseProposalPreview(entry: ConversationEntry) {
  const body = entry.body.trim();
  const ep = asRecord(entry.payload["epicProposal"]);
  const epicObj = asRecord(ep?.["epic"]);
  const epicTitle = trimStr(epicObj?.["title"]);
  if (epicTitle) {
    const summary = trimStr(epicObj?.["description"]);
    const members = Array.isArray(ep?.["members"]) ? ep["members"] : [];
    return {
      badge: t("common.chatEpicProposal"),
      title: epicTitle,
      summary: summary || body,
      memberCount: members.length,
      showBodyNote: Boolean(body && summary && body !== summary),
    };
  }
  const req = asRecord(entry.payload["requirement"]);
  const summary = trimStr(req?.["summary"]);
  if (!summary) return undefined;
  const tktTitle = trimStr(asRecord(entry.payload["ticket"])?.["title"]);
  return {
    badge: t("common.chatSpecProposal"),
    title: tktTitle || t("common.chatProposedSpecification"),
    summary,
    memberCount: undefined,
    showBodyNote: Boolean(body && body !== summary),
  };
}

export type WorkerBroadcastGate = "needs-reply" | "ready-for-review" | "blocked" | "delivered";

const WORKER_GATE_META: Record<
  WorkerBroadcastGate,
  {
    readonly dot: string;
    readonly labelKey:
      | "common.chatGateReadyForReview"
      | "common.chatGateNeedsReply"
      | "common.chatGateBlocked"
      | "common.chatGateDelivered";
    readonly actionKey:
      | "common.chatGateActionReview"
      | "common.chatGateActionReply"
      | "common.openTicket";
    readonly emphasis: boolean;
  }
> = {
  "ready-for-review": {
    dot: "bg-success shadow-[var(--shadow-success-ring)]",
    labelKey: "common.chatGateReadyForReview",
    actionKey: "common.chatGateActionReview",
    emphasis: true,
  },
  "needs-reply": {
    dot: "bg-warning",
    labelKey: "common.chatGateNeedsReply",
    actionKey: "common.chatGateActionReply",
    emphasis: true,
  },
  blocked: {
    dot: "bg-danger",
    labelKey: "common.chatGateBlocked",
    actionKey: "common.openTicket",
    emphasis: false,
  },
  delivered: {
    dot: "bg-success",
    labelKey: "common.chatGateDelivered",
    actionKey: "common.openTicket",
    emphasis: false,
  },
};

function parseWorkerBroadcast(
  entry: ConversationEntry,
  resolveTitle?: (ticketId: string) => string | undefined,
) {
  const wb = asRecord(entry.payload["workerBroadcast"]);
  const ticketId = trimStr(wb?.["ticketId"]);
  const gate = wb?.["gate"];
  if (!ticketId || typeof gate !== "string" || !(gate in WORKER_GATE_META)) return undefined;
  const rawBody = entry.body.trim();
  const sep = rawBody.indexOf(": ");
  const title =
    resolveTitle?.(ticketId)?.trim() ||
    (sep > 0 ? rawBody.slice(0, sep).trim() : rawBody) ||
    ticketReference(ticketId);
  const summary = trimStr(wb?.["summary"]) || (sep > 0 ? rawBody.slice(sep + 2).trim() : "");
  return {
    ticketId,
    gate: gate as WorkerBroadcastGate,
    ref: ticketReference(ticketId),
    title,
    summary: summary && summary.toLowerCase() !== title.toLowerCase() ? summary : undefined,
  };
}

export function ConversationEntryCard(props: {
  entry: ConversationEntry;
  grouped?: boolean | undefined;
  answered: boolean;
  answerSummary: string | undefined;
  selectedOptionIds?: readonly string[] | undefined;
  requirementApproved: boolean;
  requirementCurrent: boolean;
  canAnswer: boolean;
  pending: boolean;
  answerStorageKey: string;
  onAnswer(event: SubmitEvent, question: InterviewQuestion): void;
  onQuickAnswer?:
    | ((
        question: InterviewQuestion,
        answer: { selectedOptionIds: string[]; customText: string },
      ) => void)
    | undefined;
  onResume(): void;
  requirementVisible: boolean;
  createdTicketId?: string | undefined;
  onReviewRequirements(): void;
  resolveTicketTitle?: ((ticketId: string) => string | undefined) | undefined;
  onOpenBroadcast?: ((ticketId: string, gate: WorkerBroadcastGate) => void) | undefined;
  onCitation(citation: ConversationEntry["citations"][number]): void;
}) {
  const question = createMemo(() =>
    props.entry.kind === "question" ? conversationQuestion(props.entry) : undefined,
  );
  const broadcast = createMemo(() => parseWorkerBroadcast(props.entry, props.resolveTicketTitle));
  const actionCitation = createMemo(() =>
    props.entry.payload["kabiroAction"]
      ? props.entry.citations.find((c) => c.source === "ticket" || c.source === "epic")
      : undefined,
  );
  const clock = () => formatChatClock(props.entry.createdAt);

  return (
    <Switch
      fallback={
        <ConversationMessageBubble
          entry={props.entry}
          grouped={props.grouped}
          onCitation={props.onCitation}
          footer={
            <Show when={actionCitation()}>
              {(cit) => (
                <div class="mt-1.5 flex items-center justify-end border-t border-line-subtle/75 pt-1.5">
                  <button
                    type="button"
                    class="inline-flex cursor-pointer items-center gap-1 rounded-pill border border-line-subtle bg-subpane px-2.5 py-0.5 text-xs font-medium text-ink transition-colors hover:border-line-accent hover:bg-accent hover:text-river-deep"
                    onClick={() => props.onCitation(cit())}
                  >
                    <CtaArrow
                      label={cit().source === "ticket" ? t("common.openTicket") : cit().label}
                    />
                  </button>
                </div>
              )}
            </Show>
          }
        />
      }
    >
      <Match when={broadcast()}>
        {(b) => {
          const meta = () => WORKER_GATE_META[b().gate];
          return (
            <article
              class={[
                CARD_BASE,
                "conversation-broadcast worker-broadcast-card gap-1.5 w-[90%] py-2.5 border border-line-subtle rounded-[14px_14px_14px_4px] bg-subpane transition-[border-color] duration-[var(--duration-fast)] ease-standard hover:border-line-default",
                props.grouped ? "is-grouped mt-1" : "mt-2.5",
              ]}
              id={`conversation-entry-${props.entry.id}`}
              data-gate={b().gate}
              tabindex="-1"
              title={clock() || undefined}
            >
              <header class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span class="inline-flex items-center gap-1.5 text-[11px] font-medium leading-[1.2] text-ink-muted">
                  <span
                    class={["size-1.5 flex-none rounded-full", meta().dot]}
                    aria-hidden="true"
                  />
                  <span>{t(meta().labelKey)}</span>
                </span>
                <span class="font-mono text-[10.5px] font-semibold text-river-deep">{b().ref}</span>
              </header>
              <div class="grid gap-0.5">
                <strong class="text-sm font-semibold leading-[1.35] text-ink [overflow-wrap:anywhere]">
                  {b().title}
                </strong>
                <Show when={b().summary}>
                  {(summary) => (
                    <p class="m-0 text-xs leading-[1.45] text-ink-muted [overflow-wrap:anywhere]">
                      {summary()}
                    </p>
                  )}
                </Show>
              </div>
              <footer class="flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle/80 pt-1.5">
                <FooterTime time={clock()} fallback />
                <Show when={props.onOpenBroadcast}>
                  {(open) => (
                    <button
                      type="button"
                      class={[
                        "worker-broadcast-cta",
                        CTA_PILL_CLS,
                        meta().emphasis
                          ? "border border-line-accent bg-accent text-river-deep hover:bg-river-deep hover:text-ink-inverse"
                          : "border border-line-subtle bg-transparent text-ink hover:border-line-accent hover:bg-accent hover:text-river-deep",
                      ]}
                      onClick={() => open()(b().ticketId, b().gate)}
                    >
                      <CtaArrow label={t(meta().actionKey)} />
                    </button>
                  )}
                </Show>
              </footer>
            </article>
          );
        }}
      </Match>
      <Match when={question()}>
        {(q) => {
          const choices = createMemo(() => interviewOptions(q()));
          const msgHTML = createMemo(() => {
            const m = String(props.entry.payload["message"] ?? "").trim();
            return m ? markdownHTML(m, false, conversationCitationRefs(props.entry.citations)) : "";
          });
          const selectedIds = createMemo(() => new Set(props.selectedOptionIds ?? []));
          return (
            <>
              <article
                class={[
                  CARD_BASE,
                  "conversation-question gap-1.5 mt-2.5 py-2 rounded-[16px_16px_16px_4px]",
                  props.answered
                    ? "is-answered w-fit border border-[color-mix(in_srgb,var(--line-subtle)_85%,var(--glass-border))] bg-[color-mix(in_srgb,var(--material-card)_70%,transparent)] [&>p]:m-0 [&>p]:text-ink-muted [&>p]:text-sm [&>p]:leading-[var(--leading-body)] [&>strong]:text-sm [&>strong]:font-semibold [&>strong]:leading-[1.45]"
                    : "w-[90%] border border-[color-mix(in_srgb,var(--line-accent)_75%,var(--line-subtle))] bg-[color-mix(in_srgb,var(--material-card)_86%,transparent)]",
                ]}
                id={`conversation-entry-${props.entry.id}`}
                tabindex="-1"
                title={clock() || undefined}
              >
                <Show when={msgHTML()}>
                  {(html) => (
                    /* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: Parsed citation buttons handle keyboard activation; container delegates clicks. */
                    <div
                      class={[MARKDOWN_BODY_CLASS, "text-ink-muted"]}
                      innerHTML={html()}
                      onClick={(ev) =>
                        delegateCitationClick(ev, props.entry.citations, props.onCitation)
                      }
                    />
                  )}
                </Show>
                <strong>
                  <InlineCodeText text={props.entry.body} />
                </strong>
                <Show
                  when={props.answered}
                  fallback={
                    <Show
                      when={props.canAnswer}
                      fallback={
                        <button type="button" class="quiet-button" onClick={() => props.onResume()}>
                          {t("common.chatContinueClarification")}
                        </button>
                      }
                    >
                      <InterviewAnswerForm
                        question={q()}
                        pending={props.pending}
                        storageKey={props.answerStorageKey}
                        onSubmit={(ev) => props.onAnswer(ev, q())}
                        onQuickAnswer={
                          props.onQuickAnswer ? (a) => props.onQuickAnswer?.(q(), a) : undefined
                        }
                      />
                    </Show>
                  }
                >
                  <Show when={choices().options.length > 0}>
                    <ul
                      class="interview-poll-frozen grid gap-1 mt-0.5 mb-0 mx-0 p-0 list-none"
                      aria-label={t("common.chatAnsweredOptionsAria")}
                    >
                      <For each={choices().options} keyed={(o) => o.id}>
                        {(o) => {
                          const chosen = () => selectedIds().has(o().id);
                          return (
                            <li
                              class={[
                                "interview-poll-frozen-item flex items-baseline gap-1.5 text-xs",
                                chosen() ? "is-chosen text-ink font-medium" : "text-ink-faint",
                              ]}
                            >
                              <span
                                class="interview-poll-check flex-none text-river-deep text-xs"
                                aria-hidden="true"
                              >
                                {chosen() ? "✓" : "○"}
                              </span>
                              <span>
                                <InlineCodeText text={o().label} />
                              </span>
                            </li>
                          );
                        }}
                      </For>
                    </ul>
                  </Show>
                  <Show when={clock()}>
                    {(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}
                  </Show>
                </Show>
                <MessageCopy
                  text={[String(props.entry.payload["message"] ?? ""), props.entry.body]
                    .filter(Boolean)
                    .join("\n\n")}
                  scope={props.entry.id}
                />
              </article>
              <Show when={props.answered ? props.answerSummary : undefined}>
                {(summary) => (
                  <ChatMessageBubble
                    sender="user"
                    text={summary()}
                    id={`conversation-entry-${props.entry.id}-answer`}
                    copyScope={`${props.entry.id}:answer`}
                    actorLabel={t("common.chatYourAnswer")}
                    articleClass="is-poll-answer mt-1.5"
                    showTime={false}
                  />
                )}
              </Show>
            </>
          );
        }}
      </Match>
      <Match when={props.entry.kind === "requirement"}>
        {(() => {
          const preview = createMemo(() => parseProposalPreview(props.entry));
          const isEpic = () => Boolean(props.entry.payload["epicProposal"]);
          const bodyHTML = createMemo(() => markdownHTML(props.entry.body));
          return (
            <>
              <Show when={preview()?.showBodyNote}>
                <article
                  class={[ASSISTANT_BUBBLE_BASE, props.grouped ? "is-grouped mt-0.5" : "mt-2.5"]}
                  tabindex="-1"
                  title={clock() || undefined}
                >
                  <div
                    class={["spec-proposal-commentary", MARKDOWN_BODY_CLASS]}
                    innerHTML={bodyHTML()}
                  />
                </article>
              </Show>
              <article
                class={[
                  CARD_BASE,
                  "conversation-requirement spec-proposal-card gap-2 w-[90%] py-2.5 border border-[color-mix(in_srgb,var(--line-subtle)_90%,var(--glass-border))] rounded-[14px_14px_14px_4px] bg-[color-mix(in_srgb,var(--material-card)_86%,transparent)] transition-[border-color] duration-[var(--duration-fast)] ease-standard hover:border-line-default",
                  { "is-epic": isEpic() },
                  props.grouped || preview()?.showBodyNote ? "is-grouped mt-1" : "mt-2.5",
                ]}
                id={`conversation-entry-${props.entry.id}`}
                tabindex="-1"
                title={clock() || undefined}
              >
                <MessageCopy text={props.entry.body} scope={props.entry.id} />
                <header class="spec-proposal-top flex flex-wrap items-center gap-y-0.5 gap-x-2">
                  <span
                    class="spec-proposal-badge inline-flex items-center gap-1 text-river-deep font-sans text-[11px] font-medium leading-[1.2] whitespace-nowrap [&>svg]:size-3 [&>svg]:flex-none"
                    data-kind={isEpic() ? "epic" : "spec"}
                  >
                    <Icon name={isEpic() ? "epic" : "ticket"} />
                    <span>
                      {preview()?.badge ??
                        t(isEpic() ? "common.chatEpicProposal" : "common.chatSpecProposal")}
                    </span>
                  </span>
                  <Show when={preview()?.memberCount}>
                    {(c) => (
                      <span class="spec-proposal-count text-ink-faint font-sans text-[11px] font-medium leading-[1.3] whitespace-nowrap">
                        ·{" "}
                        {formatPlural(c(), {
                          one: "common.ticketCountOne",
                          other: "common.ticketCountOther",
                        })}
                      </span>
                    )}
                  </Show>
                  <Show when={preview()?.title}>
                    {(title) => (
                      <h3 class="spec-proposal-title flex-[1_1_100%] mt-0.5 mb-0 mx-0 text-ink font-sans text-sm font-semibold leading-[1.35] [overflow-wrap:anywhere]">
                        {title()}
                      </h3>
                    )}
                  </Show>
                </header>
                <Show
                  when={preview()?.summary}
                  fallback={<div class={MARKDOWN_BODY_CLASS} innerHTML={bodyHTML()} />}
                >
                  {(s) => (
                    <p class="spec-proposal-summary m-0 text-ink-muted text-sm leading-[1.55] [overflow-wrap:anywhere] line-clamp-3">
                      <InlineCodeText text={s()} />
                    </p>
                  )}
                </Show>
                <footer class="spec-proposal-footer flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-line-subtle/80">
                  <div class="spec-proposal-meta flex flex-wrap items-center gap-2">
                    <Show when={props.requirementApproved}>
                      <span class="approved justify-self-start inline-flex items-center py-0.5 px-2 rounded-pill text-success bg-success-soft font-sans text-[11px] font-semibold leading-[1.3]">
                        {t("common.chatApproved")}
                      </span>
                    </Show>
                    <Show when={props.entry.requirementRevisionId && !props.requirementCurrent}>
                      <small class="spec-proposal-superseded text-ink-faint font-sans text-[11px] font-medium leading-[1.3] tracking-normal normal-case">
                        {t("common.chatSupersededRevision")}
                      </small>
                    </Show>
                    <FooterTime time={clock()} />
                  </div>
                  <Show when={isEpic() || !props.requirementVisible}>
                    <button
                      type="button"
                      class={[
                        "spec-proposal-cta border border-line-accent bg-accent text-river-deep hover:not-disabled:bg-river-deep hover:not-disabled:text-ink-inverse",
                        CTA_PILL_CLS,
                      ]}
                      disabled={props.pending}
                      onClick={() => props.onReviewRequirements()}
                    >
                      <CtaArrow
                        label={t(
                          isEpic()
                            ? "common.chatReviewEpic"
                            : props.createdTicketId || props.entry.payload["ticketId"]
                              ? "common.chatOpenSpec"
                              : "common.chatReviewCreateTicket",
                        )}
                      />
                    </button>
                  </Show>
                </footer>
              </article>
            </>
          );
        })()}
      </Match>
    </Switch>
  );
}
