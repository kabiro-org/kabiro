import type { JSX } from "@solidjs/web";
import { createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import { type TranslationKey, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon, type IconName } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemIcon,
  MenuSeparator,
  MenuTrigger,
} from "../../app/ui/menu";
import { bindSurfaceLayer } from "../../app/ui/popover";
import { VoiceInputButton } from "../../integrations/voice/client";
import {
  type BlockAction,
  type BlockHandleInfo,
  type DocumentActiveMarks,
  type DocumentBlock,
  type DocumentFormat,
  type DocumentSlashItem,
  type EditorRectangle,
  editorPopoverPosition,
  type TableCommand,
} from "./document-model";

export const isLinkShortcut = (e: KeyboardEvent): boolean =>
  (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k";

const TABLE_ACTIONS: ReadonlyArray<readonly [TableCommand, TranslationKey]> = [
  ["addColumnBefore", "tickets.editorTableAddColBefore"],
  ["addColumnAfter", "tickets.editorTableAddColAfter"],
  ["addRowBefore", "tickets.editorTableAddRowBefore"],
  ["addRowAfter", "tickets.editorTableAddRowAfter"],
  ["toggleHeaderRow", "tickets.editorTableToggleHeader"],
  ["deleteColumn", "tickets.editorTableDeleteCol"],
  ["deleteRow", "tickets.editorTableDeleteRow"],
  ["deleteTable", "tickets.editorTableDelete"],
];
const SLASH_BLOCK_ICONS: Readonly<Record<string, IconName>> = {
  acceptance: "check-square",
  "non-goal": "minus-circle",
  "bullet-list": "list-bullet",
  "numbered-list": "list-numbered",
  checklist: "list-check",
  quote: "quote",
  callout: "callout",
  toggle: "toggle",
  "code-block": "code",
  table: "table",
  divider: "divider",
  image: "image",
  file: "file",
  voice: "mic",
};
const TOOLBAR_BLOCK_BUTTONS: ReadonlyArray<
  readonly [DocumentActiveMarks["block"], TranslationKey, string]
> = [
  ["paragraph", "tickets.blockParagraph", "T"],
  ["heading-1", "tickets.blockHeading1", "H1"],
  ["heading-2", "tickets.blockHeading2", "H2"],
  ["heading-3", "tickets.blockHeading3", "H3"],
];
const TOOLBAR_MARK_BUTTONS: ReadonlyArray<
  readonly ["bold" | "italic" | "strike" | "code", TranslationKey, IconName]
> = [
  ["bold", "tickets.editorFormatBold", "bold"],
  ["italic", "tickets.editorFormatItalic", "italic"],
  ["strike", "tickets.editorFormatStrike", "strike"],
  ["code", "common.code", "code"],
];
const SLASH_BLOCK_LABELS: Readonly<Record<string, string>> = {
  paragraph: "T",
  "heading-1": "H1",
  "heading-2": "H2",
  "heading-3": "H3",
  heading: "H2",
};
const SLASH_SECTION_KEYS: Readonly<Record<string, TranslationKey>> = {
  ticket: "tickets.editorSlashGroupTicket",
  basic: "tickets.editorSlashGroupBasic",
  structure: "tickets.editorSlashGroupStructure",
  document: "tickets.editorSlashGroupStructure",
};
const TOOLBAR_BTN_CLASS =
  "selection-toolbar-btn h-[var(--editor-format-control-height)] min-h-0 min-w-[var(--editor-format-control-height)] px-1.5 text-xs font-semibold text-ink aria-pressed:bg-accent aria-pressed:text-river-deep";

function DocumentLinkEditor(props: {
  inputLabel: string;
  initialHref?: string | null | undefined;
  onInsert(href: string): void;
  onOpenLink?: ((href: string) => void) | undefined;
  onUnlink?: (() => void) | undefined;
  onCancel(): void;
}) {
  const id = createUniqueId();
  const [address, setAddress] = createSignal(() => props.initialHref ?? "");
  const [error, setError] = createSignal(false);
  let input: HTMLInputElement | undefined;
  onSettled(() => {
    input?.focus({ preventScroll: true });
    input?.select();
  });

  function insert() {
    const value = address().trim();
    if (!value) return;
    if (/^#wiki\/[a-z0-9-]+$/i.test(value)) return props.onInsert(value);
    const href = /^https?:\/\//i.test(value) ? value : `https://${value}`;
    try {
      if (!["http:", "https:"].includes(new URL(href).protocol)) throw new Error("Unsupported URL");
    } catch {
      return setError(true);
    }
    props.onInsert(href);
  }

  const actionLabel = () =>
    t(props.initialHref ? "tickets.editorLinkUpdate" : "tickets.editorLinkInsert");

  return (
    <form
      class="document-link-editor grid w-full min-w-0 gap-2"
      aria-label={actionLabel()}
      onSubmit={(e) => {
        e.preventDefault();
        insert();
      }}
    >
      <div class="document-link-heading flex min-w-0 items-center justify-between gap-2">
        <label
          for={id}
          class="font-sans text-sm font-medium leading-[var(--leading-label)] text-ink"
        >
          {t("tickets.editorLinkAddress")}
        </label>
        <div class="flex items-center gap-1">
          <Show when={props.initialHref && props.onOpenLink}>
            <Button
              variant="icon"
              size="xs"
              aria-label={t("tickets.editorLinkOpen")}
              title={t("tickets.editorLinkOpen")}
              onClick={() => props.onOpenLink?.(props.initialHref ?? "")}
            >
              <Icon name="external" />
            </Button>
          </Show>
          <Show when={props.initialHref && props.onUnlink}>
            <Button
              variant="icon"
              size="xs"
              class="text-danger! hover:text-danger!"
              aria-label={t("tickets.editorLinkRemove")}
              title={t("tickets.editorLinkRemove")}
              onClick={() => props.onUnlink?.()}
            >
              <Icon name="trash" />
            </Button>
          </Show>
          <Button
            variant="icon"
            size="xs"
            aria-label={t("tickets.editorLinkCancel")}
            title={t("tickets.editorLinkCancel")}
            onClick={props.onCancel}
          >
            <Icon name="close" />
          </Button>
        </div>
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
        <Button
          type="submit"
          variant="primary"
          size="sm"
          class="document-link-insert flex-none whitespace-nowrap"
          disabled={!address().trim()}
        >
          {actionLabel()}
        </Button>
      </div>
      <Show when={error()}>
        <p
          id={`${id}-error`}
          class="document-link-error m-0 text-sm leading-[var(--leading-body)] text-danger"
          role="alert"
        >
          {t("tickets.editorLinkInvalidUrl")}
        </p>
      </Show>
    </form>
  );
}

/** Position a floating editor popover directly from ProseMirror coordsAtPos coordinates. */
export function bindEditorPopover(options: {
  element: HTMLElement;
  anchor: () => EditorRectangle | undefined;
  root: HTMLElement;
  preferBelow: () => boolean;
  onDismiss: () => void;
  shouldKeepOpen?: () => boolean;
}): { place: () => void; dispose: () => void } {
  const place = () => {
    const anchor = options.anchor();
    if (!anchor || !options.element.isConnected) return;
    const [origin, size, preferBelow] = [
      options.root.getBoundingClientRect(),
      options.element.getBoundingClientRect(),
      options.preferBelow(),
    ];
    const pos = editorPopoverPosition({
      anchor,
      bounds: { left: 8, top: 8, right: window.innerWidth - 8, bottom: window.innerHeight - 8 },
      width: size.width,
      height: size.height,
      gap: 8,
      preferBelow,
      align:
        preferBelow || options.element.classList.contains("is-link-editing") ? "start" : "center",
    });
    options.element.style.left = `${pos.left - origin.left}px`;
    options.element.style.top = `${pos.top - origin.top}px`;
    options.element.setAttribute("data-placement", "floating");
    options.element.setAttribute("data-positioned", "true");
  };
  queueMicrotask(place);
  window.addEventListener("resize", place, { passive: true });
  const unbindLayer = bindSurfaceLayer(options.element, {
    onDismiss: () => !options.shouldKeepOpen?.() && options.onDismiss(),
    closeOnFocusOut: false,
    autoFocus: false,
  });
  return {
    place: () => queueMicrotask(place),
    dispose: () => {
      window.removeEventListener("resize", place);
      unbindLayer();
    },
  };
}

export function TableActionsMenu(props: { onCommand: (cmd: TableCommand) => void }) {
  const [open, setOpen] = createSignal(false);
  return (
    <div
      class="document-block-controls is-table-pill glass-document-popover absolute top-1.5 right-1.5 z-[var(--layer-menu)] flex items-center gap-1 rounded-xs border border-line-subtle px-1 py-0.5 text-xs shadow-control [&_button]:min-h-0 [&_button]:rounded-xs [&_button]:border-0 [&_button]:bg-transparent [&_button]:px-2 [&_button]:py-1 [&_button]:[font:inherit] [&_button]:text-ink-muted [&_button]:hover:bg-accent [&_button]:hover:text-ink"
      role="toolbar"
      aria-label={t("tickets.editorBlockControlsAria")}
      onMouseDown={(e) => e.preventDefault()}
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
          <For each={TABLE_ACTIONS}>
            {([command, labelKey]) => (
              <MenuItem
                value={command}
                class="px-2 py-1 text-xs font-normal"
                onSelect={() => props.onCommand(command)}
              >
                {t(labelKey)}
              </MenuItem>
            )}
          </For>
        </MenuContent>
      </Menu>
    </div>
  );
}

export function handleSlashMenuKeyDown<T>(
  event: KeyboardEvent,
  options: {
    items: readonly T[];
    activeIndex: number;
    setActiveIndex: (next: number) => void;
    onSelect: (item: T) => void;
    onClose: () => void;
  },
): boolean {
  if (event.isComposing) return false;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (options.items.length)
      options.setActiveIndex(
        (options.activeIndex + (event.key === "ArrowDown" ? 1 : -1) + options.items.length) %
          options.items.length,
      );
    return true;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    const chosen = options.items[options.activeIndex] ?? options.items[0];
    if (chosen) options.onSelect(chosen);
    return true;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    options.onClose();
    return true;
  }
  return false;
}

export function DocumentSelectionToolbar(props: {
  ref?: ((element: HTMLDivElement) => void) | undefined;
  ariaLabel: string;
  linkEditing: boolean;
  activeMarks?: DocumentActiveMarks | undefined;
  voiceActive?: boolean | undefined;
  voiceDisabled?: boolean | undefined;
  actions: {
    format(command: DocumentFormat): void;
    startLink(): void;
    applyLink(href: string): void;
    openLink(href: string): void;
    unlink(): void;
    close(): void;
    voiceState(active: boolean): void;
    voiceTranscript(transcript: string): void;
  };
  extraActions?: JSX.Element | undefined;
}) {
  const blockType = () => props.activeMarks?.block ?? "paragraph";
  return (
    <div
      ref={props.ref}
      class={[
        "selection-toolbar glass-document-popover transition-none absolute z-8 flex min-h-8 max-w-[calc(100%-var(--space-4))] items-center gap-0.5 rounded-sm p-1 text-ink [&:not([data-positioned])]:invisible",
        { "is-link-editing w-[var(--editor-link-width)] p-3": Boolean(props.linkEditing) },
        { "is-voice-active": Boolean(props.voiceActive) },
      ]}
      role="toolbar"
      aria-label={props.ariaLabel}
      onMouseDown={(e) => !props.linkEditing && e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || props.voiceActive) return;
        e.preventDefault();
        e.stopPropagation();
        props.actions.close();
      }}
    >
      <Show
        when={props.linkEditing}
        fallback={
          <>
            <For each={TOOLBAR_BLOCK_BUTTONS}>
              {([command, labelKey, text]) => (
                <Button
                  variant="ghost"
                  size="xs"
                  class={TOOLBAR_BTN_CLASS}
                  aria-label={t(labelKey)}
                  title={t(labelKey)}
                  aria-pressed={blockType() === command ? "true" : "false"}
                  onClick={() => props.actions.format(command)}
                >
                  {text}
                </Button>
              )}
            </For>
            <span
              class="selection-toolbar-divider mx-1 h-4 w-px flex-none bg-line-subtle"
              aria-hidden="true"
            />
            <For each={TOOLBAR_MARK_BUTTONS}>
              {([command, labelKey, icon]) => (
                <Button
                  variant="ghost"
                  size="xs"
                  class={TOOLBAR_BTN_CLASS}
                  aria-label={t(labelKey)}
                  title={t(labelKey)}
                  aria-pressed={props.activeMarks?.[command] ? "true" : "false"}
                  onClick={() => props.actions.format(command)}
                >
                  <Icon name={icon} />
                </Button>
              )}
            </For>
            <Button
              variant="ghost"
              size="xs"
              class={TOOLBAR_BTN_CLASS}
              aria-label={t("tickets.editorFormatLink")}
              title={`${t("tickets.editorFormatLink")} (⌘K)`}
              aria-pressed={props.activeMarks?.linkHref ? "true" : "false"}
              onClick={() => props.actions.startLink()}
            >
              <Icon name="link" />
            </Button>
            <span class="selection-toolbar-voice inline-flex flex-none items-center">
              <VoiceInputButton
                compact
                disabled={props.voiceDisabled}
                onStateChange={props.actions.voiceState}
                onTranscript={props.actions.voiceTranscript}
              />
            </span>
            {props.extraActions}
          </>
        }
      >
        <DocumentLinkEditor
          inputLabel={t("tickets.editorLinkAddress")}
          initialHref={props.activeMarks?.linkHref}
          onInsert={props.actions.applyLink}
          onOpenLink={props.actions.openLink}
          onUnlink={props.actions.unlink}
          onCancel={props.actions.close}
        />
      </Show>
    </div>
  );
}

