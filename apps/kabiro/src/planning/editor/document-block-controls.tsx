import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { type TranslationKey, t } from "../../app/i18n/client";
import { CopyButton } from "../../app/ui/feedback";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { ChoiceSelect } from "../../app/ui/select";
import { observeFloatingPosition } from "./document-editor-popovers";
import {
  type DocumentBlockState,
  type DocumentEditor,
  findScrollContainer,
  type TableCommand,
} from "./document-model";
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

function BlockControlsOverlay(props: {
  kind: "table" | "code";
  element: HTMLElement;
  host: HTMLElement;
  editorElement: HTMLElement | undefined;
  code: () => Extract<DocumentBlockState, { kind: "code" }> | undefined;
  editor: DocumentEditor | undefined;
  editable: boolean;
}) {
  const [open, setOpen] = createSignal(false);
  let controls: HTMLDivElement | undefined;
  onSettled(() => {
    const { kind, element, host, editorElement } = props;
    if (kind === "code") element.setAttribute("data-code-controls", "true");
    const place = () => {
      if (!controls || !element.isConnected) return;
      const root = host.getBoundingClientRect();
      const block = element.getBoundingClientRect();
      if (kind === "code") {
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
    const scrollContainer = findScrollContainer(host);
    const blockScrollContainer = findScrollContainer(element);
    const scrollTargets: Array<HTMLElement | Window> = [scrollContainer ?? window];
    if (
      blockScrollContainer &&
      blockScrollContainer !== scrollContainer &&
      host.contains(blockScrollContainer)
    )
      scrollTargets.push(blockScrollContainer);
    const stopPositioning = observeFloatingPosition({
      targets: [host, editorElement !== host ? editorElement : undefined, element, controls],
      scrollTargets,
      place,
    });
    return () => {
      stopPositioning();
      if (kind === "code") element.removeAttribute("data-code-controls");
    };
  });
  return (
    <div
      class={
        props.kind === "code"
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
        when={props.kind === "table" && props.editable}
        fallback={
          <Show when={props.kind === "code"}>
            <ChoiceSelect
              size="compact"
              variant="ghost"
              class="text-ink-muted"
              aria-label={t("tickets.editorCodeLanguageAria")}
              disabled={!props.editable}
              value={props.code()?.language ?? "plaintext"}
              options={[
                ...codeLanguages.map((language) => ({
                  value: language,
                  label: language === "plaintext" ? t("tickets.editorPlainText") : language,
                })),
                ...(props.code()?.language &&
                !codeLanguages.some((language) => language === props.code()?.language)
                  ? [{ value: props.code()?.language ?? "", label: props.code()?.language ?? "" }]
                  : []),
              ]}
              onChange={(value) => props.editor?.language(value)}
            />
            <CopyButton
              value={props.code()?.text ?? ""}
              scope={props.code()?.element}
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
  );
}

export function DocumentBlockControls(props: {
  state: DocumentBlockState | undefined;
  editor: DocumentEditor | undefined;
  host: HTMLElement | undefined;
  editable: boolean;
}) {
  const code = () => (props.state?.kind === "code" ? props.state : undefined);
  const anchor = createMemo(
    () =>
      props.state && props.host
        ? {
            kind: props.state.kind,
            element: props.state.element,
            host: props.host,
            editorElement: props.editor?.element,
          }
        : undefined,
    {
      equals: (a, b) =>
        a?.kind === b?.kind &&
        a?.element === b?.element &&
        a?.host === b?.host &&
        a?.editorElement === b?.editorElement,
    },
  );
  return (
    <Show when={anchor()} keyed>
      {(current) => (
        <BlockControlsOverlay
          kind={current.kind}
          element={current.element}
          host={current.host}
          editorElement={current.editorElement}
          code={code}
          editor={props.editor}
          editable={props.editable}
        />
      )}
    </Show>
  );
}
