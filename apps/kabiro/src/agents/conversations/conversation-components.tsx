import { createMemo, createSignal, For, Match, Show, Switch, untrack } from "solid-js";
import {
  type ConversationEntry,
  type InterviewQuestion,
  interviewAnswerInput,
  interviewQuestionInput,
} from "#domain/conversation";
import { asRecord } from "#domain/schema-primitives";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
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

const ROW_CLS =
  "grid w-full grid-cols-[12px_minmax(0,1fr)_auto] items-center gap-1.5 min-h-6 max-[760px]:min-h-10 pointer-coarse:min-h-10 py-0.5 px-1.5 rounded-xs cursor-pointer hover:bg-card-hover/60 focus-visible:outline-2 focus-visible:outline-river-deep focus-visible:outline-offset-1 [&>svg]:size-3 [&>svg]:-rotate-90";
const NOTE_CLS =
  "activity-truncation mt-2 mb-0 mx-0 text-ink-muted text-xs leading-[var(--leading-body)]";
const PRE_CLS =
  "max-h-60 overflow-auto text-ink font-mono text-sm leading-[var(--leading-body)] whitespace-pre-wrap [overflow-wrap:anywhere]";
const NAV_CLS =
  "p-1 border-transparent rounded-xs bg-transparent shadow-none text-xs translate-none hover:not-disabled:bg-accent max-[760px]:min-h-11 pointer-coarse:min-h-11";
const OPTION_TEXT_CLS =
  "[&_strong]:text-sm [&_strong]:font-medium [&_small]:text-ink-muted [&_small]:font-sans [&_small]:text-xs [&_small]:font-normal [&_small]:leading-[1.4] [&_small]:tracking-normal [&_small]:normal-case";
const INTERVIEW_OPTIONS_CLS = `interview-options grid min-w-0 -mx-3 mt-1 mb-0 p-0 border-0 border-t border-line-subtle/80 divide-y divide-line-subtle/75 gap-0 [&>label]:grid [&>label]:grid-cols-[auto_minmax(0,1fr)] [&>label]:items-start [&>label]:gap-2 [&>label]:py-2 [&>label]:px-3 [&>label]:border-0 [&>label]:rounded-none [&>label]:bg-transparent [&>label]:cursor-pointer [&>label]:transition-colors [&>label]:duration-[var(--duration-fast)] [&>label:hover]:bg-river-soft/45 [&>label]:font-[inherit] [&>label]:tracking-normal [&>label]:normal-case max-[760px]:[&>label]:min-w-11 max-[760px]:[&>label]:min-h-11 pointer-coarse:[&>label]:min-w-11 pointer-coarse:[&>label]:min-h-11 [&_input]:size-[0.9rem] [&_input]:mt-0.5 [&_input]:mb-0 [&_input]:mx-0 [&_input]:p-0 [&_input]:accent-river-deep [&>label>span]:grid [&>label>span]:gap-0.5 [&>label>span]:text-sm ${OPTION_TEXT_CLS}`;
const CARD_BASE =
  "agent-message assistant group/msg relative min-w-0 shrink-0 grid box-border max-w-[90%] self-start first:mt-0 px-3 text-ink animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";
const PANEL_CLS = `${CARD_BASE} w-[90%] gap-1.5 py-2.5 border border-line-subtle rounded-[14px_14px_14px_4px] bg-subpane transition-[border-color] duration-[var(--duration-fast)] ease-standard hover:border-line-default`;
const CTA_BASE =
  "inline-flex cursor-pointer items-center gap-1 rounded-pill px-2.5 py-1 font-sans text-xs font-semibold leading-[1.3] transition-[background-color,color,border-color] duration-[var(--duration-fast)] ease-standard max-[760px]:min-h-10 pointer-coarse:min-h-10 border";
const CTA_ACCENT =
  "border-line-accent bg-accent text-river-deep hover:not-disabled:bg-river-deep hover:not-disabled:text-ink-inverse";
const CTA_MUTED =
  "border-line-subtle bg-transparent text-ink hover:border-line-accent hover:bg-accent hover:text-river-deep";