export function DocumentSlashMenu<T extends DocumentSlashItem>(props: {
  ref?: ((element: HTMLDivElement) => void) | undefined;
  ariaLabel: string;
  items: readonly T[];
  activeIndex: number;
  onSelect: (item: T) => void;
}) {
  return (
    <div
      ref={props.ref}
      class="specification-command-menu caret-command-menu glass-menu absolute z-8 grid max-h-[min(24rem,50vh)] min-w-[15.5rem] max-w-[calc(100%-var(--space-4))] gap-0.5 overflow-y-auto p-1.5 [&:not([data-positioned])]:invisible"
      role="menu"
      aria-label={props.ariaLabel}
      onMouseDown={(e) => e.preventDefault()}
    >
      <For each={props.items} keyed={(item) => item.id}>
        {(item, index) => {
          const sectionKey = () => {
            const cur = item();
            return cur.section !== undefined &&
              (index() === 0 || props.items[index() - 1]?.section !== cur.section)
              ? SLASH_SECTION_KEYS[cur.section]
              : undefined;
          };
          return (
            <>
              <Show when={sectionKey()}>
                {(key) => (
                  <div
                    class={[
                      "slash-menu-group-label px-2 pt-1.5 pb-1 font-mono text-[10px] font-medium tracking-[0.06em] uppercase text-ink-faint",
                      { "mt-1 border-t border-line-subtle pt-2": Boolean(index() > 0) },
                    ]}
                    role="presentation"
                  >
                    {t(key())}
                  </div>
                )}
              </Show>
              <Button
                role="menuitem"
                data-slash-index={index()}
                class={`flex w-full items-center gap-2.5 rounded-menu-item border-0 bg-transparent px-2 py-1.5 text-left text-sm text-ink shadow-none transition-colors duration-[var(--duration-fast)] hover:bg-accent${props.activeIndex === index() ? " active bg-accent text-river-deep" : ""}`}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => props.onSelect(item())}
              >
                <span
                  class={[
                    "slash-menu-icon inline-grid size-[26px] flex-none place-items-center rounded-xs border border-line-subtle bg-subpane text-ink-muted [&>svg]:size-3.5",
                    {
                      "border-line-accent bg-document text-river-deep": Boolean(
                        props.activeIndex === index(),
                      ),
                    },
                  ]}
                  aria-hidden="true"
                >
                  <Show
                    when={SLASH_BLOCK_ICONS[item().id]}
                    fallback={
                      <span
                        class={
                          SLASH_BLOCK_LABELS[item().id]
                            ? "font-sans text-[11px] font-bold leading-none tracking-tight"
                            : "font-mono text-[11px]"
                        }
                        aria-hidden="true"
                      >
                        {SLASH_BLOCK_LABELS[item().id] ?? "/"}
                      </span>
                    }
                  >
                    {(name) => <Icon name={name()} />}
                  </Show>
                </span>
                <span class="slash-menu-label min-w-0 flex-1 truncate font-medium">
                  {item().label}
                </span>
                <Show when={item().command}>
                  {(cmd) => (
                    <span
                      class="slash-command-hint flex-none rounded-xs bg-subpane px-1.5 py-0.5 font-mono text-[11px] font-normal leading-none text-ink-faint"
                      aria-hidden="true"
                    >
                      {cmd()}
                    </span>
                  )}
                </Show>
              </Button>
            </>
          );
        }}
      </For>
      <Show when={!props.items.length}>
        <small class="px-2 py-1.5 text-xs text-ink-muted">
          {t("tickets.editorNoMatchingBlocks")}
        </small>
      </Show>
    </div>
  );
}

