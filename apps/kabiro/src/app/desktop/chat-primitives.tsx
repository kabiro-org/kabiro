import type { JSX } from "@solidjs/web";
import { createSignal, onCleanup, Show, untrack, useContext } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type { Change } from "../../coding/change/contracts";
import { insertDictatedText, VoiceInputButton } from "../../integrations/voice/client";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { t } from "../i18n/client";
import {
  COMPOSER_FORM_CLASS,
  COMPOSER_INPUT_SHELL_BASE_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  joinClass,
  MentionContext,
} from "../ui/client";
import { Icon, IconBox, type IconName } from "../ui/icon";
import { Textarea } from "../ui/input";
import type { ComposerRequest } from "./desktop-space-state";
import { composerKeyDown, followConversation, resizeComposer } from "./kabiro-agent-state";
import { StudioFocusChip } from "./studio-focus-chip";
import { DOCK_DRAG_MIME } from "./top-dock";

export { composerKeyDown, resizeComposer };

const STOP_BTN_CLASS =
  "agent-control inline-flex items-center justify-center gap-1 border border-line-subtle text-ink-muted text-xs cursor-pointer transition-colors hover:border-line-danger hover:text-danger [&>svg]:size-3 max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11";
const HOME_TEXTAREA_CLASS =
  "block h-9 max-h-[200px] min-h-9 w-full resize-none overflow-hidden border-0 bg-transparent px-0 py-2 font-sans text-md leading-[1.45] font-normal text-ink shadow-none outline-none placeholder:text-ink-faint focus-visible:outline-none";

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
  title?: string | undefined;
  body: string;
}) => (
  <div class="agent-empty compact my-auto flex-1 flex! flex-col! items-center! justify-center! gap-2 py-6 px-4 text-center">
    <Show when={props.icon}>
      {(icon) => (
        <IconBox
          name={icon()}
          class="size-9 rounded-pill bg-accent text-river-deep [&_svg]:size-4"
        />
      )}
    </Show>
    <Show when={props.title}>
      {(title) => <h3 class="m-0 text-sm font-semibold text-ink">{title()}</h3>}
    </Show>
    <p class="m-0 max-w-[34ch] text-xs leading-relaxed text-ink-muted">{props.body}</p>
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
  ariaLive?: "polite" | "off" | undefined;
  class?: string | undefined;
  children: JSX.Element;
}) {
  const [atBottom, setAtBottom] = createSignal(() => {
    void props.resetKey;
    return true;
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
              scroller = followConversation(el, { onAtBottomChange: setAtBottom });
            }}
          >
            {props.children}
          </div>
        )}
      </Show>
      <Show when={!atBottom()}>
        <button
          type="button"
          class="chat-scroll-bottom-fab absolute right-3 bottom-2.5 z-[3] inline-flex items-center justify-center min-w-8 h-8 max-[760px]:min-w-11 max-[760px]:h-11 pointer-coarse:min-w-11 pointer-coarse:h-11 px-2 rounded-pill border border-glass-border-strong bg-popover [backdrop-filter:var(--backdrop-chrome)] text-ink shadow-control cursor-pointer transition-colors hover:border-line-accent hover:bg-chrome-hover active:scale-95"
          aria-label={t("desktop.scrollToBottomAria")}
          onClick={() => scroller?.scrollToBottom("smooth")}
        >
          <IconBox name="arrow-left" class="text-ink-muted [&_svg]:size-3.5 [&_svg]:-rotate-90" />
        </button>
      </Show>
    </div>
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

