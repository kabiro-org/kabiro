import { createSignal, For, Show } from "solid-js";
import {
  type LibraryCover,
  type LibraryCoverKey,
  libraryCoverCatalog,
} from "#domain/conversation/library-covers";
import { t } from "../../app/i18n/client";
import { libraryCoverURL } from "./catalog";

export function LibraryCoverPicker(props: {
  kind: "skill" | "mcp";
  cover?: LibraryCover | null | undefined;
  busy: boolean;
  onSave: (key: LibraryCoverKey, expectedVersion: number) => Promise<boolean>;
}) {
  const [open, setOpen] = createSignal(false);
  const [selected, setSelected] = createSignal<LibraryCoverKey>();
  const [basis, setBasis] = createSignal(0);
  const [error, setError] = createSignal("");
  const identity = `library-cover-${crypto.randomUUID()}`;
  let trigger: HTMLButtonElement | undefined;
  let panel: HTMLElement | undefined;
  const selectedName = () => libraryCoverCatalog.find((cover) => cover.key === selected())?.name;
  function close() {
    setOpen(false);
    setError("");
    requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
  }
  async function save() {
    const key = selected();
    if (!key || props.busy) return;
    setError("");
    if (await props.onSave(key, basis())) close();
    else setError(t("knowledge.coverSaveFailed"));
  }
  return (
    <section
      class="library-cover-picker -mt-4 mb-6 min-w-0"
      data-kind={props.kind}
      aria-label={t("knowledge.coverAppearance")}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open()) {
          event.preventDefault();
          event.stopPropagation();
          if (!props.busy) close();
        }
      }}
    >
      <button
        ref={(element) => {
          trigger = element;
        }}
        type="button"
        class="quiet-button"
        aria-expanded={open() ? "true" : "false"}
        aria-controls={identity}
        disabled={props.busy}
        onClick={() => {
          if (open()) return close();
          setSelected(props.cover?.key);
          setBasis(props.cover?.version ?? 0);
          setError("");
          setOpen(true);
          requestAnimationFrame(() =>
            (
              panel?.querySelector<HTMLInputElement>("input:checked") ??
              panel?.querySelector<HTMLInputElement>("input")
            )?.focus(),
          );
        }}
      >
        {t("knowledge.coverChange")}
      </button>
      <Show when={open()}>
        <section
          id={identity}
          class="library-cover-panel grid gap-3 mt-4 py-4 border-y border-line-subtle"
          aria-label={t("knowledge.coverSelection")}
          ref={(element) => {
            panel = element;
          }}
        >
          <fieldset class="min-w-0 m-0 p-0 border-0" disabled={props.busy}>
            <legend class="mb-3 font-medium">{t("knowledge.coverChoose")}</legend>
            <div class="library-cover-options grid grid-cols-[repeat(auto-fill,minmax(100px,1fr))] items-start gap-4 max-h-96 overflow-auto overscroll-contain [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent] p-1 @max-[440px]/skill-library:grid-cols-[repeat(3,minmax(0,1fr))] @max-[440px]/skill-library:gap-3">
              <For each={libraryCoverCatalog}>
                {(cover) => (
                  <label class="library-cover-option group grid gap-2! cursor-pointer font-normal! has-[input:disabled]:cursor-default">
                    <img
                      class={`block w-full h-auto object-cover rounded-xs ${props.kind === "mcp" ? "aspect-[3/2]" : "aspect-[3/4]"} group-hover:outline-1 group-hover:outline-ink-muted group-hover:outline-offset-2 group-has-[input:checked]:outline-2 group-has-[input:checked]:outline-river-deep group-has-[input:checked]:outline-offset-2 group-has-[input:focus-visible]:outline-2 group-has-[input:focus-visible]:outline-focus group-has-[input:focus-visible]:outline-offset-2`}
                      src={libraryCoverURL(cover.key, props.kind)}
                      width={props.kind === "skill" ? 384 : 768}
                      height="512"
                      alt=""
                      loading="lazy"
                      decoding="async"
                    />
                    <span class="flex items-baseline gap-1 text-xs [overflow-wrap:anywhere]">
                      <input
                        class="flex-[0_0_14px] w-[14px] h-[14px] min-h-[14px]! m-0 accent-river-deep"
                        type="radio"
                        name={identity}
                        value={cover.key}
                        checked={selected() === cover.key}
                        onChange={() => {
                          setSelected(cover.key);
                          setError("");
                        }}
                      />
                      {cover.name}
                    </span>
                  </label>
                )}
              </For>
            </div>
          </fieldset>
          <p class="library-cover-selection text-ink-muted text-xs" aria-live="polite">
            {selectedName()
              ? t("knowledge.coverSelected", { name: selectedName() })
              : t("knowledge.coverSelectHint")}
          </p>
          <Show when={error()}>
            <p role="alert">{error()}</p>
          </Show>
          <div class="model-settings-actions flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle pt-4">
            <button type="button" class="quiet-button" disabled={props.busy} onClick={close}>
              {t("common.cancel")}
            </button>
            <button
              type="button"
              class="primary-button"
              disabled={props.busy || !selected() || selected() === props.cover?.key}
              onClick={() => void save()}
            >
              {props.busy ? t("common.saving") : t("knowledge.coverSave")}
            </button>
          </div>
        </section>
      </Show>
    </section>
  );
}
