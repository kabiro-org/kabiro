import { createSignal, createUniqueId, onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";

export function DocumentLinkEditor(props: {
  inputLabel: string;
  onInsert(href: string): void;
  onCancel(): void;
}) {
  const id = createUniqueId();
  const [address, setAddress] = createSignal("");
  const [error, setError] = createSignal(false);
  let input: HTMLInputElement | undefined;
  onSettled(() => {
    input?.focus({ preventScroll: true });
  });

  function insert() {
    const value = address().trim();
    if (!value) return;
    const href = /^https?:\/\//i.test(value) ? value : `https://${value}`;
    try {
      if (!["http:", "https:"].includes(new URL(href).protocol)) throw new Error("Unsupported URL");
    } catch {
      setError(true);
      return;
    }
    props.onInsert(href);
  }

  return (
    <form
      class="document-link-editor grid w-full min-w-0 gap-2"
      aria-label={t("tickets.editorLinkInsert")}
      onSubmit={(event) => {
        event.preventDefault();
        insert();
      }}
    >
      <div class="document-link-heading flex min-w-0 items-center justify-between gap-2">
        <label for={id}>{t("tickets.editorLinkAddress")}</label>
        <button
          type="button"
          class="document-link-cancel bare-icon"
          aria-label={t("tickets.editorLinkCancel")}
          title={t("tickets.editorLinkCancel")}
          onClick={props.onCancel}
        >
          <Icon name="close" />
        </button>
      </div>
      <div class="document-link-fields flex min-w-0 items-center gap-2">
        <Input
          id={id}
          ref={input}
          class="min-w-0 flex-1"
          aria-label={props.inputLabel}
          aria-invalid={error() ? "true" : undefined}
          aria-describedby={error() ? `${id}-error` : undefined}
          placeholder={t("tickets.editorLinkPlaceholder")}
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          inputmode="url"
          value={address()}
          onValueChange={(next) => {
            setAddress(next);
            setError(false);
          }}
        />
        <button
          type="submit"
          class="document-link-insert primary-button flex-none whitespace-nowrap"
          disabled={!address().trim()}
        >
          {t("tickets.editorLinkInsert")}
        </button>
      </div>
      <Show when={error()}>
        <p
          id={`${id}-error`}
          class="document-link-error m-0 text-sm leading-[1.6] text-danger"
          role="alert"
        >
          {t("tickets.editorLinkInvalidUrl")}
        </p>
      </Show>
    </form>
  );
}
