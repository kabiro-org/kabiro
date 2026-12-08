import { createEffect, createSignal, For, Show } from "solid-js";
import { type TranslationKey, t } from "../../app/i18n/client";
import { CopyButton } from "../../app/ui/feedback";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { ChoiceSelect } from "../../app/ui/select";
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
                <ChoiceSelect
                  class="min-h-7! border-0! bg-transparent! px-2! py-1! text-xs! text-ink-muted shadow-none!"
                  aria-label={t("tickets.editorCodeLanguageAria")}
                  disabled={!props.editable}
                  value={code()?.language ?? "plaintext"}
                  options={[
                    ...codeLanguages.map((language) => ({
                      value: language,
                      label: language === "plaintext" ? t("tickets.editorPlainText") : language,
                    })),
                    ...(code()?.language &&
                    !codeLanguages.some((language) => language === code()?.language)
                      ? [{ value: code()?.language ?? "", label: code()?.language ?? "" }]
                      : []),
                  ]}
                  onChange={(value) => props.editor?.language(value)}
                />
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
            <Menu open={open()} onOpenChange={setOpen}>
              <MenuTrigger aria-label={t("tickets.editorTableActionsAria")}>
                {t("tickets.editorTableButton")}
              </MenuTrigger>
              <MenuContent
                class="document-table-menu glass-document-popover min-w-[calc(var(--space-12)*3)] rounded-menu p-[var(--menu-padding)]"
                align="end"
                aria-label={t("tickets.editorTableActionsAria")}
              >
                <For each={tableActions}>
                  {([command, labelKey]) => (
                    <MenuItem
                      value={command}
                      class="px-2 py-1 text-xs font-normal"
                      onSelect={() => {
                        props.editor?.table(command);
                      }}
                    >
                      {t(labelKey)}
                    </MenuItem>
                  )}
                </For>
              </MenuContent>
            </Menu>
          </Show>
        </div>
      )}
    </Show>
  );
}
