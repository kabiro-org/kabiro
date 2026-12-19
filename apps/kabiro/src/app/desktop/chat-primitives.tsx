import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onCleanup, Show, untrack, useContext } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import { ticketBoardStatus } from "#domain/interface";
import type { Change, Ticket } from "../../coding/change/contracts";
import { insertDictatedText, VoiceInputButton } from "../../integrations/voice/client";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { ticketReference } from "../../planning/projects/contracts";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import {
  COMPOSER_FORM_CLASS,
  COMPOSER_INPUT_SHELL_BASE_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  joinClass,
  MentionContext,
} from "../ui/client";
import { NotificationBadge } from "../ui/feedback";
import { Icon, type IconName } from "../ui/icon";
import { Textarea } from "../ui/input";
import {
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuEmpty,
  TriggerMenuItem,
  TriggerMenuList,
  textFieldAdapter,
} from "../ui/trigger-menu";
import type { ComposerRequest, DesktopContext } from "./desktop-space-state";
import { composerKeyDown, followConversation, resizeComposer } from "./kabiro-agent-state";
import { StudioFocusChip } from "./studio-focus-chip";
import { DOCK_DRAG_MIME, readDockDragPayload } from "./top-dock";

export { composerKeyDown, resizeComposer };

export const STAGE_DOT_CLASS =
  "orchestrator-stage-dot size-[7px] flex-none rounded-full bg-moss data-[stage=review]:bg-warning data-[stage=review]:shadow-[0_0_0_3px_var(--color-warning-soft)] data-[stage=building]:bg-river-deep data-[stage=building]:shadow-[var(--shadow-accent-ring)] data-[stage=spec]:bg-river data-[stage=ideas]:bg-moss data-[stage=done]:bg-success data-[stage=done]:shadow-[var(--shadow-success-ring)] data-[stage=cancelled]:bg-ink-faint";
export const TICKET_REF_CLASS =
  "orchestrator-ticket-ref flex-none text-river-deep font-mono text-[11px] font-semibold leading-[1.2] tracking-[0.01em]";

const STOP_BTN_CLASS =
  "agent-control inline-flex items-center justify-center gap-1 border border-line-subtle text-ink-muted text-xs cursor-pointer transition-colors hover:border-line-danger hover:text-danger [&>svg]:size-3 max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11";

type OrchestratorTicketStage = "review" | "building" | "spec" | "ideas" | "done" | "cancelled";

const STAGE_RANK: Record<OrchestratorTicketStage, number> = {
  review: 0,
  building: 1,
  spec: 2,
  ideas: 3,
  done: 4,
  cancelled: 5,
};
const STAGE_META = {
  done: ["common.published", "common.published"],
  cancelled: ["common.cancelled", "common.cancelled"],
  review: ["common.review", "desktop.statusReadyForReview"],
  building: ["common.building", "common.building"],
  spec: ["common.specs", "desktop.stageReadyForBuild"],
} as const;

export function resolveOrchestratorTicketStage(ticket: Ticket, reviewTicketID?: string) {
  const stage: OrchestratorTicketStage =
    ticket.state === "done"
      ? "done"
      : ticket.state === "cancelled"
        ? "cancelled"
        : reviewTicketID && ticket.id === reviewTicketID
          ? "review"
          : ticket.state === "in-progress"
            ? "building"
            : ticket.state === "ready"
              ? "spec"
              : "ideas";
  if (stage === "ideas")
    return {
      stage,
      label: t("common.ideas"),
      status: ticketBoardStatus({ ticketState: ticket.state }),
    };
  const [labelKey, statusKey] = STAGE_META[stage];
  return { stage, label: t(labelKey), status: t(statusKey) };
}

export const changeStatusLabel = (
  c: Pick<Change, "state" | "buildTurnState">,
  includeQueued = true,
) =>
  t(
    c.state === "verifying"
      ? "desktop.verifyingBranch"
      : c.state === "delivering"
        ? "desktop.deliveringChanges"
        : includeQueued && c.buildTurnState === "queued"
          ? "desktop.queuedForCodingAgent"
          : "desktop.codingAgentWorking",
  );

