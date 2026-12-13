import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { MARKDOWN_BODY_CLASS } from "../../agents/conversations/conversation-components";
import {
  ASSISTANT_BUBBLE_BASE,
  BUBBLE_TIME_CLASS,
  formatChatClock,
  MessageCopy,
  USER_BUBBLE_BASE,
  USER_BUBBLE_SURFACE,
  USER_MARKDOWN_BODY_CLASS,
} from "../../agents/conversations/conversation-message-parts";
import type {
  PersonalCodingMessage,
  PersonalCodingPendingForm,
  PersonalCodingSpace,
} from "../../coding/workspace/contracts";
import {
  type PersonalCodingFormAnswer,
  PersonalCodingFormCard,
} from "../../coding/workspace/personal-coding-form-card";
import { markdownHTML } from "../../planning/editor/client";
import { type TranslationKey, t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import { Icon } from "../ui/icon";
import { followConversation } from "./assistant-interaction";
import { StudioFocusChip } from "./studio-focus-chip";
import { spaceIconFor } from "./window-header";

function formatEpochClock(raw: number | undefined): string {
  if (!raw) return "";
  const ms = raw < 10_000_000_000 ? raw * 1_000 : raw;
  return formatChatClock(new Date(ms).toISOString());
}

export function ScrollToBottomFab(props: {
  visible: boolean;
  unreadCount: number;
  onClick: () => void;
}) {
  return (
    <Show when={props.visible}>
      <button
        type="button"
        class="chat-scroll-bottom-fab absolute right-3 bottom-2.5 z-[3] inline-flex items-center justify-center gap-1 min-w-8 h-8 max-[760px]:min-w-11 max-[760px]:h-11 pointer-coarse:min-w-11 pointer-coarse:h-11 px-2 rounded-pill border border-glass-border-strong bg-popover [backdrop-filter:var(--backdrop-chrome)] text-ink shadow-control cursor-pointer transition-[background-color,border-color,transform] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-chrome-hover active:scale-95"
        aria-label={t("desktop.scrollToBottomAria")}
        onClick={props.onClick}
      >
        <Show when={props.unreadCount > 0}>
          <span class="inline-flex h-4 min-w-4 items-center justify-center rounded-pill bg-river-deep px-1 font-mono text-[10px] font-semibold leading-none text-ink-inverse">
            {props.unreadCount > 99 ? "99+" : props.unreadCount}
          </span>
        </Show>
        <span
          class="inline-grid place-items-center text-ink-muted [&_svg]:size-3.5 [&_svg]:-rotate-90"
          aria-hidden="true"
        >
          <Icon name="arrow-left" />
        </span>
      </button>
    </Show>
  );
}

const CODING_EMPTY_KEYS: Record<PersonalCodingSpace, readonly [TranslationKey, TranslationKey]> = {
  system: ["desktop.codingEmptySystemTitle", "desktop.codingEmptySystemBody"],
  agents: ["desktop.codingEmptyAgentsTitle", "desktop.codingEmptyAgentsBody"],
  ide: ["desktop.codingEmptyIdeTitle", "desktop.codingEmptyIdeBody"],
};

function toolStatusVisual(status: PersonalCodingMessage["tools"][number]["status"]) {
  if (status === "error") return { cls: "flex-none text-danger font-semibold", glyph: "!" };
  if (status === "running" || status === "pending")
    return { cls: "flex-none text-river-deep", glyph: "●" };
  return { cls: "flex-none text-success", glyph: "✓" };
}

function ToolProgressDisclosure(props: { tools: PersonalCodingMessage["tools"] }) {
  const [expanded, setExpanded] = createSignal(false);
  const count = () => props.tools.length;
  const activeTool = () =>
    [...props.tools]
      .reverse()
      .find((tool) => tool.status === "running" || tool.status === "pending");
  const hasError = () => props.tools.some((tool) => tool.status === "error");
  const latestTool = () => activeTool() ?? props.tools[props.tools.length - 1];
  const latestLabel = () => latestTool()?.title || latestTool()?.name || "";
  const stepsLabel = () =>
    count() === 1
      ? t("desktop.codingToolStepsOne")
      : t("desktop.codingToolStepsOther", { count: count() });
  const isActive = () => Boolean(activeTool());

  return (
    <div class="agent-activity-group flex flex-col gap-0.5 min-w-0 w-full mt-1.5">
      <button
        type="button"
        aria-expanded={expanded() ? "true" : "false"}
        class="inline-flex items-center gap-1.5 w-full min-h-6 max-[760px]:min-h-10 pointer-coarse:min-h-10 py-0.5 px-1.5 rounded-xs border-0 bg-transparent text-[11.5px] font-normal text-ink-faint cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-standard hover:bg-card-hover/60 hover:text-ink-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span
          class={`flex-none text-[10px] text-ink-faint transition-transform duration-[var(--duration-fast)] ${
            expanded() ? "rotate-90" : ""
          }`}
          aria-hidden="true"
        >
          ▸
        </span>
        <Show
          when={isActive()}
          fallback={
            <span
              class={`flex-none text-[11px] leading-none font-semibold ${
                hasError() ? "text-danger" : "text-success"
              }`}
              aria-hidden="true"
            >
              {hasError() ? "!" : "✓"}
            </span>
          }
        >
          <span
            class="size-1.5 flex-none rounded-full bg-river-deep animate-pulse"
            aria-hidden="true"
          />
        </Show>
        <span class={`flex-none ${isActive() ? "text-shimmer font-medium" : ""}`}>
          {isActive() ? `${t("desktop.sessionStateWorking")} · ${stepsLabel()}` : stepsLabel()}
        </span>
        <Show when={latestLabel()}>
          {(label) => (
            <>
              <span class="flex-none text-ink-faint" aria-hidden="true">
                ·
              </span>
              <span class="min-w-0 truncate font-mono text-[11px] text-ink-faint">{label()}</span>
            </>
          )}
        </Show>
      </button>

      <Show when={expanded()}>
        <ul class="m-0 ml-3 mb-1 flex flex-col gap-1 list-none rounded-xs border-l-2 border-l-line-default bg-code/75 py-1.5 px-2.5">
          <For each={props.tools}>
            {(tool) => {
              const visual = toolStatusVisual(tool.status);
              return (
                <li class="flex items-center gap-1.5 min-w-0 font-mono text-[11px] text-ink-muted">
                  <span class={visual.cls} aria-hidden="true">
                    {visual.glyph}
                  </span>
                  <span class="min-w-0 truncate text-ink">{tool.title || tool.name}</span>
                  <Show when={tool.filePath && tool.filePath !== tool.title}>
                    {(path) => (
                      <span class="min-w-0 truncate text-[10.5px] text-ink-faint">{path()}</span>
                    )}
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </div>
  );
}

function AssistantMessageArticle(props: { message: PersonalCodingMessage; grouped?: boolean }) {
  const clock = () => formatEpochClock(props.message.createdAt);
  return (
    <>
      <Show when={props.message.tools.length > 0}>
        <ToolProgressDisclosure tools={props.message.tools} />
      </Show>
      <Show when={props.message.text}>
        <article
          class={`${ASSISTANT_BUBBLE_BASE}${props.grouped || props.message.tools.length > 0 ? " mt-1" : " mt-2.5"}`}
          title={clock() || undefined}
        >
          <div class={MARKDOWN_BODY_CLASS} innerHTML={markdownHTML(props.message.text)} />
          <Show when={clock()}>{(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}</Show>
          <MessageCopy text={props.message.text} scope={props.message.id} user={false} />
        </article>
      </Show>
    </>
  );
}

export function PersonalCodingThread(props: {
  ref?: ((el: HTMLDivElement) => void) | undefined;
  sessionKey?: string | undefined;
  space: PersonalCodingSpace;
  messages: readonly PersonalCodingMessage[];
  queuedCount?: number | undefined;
  isAvailable?: boolean | undefined;
  shippedResult: { ticketId: string; branch: string } | null;
  isWorking: boolean;
  pendingForm?: PersonalCodingPendingForm | null | undefined;
  formSubmitting?: boolean | undefined;
  onReplyForm?:
    | ((form: PersonalCodingPendingForm, answer: PersonalCodingFormAnswer) => void)
    | undefined;
  onCancelForm?: ((form: PersonalCodingPendingForm, message?: string) => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
}) {
  const emptyKeys = () => CODING_EMPTY_KEYS[props.space];
  const hasQueuedWhileWaking = () => (props.queuedCount ?? 0) > 0 && props.isAvailable === false;
  const [atBottom, setAtBottom] = createSignal(true);
  const [unreadWhileScrolled, setUnreadWhileScrolled] = createSignal(0);
  let scroller: ReturnType<typeof followConversation> | undefined;
  let lastCount = 0;

  onCleanup(() => scroller?.dispose());

  createChangeEffect(
    () => props.sessionKey ?? props.space,
    () => {
      lastCount = props.messages.length;
      setUnreadWhileScrolled(0);
      setAtBottom(true);
      scroller?.reset();
    },
  );

  createChangeEffect(
    () => props.messages.length,
    (count) => {
      if (atBottom()) {
        setUnreadWhileScrolled(0);
      } else if (count > lastCount) {
        setUnreadWhileScrolled((prev) => prev + (count - lastCount));
      }
      lastCount = count;
    },
  );

  const hasActiveToolStep = createMemo(() => {
    const last = props.messages[props.messages.length - 1];
    return Boolean(
      last?.role === "assistant" &&
        last.tools.some((tool) => tool.status === "running" || tool.status === "pending"),
    );
  });

  return (
    <div class="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={(el) => {
          props.ref?.(el);
          scroller?.dispose();
          scroller = followConversation(el, {
            onAtBottomChange: (next) => {
              setAtBottom(next);
              if (next) setUnreadWhileScrolled(0);
            },
          });
        }}
        class="agent-messages conversation-history flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto overflow-x-hidden overscroll-y-contain pt-2.5 px-2.5 pb-3.5 [scrollbar-gutter:stable] [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent]"
      >
        <Show when={props.shippedResult}>
          {(shipped) => (
            <div class="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle bg-success-surface px-3 py-1.5 text-xs text-[var(--color-success)]">
              <span class="font-medium">
                {t("desktop.workspaceShippedReview")} ({shipped().branch})
              </span>
              <Show when={props.onOpenTicket}>
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-river-deep hover:underline"
                  onClick={() => props.onOpenTicket?.(shipped().ticketId)}
                >
                  {t("desktop.openTicket")} →
                </button>
              </Show>
            </div>
          )}
        </Show>

        <Show
          when={props.messages.length > 0 || hasQueuedWhileWaking() || Boolean(props.pendingForm)}
          fallback={
            <div class="my-auto flex flex-col items-center justify-center gap-2 text-center px-4 py-8">
              <span class="inline-grid place-items-center size-9 rounded-full bg-accent text-river-deep [&_svg]:size-4">
                <Icon name={spaceIconFor(props.space)} />
              </span>
              <h3 class="m-0 text-sm font-semibold text-ink">{t(emptyKeys()[0])}</h3>
              <p class="m-0 max-w-xs text-xs text-ink-muted leading-relaxed">{t(emptyKeys()[1])}</p>
            </div>
          }
        >
          <For each={props.messages} keyed={(msg) => msg.id}>
            {(msg, idx) => {
              const grouped = () => idx() > 0 && props.messages[idx() - 1]?.role === msg().role;
              const userClock = () => formatEpochClock(msg().createdAt);
              return (
                <Show
                  when={msg().role === "user"}
                  fallback={<AssistantMessageArticle message={msg()} grouped={grouped()} />}
                >
                  <article
                    class={`${USER_BUBBLE_BASE}${grouped() ? " mt-0.5" : " mt-2.5"}`}
                    title={userClock() || undefined}
                  >
                    <div class={USER_BUBBLE_SURFACE}>
                      <Show when={msg().studioFocus}>
                        {(focus) => <StudioFocusChip focus={focus()} inline />}
                      </Show>
                      <div class={USER_MARKDOWN_BODY_CLASS} innerHTML={markdownHTML(msg().text)} />
                      <Show when={userClock()}>
                        {(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}
                      </Show>
                    </div>
                    <MessageCopy text={msg().text} scope={msg().id} user />
                  </article>
                </Show>
              );
            }}
          </For>

          <Show
            when={
              props.pendingForm && props.onReplyForm && props.onCancelForm
                ? props.pendingForm
                : undefined
            }
          >
            {(form) => (
              <PersonalCodingFormCard
                form={form()}
                submitting={props.formSubmitting}
                onReply={(answer) => props.onReplyForm?.(form(), answer)}
                onCancel={(message) => props.onCancelForm?.(form(), message)}
              />
            )}
          </Show>

          <Show when={hasQueuedWhileWaking() && !props.isWorking}>
            <div
              class="agent-message assistant is-working-bubble inline-flex items-center gap-2 self-start mt-2 px-1 py-0.5 text-xs"
              role="status"
              aria-busy="true"
            >
              <span class="text-shimmer font-medium">{t("desktop.workspaceWaking")}</span>
            </div>
          </Show>

          <Show when={props.isWorking && !hasActiveToolStep()}>
            <div
              class="agent-message assistant is-working-bubble inline-flex items-center gap-2 self-start mt-2 px-1 py-0.5 text-xs"
              role="status"
              aria-busy="true"
            >
              <span class="text-shimmer font-medium">{t("desktop.workspaceWorking")}</span>
            </div>
          </Show>
        </Show>
      </div>
      <ScrollToBottomFab
        visible={!atBottom()}
        unreadCount={unreadWhileScrolled()}
        onClick={() => scroller?.scrollToBottom("smooth")}
      />
    </div>
  );
}
