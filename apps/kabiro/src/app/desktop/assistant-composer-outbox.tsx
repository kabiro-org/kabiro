import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import { readAttachmentContent } from "../../planning/attachments/composer";
import { t } from "../i18n/client";
import { Icon } from "../ui/icon";
import type { AssistantPanelModel, InterviewReplyTarget } from "./kabiro-view-models";

const OUTBOX_STORAGE_KEY = "kabiro:chat-outbox:v1";

type QueuedItem = { id: string; text: string; studioFocus?: StudioFocus | undefined };
type QueuedMap = Record<string, ReadonlyArray<QueuedItem>>;

function isQueuedItem(item: unknown): item is QueuedItem {
  return (
    Boolean(item) &&
    typeof item === "object" &&
    typeof (item as { id?: unknown }).id === "string" &&
    typeof (item as { text?: unknown }).text === "string"
  );
}

function readPersistedOutbox(): QueuedMap {
  try {
    const raw = localStorage.getItem(OUTBOX_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: QueuedMap = {};
    for (const [key, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const valid = list.filter(isQueuedItem);
      if (valid.length > 0) out[key] = valid;
    }
    return out;
  } catch {
    return {};
  }
}

function persistOutbox(map: QueuedMap): void {
  try {
    const cleaned: QueuedMap = {};
    for (const [key, list] of Object.entries(map)) {
      if (list.length > 0) cleaned[key] = list;
    }
    if (Object.keys(cleaned).length === 0) localStorage.removeItem(OUTBOX_STORAGE_KEY);
    else localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(cleaned));
  } catch {
    /* Outbox remains active in memory. */
  }
}

function createBrowserOnlineSignal() {
  const [browserOnline, setBrowserOnline] = createSignal(
    typeof navigator === "undefined" ? true : navigator.onLine !== false,
  );
  if (typeof window !== "undefined") {
    const onOnline = () => setBrowserOnline(true);
    const onOffline = () => setBrowserOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    onCleanup(() => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    });
  }
  return browserOnline;
}

export function conversationTextareaPlaceholder(
  model: AssistantPanelModel,
  replyTarget: InterviewReplyTarget | undefined,
): string {
  if (replyTarget) {
    if (replyTarget.question.type === "free-text") {
      return replyTarget.question.placeholder || t("desktop.writeYourAnswerPlaceholder");
    }
    return t("desktop.customAnswerPlaceholder");
  }
  if (model.assistantPending()) return t("desktop.queueNextMessagePlaceholder");
  return model.conversationPlaceholder();
}

export function createConversationOutbox(getModel: () => AssistantPanelModel) {
  const [queuedByThread, setQueuedByThread] = createSignal<QueuedMap>(readPersistedOutbox());
  const browserOnline = createBrowserOnlineSignal();
  const [dispatchingQueue, setDispatchingQueue] = createSignal(false);

  createEffect(queuedByThread, persistOutbox);

  const threadKey = () => getModel().assistantKey();
  const queuedMessages = () => queuedByThread()[threadKey()] ?? [];

  function removeQueued(id: string) {
    const key = threadKey();
    setQueuedByThread((previous) => ({
      ...previous,
      [key]: (previous[key] ?? []).filter((item) => item.id !== id),
    }));
  }

  function enqueue(text: string, focus: StudioFocus | undefined) {
    const key = threadKey();
    setQueuedByThread((previous) => ({
      ...previous,
      [key]: [
        ...(previous[key] ?? []),
        { id: crypto.randomUUID(), text, ...(focus ? { studioFocus: focus } : {}) },
      ],
    }));
  }

  function restoreBatch(key: string, batch: ReadonlyArray<QueuedItem>) {
    setQueuedByThread((previous) => ({
      ...previous,
      [key]: [...batch, ...(previous[key] ?? [])],
    }));
  }

  function flushBatch(key: string, send: NonNullable<AssistantPanelModel["sendProjectMessage"]>) {
    const batch = queuedByThread()[key] ?? [];
    if (batch.length === 0) return;
    const combinedText = batch.map((item) => item.text).join("\n\n");
    const queuedFocus = batch[batch.length - 1]?.studioFocus;
    setDispatchingQueue(true);
    setQueuedByThread((previous) => ({
      ...previous,
      [key]: (previous[key] ?? []).slice(batch.length),
    }));
    void send(combinedText, queuedFocus)
      .then((sent) => {
        if (sent === false) restoreBatch(key, batch);
      })
      .catch(() => {
        // Restore at front of outbox if dispatch failed before admission.
        restoreBatch(key, batch);
      })
      .finally(() => {
        setDispatchingQueue(false);
      });
  }

  // Offline-first outbox & Linear immediacy: flush the next queued message as soon as online and idle.
  createEffect(
    () =>
      [
        browserOnline(),
        getModel().assistantPending(),
        getModel().assistantContextLoading(),
        dispatchingQueue(),
        threadKey(),
        queuedMessages().length,
      ] as const,
    ([online, pending, loading, dispatching, key, count]) => {
      const send = getModel().sendProjectMessage;
      if (!online || pending || loading || count === 0 || dispatching || !send) return;
      flushBatch(key, send);
    },
  );

  return { browserOnline, queuedMessages, removeQueued, enqueue };
}