export const ComposerShell = (props: { class?: string | undefined; children: JSX.Element }) => (
  <div class={[COMPOSER_INPUT_SHELL_BASE_CLASS, "overflow-hidden mt-0 mx-2.5 mb-2.5", props.class]}>
    {props.children}
  </div>
);

export const ChatWorkingBubble = (props: { label: string; ariaLabel?: string | undefined }) => (
  <div
    class="agent-message assistant is-working-bubble inline-flex items-center gap-2 self-start mt-2 first:mt-0 px-1 py-0.5 text-xs"
    role="status"
    aria-label={props.ariaLabel}
    aria-busy="true"
  >
    <span class="chat-working-label text-shimmer font-medium">{props.label}</span>
  </div>
);

export const ChatEmptyState = (props: {
  icon?: IconName | undefined;
  visual?: JSX.Element | undefined;
  title?: string | undefined;
  body: string;
  footer?: JSX.Element | undefined;
}) => (
  <div class="agent-empty compact my-auto flex-1 flex! flex-col! items-center! justify-center! gap-2 py-6 px-4 text-center">
    <Show
      when={props.visual}
      fallback={
        <Show when={props.icon}>
          {(icon) => (
            <span class="inline-grid size-9 place-items-center rounded-pill bg-accent text-river-deep [&_svg]:size-4">
              <Icon name={icon()} />
            </span>
          )}
        </Show>
      }
    >
      {(visual) => visual()}
    </Show>
    <Show when={props.title}>
      {(title) => <h3 class="m-0 text-sm font-semibold text-ink">{title()}</h3>}
    </Show>
    <p class="m-0 max-w-[34ch] text-xs leading-relaxed text-ink-muted">{props.body}</p>
    {props.footer}
  </div>
);

export const ComposerFocusStrip = (props: {
  focus: StudioFocus | undefined;
  onClear?: (() => void) | undefined;
}) => (
  <Show when={props.focus}>
    {(focus) => (
      <div class="flex items-center gap-1.5 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-window)_42%,transparent)] px-3 py-1.5">
        <StudioFocusChip focus={focus()} onClear={props.onClear} />
      </div>
    )}
  </Show>
);

export function ChatScrollViewport(props: {
  resetKey: string;
  itemCount: number;
  ariaLive?: "polite" | "off" | undefined;
  class?: string | undefined;
  children: JSX.Element;
}) {
  const [atBottom, setAtBottom] = createSignal(() => {
    void props.resetKey;
    return true;
  });
  const [readCount, setReadCount] = createSignal(() => {
    void props.resetKey;
    return untrack(() => props.itemCount);
  });
  let scroller: ReturnType<typeof followConversation> | undefined;
  onCleanup(() => {
    scroller?.dispose();
    scroller = undefined;
  });
  return (
    <div class="relative flex min-h-0 flex-1 flex-col">
      <Show when={props.resetKey || "default"} keyed>
        {(_k) => (
          <div
            class={[
              "agent-messages conversation-history flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto overflow-x-hidden overscroll-y-contain pt-2.5 px-2.5 pb-3.5 [scrollbar-gutter:stable] [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent]",
              props.class,
            ]}
            aria-live={props.ariaLive}
            ref={(el) => {
              scroller?.dispose();
              scroller = followConversation(el, {
                onAtBottomChange: (next) => {
                  setAtBottom(next);
                  setReadCount(untrack(() => props.itemCount));
                },
              });
            }}
          >
            {props.children}
          </div>
        )}
      </Show>
      <Show when={!atBottom()}>
        <button
          type="button"
          class="chat-scroll-bottom-fab absolute right-3 bottom-2.5 z-[3] inline-flex items-center justify-center gap-1 min-w-8 h-8 max-[760px]:min-w-11 max-[760px]:h-11 pointer-coarse:min-w-11 pointer-coarse:h-11 px-2 rounded-pill border border-glass-border-strong bg-popover [backdrop-filter:var(--backdrop-chrome)] text-ink shadow-control cursor-pointer transition-colors hover:border-line-accent hover:bg-chrome-hover active:scale-95"
          aria-label={t("desktop.scrollToBottomAria")}
          onClick={() => scroller?.scrollToBottom("smooth")}
        >
          <NotificationBadge
            count={atBottom() ? 0 : Math.max(0, props.itemCount - readCount())}
            tone="accent"
          />
          <span
            class="inline-grid place-items-center text-ink-muted [&_svg]:size-3.5 [&_svg]:-rotate-90"
            aria-hidden="true"
          >
            <Icon name="arrow-left" />
          </span>
        </button>
      </Show>
    </div>
  );
}

