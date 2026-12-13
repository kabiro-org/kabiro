import { createMemo, createSignal, onCleanup, Show } from "solid-js";
import { documentationLanguage } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { createClipboardFeedback, setCopyButtonState } from "../../app/ui/client";
import { markdownHTML } from "./markdown";

export function MarkdownReader(props: {
  value: string;
  label: string;
  scopeKey?: string | undefined;
  class: string;
  html?: string | undefined;
  onEdit?: (() => void) | undefined;
  onNavigate?: ((href: string) => boolean) | undefined;
  onCitation?: ((reference: number) => void) | undefined;
  wikiPages?: readonly { slug: string; title: string }[] | undefined;
}) {
  const scope = createMemo(() => ({ value: props.value, key: props.scopeKey }));
  const language = createMemo(() => documentationLanguage([props.value]));
  const rendered = createMemo(
    () => props.html ?? markdownHTML(props.value, true, [], props.wikiPages),
  );
  const clipboard = createClipboardFeedback(scope);
  const [copyButton, setCopyButton] = createSignal<HTMLButtonElement>();
  createChangeEffect(
    () => ({ button: copyButton(), state: clipboard.state() }),
    (current, previous) => {
      if (previous?.button && previous.button !== current.button)
        setCopyButtonState(previous.button, "idle");
      if (current.button) setCopyButtonState(current.button, current.state);
    },
  );
  onCleanup(() => {
    const button = copyButton();
    if (button) setCopyButtonState(button, "idle");
  });
  return (
    <>
      <article
        class={props.class}
        tabindex={props.onEdit ? "0" : undefined}
        aria-label={props.label}
        lang={language()}
        innerHTML={rendered()}
        onClick={async (event) => {
          const target = event.target;
          if (!(target instanceof HTMLElement)) return;
          const citation = target.closest<HTMLButtonElement>("button[data-citation]");
          if (citation && event.currentTarget.contains(citation)) {
            const reference = Number(citation.dataset["citation"]);
            if (Number.isFinite(reference)) props.onCitation?.(reference);
            return;
          }
          const link = target.closest<HTMLAnchorElement>("a");
          if (
            link &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.shiftKey &&
            !event.altKey &&
            props.onNavigate?.(link.getAttribute("href") ?? "")
          ) {
            event.preventDefault();
            return;
          }
          const button = target.closest<HTMLButtonElement>('button[aria-label="Copy code"]');
          if (button) {
            if (clipboard.state() === "pending") return;
            setCopyButton(button);
            await clipboard.copy(button.closest("pre")?.querySelector("code")?.textContent ?? "");
            return;
          }
          if (!target.closest("a,input,button")) props.onEdit?.();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && event.target === event.currentTarget && props.onEdit) {
            event.preventDefault();
            props.onEdit();
          }
        }}
      />
      <span class="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {clipboard.state() === "success" ? t("tickets.editorCodeCopied") : ""}
      </span>
      <Show when={clipboard.state() === "error"}>
        <small class="copy-feedback-error" role="alert">
          {t("tickets.editorCopyCodeError")}
        </small>
      </Show>
    </>
  );
}