const TURN_INTO_BLOCKS: ReadonlyArray<readonly [DocumentBlock, TranslationKey]> = [
  ["paragraph", "tickets.blockParagraph"],
  ["heading-1", "tickets.blockHeading1"],
  ["heading-2", "tickets.blockHeading2"],
  ["heading-3", "tickets.blockHeading3"],
  ["bullet-list", "tickets.blockBulletList"],
  ["checklist", "tickets.blockChecklist"],
  ["callout", "tickets.blockCallout"],
  ["toggle", "tickets.blockToggle"],
  ["code-block", "tickets.blockCodeBlock"],
];

const GUTTER_BTN_CLASS =
  "inline-grid size-6 min-h-0 min-w-0 cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-faint shadow-none transition-colors duration-[var(--duration-fast)] hover:bg-row-hover hover:text-ink [&_svg]:size-3.5";

export function EditorBlockGutter(props: {
  block: BlockHandleInfo;
  menuOpen: boolean;
  onMenuOpenChange(open: boolean): void;
  onAdd(): void;
  onAction(action: BlockAction): void;
}) {
  return (
    <div
      class="editor-block-gutter absolute -left-13 z-3 hidden items-center gap-0.5 pr-1 select-none md:flex"
      style={{ top: `${Math.max(0, props.block.top)}px` }}
      contenteditable={false}
    >
      <button
        type="button"
        class={GUTTER_BTN_CLASS}
        aria-label={t("tickets.editorAddBlock")}
        title={t("tickets.editorAddBlock")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => props.onAdd()}
      >
        <Icon name="plus" />
      </button>
      <Menu open={props.menuOpen} onOpenChange={props.onMenuOpenChange}>
        <MenuTrigger
          class={GUTTER_BTN_CLASS}
          aria-label={t("tickets.editorBlockActions")}
          title={t("tickets.editorBlockActions")}
          onMouseDown={(e) => e.preventDefault()}
        >
          <Icon name="grip-vertical" />
        </MenuTrigger>
        <MenuContent
          class="w-48"
          align="start"
          side="bottom"
          aria-label={t("tickets.editorBlockActions")}
        >
          <Show when={props.block.canTurnInto !== false}>
            <MenuGroup>
              <MenuGroupLabel>{t("tickets.editorTurnInto")}</MenuGroupLabel>
              <For each={TURN_INTO_BLOCKS}>
                {([blockId, labelKey]) => (
                  <MenuItem
                    value={`turn:${blockId}`}
                    onSelect={() => props.onAction({ turnInto: blockId })}
                  >
                    <Show when={SLASH_BLOCK_ICONS[blockId]}>
                      {(name) => (
                        <MenuItemIcon>
                          <Icon name={name()} />
                        </MenuItemIcon>
                      )}
                    </Show>
                    <span>{t(labelKey)}</span>
                  </MenuItem>
                )}
              </For>
            </MenuGroup>
            <MenuSeparator />
          </Show>
          <MenuGroup>
            <Show when={props.block.index > 0}>
              <MenuItem value="move-up" onSelect={() => props.onAction("move-up")}>
                <span>{t("tickets.editorMoveUp")}</span>
              </MenuItem>
            </Show>
            <Show when={props.block.index < props.block.count - 1}>
              <MenuItem value="move-down" onSelect={() => props.onAction("move-down")}>
                <span>{t("tickets.editorMoveDown")}</span>
              </MenuItem>
            </Show>
            <MenuItem value="duplicate" onSelect={() => props.onAction("duplicate")}>
              <MenuItemIcon>
                <Icon name="copy" />
              </MenuItemIcon>
              <span>{t("tickets.editorDuplicateBlock")}</span>
            </MenuItem>
            <MenuItem value="delete" data-danger="true" onSelect={() => props.onAction("delete")}>
              <MenuItemIcon>
                <Icon name="trash" />
              </MenuItemIcon>
              <span>{t("tickets.editorDeleteBlock")}</span>
            </MenuItem>
          </MenuGroup>
        </MenuContent>
      </Menu>
    </div>
  );
}
