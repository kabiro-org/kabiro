import { createMemo, onCleanup, onSettled, Show } from "solid-js";
import { documentationLanguage } from "#domain/knowledge";
import { t } from "../../app/i18n/client";
import { createClipboardFeedback, setCopyButtonState } from "../../app/ui/client";
import { markdownHTML } from "./markdown";

export function MarkdownReader(props: {
  value: string;
  label: string;
  scopeKey?: string | undefined;
  class: string;
}) {
  const scope = createMemo(() => ({ value: props.value, key: props.scopeKey }));
  const language = createMemo(() => documentationLanguage([props.value]));
  const rendered = createMemo(() => markdownHTML(props.value, true));
  let articleEl: HTMLElement | undefined;
  let activeBtn: HTMLButtonElement | undefined;
  const clipboard = createClipboardFeedback(
    scope,
    (next) => activeBtn && setCopyButtonState(activeBtn, next),
  );
  onCleanup(() => activeBtn && setCopyButtonState(activeBtn, "idle"));

  onSettled(() => {
    const el = articleEl;
    if (!el) return;
    const onClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const btn = target.closest<HTMLButtonElement>('button[aria-label="Copy code"]');
      if (!btn || clipboard.state() === "pending") return;
      if (activeBtn && activeBtn !== btn) setCopyButtonState(activeBtn, "idle");
      activeBtn = btn;
      void clipboard.copy(btn.closest("pre")?.querySelector("code")?.textContent ?? "");
    };
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  });

  return (
    <>
      <article
        ref={articleEl}
        class={props.class}
        aria-label={props.label}
        lang={language()}
        innerHTML={rendered()}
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
