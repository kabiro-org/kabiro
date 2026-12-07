import { createEffect, Show } from "solid-js";
import { attachmentText, readAttachmentContent } from "../attachments/composer";
import { TextareaAttachments } from "../attachments/ui";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Textarea } from "../ui/input";

export function ReviewComposer(props: {
  attachmentScopeKey: string;
  body: string;
  kind: "comment" | "thread";
  busy: boolean;
  locked: boolean;
  active: boolean;
  reveal?: boolean;
  inlineBar?: boolean;
  placeholder?: string;
  source?: string | undefined;
  image?: string | undefined;
  reconstructed?: boolean;
  onBody(value: string): void;
  onKind(value: "comment" | "thread"): void;
  onSubmit(event: SubmitEvent): void;
  onCancel(): void;
  onDismiss(): void;
}) {
  let input: HTMLTextAreaElement | undefined;

  const autoResize = () => {
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(120, Math.max(32, input.scrollHeight))}px`;
  };

  createEffect(
    () => props.active && !props.locked,
    (ready) => {
      if (ready)
        queueMicrotask(() => {
          if (!input?.isConnected) return;
          if (props.reveal) input.form?.scrollIntoView({ block: "nearest" });
          input.focus({ preventScroll: true });
          autoResize();
        });
    },
  );

  createEffect(
    () => props.body,
    () => {
      queueMicrotask(autoResize);
    },
  );

  return (
    <form
      class={`review-composer flex flex-col gap-1.5 px-2 py-1.5 border border-line-subtle rounded-md ${
        props.inlineBar
          ? "is-inline-bar mb-2 bg-card shadow-none"
          : "is-popover bg-popover shadow-float"
      }`}
      aria-label={t("workspace.reviewComposerAria")}
      onSubmit={props.onSubmit}
      onKeyDown={(event) => {
        if (props.busy || props.locked) return;
        if (event.key === "Escape" && !props.inlineBar) {
          event.preventDefault();
          event.stopPropagation();
          props.onDismiss();
        } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          if (props.body.trim()) {
            event.preventDefault();
            event.currentTarget.requestSubmit();
          }
        }
      }}
    >
      <Show when={props.source && !props.inlineBar}>
        <div class="review-composer-meta flex items-center justify-between gap-2 text-xs text-ink-muted">
          <span class="review-composer-source text-ink-muted text-xs">{props.source}</span>
          <button
            type="button"
            class="bare-icon review-composer-close flex-none size-6 pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)]"
            aria-label={t("workspace.reviewComposerCancelAria")}
            title={t("common.cancel")}
            disabled={props.busy || props.locked}
            onClick={props.onCancel}
          >
            <Icon name="close" />
          </button>
        </div>
      </Show>
      <div class="review-composer-row flex items-center gap-1.5 min-w-0 [&>.attachment-composer]:flex-auto [&>.attachment-composer]:block [&>.attachment-composer]:min-w-0 [&_.attachment-insert]:flex [&_.attachment-insert]:flex-row [&_.attachment-insert]:items-center [&_.attachment-insert]:flex-wrap [&_.attachment-insert]:gap-1 [&_.attachment-insert]:w-full [&_.attachment-insert]:min-w-0 [&_.attachment-text-entry]:flex-[1_1_12rem] [&_.attachment-text-entry]:min-w-0 [&_.attachment-toolbar]:flex-none [&_.attachment-toolbar]:basis-auto [&_.attachment-toolbar]:m-0 [&_.attachment-toolbar]:p-0 [&_.attachment-toolbar]:border-0">
        <TextareaAttachments
          disabled={props.busy || props.locked}
          scopeKey={props.attachmentScopeKey}
          privacy="feedback"
          content={props.body}
          onContentChange={props.onBody}
        >
          <label class="review-composer-field block w-full m-0">
            <span class="sr-only">{t("workspace.reviewComposerCommentLabel")}</span>
            <Textarea
              ref={input}
              class="block w-full min-h-8 max-h-[7.5rem] m-0 px-1.5 py-1 border-0 rounded-xs bg-transparent text-ink font-sans text-sm font-normal leading-[1.4] resize-none shadow-none focus:outline-none"
              rows={1}
              aria-label={t("workspace.reviewComposerCommentLabel")}
              value={attachmentText(props.body)}
              maxlength={2000}
              disabled={props.busy || props.locked}
              onValueChange={() => {
                if (input) props.onBody(readAttachmentContent(input));
                autoResize();
              }}
              placeholder={
                props.placeholder ??
                (props.inlineBar
                  ? t("workspace.reviewComposerGeneralPlaceholder")
                  : t("workspace.reviewComposerCommentPlaceholder"))
              }
            />
          </label>
        </TextareaAttachments>
        <button
          type="submit"
          class="review-composer-send flex-none min-h-[1.85rem] px-2.5 py-0 border-0 rounded-sm shadow-none bg-river-deep text-ink-inverse font-sans text-xs font-medium leading-none cursor-pointer whitespace-nowrap disabled:opacity-45 disabled:cursor-default pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)]"
          aria-label={
            props.busy
              ? t("workspace.reviewComposerSavingAria")
              : t("workspace.reviewComposerPostAria")
          }
          title={t("workspace.reviewComposerPostTitle")}
          disabled={props.busy || props.locked || !props.body.trim()}
        >
          {props.busy ? "…" : t("workspace.reviewComposerPost")}
        </button>
        <Show when={!props.inlineBar && !props.source}>
          <button
            type="button"
            class="bare-icon review-composer-close flex-none size-6 pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:min-w-[var(--touch-target)]"
            aria-label={t("workspace.reviewComposerCancelAria")}
            title={t("common.cancel")}
            disabled={props.busy || props.locked}
            onClick={props.onCancel}
          >
            <Icon name="close" />
          </button>
        </Show>
      </div>
      <Show when={props.image && !props.inlineBar}>
        <figure class="review-context-preview is-compact m-0 max-h-24 overflow-hidden rounded-xs [&>img]:block [&>img]:max-w-full [&>img]:max-h-20 [&>img]:object-contain [&>img]:object-left [&>img]:h-auto [&>img]:mt-1">
          <img
            src={props.image}
            alt={
              props.reconstructed
                ? t("workspace.reviewFrameAltReconstructed")
                : t("workspace.reviewFrameAltCaptured")
            }
          />
        </figure>
      </Show>
    </form>
  );
}