const COLLAPSIBLE_ERROR_TOOLS = new Set(["glob", "grep", "read", "list", "search"]);
const PULSE_CLS =
  "bg-river-deep shadow-[var(--shadow-accent-ring)] animate-[activity-pulse_var(--duration-activity)_var(--ease-standard)_infinite] motion-reduce:animate-none";
const INDICATOR_CLS: Record<string, string> = {
  completed: "bg-success shadow-[var(--shadow-success-ring)]",
  running: PULSE_CLS,
  streaming: PULSE_CLS,
  error: "bg-danger",
};
const STATUS_KEY = {
  completed: "common.done",
  error: "common.chatActivityFailed",
  pending: "common.chatActivityQueued",
  running: "common.chatActivityRunning",
  streaming: "common.chatActivityRunning",
} as const;
const GATE_META = {
  "ready-for-review": [
    "bg-success shadow-[var(--shadow-success-ring)]",
    "common.chatGateReadyForReview",
    "common.chatGateActionReview",
    true,
  ],
  "needs-reply": ["bg-warning", "common.chatGateNeedsReply", "common.chatGateActionReply", true],
  blocked: ["bg-danger", "common.chatGateBlocked", "common.openTicket", false],
  delivered: ["bg-success", "common.chatGateDelivered", "common.openTicket", false],
} as const;

type WorkerBroadcastGate = keyof typeof GATE_META;
type QuickAnswer = { selectedOptionIds: string[]; customText: string };
type CardProps = {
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
  onQuickAnswer?: ((question: InterviewQuestion, answer: QuickAnswer) => void) | undefined;
  onResume(): void;
  requirementVisible: boolean;
  createdTicketId?: string | undefined;
  onReviewRequirements(): void;
  resolveTicketTitle?: ((ticketId: string) => string | undefined) | undefined;
  onOpenBroadcast?: ((ticketId: string, gate: WorkerBroadcastGate) => void) | undefined;
  onCitation(citation: ConversationEntry["citations"][number]): void;
};

const trimStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export function conversationQuestion(entry: ConversationEntry): InterviewQuestion | undefined {
  const parsed = interviewQuestionInput.safeParse(entry.payload["question"]);
  return parsed.success ? parsed.data : undefined;
}

const CtaButton = (p: {
  label: string;
  class?: string;
  accent?: boolean | undefined;
  disabled?: boolean | undefined;
  onClick: () => void;
}) => (
  <button
    type="button"
    class={[p.class, CTA_BASE, p.accent ? CTA_ACCENT : CTA_MUTED]}
    disabled={p.disabled}
    onClick={p.onClick}
  >
    <span>{p.label}</span>
    <span aria-hidden="true">→</span>
  </button>
);