export type StoredQueuedItem = {
  readonly id: string;
  readonly text: string;
  readonly focus?: StudioFocus | undefined;
};

export function createPersistedQueueStorage<T extends StoredQueuedItem>(
  kind: "local" | "session",
  key: string,
) {
  const store = () =>
    typeof window === "undefined" ? undefined : kind === "local" ? localStorage : sessionStorage;
  return {
    read(): Record<string, readonly T[]> {
      try {
        const parsed = JSON.parse(store()?.getItem(key) ?? "null") as Record<
          string,
          unknown
        > | null;
        if (!parsed || typeof parsed !== "object") return {};
        return Object.fromEntries(
          Object.entries(parsed).flatMap(([k, list]) => {
            const valid = Array.isArray(list)
              ? list.filter(
                  (v): v is T =>
                    Boolean(v) &&
                    typeof v === "object" &&
                    typeof (v as StoredQueuedItem).id === "string" &&
                    typeof (v as StoredQueuedItem).text === "string",
                )
              : [];
            return valid.length ? [[k, valid]] : [];
          }),
        );
      } catch {
        return {};
      }
    },
    write(map: Record<string, readonly T[]>) {
      try {
        const s = store();
        if (!s) return;
        const cleaned = Object.fromEntries(Object.entries(map).filter(([, l]) => l.length > 0));
        if (Object.keys(cleaned).length) s.setItem(key, JSON.stringify(cleaned));
        else s.removeItem(key);
      } catch {
        /* Queue stays in memory. */
      }
    },
  };
}

export function createKeyedPromptQueue<T extends { readonly id: string }>(options: {
  key: () => string;
  canDrain: () => boolean;
  mode?: "all" | "one";
  storage?: {
    read(): Record<string, readonly T[]>;
    write(map: Record<string, readonly T[]>): void;
  };
  send: (batch: readonly T[], key: string) => Promise<boolean>;
  onSendFailure?: () => void;
}) {
  const [byKey, setByKey] = createSignal<Record<string, readonly T[]>>(
    options.storage ? options.storage.read() : {},
  );
  const [draining, setDraining] = createSignal(false);
  const items = () => byKey()[options.key()] ?? [];
  const update = (fn: (prev: Record<string, readonly T[]>) => Record<string, readonly T[]>) => {
    options.storage?.write(setByKey(fn));
  };
  const restore = (key: string, batch: readonly T[]) => {
    update((prev) => {
      const cur = prev[key] ?? [];
      const ids = new Set(cur.map((i) => i.id));
      const missing = batch.filter((i) => !ids.has(i.id));
      return missing.length ? { ...prev, [key]: [...missing, ...cur] } : prev;
    });
  };

  createChangeEffect(
    () => {
      const count = items().length;
      return options.canDrain() && !draining() && count > 0
        ? ([options.key(), count] as const)
        : undefined;
    },
    (trigger) => {
      if (!trigger) return;
      const [key, count] = trigger;
      const taken = (untrack(byKey)[key] ?? []).slice(0, options.mode === "one" ? 1 : count);
      if (!taken.length) return;
      update((prev) => ({ ...prev, [key]: (prev[key] ?? []).slice(taken.length) }));
      setDraining(true);
      const onFail = () => {
        options.onSendFailure?.();
        restore(key, taken);
      };
      void options
        .send(taken, key)
        .then((sent) => !sent && onFail())
        .catch(onFail)
        .finally(() => setDraining(false));
    },
  );

  return {
    items,
    enqueue(item: T, prepend = false, key = options.key()) {
      update((prev) => {
        const list = prev[key] ?? [];
        return list.some((e) => e.id === item.id)
          ? prev
          : { ...prev, [key]: prepend ? [item, ...list] : [...list, item] };
      });
    },
    remove(id: string, key = options.key()) {
      update((prev) => ({ ...prev, [key]: (prev[key] ?? []).filter((item) => item.id !== id) }));
    },
  };
}