export function QueuedMessagesStrip(props: {
  messages: readonly QueuedItem[];
  online: boolean;
  onRemove: (id: string) => void;
}) {
  return (
    <Show when={props.messages.length > 0}>
      <div
        class="chat-queued-strip grid gap-1 mb-1.5 py-1.5 px-2.5 border border-line-accent rounded-sm bg-[color-mix(in_srgb,var(--material-accent)_65%,var(--material-card))]"
        role="status"
        aria-label={t("desktop.queuedMessagesAria")}
      >
        <span class="chat-queued-badge text-river-deep font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.04em] uppercase">
          {props.online ? t("desktop.queuedSendsNext") : t("desktop.offlineSendsOnline")}
        </span>
        <ul class="chat-queued-list grid gap-1 m-0 p-0 list-none">
          <For each={props.messages} keyed={(item) => item.id}>
            {(item) => (
              <li class="chat-queued-item flex items-center justify-between gap-2 text-xs text-ink">
                <span class="chat-queued-text min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                  {item().text}
                </span>
                <button
                  type="button"
                  class="chat-queued-remove inline-grid place-items-center flex-none size-5 min-h-0 p-0 border-0 rounded-xs bg-transparent text-ink-muted cursor-pointer hover:bg-chrome-hover hover:text-ink [&_svg]:size-3"
                  aria-label={t("desktop.removeQueuedMessageAria")}
                  data-tip={t("desktop.removeFromQueueTip")}
                  data-tip-speed="quick"
                  onClick={() => props.onRemove(item().id)}
                >
                  <Icon name="close" />
                </button>
              </li>
            )}
          </For>
        </ul>
      </div>
    </Show>
  );
}

function readMessageFromForm(form: HTMLFormElement) {
  const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
  const text = input ? readAttachmentContent(input).trim() : "";
  return { input, text };
}

export function enqueueSubmittedMessage(
  form: HTMLFormElement,
  model: AssistantPanelModel,
  enqueue: (text: string, focus: StudioFocus | undefined) => void,
): void {
  const { input, text } = readMessageFromForm(form);
  if (!text) return;
  enqueue(text, model.activeStudioFocus?.());
  form.reset();
  if (input) {
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

export async function submitInterviewReply(
  form: HTMLFormElement,
  model: AssistantPanelModel,
  target: InterviewReplyTarget,
  onClearReplyTarget?: () => void,
): Promise<void> {
  const { text: customText } = readMessageFromForm(form);
  if (!customText && target.selectedOptionIds.length === 0) return;
  onClearReplyTarget?.();
  form.reset();
  const selectedOptionIds =
    target.question.type === "single-select" && customText ? [] : target.selectedOptionIds;
  await model.submitInterviewAnswer(target.entryID, target.question, {
    selectedOptionIds,
    customText,
  });
}