const OptionLabel = (p: { label: string; description?: string }) => (
  <>
    <strong>
      <InlineCodeText text={p.label} />
    </strong>
    <Show when={p.description}>
      <small>
        <InlineCodeText text={p.description ?? ""} />
      </small>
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
              class={[
                "agent-activity-heading leading-[1.25] [&>svg]:text-ink-faint group-data-[open]/activity:[&>svg]:rotate-0",
                ROW_CLS,
                status() === "error" && "bg-danger-surface",
              ]}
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
                    INDICATOR_CLS[status() ?? ""] ?? "bg-ink-faint",
                  ]}
                  aria-hidden="true"
                />
                {t(
                  status() === "interrupted"
                    ? "common.chatActivityInterrupted"
                    : STATUS_KEY[activity().status],
                )}
              </span>
            </CollapsibleTrigger>
            <CollapsiblePanel class="agent-activity-content mt-0.5 mb-1 ml-3 py-1.5 px-2.5 rounded-xs border border-line-subtle bg-code/80">
              <Show when={status() === "interrupted"}>
                <p class={NOTE_CLS} role="note">
                  {t("common.chatActivityInterruptedNote")}
                </p>
              </Show>
              <Show when={activity().navigation && props.onNavigate}>
                <div class="agent-activity-navigation flex flex-wrap gap-y-1 gap-x-3 mb-1.5">
                  <Button
                    variant="quiet"
                    size="md"
                    class={NAV_CLS}
                    onClick={() => props.onNavigate?.(props.message, "file")}
                  >
                    {t("common.chatOpenFileInIde")}
                  </Button>
                  <Show when={activity().navigation?.diff}>
                    <Button
                      variant="quiet"
                      size="md"
                      class={NAV_CLS}
                      onClick={() => props.onNavigate?.(props.message, "diff")}
                    >
                      {t("common.chatOpenRecordedDiff")}
                    </Button>
                  </Show>
                </div>
              </Show>
              <pre class={["activity-command-full m-0", PRE_CLS]}>{props.message.text}</pre>
              <Show when={activity().detail}>
                <pre class={["activity-output mt-1.5 mb-0 mx-0", PRE_CLS]}>{activity().detail}</pre>
              </Show>
              <Show when={activity().truncated}>
                <p class={NOTE_CLS} role="note">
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
          class={[
            "activity-group-toggle border-0 text-ink-faint bg-transparent text-left font-[inherit] text-[11.5px] transition-[background-color,color] duration-[var(--duration-fast)] ease-standard hover:text-ink-muted [&>svg]:flex-none aria-expanded:[&>svg]:rotate-0",
            ROW_CLS,
          ]}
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
                    open ? next.add(m().id) : next.delete(m().id);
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