export type ComposerStopConfig = {
  readonly show: boolean;
  readonly disabled?: boolean | undefined;
  readonly ariaLabel?: string | undefined;
  readonly srLabel?: string | undefined;
  readonly class?: string | undefined;
  readonly onStop: () => void;
};
export type ComposerSubmitConfig = {
  readonly show?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly icon?: IconName | undefined;
  readonly label?: string | undefined;
  readonly srLabel?: string | undefined;
  readonly ariaLabel: string;
  readonly tip?: string | undefined;
  readonly tipKbd?: string | undefined;
  readonly title?: string | undefined;
  readonly class?: string | undefined;
};
export type UnifiedChatComposerProps = {
  layout?: "grid" | "stacked" | "home" | undefined;
  formClass?: string | undefined;
  formAriaLabel?: string | undefined;
  dataListening?: boolean | undefined;
  dataMultiline?: boolean | undefined;
  onSubmit: (event: SubmitEvent) => void;
  showTextarea?: boolean | undefined;
  textareaKey?: string | undefined;
  textareaName?: string | undefined;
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
  voiceContextHint?: string | undefined;
  onTranscript?: ((transcript: string) => void) | undefined;
  onInterim?: ((text: string) => void) | undefined;
  onListeningChange?: ((active: boolean) => void) | undefined;
  stop?: ComposerStopConfig | undefined;
  submit: ComposerSubmitConfig;
};

export function UnifiedChatComposer(props: UnifiedChatComposerProps) {
  let textareaEl: HTMLTextAreaElement | undefined;
  let unbindMentions: (() => void) | undefined;
  const bindMentions = useContext(MentionContext);
  onCleanup(() => unbindMentions?.());
  const [isHome, stacked] = [() => props.layout === "home", () => props.layout === "stacked"];

  const renderField = () => (
    <Textarea
      rows={1}
      name={props.textareaName ?? "message"}
      class={
        isHome()
          ? (props.textareaClass ?? HOME_TEXTAREA_CLASS)
          : joinClass(COMPOSER_TEXTAREA_CLASS, props.textareaClass)
      }
      aria-label={props.ariaLabel}
      placeholder={props.placeholder}
      disabled={props.disabled}
      {...(props.value !== undefined ? { value: props.value } : {})}
      onKeyDown={(e) => (props.onKeyDown ? props.onKeyDown(e) : composerKeyDown(e))}
      onValueChange={(value) => {
        props.onValueChange?.(value);
        if (!isHome() && textareaEl) resizeComposer(textareaEl);
      }}
      ref={(el) => {
        textareaEl = el;
        unbindMentions?.();
        unbindMentions = isHome() ? undefined : bindMentions?.(el, { sharedTicketOnly: true });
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
  );
  const actionsSlot = () => (
    <div
      class={[
        "composer-actions flex flex-none items-center gap-1.5",
        { "[grid-area:send] m-0 justify-self-end self-center": !stacked() && !isHome() },
      ]}
    >
      <Show when={(props.showVoice ?? true) && props.onTranscript}>
        <VoiceInputButton
          compact
          disabled={props.voiceDisabled ?? props.disabled}
          contextHint={props.voiceContextHint}
          onTranscript={(tr) => props.onTranscript?.(tr)}
          onInterim={props.onInterim}
          onStateChange={props.onListeningChange}
        />
      </Show>
      <Show when={props.stop?.show ? props.stop : undefined}>
        {(stop) => (
          <button
            type="button"
            class={[STOP_BTN_CLASS, stop().class ?? "h-7 px-2 rounded-pill bg-subpane"]}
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
      <Show when={props.submit.show ?? true}>
        <button
          type="submit"
          class={props.submit.class ?? COMPOSER_PRIMARY_BUTTON_CLASS}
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
        isHome()
          ? props.formClass
          : stacked()
            ? ["flex flex-col", props.formClass]
            : ["agent-composer", props.formClass, COMPOSER_FORM_CLASS]
      }
      aria-label={props.formAriaLabel}
      data-listening={props.dataListening === undefined ? undefined : String(props.dataListening)}
      data-multiline={props.dataMultiline === undefined ? undefined : String(props.dataMultiline)}
      onSubmit={(e) => props.onSubmit(e)}
      onReset={() => queueMicrotask(() => textareaEl && resizeComposer(textareaEl))}
    >
      <Show
        when={!isHome()}
        fallback={
          <div class="home-brain-dump-main flex w-full min-w-0 items-center gap-1.5 group-data-[multiline=true]/dump:items-end group-has-[.attachment-file]/dump:items-end [&>.attachment-composer]:block [&>.attachment-composer]:min-w-0 [&>.attachment-composer]:flex-1">
            {textareaSlot()}
            {actionsSlot()}
          </div>
        }
      >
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
      </Show>
    </form>
  );
}
