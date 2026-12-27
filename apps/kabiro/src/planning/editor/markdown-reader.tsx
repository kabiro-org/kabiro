import { createMemo, onCleanup, Show } from "solid-js";
import { documentationLanguage } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import { createClipboardFeedback, setCopyButtonState } from "../../app/ui/client";
import { markdownHTML } from "./markdown";

export function MarkdownReader(props: {
  value: string;
  label: string;
  scopeKey?: string | undefined;
  class: string;
  citations?: readonly { reference: number; label: string }[] | undefined;
  onEdit?: (() => void) | undefined;
  onNavigate?: ((href: string) => boolean) | undefined;
  onCitation?: ((reference: number) => void) | undefined;
  wikiPages?: readonly { slug: string; title: string }[] | undefined;
}) {
  const scope = createMemo(() => ({ value: props.value, key: props.scopeKey }));
  const language = createMemo(() => documentationLanguage([props.value]));
  const rendered = createMemo(() =>
    markdownHTML(props.value, true, props.citations ?? [], props.wikiPages),
  );
  let activeBtn: HTMLButtonElement | undefined;
  const clipboard = createClipboardFeedback(
    scope,
    (next) => activeBtn && setCopyButtonState(activeBtn, next),
  );
  onCleanup(() => activeBtn && setCopyButtonState(activeBtn, "idle"));

  async function onClick(event: MouseEvent & { currentTarget: HTMLElement }) {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const cite = target.closest<HTMLButtonElement>("button[data-citation]");
    if (cite && event.currentTarget.contains(cite)) {
      const ref = Number(cite.dataset["citation"]);
      if (Number.isFinite(ref)) props.onCitation?.(ref);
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
    )
      return event.preventDefault();
    const btn = target.closest<HTMLButtonElement>('button[aria-label="Copy code"]');
    if (btn) {
      if (clipboard.state() === "pending") return;
      if (activeBtn && activeBtn !== btn) setCopyButtonState(activeBtn, "idle");
      activeBtn = btn;
      return void (await clipboard.copy(
        btn.closest("pre")?.querySelector("code")?.textContent ?? "",
      ));
    }
    if (!target.closest("a,input,button")) props.onEdit?.();
  }

  return (
    <>
      <article
        class={props.class}
        tabindex={props.onEdit ? "0" : undefined}
        aria-label={props.label}
        lang={language()}
        innerHTML={rendered()}
        onClick={(e) => void onClick(e)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && e.target === e.currentTarget && props.onEdit) {
            e.preventDefault();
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