function MultiSelectForm(props: {
  options: ReturnType<typeof interviewOptions>["options"];
  customIds: readonly string[];
  pending: boolean;
  storageKey: string;
  onSubmit(ev: SubmitEvent): void;
  onQuickAnswer?: ((a: QuickAnswer) => void) | undefined;
}) {
  const [selected, setSelected] = createSignal<string[]>(
    untrack(() => {
      try {
        return interviewAnswerInput
          .parse(JSON.parse(localStorage.getItem(props.storageKey) ?? "null"))
          .selectedOptionIds.filter((id) => !props.customIds.includes(id));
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
        <For each={props.options} keyed={(o) => o.id}>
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
  );
}

function parseBroadcast(props: CardProps) {
  const wb = asRecord(props.entry.payload["workerBroadcast"]);
  const [ticketId, gate] = [trimStr(wb?.["ticketId"]), wb?.["gate"]];
  if (!ticketId || typeof gate !== "string" || !(gate in GATE_META)) return undefined;
  const raw = props.entry.body.trim();
  const sep = raw.indexOf(": ");
  const title =
    props.resolveTicketTitle?.(ticketId)?.trim() ||
    (sep > 0 ? raw.slice(0, sep).trim() : raw) ||
    ticketReference(ticketId);
  const summary = trimStr(wb?.["summary"]) || (sep > 0 ? raw.slice(sep + 2).trim() : "");
  const [dot, labelKey, actionKey, accent] = GATE_META[gate as WorkerBroadcastGate];
  const open = props.onOpenBroadcast;
  return {
    proposal: false,
    epic: false,
    gate: gate as WorkerBroadcastGate,
    dot,
    badge: t(labelKey),
    tag: ticketReference(ticketId),
    title,
    summary: summary && summary.toLowerCase() !== title.toLowerCase() ? summary : undefined,
    noteHTML: "",
    bodyHTML: "",
    cta: open && {
      cls: "worker-broadcast-cta",
      accent,
      disabled: false,
      label: t(actionKey),
      onClick: () => open(ticketId, gate as WorkerBroadcastGate),
    },
  };
}

function parseProposal(props: CardProps) {
  if (props.entry.kind !== "requirement") return undefined;
  const body = props.entry.body.trim();
  const ep = asRecord(props.entry.payload["epicProposal"]);
  const epic = asRecord(ep?.["epic"]);
  const epicTitle = trimStr(epic?.["title"]);
  const desc = epicTitle
    ? trimStr(epic?.["description"])
    : trimStr(asRecord(props.entry.payload["requirement"])?.["summary"]);
  const summary = epicTitle ? desc || body : desc || undefined;
  const showNote = Boolean(body && desc && body !== desc);
  const html = showNote || !summary ? markdownHTML(props.entry.body) : undefined;
  const count = epicTitle && Array.isArray(ep?.["members"]) ? ep["members"].length : 0;
  const ctaKey = ep
    ? "common.chatReviewEpic"
    : props.createdTicketId || props.entry.payload["ticketId"]
      ? "common.chatOpenSpec"
      : "common.chatReviewCreateTicket";
  return {
    proposal: true,
    epic: Boolean(ep),
    gate: undefined,
    dot: "",
    badge: t(ep ? "common.chatEpicProposal" : "common.chatSpecProposal"),
    tag: count
      ? `· ${formatPlural(count, { one: "common.ticketCountOne", other: "common.ticketCountOther" })}`
      : undefined,
    title:
      epicTitle ||
      (desc
        ? trimStr(asRecord(props.entry.payload["ticket"])?.["title"]) ||
          t("common.chatProposedSpecification")
        : undefined),
    summary,
    noteHTML: showNote ? (html ?? "") : "",
    bodyHTML: !summary ? (html ?? "") : "",
    cta:
      ep || !props.requirementVisible
        ? {
            cls: "spec-proposal-cta",
            accent: true,
            disabled: props.pending,
            label: t(ctaKey),
            onClick: () => props.onReviewRequirements(),
          }
        : undefined,
  };
}

export function ConversationEntryCard(props: CardProps) {
  const question = createMemo(() =>
    props.entry.kind === "question" ? conversationQuestion(props.entry) : undefined,
  );
  const panel = createMemo(() => parseBroadcast(props) ?? parseProposal(props));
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
                  <CtaButton
                    class="bg-subpane py-0.5 font-medium"
                    label={cit().source === "ticket" ? t("common.openTicket") : cit().label}
                    onClick={() => props.onCitation(cit())}
                  />
                </div>
              )}
            </Show>
          }
        />
      }
    >
      <Match when={panel()}>
        {(c) => (
          <>
            <Show when={c().noteHTML}>
              <article
                class={[ASSISTANT_BUBBLE_BASE, props.grouped ? "is-grouped mt-0.5" : "mt-2.5"]}
                tabindex="-1"
                title={clock() || undefined}
              >
                <div
                  class={["spec-proposal-commentary", MARKDOWN_BODY_CLASS]}
                  innerHTML={c().noteHTML}
                />
              </article>
            </Show>
            <article
              class={[
                PANEL_CLS,
                c().proposal
                  ? "conversation-requirement spec-proposal-card"
                  : "conversation-broadcast worker-broadcast-card",
                { "is-epic": c().epic },
                props.grouped || c().noteHTML ? "is-grouped mt-1" : "mt-2.5",
              ]}
              id={`conversation-entry-${props.entry.id}`}
              data-gate={c().gate}
              tabindex="-1"
              title={clock() || undefined}
            >
              <Show when={c().proposal}>
                <MessageCopy text={props.entry.body} scope={props.entry.id} />
              </Show>
              <header class="spec-proposal-top flex flex-wrap items-center gap-y-0.5 gap-x-2">
                <span
                  class={[
                    "inline-flex items-center gap-1.5 font-sans text-[11px] font-medium leading-[1.2] whitespace-nowrap [&>svg]:size-3 [&>svg]:flex-none",
                    c().proposal ? "spec-proposal-badge text-river-deep" : "text-ink-muted",
                  ]}
                  data-kind={c().proposal ? (c().epic ? "epic" : "spec") : undefined}
                >
                  <Show
                    when={c().proposal}
                    fallback={
                      <span
                        class={["size-1.5 flex-none rounded-full", c().dot]}
                        aria-hidden="true"
                      />
                    }
                  >
                    <Icon name={c().epic ? "epic" : "ticket"} />
                  </Show>
                  <span>{c().badge}</span>
                </span>
                <Show when={c().tag}>
                  <span
                    class={
                      c().proposal
                        ? "spec-proposal-count text-ink-faint font-sans text-[11px] font-medium whitespace-nowrap"
                        : "font-mono text-[10.5px] font-semibold text-river-deep"
                    }
                  >
                    {c().tag}
                  </span>
                </Show>
                <Show when={c().title}>
                  <h3 class="spec-proposal-title flex-[1_1_100%] mt-0.5 mb-0 mx-0 text-ink font-sans text-sm font-semibold leading-[1.35] [overflow-wrap:anywhere]">
                    {c().title}
                  </h3>
                </Show>
              </header>
              <Show
                when={c().summary}
                fallback={
                  <Show when={c().bodyHTML}>
                    <div class={MARKDOWN_BODY_CLASS} innerHTML={c().bodyHTML} />
                  </Show>
                }
              >
                <p class="spec-proposal-summary m-0 text-ink-muted text-xs leading-[1.5] [overflow-wrap:anywhere] line-clamp-3">
                  <InlineCodeText text={c().summary ?? ""} />
                </p>
              </Show>
              <footer class="spec-proposal-footer flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle/80 pt-1.5">
                <div class="spec-proposal-meta flex flex-wrap items-center gap-2">
                  <Show when={c().proposal && props.requirementApproved}>
                    <span class="approved inline-flex items-center py-0.5 px-2 rounded-pill text-success bg-success-soft font-sans text-[11px] font-semibold leading-[1.3]">
                      {t("common.chatApproved")}
                    </span>
                  </Show>
                  <Show
                    when={
                      c().proposal && props.entry.requirementRevisionId && !props.requirementCurrent
                    }
                  >
                    <small class="spec-proposal-superseded text-ink-faint font-sans text-[11px] font-medium tracking-normal normal-case">
                      {t("common.chatSupersededRevision")}
                    </small>
                  </Show>
                  <Show when={clock()} fallback={!c().proposal ? <span /> : undefined}>
                    <time class="font-sans text-[10px] tabular-nums text-ink-faint/80">
                      {clock()}
                    </time>
                  </Show>
                </div>
                <Show when={c().cta}>
                  {(cta) => (
                    <CtaButton
                      class={cta().cls}
                      accent={cta().accent}
                      disabled={cta().disabled}
                      label={cta().label}
                      onClick={cta().onClick}
                    />
                  )}
                </Show>
              </footer>
            </article>
          </>
        )}
      </Match>
      <Match when={question()}>
        {(q) => {
          const choices = createMemo(() => interviewOptions(q()));
          const msgHTML = createMemo(() => {
            const m = trimStr(props.entry.payload["message"]);
            return m ? markdownHTML(m, false, conversationCitationRefs(props.entry.citations)) : "";
          });
          const selectedIds = createMemo(() => new Set(props.selectedOptionIds ?? []));
          return (
            <>
              <article
                class={[
                  CARD_BASE,
                  "conversation-question gap-1.5 mt-2.5 py-2 border rounded-[16px_16px_16px_4px] bg-subpane",
                  props.answered
                    ? "is-answered w-fit border-line-subtle [&>p]:m-0 [&>p]:text-ink-muted [&>p]:text-sm [&>p]:leading-[var(--leading-body)] [&>strong]:text-sm [&>strong]:font-semibold [&>strong]:leading-[1.45]"
                    : "w-[90%] border-line-accent",
                ]}
                id={`conversation-entry-${props.entry.id}`}
                tabindex="-1"
                title={clock() || undefined}
              >
                <Show when={msgHTML()}>
                  {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: Parsed citation buttons handle keyboard activation; container delegates clicks. */}
                  <div
                    class={[MARKDOWN_BODY_CLASS, "text-ink-muted"]}
                    innerHTML={msgHTML()}
                    onClick={(ev) =>
                      delegateCitationClick(ev, props.entry.citations, props.onCitation)
                    }
                  />
                </Show>
                <strong>
                  <InlineCodeText text={props.entry.body} />
                </strong>
                <Switch
                  fallback={
                    <Button variant="quiet" size="md" onClick={() => props.onResume()}>
                      {t("common.chatContinueClarification")}
                    </Button>
                  }
                >
                  <Match when={props.answered}>
                    <Show when={choices().options.length > 0}>
                      <ul
                        class="interview-poll-frozen grid gap-1 mt-0.5 mb-0 mx-0 p-0 list-none"
                        aria-label={t("common.chatAnsweredOptionsAria")}
                      >
                        <For each={choices().options} keyed={(o) => o.id}>
                          {(o) => (
                            <li
                              class={[
                                "interview-poll-frozen-item flex items-baseline gap-1.5 text-xs",
                                selectedIds().has(o().id)
                                  ? "is-chosen text-ink font-medium"
                                  : "text-ink-faint",
                              ]}
                            >
                              <span
                                class="interview-poll-check flex-none text-river-deep text-xs"
                                aria-hidden="true"
                              >
                                {selectedIds().has(o().id) ? "✓" : "○"}
                              </span>
                              <span>
                                <InlineCodeText text={o().label} />
                              </span>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                    <Show when={clock()}>
                      <time class={BUBBLE_TIME_CLASS}>{clock()}</time>
                    </Show>
                  </Match>
                  <Match
                    when={
                      props.canAnswer && q().type === "single-select"
                        ? props.onQuickAnswer
                        : undefined
                    }
                  >
                    {(quick) => (
                      <div class="interview-quick-choices -mx-3 -mb-2 mt-1 border-t border-line-subtle/80">
                        <fieldset
                          class={`interview-choice-chips flex flex-col divide-y divide-line-subtle/75 m-0 p-0 border-0 ${OPTION_TEXT_CLS}`}
                          aria-label={t("common.chatAnswerOptionsAria")}
                        >
                          <For each={choices().options} keyed={(o) => o.id}>
                            {(o) => (
                              <button
                                type="button"
                                class="interview-choice-chip flex items-center justify-between gap-2 w-full py-2 px-3 max-[760px]:min-h-11 pointer-coarse:min-h-11 border-0 rounded-none bg-transparent text-ink text-left cursor-pointer transition-colors duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-river-soft/55 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus last:rounded-b-[14px]"
                                disabled={props.pending}
                                onClick={() =>
                                  quick()(q(), { selectedOptionIds: [o().id], customText: "" })
                                }
                              >
                                <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                                  <OptionLabel label={o().label} description={o().description} />
                                </span>
                                <span
                                  class="flex-none text-xs text-river-deep/70"
                                  aria-hidden="true"
                                >
                                  →
                                </span>
                              </button>
                            )}
                          </For>
                        </fieldset>
                      </div>
                    )}
                  </Match>
                  <Match when={props.canAnswer && q().type === "multi-select"}>
                    <MultiSelectForm
                      options={choices().options}
                      customIds={choices().customOptionIds}
                      pending={props.pending}
                      storageKey={props.answerStorageKey}
                      onSubmit={(ev) => props.onAnswer(ev, q())}
                      onQuickAnswer={
                        props.onQuickAnswer ? (a) => props.onQuickAnswer?.(q(), a) : undefined
                      }
                    />
                  </Match>
                  <Match when={props.canAnswer && q().type === "free-text"}>{null}</Match>
                </Switch>
                <MessageCopy
                  text={[String(props.entry.payload["message"] ?? ""), props.entry.body]
                    .filter(Boolean)
                    .join("\n\n")}
                  scope={props.entry.id}
                />
              </article>
              <Show when={props.answered && props.answerSummary}>
                <ChatMessageBubble
                  sender="user"
                  text={props.answerSummary ?? ""}
                  id={`conversation-entry-${props.entry.id}-answer`}
                  copyScope={`${props.entry.id}:answer`}
                  actorLabel={t("common.chatYourAnswer")}
                  articleClass="is-poll-answer mt-1.5"
                  showTime={false}
                />
              </Show>
            </>
          );
        }}
      </Match>
    </Switch>
  );
}
