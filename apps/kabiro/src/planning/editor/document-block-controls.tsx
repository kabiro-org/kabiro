import { createSignal, For, Show } from "solid-js";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { CopyButton } from "../../app/ui/feedback";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { ChoiceSelect } from "../../app/ui/select";
import type { DocumentBlockState, DocumentEditor, TableCommand } from "./document-model";
import { codeLanguages } from "./markdown";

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

function findScrollContainer(element: HTMLElement): HTMLElement | null {
  let current = element.parentElement;
  while (current && current !== document.documentElement) {
    const style = getComputedStyle(current);
    if (/(?:auto|scroll|overlay)/.test(`${style.overflowY} ${style.overflowX} ${style.overflow}`)) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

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
  createChangeEffect(
    () => props.state,
    () => {
      setOpen(false);
    },
  );
  createChangeEffect(
    () => ({ state: props.state, host: props.host, editorElement: props.editor?.element }),
    ({ state, host, editorElement }) => {
      if (!state || !host) return;
      if (state.kind === "code") {
        state.element.setAttribute("data-code-controls", "true");
      }
      const place = () => {
        if (!controls || !state.element.isConnected) return;
        const root = host.getBoundingClientRect();
        const block = state.element.getBoundingClientRect();
        if (state.kind === "code") {
          // Attach flush as an integrated compact header bar across the top of the code block.
          controls.style.top = `${block.top - root.top + 1}px`;
          controls.style.left = `${block.left - root.left + 1}px`;
          controls.style.right = "";
          controls.style.width = `${Math.max(0, block.width - 2)}px`;
        } else {
          // Dock compact table menu pill cleanly at the top-right corner of the table.
          controls.style.width = "";
          controls.style.left = "";
          controls.style.top = `${Math.max(0, block.top - root.top - controls.offsetHeight - 4)}px`;
          controls.style.right = `${Math.max(0, root.right - block.right)}px`;
        }
      };
      let disposed = false;
      const resize = new ResizeObserver(place);
      resize.observe(host);
      if (editorElement && editorElement !== host) resize.observe(editorElement);
      resize.observe(state.element);
      const scrollContainer = findScrollContainer(host);
      const blockScrollContainer = findScrollContainer(state.element);
      const scrollTargets: Array<HTMLElement | Window> = [scrollContainer ?? window];
      if (
        blockScrollContainer &&
        blockScrollContainer !== scrollContainer &&
        host.contains(blockScrollContainer)
      ) {
        scrollTargets.push(blockScrollContainer);
      }
      for (const target of scrollTargets) {
        target.addEventListener("scroll", place, { passive: true });
      }
      window.addEventListener("resize", place, { passive: true });
      queueMicrotask(() => {
        if (disposed) return;
        if (controls) resize.observe(controls);
        place();
      });
      return () => {
        disposed = true;
        resize.disconnect();
        for (const target of scrollTargets) {
          target.removeEventListener("scroll", place);
        }
        window.removeEventListener("resize", place);
        if (state.kind === "code") {
          state.element.removeAttribute("data-code-controls");
        }
      };
    },
  );
  return (
    <Show when={props.state}>
      {(state) => (
        <div
          class={
            state().kind === "code"
              ? "document-block-controls is-code-header absolute z-[var(--layer-menu)] flex h-7 items-center justify-between gap-2 rounded-t-[calc(var(--radius-sm)-1px)] border-b border-line-subtle bg-metadata px-2 text-xs backdrop-blur-sm [&_button]:min-h-0 [&_button]:rounded-xs [&_button]:border-0 [&_button]:bg-transparent [&_button]:px-1.5 [&_button]:py-0.5 [&_button]:[font:inherit] [&_button]:text-ink-muted [&_button]:hover:bg-accent [&_button]:hover:text-ink"
              : "document-block-controls is-table-pill glass-document-popover absolute z-[var(--layer-menu)] flex max-w-full items-center gap-1 rounded-xs border border-line-subtle px-1 py-0.5 text-xs shadow-control [&_button]:min-h-0 [&_button]:rounded-xs [&_button]:border-0 [&_button]:bg-transparent [&_button]:px-2 [&_button]:py-1 [&_button]:[font:inherit] [&_button]:text-ink-muted [&_button]:hover:bg-accent [&_button]:hover:text-ink"
          }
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
                  size="compact"
                  variant="ghost"
                  class="text-ink-muted"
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
