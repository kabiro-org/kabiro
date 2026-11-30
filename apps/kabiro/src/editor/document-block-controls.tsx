import { createEffect, createSignal, For, Show } from "solid-js";
import { type TranslationKey, t } from "../i18n/client";
import { CopyButton } from "../ui/feedback";
import { codeLanguages } from "./code-highlighting";
import type { DocumentBlockState, DocumentEditor, TableCommand } from "./document-model";

const tableActions = [
  ["addColumnBefore", "tickets.editorTableAddColBefore"],
  ["addColumnAfter", "tickets.editorTableAddColAfter"],
  ["addRowBefore", "tickets.editorTableAddRowBefore"],
  ["addRowAfter", "tickets.editorTableAddRowAfter"],
  ["toggleHeaderRow", "tickets.editorTableToggleHeader"],
  ["deleteColumn", "tickets.editorTableDeleteCol"],
  ["deleteRow", "tickets.editorTableDeleteRow"],
  ["deleteTable", "tickets.editorTableDelete"],
] as const satisfies ReadonlyArray<readonly [TableCommand, TranslationKey]>;

export function DocumentBlockControls(props: {
  state: DocumentBlockState | undefined;
  editor: DocumentEditor | undefined;
  host: HTMLElement | undefined;
  editable: boolean;
}) {
  const [open, setOpen] = createSignal(false);
  const code = () => {
    const state = props.state;
    return state?.kind === "code" ? state : undefined;
  };
  let controls: HTMLDivElement | undefined;
  let tableButton: HTMLButtonElement | undefined;
  createEffect(
    () => open(),
    (opened) => {
      if (!opened) return;
      const outside = (event: PointerEvent) => {
        if (event.target instanceof Node && !controls?.contains(event.target)) setOpen(false);
      };
      const closeOnEscape = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          setOpen(false);
          tableButton?.focus();
        }
      };
      document.addEventListener("pointerdown", outside);
      document.addEventListener("keydown", closeOnEscape, true);
      return () => {
        document.removeEventListener("pointerdown", outside);
        document.removeEventListener("keydown", closeOnEscape, true);
      };
    },
  );
  createEffect(
    () => props.state,
    () => {
      setOpen(false);
    },
  );
  createEffect(
    () => ({ state: props.state, host: props.host }),
    ({ state, host }) => {
      if (!state || !host) return;
      const place = () => {
        if (!controls || !state.element.isConnected) return;
        const root = host.getBoundingClientRect();
        const block = state.element.getBoundingClientRect();
        // The editor reserves a strip above code and tables, so the controls never cover content.
        controls.style.top = `${block.top - root.top - controls.offsetHeight - 2}px`;
        controls.style.right = "0px";
      };
      const resize = new ResizeObserver(place);
      resize.observe(host);
      queueMicrotask(place);
      return () => resize.disconnect();
    },
  );
  return (
    <Show when={props.state}>
      {(state) => (
        <div
          class="document-block-controls absolute z-[var(--layer-menu)] flex max-w-full items-center gap-1 rounded-xs border border-line-subtle bg-document-popover p-1 text-xs shadow-control [&_button]:rounded-xs [&_button]:border-0 [&_button]:bg-transparent [&_button]:px-2 [&_button]:py-1 [&_button]:[font:inherit] [&_button]:text-ink-muted [&_button]:hover:bg-accent [&_button]:hover:text-ink [&_select]:rounded-xs [&_select]:border-0 [&_select]:bg-transparent [&_select]:px-2 [&_select]:py-1 [&_select]:[font:inherit] [&_select]:text-ink-muted"
          role="toolbar"
          aria-label={t("tickets.editorBlockControlsAria")}
          ref={controls}
          onMouseDown={(event) => {
            if (!(event.target instanceof HTMLSelectElement)) event.preventDefault();
          }}
        >
          <Show
            when={state().kind === "table" && props.editable}
            fallback={
              <Show when={state().kind === "code"}>
                <select
                  aria-label={t("tickets.editorCodeLanguageAria")}
                  disabled={!props.editable}
                  value={code()?.language ?? "plaintext"}
                  onChange={(event) => props.editor?.language(event.currentTarget.value)}
                >
                  <For each={codeLanguages}>
                    {(language) => (
                      <option value={language}>
                        {language === "plaintext" ? t("tickets.editorPlainText") : language}
                      </option>
                    )}
                  </For>
                  <Show
                    when={
                      code()?.language &&
                      !codeLanguages.some((language) => language === code()?.language)
                    }
                  >
                    <option value={code()?.language ?? ""}>{code()?.language}</option>
                  </Show>
                </select>
                <CopyButton
                  value={code()?.text ?? ""}
                  scope={code()?.element}
                  accessibleLabel={t("tickets.editorCopyCode")}
                  successMessage={t("tickets.editorCodeCopied")}
                  errorMessage={t("tickets.editorCopyCodeError")}
                />
              </Show>
            }
          >
            <button
              type="button"
              aria-expanded={open() ? "true" : "false"}
              aria-label={t("tickets.editorTableActionsAria")}
              ref={tableButton}
              onClick={() => setOpen((value) => !value)}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setOpen(true);
                  queueMicrotask(() =>
                    controls?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus(),
                  );
                }
              }}
            >
              {t("tickets.editorTableButton")}
            </button>
            <Show when={open()}>
              <div
                class="document-table-menu glass-document-popover absolute top-full right-0 grid min-w-[calc(var(--space-12)*3)] rounded-menu p-[var(--menu-padding)]"
                role="menu"
                aria-label={t("tickets.editorTableActionsAria")}
                onKeyDown={(event) => {
                  const items = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
                  );
                  const active = document.activeElement;
                  const index = active instanceof HTMLButtonElement ? items.indexOf(active) : -1;
                  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                  event.preventDefault();
                  const next =
                    event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? items.length - 1
                        : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
                          items.length;
                  items[next]?.focus();
                }}
              >
                <For each={tableActions}>
                  {([command, labelKey]) => (
                    <button
                      type="button"
                      class="text-left focus-visible:bg-accent focus-visible:text-ink"
                      role="menuitem"
                      onClick={() => {
                        props.editor?.table(command);
                        setOpen(false);
                      }}
                    >
                      {t(labelKey)}
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </div>
      )}
    </Show>
  );
}