export function QueuedMessagesStrip(props: {
  messages: readonly StoredQueuedItem[];
  online?: boolean | undefined;
  badge?: string | undefined;
  ariaLabel?: string | undefined;
  statusNote?: string | undefined;
  paused?: boolean | undefined;
  onRetry?: (() => void) | undefined;
  pills?: boolean | undefined;
  onRemove: (id: string) => void;
}) {
  const formatLabel = (item: StoredQueuedItem) => {
    if (!props.pills) return item.text;
    const line =
      item.text
        .split("\n")
        .find((l) => l.trim())
        ?.trim() ?? item.text.trim();
    const out =
      item.focus?.label && line ? `${item.focus.label}: ${line}` : line || item.focus?.label || "";
    return out.length > 56 ? `${out.slice(0, 55)}…` : out;
  };
  return (
    <Show when={props.messages.length > 0}>
      <div
        class="chat-queued-strip grid gap-1 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-accent)_32%,transparent)] py-1.5 px-3"
        role="status"
        aria-label={props.ariaLabel ?? t("desktop.queuedMessagesAria")}
      >
        <div class="flex items-center justify-between gap-2">
          <span class="chat-queued-badge text-river-deep font-sans text-[11px] font-medium leading-[1.2]">
            {props.badge ??
              t(props.online !== false ? "desktop.queuedSendsNext" : "desktop.offlineSendsOnline")}
          </span>
          <Show when={props.statusNote || (props.paused && props.onRetry)}>
            <div class="flex items-center gap-2">
              <Show when={props.statusNote}>
                {(note) => <span class="font-sans text-[11px] text-ink-faint">{note()}</span>}
              </Show>
              <Show when={props.paused && props.onRetry}>
                {(retry) => (
                  <Button
                    variant="quiet"
                    size="xs"
                    class="h-5 min-h-5 px-2 text-[10.5px]"
                    onClick={() => retry()()}
                  >
                    {t("common.retry")}
                  </Button>
                )}
              </Show>
            </div>
          </Show>
        </div>
        <ul
          class={[
            "chat-queued-list m-0 p-0 list-none",
            props.pills ? "flex flex-wrap gap-1" : "grid gap-0.5",
          ]}
        >
          <For each={props.messages} keyed={(item) => item.id}>
            {(item) => (
              <li
                class={
                  props.pills
                    ? "inline-flex max-w-full items-center gap-1 rounded-pill border border-line-subtle bg-card/85 py-0.5 pl-2 pr-1 text-[11px] text-ink"
                    : "chat-queued-item flex items-center justify-between gap-2 text-xs text-ink"
                }
                title={props.pills ? item().text : undefined}
              >
                <span
                  class={[
                    "chat-queued-text min-w-0 truncate",
                    { "max-w-[200px]": Boolean(props.pills) },
                  ]}
                >
                  {formatLabel(item())}
                </span>
                <button
                  type="button"
                  class="chat-queued-remove inline-grid place-items-center flex-none size-4 min-h-0 p-0 border-0 rounded-pill bg-transparent text-ink-muted cursor-pointer hover:bg-chrome-hover hover:text-ink [&_svg]:size-3"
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

export function dictateIntoTextarea(
  textarea: HTMLTextAreaElement | undefined,
  transcript: string,
  options?: { fallback?: string; onValue?: (next: string) => void },
): string | undefined {
  const clean = transcript.trim();
  if (!clean) return undefined;
  if (textarea) {
    const next = insertDictatedText(textarea, clean);
    resizeComposer(textarea);
    options?.onValue?.(next);
    return next;
  }
  if (!options?.onValue) return undefined;
  const existing = options.fallback ?? "";
  const next = `${existing}${existing.length > 0 && !/[\s\n]$/.test(existing) ? " " : ""}${clean}`;
  options.onValue(next);
  return next;
}

export function setTextareaValue(
  textarea: HTMLTextAreaElement | undefined,
  value: string,
  options?: { dispatchInput?: boolean; moveCaretToEnd?: boolean; resize?: boolean },
) {
  if (!textarea) return;
  textarea.value = value;
  if (options?.dispatchInput) textarea.dispatchEvent(new Event("input", { bubbles: true }));
  if (options?.moveCaretToEnd) textarea.setSelectionRange(value.length, value.length);
  if (options?.resize !== false) resizeComposer(textarea);
}

export function bindComposerRequestSync(options: {
  controller: {
    registerHandler(handler: (req: ComposerRequest) => boolean): () => void;
    flush(): void;
  };
  textarea: () => HTMLTextAreaElement | undefined;
  disabled?: () => boolean;
  blocked?: () => boolean;
  onApplyText?: (text: string, request: ComposerRequest, textarea: HTMLTextAreaElement) => void;
}): () => void {
  onCleanup(
    options.controller.registerHandler((req) => {
      const textarea = untrack(options.textarea);
      if (!textarea?.isConnected || untrack(() => options.blocked?.())) return false;
      const disabled = untrack(() => options.disabled?.() ?? false);
      if (req.text) {
        if (options.onApplyText) options.onApplyText(req.text, req, textarea);
        else if ((req.replace || !textarea.value.trim()) && (!disabled || !req.replace))
          setTextareaValue(textarea, req.text, {
            dispatchInput: true,
            moveCaretToEnd: Boolean(req.replace),
          });
      }
      if (req.focus && !disabled && !textarea.disabled) textarea.focus({ preventScroll: true });
      return true;
    }),
  );
  return () => queueMicrotask(options.controller.flush);
}

export const hasDockDragType = (e: DragEvent): boolean =>
  Boolean(
    e.dataTransfer?.types &&
      Array.from(e.dataTransfer.types).some((v) => v.toLowerCase() === DOCK_DRAG_MIME),
  );

export interface ComposerStopConfig {
  readonly show: boolean;
  readonly disabled?: boolean | undefined;
  readonly ariaLabel?: string | undefined;
  readonly srLabel?: string | undefined;
  readonly class?: string | undefined;
  readonly onStop: () => void;
}
export interface ComposerSubmitConfig {
  readonly show?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly icon?: IconName | undefined;
  readonly label?: string | undefined;
  readonly srLabel?: string | undefined;
  readonly ariaLabel: string;
  readonly tip?: string | undefined;
  readonly tipKbd?: string | undefined;
  readonly title?: string | undefined;
}

export function UnifiedChatComposer(props: {
  desktop?: DesktopContext | undefined;
  layout?: "grid" | "stacked" | undefined;
  formClass?: string | undefined;
  showDropHint?: boolean | undefined;
  onSubmit: (event: SubmitEvent) => void;
  beforeTextarea?: JSX.Element | undefined;
  afterTextarea?: JSX.Element | undefined;
  showTextarea?: boolean | undefined;
  textareaKey?: string | undefined;
  textareaClass?: string | undefined;
  textareaRef?: ((el: HTMLTextAreaElement) => void) | undefined;
  value?: string | undefined;
  onValueChange?: ((value: string) => void) | undefined;
  onKeyDown?: ((event: KeyboardEvent) => void) | undefined;
  placeholder: string;
  ariaLabel: string;
  disabled?: boolean | undefined;
  attachments?: { readonly scopeKey: string; readonly privacy?: "send" | "personal" } | undefined;
  toolbarStart?: JSX.Element | undefined;
  showVoice?: boolean | undefined;
  voiceDisabled?: boolean | undefined;
  onTranscript?: ((transcript: string) => void) | undefined;
  stop?: ComposerStopConfig | undefined;
  extraActions?: JSX.Element | undefined;
  submit: ComposerSubmitConfig;
}) {
  let textareaEl: HTMLTextAreaElement | undefined;
  let unbindMentions: (() => void) | undefined;
  const bindMentions = useContext(MentionContext);
  onCleanup(() => unbindMentions?.());
  const [dropTarget, setDropTarget] = createSignal(false);
  const stacked = () => props.layout === "stacked";

  const activateDrop = (e: DragEvent, setEffect = false) => {
    if (!props.desktop || !hasDockDragType(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (setEffect && e.dataTransfer) e.dataTransfer.dropEffect = "move";
    setDropTarget(true);
  };
  const onDragLeave = (e: DragEvent) => {
    if (!props.desktop) return;
    const rel = e.relatedTarget as Node | null;
    if (dropTarget() && (!rel || !(e.currentTarget as HTMLElement).contains(rel)))
      setDropTarget(false);
  };
  const onDrop = (e: DragEvent) => {
    if (!props.desktop) return;
    setDropTarget(false);
    const payload = hasDockDragType(e) ? readDockDragPayload(e) : undefined;
    const ticket =
      payload?.kind === "ticket"
        ? props.desktop.core.board.ticketIndex().byID.get(payload.ticketID)
        : undefined;
    if (!ticket || !textareaEl || textareaEl.disabled) return;
    e.preventDefault();
    e.stopPropagation();
    const [s, end] =
      document.activeElement === textareaEl
        ? [textareaEl.selectionStart, textareaEl.selectionEnd]
        : [textareaEl.value.length, textareaEl.value.length];
    const [before, after] = [textareaEl.value.slice(0, s), textareaEl.value.slice(end)];
    const ins = `${before.length > 0 && !/\s$/.test(before) ? " " : ""}\`${ticketReference(ticket.id)}\` (${ticket.title})${after.length === 0 || !/^\s/.test(after) ? " " : ""}`;
    setTextareaValue(textareaEl, before + ins + after, { dispatchInput: true, resize: false });
    textareaEl.focus({ preventScroll: true });
    textareaEl.setSelectionRange(s + ins.length, s + ins.length);
  };

  const renderField = () => (
    <Textarea
      rows={1}
      name="message"
      class={joinClass(COMPOSER_TEXTAREA_CLASS, props.textareaClass)}
      aria-label={props.ariaLabel}
      placeholder={props.placeholder}
      disabled={props.disabled}
      {...(props.value !== undefined ? { value: props.value } : {})}
      onKeyDown={(e) => (props.onKeyDown ? props.onKeyDown(e) : composerKeyDown(e))}
      onValueChange={(value) => {
        props.onValueChange?.(value);
        if (textareaEl) resizeComposer(textareaEl);
      }}
      ref={(el) => {
        textareaEl = el;
        unbindMentions?.();
        unbindMentions = bindMentions?.(el, { sharedTicketOnly: true });
        props.textareaRef?.(el);
      }}
    />
  );
  const field = () =>
    props.textareaKey !== undefined ? (
      <Show when={props.textareaKey} keyed>
        {(_k) => renderField()}
      </Show>
    ) : (
      renderField()
    );
  const textareaSlot = () => (
    <>
      {props.beforeTextarea}
      <Show when={props.showTextarea ?? true}>
        <Show when={props.attachments} fallback={field()}>
          {(att) => (
            <TextareaAttachments
              disabled={Boolean(props.disabled)}
              scopeKey={att().scopeKey}
              privacy={att().privacy ?? "send"}
            >
              {field()}
            </TextareaAttachments>
          )}
        </Show>
      </Show>
      {props.afterTextarea}
    </>
  );
  const actionsSlot = () => (
    <div
      class={[
        "composer-actions flex flex-none items-center gap-1.5",
        { "[grid-area:send] m-0 justify-self-end self-center": !stacked() },
      ]}
    >
      <Show when={(props.showVoice ?? true) && props.onTranscript}>
        <VoiceInputButton
          compact
          disabled={props.voiceDisabled ?? props.disabled}
          onTranscript={(tr) => props.onTranscript?.(tr)}
        />
      </Show>
      <Show when={props.stop?.show ? props.stop : undefined}>
        {(stop) => (
          <button
            type="button"
            class={[STOP_BTN_CLASS, stop().class ?? "h-7 px-2 rounded-pill bg-card-hover/80"]}
            aria-label={stop().ariaLabel ?? t("common.stop")}
            data-tip={stop().ariaLabel ?? t("common.stop")}
            disabled={stop().disabled}
            onClick={() => stop().onStop()}
          >
            <Icon name="stop" />
            <span class="sr-only">{stop().srLabel ?? stop().ariaLabel ?? t("common.stop")}</span>
          </button>
        )}
      </Show>
      {props.extraActions}
      <Show when={props.submit.show ?? true}>
        <button
          type="submit"
          class={COMPOSER_PRIMARY_BUTTON_CLASS}
          aria-label={props.submit.ariaLabel}
          data-tip={props.submit.tip}
          data-tip-kbd={props.submit.tipKbd}
          disabled={props.submit.disabled}
          title={props.submit.title}
        >
          <Icon name={props.submit.icon ?? "send"} />
          <Show
            when={props.submit.label}
            fallback={<span class="sr-only">{props.submit.srLabel ?? props.submit.ariaLabel}</span>}
          >
            {(label) => label()}
          </Show>
        </button>
      </Show>
    </div>
  );

  return (
    <form
      class={
        stacked()
          ? ["flex flex-col", props.formClass]
          : ["agent-composer", props.formClass, COMPOSER_FORM_CLASS]
      }
      data-drop-target={props.desktop && dropTarget() ? "true" : undefined}
      onDragEnter={(e) => activateDrop(e)}
      onDragOver={(e) => activateDrop(e, true)}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onSubmit={(event) => props.onSubmit(event)}
      onReset={() => {
        const input = textareaEl;
        queueMicrotask(() => input && resizeComposer(input));
      }}
    >
      <Show when={props.desktop && dropTarget() && (props.showDropHint ?? true)}>
        <span
          class="composer-drop-hint col-span-full inline-flex items-center gap-1.5 justify-self-start mb-1 py-0.5 px-2 border border-line-accent rounded-pill text-river-deep bg-window text-xs font-medium"
          role="status"
        >
          {t("desktop.dropTicketToReference")}
        </span>
      </Show>
      <Show
        when={stacked()}
        fallback={
          <>
            {textareaSlot()}
            <div class="agent-compose-toolbar contents">
              {props.toolbarStart}
              {actionsSlot()}
            </div>
          </>
        }
      >
        <div class="px-3 pt-2 pb-1">{textareaSlot()}</div>
        <div class="flex items-center justify-between gap-2 px-2.5 pb-2 pt-0.5 min-w-0">
          <div class="flex items-center gap-1.5 min-w-0">{props.toolbarStart}</div>
          {actionsSlot()}
        </div>
      </Show>
    </form>
  );
}

function scoreTicket(ticket: Ticket, q: string, reviewTicketID?: string): number | undefined {
  if (ticket.trashedAt) return undefined;
  const ref = ticketReference(ticket.id).toLocaleLowerCase();
  const title = ticket.title.toLocaleLowerCase();
  const stage = resolveOrchestratorTicketStage(ticket, reviewTicketID);
  const base = STAGE_RANK[stage.stage];
  if (!q) return base;
  if (ref.startsWith(q) || ref.slice(4).startsWith(q)) return base - 20;
  if (title.startsWith(q)) return base - 10;
  return ref.includes(q) || title.includes(q) || stage.label.toLocaleLowerCase().includes(q)
    ? base
    : undefined;
}

export function ChatObjectPicker(props: {
  tickets: readonly Ticket[];
  textarea: () => HTMLTextAreaElement | undefined;
  reviewTicketID?: string | undefined;
  disabled?: boolean | undefined;
}) {
  const [query, setQuery] = createSignal("");
  const adapter = createMemo(() => {
    const field = props.textarea();
    return field ? textFieldAdapter(field) : undefined;
  });
  const matches = createMemo(() => {
    const q = query().trim().toLocaleLowerCase();
    return props.tickets
      .flatMap((ticket) => {
        const score = scoreTicket(ticket, q, props.reviewTicketID);
        return score !== undefined ? [{ ticket, score }] : [];
      })
      .sort((a, b) => a.score - b.score)
      .slice(0, 12)
      .map((e) => e.ticket);
  });

  return (
    <Show when={adapter()}>
      {(editor) => (
        <TriggerMenu
          editor={editor()}
          triggers={
            props.disabled
              ? []
              : [{ char: "#", type: "ticket", insert: (item) => `${item.value} ` }]
          }
          onQueryChange={setQuery}
        >
          <TriggerMenuContent
            class="chat-object-picker w-[min(23.75rem,calc(100vw-16px))] font-sans text-sm leading-[var(--leading-label)]"
            side="top"
            align="start"
            aria-label={t("desktop.mentionTicketAria")}
          >
            <div class="chat-object-picker-head flex items-center justify-between pt-1 px-2 pb-1.5 border-b border-line-subtle text-ink-faint font-sans text-[11px] font-medium leading-[1.2]">
              <span>{t("common.tickets")}</span>
              <span class="chat-object-picker-hint font-mono text-[10px]">↑↓ · ↵</span>
            </div>
            <TriggerMenuEmpty class="chat-object-picker-empty m-0 py-2.5 px-2 text-ink-muted text-xs">
              {props.tickets.length
                ? t("desktop.noTicketsMatching", { query: query() })
                : t("desktop.noTicketsInProject")}
            </TriggerMenuEmpty>
            <TriggerMenuList class="chat-object-picker-list grid gap-0.5 mt-1">
              <For each={matches()} keyed={(ticket) => ticket.id}>
                {(ticket) => {
                  const stage = () =>
                    resolveOrchestratorTicketStage(ticket(), props.reviewTicketID);
                  const refCode = () => ticketReference(ticket().id);
                  return (
                    <TriggerMenuItem
                      value={refCode()}
                      label={`${refCode()} ${ticket().title}`}
                      class="chat-object-option grid! grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-1.5 min-h-9 max-[760px]:min-h-11 pointer-coarse:min-h-11 py-1.5 px-2"
                    >
                      <span class={STAGE_DOT_CLASS} data-stage={stage().stage} aria-hidden="true" />
                      <span class={TICKET_REF_CLASS}>{refCode()}</span>
                      <span class="chat-object-option-title min-w-0 truncate text-sm font-medium">
                        {ticket().title}
                      </span>
                      <span class="chat-object-option-stage text-ink-faint text-[11px] whitespace-nowrap">
                        {stage().label}
                      </span>
                    </TriggerMenuItem>
                  );
                }}
              </For>
            </TriggerMenuList>
          </TriggerMenuContent>
        </TriggerMenu>
      )}
    </Show>
  );
}
