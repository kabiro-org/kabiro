import { createMemo, For, Show } from "solid-js";
import type { AgentMessage } from "../../agents/agent/contracts";
import {
  ChangeAgentActivityGroup,
  MARKDOWN_BODY_CLASS,
} from "../../agents/conversations/conversation-components";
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
import { Icon } from "../ui/icon";
import { ChatScrollViewport } from "./assistant-composer-shared";
import { StudioFocusChip } from "./studio-focus-chip";
import { spaceIconFor } from "./window-header";

function formatEpochClock(raw: number | undefined): string {
  if (!raw) return "";
  const ms = raw < 10_000_000_000 ? raw * 1_000 : raw;
  return formatChatClock(new Date(ms).toISOString());
}

const CODING_EMPTY_KEYS: Record<PersonalCodingSpace, readonly [TranslationKey, TranslationKey]> = {
  system: ["desktop.codingEmptySystemTitle", "desktop.codingEmptySystemBody"],
  agents: ["desktop.codingEmptyAgentsTitle", "desktop.codingEmptyAgentsBody"],
  ide: ["desktop.codingEmptyIdeTitle", "desktop.codingEmptyIdeBody"],
};

type PersonalThreadDisplayItem =
  | { kind: "message"; id: string; message: PersonalCodingMessage; grouped: boolean }
  | { kind: "activity-group"; id: string; messages: AgentMessage[] };

function normalizeToolStatus(status: string): NonNullable<AgentMessage["activity"]>["status"] {
  if (
    status === "pending" ||
    status === "streaming" ||
    status === "running" ||
    status === "completed" ||
    status === "error"
  ) {
    return status;
  }
  return "completed";
}

function personalToolToAgentMessage(
  message: PersonalCodingMessage,
  tool: PersonalCodingMessage["tools"][number],
  index: number,
): AgentMessage {
  const detail =
    tool.title && tool.filePath && tool.filePath !== tool.title
      ? `${tool.title} · ${tool.filePath}`
      : (tool.title ?? tool.filePath);
  return {
    id: `${message.id}:tool:${index}`,
    role: "tool",
    text: "",
    at: message.createdAt ?? 0,
    activity: {
      name: tool.name,
      status: normalizeToolStatus(tool.status),
      ...(detail ? { detail } : {}),
      ...(tool.filePath ? { navigation: { path: tool.filePath } } : {}),
    },
  };
}

/**
 * Groups consecutive assistant tool calls across adjacent turns into one single
 * `ChangeAgentActivityGroup`, matching the Ticket Build chat experience.
 */
function buildPersonalThreadItems(
  messages: readonly PersonalCodingMessage[],
): PersonalThreadDisplayItem[] {
  const items: PersonalThreadDisplayItem[] = [];
  let pendingTools: AgentMessage[] = [];
  let lastBubbleRole: PersonalCodingMessage["role"] | undefined;
  const flushTools = () => {
    const first = pendingTools[0];
    if (!first) return;
    items.push({
      kind: "activity-group",
      id: `activity-group:${first.id}`,
      messages: pendingTools,
    });
    pendingTools = [];
  };
  for (const message of messages) {
    if (message.role === "user") {
      flushTools();
      items.push({
        kind: "message",
        id: message.id,
        message,
        grouped: lastBubbleRole === "user",
      });
      lastBubbleRole = "user";
      continue;
    }
    if (message.tools.length > 0) {
      pendingTools.push(
        ...message.tools.map((tool, index) => personalToolToAgentMessage(message, tool, index)),
      );
    }
    if (message.text.trim()) {
      const hadPrecedingTools = pendingTools.length > 0;
      flushTools();
      items.push({
        kind: "message",
        id: message.id,
        message,
        grouped: lastBubbleRole === "assistant" || hadPrecedingTools,
      });
      lastBubbleRole = "assistant";
    }
  }
  flushTools();
  return items;
}

function AssistantMessageArticle(props: { message: PersonalCodingMessage; grouped?: boolean }) {
  const clock = () => formatEpochClock(props.message.createdAt);
  return (
    <article
      class={`${ASSISTANT_BUBBLE_BASE}${props.grouped ? " mt-1" : " mt-2.5"}`}
      title={clock() || undefined}
    >
      <div class={MARKDOWN_BODY_CLASS} innerHTML={markdownHTML(props.message.text)} />
      <Show when={clock()}>{(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}</Show>
      <MessageCopy text={props.message.text} scope={props.message.id} user={false} />
    </article>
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

  const hasActiveToolStep = createMemo(() => {
    const last = props.messages[props.messages.length - 1];
    return Boolean(
      last?.role === "assistant" &&
        last.tools.some((tool) => tool.status === "running" || tool.status === "pending"),
    );
  });
  const displayItems = createMemo(() => buildPersonalThreadItems(props.messages));

  return (
    <ChatScrollViewport
      resetKey={props.sessionKey ?? props.space}
      itemCount={props.messages.length}
      ref={props.ref}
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
        <For each={displayItems()} keyed={(item) => item.id}>
          {(item) => {
            const messageEntry = () => {
              const current = item();
              return current.kind === "message" ? current : undefined;
            };
            const activityEntry = () => {
              const current = item();
              return current.kind === "activity-group" ? current : undefined;
            };
            return (
              <Show
                when={messageEntry()}
                fallback={
                  <Show when={activityEntry()}>
                    {(activity) => (
                      <div class="mt-1.5 w-full min-w-0">
                        <ChangeAgentActivityGroup
                          messages={activity().messages}
                          stopped={!props.isWorking}
                        />
                      </div>
                    )}
                  </Show>
                }
              >
                {(entry) => {
                  const msg = () => entry().message;
                  const grouped = () => entry().grouped;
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
                          <div
                            class={USER_MARKDOWN_BODY_CLASS}
                            innerHTML={markdownHTML(msg().text)}
                          />
                          <Show when={userClock()}>
                            {(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}
                          </Show>
                        </div>
                        <MessageCopy text={msg().text} scope={msg().id} user />
                      </article>
                    </Show>
                  );
                }}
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
    </ChatScrollViewport>
  );
}
