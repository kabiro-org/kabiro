import type { JSX } from "@solidjs/web";
import { createSignal, For, onSettled, Show } from "solid-js";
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
} from "./document-model";

export const isLinkShortcut = (e: KeyboardEvent): boolean =>
  (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k";

const BLOCK_BTNS: ReadonlyArray<readonly [DocumentActiveMarks["block"], TranslationKey, string]> = [
  ["paragraph", "tickets.blockParagraph", "T"],
  ["heading-1", "tickets.blockHeading1", "H1"],
  ["heading-2", "tickets.blockHeading2", "H2"],
  ["heading-3", "tickets.blockHeading3", "H3"],
];
const MARK_BTNS: ReadonlyArray<
  readonly ["bold" | "italic" | "strike" | "code", TranslationKey, IconName]
> = [
  ["bold", "tickets.editorFormatBold", "bold"],
  ["italic", "tickets.editorFormatItalic", "italic"],
  ["strike", "tickets.editorFormatStrike", "strike"],
  ["code", "common.code", "code"],
];
const TURN_INTO: ReadonlyArray<readonly [DocumentBlock, TranslationKey]> = [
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
const TOOLBAR_BTN =
  "selection-toolbar-btn h-[var(--editor-format-control-height)] min-h-0 min-w-[var(--editor-format-control-height)] px-1.5 text-xs font-semibold text-ink aria-pressed:bg-accent aria-pressed:text-river-deep";
const GUTTER_BTN =
  "inline-grid size-6 min-h-0 min-w-0 cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-faint shadow-none hover:bg-row-hover hover:text-ink [&_svg]:size-3.5";

function DocumentLinkEditor(props: {
  initialHref?: string | null | undefined;
  onInsert(href: string): void;
  onUnlink?: (() => void) | undefined;
  onCancel(): void;
}) {
  const [address, setAddress] = createSignal(() => props.initialHref ?? "");
  const [error, setError] = createSignal(false);
  let input: HTMLInputElement | undefined;
  onSettled(() => {
    input?.focus({ preventScroll: true });
    input?.select();
  });

  function submit(e: Event) {
    e.preventDefault();
    const val = address().trim();
    if (!val) return;
    if (/^#wiki\/[a-z0-9-]+$/i.test(val)) return props.onInsert(val);
    const href = /^https?:\/\//i.test(val) ? val : `https://${val}`;
    try {
      if (!["http:", "https:"].includes(new URL(href).protocol)) throw new Error();
      props.onInsert(href);
    } catch {
      setError(true);
    }
  }

  return (
    <form class="document-link-editor grid w-full min-w-0 gap-1.5" onSubmit={submit}>
      <div class="document-link-fields flex min-w-0 items-center gap-1.5">
        <Input
          ref={input}
          class="min-w-0 flex-1"
          aria-label={t("tickets.editorLinkAddress")}
          aria-invalid={error() ? "true" : undefined}
          placeholder={t("tickets.editorLinkPlaceholder")}
          autocomplete="off"
          inputmode="url"
          value={address()}
          onValueChange={(next) => {
            setAddress(next);
            setError(false);
          }}
        />
        <Button type="submit" variant="primary" size="sm" disabled={!address().trim()}>
          {t(props.initialHref ? "tickets.editorLinkUpdate" : "tickets.editorLinkInsert")}
        </Button>
        <Show when={props.initialHref && props.onUnlink}>
          <Button
            variant="icon"
            size="xs"
            aria-label={t("tickets.editorLinkRemove")}
            onClick={() => props.onUnlink?.()}
          >
            <Icon name="trash" />
          </Button>
        </Show>
        <Button
          variant="icon"
          size="xs"
          aria-label={t("tickets.editorLinkCancel")}
          onClick={props.onCancel}
        >
          <Icon name="close" />
        </Button>
      </div>
      <Show when={error()}>
        <p class="document-link-error m-0 text-xs text-danger" role="alert">
          {t("tickets.editorLinkInvalidUrl")}
        </p>
      </Show>
    </form>
  );
}

export function bindEditorPopover(options: {
  element: HTMLElement;
  anchor: () => EditorRectangle | undefined;
  root: HTMLElement;
  preferBelow: () => boolean;
  onDismiss: () => void;
  shouldKeepOpen?: () => boolean;
}) {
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

export function handleSlashMenuKeyDown<T>(
  event: KeyboardEvent,
  options: {
    items: readonly T[];
    activeIndex: number;
    setActiveIndex: (n: number) => void;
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
  ref?: ((el: HTMLDivElement) => void) | undefined;
  ariaLabel: string;
  linkEditing: boolean;
  activeMarks?: DocumentActiveMarks | undefined;
  voiceActive?: boolean | undefined;
  voiceDisabled?: boolean | undefined;
  actions: {
    format(cmd: DocumentFormat): void;
    startLink(): void;
    applyLink(href: string): void;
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
        {
          "is-link-editing w-[var(--editor-link-width)] p-2": Boolean(props.linkEditing),
          "is-voice-active": Boolean(props.voiceActive),
        },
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
            <For each={BLOCK_BTNS}>
              {([cmd, labelKey, text]) => (
                <Button
                  variant="ghost"
                  size="xs"
                  class={TOOLBAR_BTN}
                  aria-label={t(labelKey)}
                  title={t(labelKey)}
                  aria-pressed={blockType() === cmd ? "true" : "false"}
                  onClick={() => props.actions.format(cmd)}
                >
                  {text}
                </Button>
              )}
            </For>
            <span
              class="selection-toolbar-divider mx-1 h-4 w-px flex-none bg-line-subtle"
              aria-hidden="true"
            />
            <For each={MARK_BTNS}>
              {([cmd, labelKey, icon]) => (
                <Button
                  variant="ghost"
                  size="xs"
                  class={TOOLBAR_BTN}
                  aria-label={t(labelKey)}
                  title={t(labelKey)}
                  aria-pressed={props.activeMarks?.[cmd] ? "true" : "false"}
                  onClick={() => props.actions.format(cmd)}
                >
                  <Icon name={icon} />
                </Button>
              )}
            </For>
            <Button
              variant="ghost"
              size="xs"
              class={TOOLBAR_BTN}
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
          initialHref={props.activeMarks?.linkHref}
          onInsert={props.actions.applyLink}
          onUnlink={props.actions.unlink}
          onCancel={props.actions.close}
        />
      </Show>
    </div>
  );
}

export function DocumentSlashMenu<T extends DocumentSlashItem>(props: {
  ref?: ((el: HTMLDivElement) => void) | undefined;
  ariaLabel: string;
  items: readonly T[];
  activeIndex: number;
  onSelect: (item: T) => void;
}) {
  return (
    <div
      ref={props.ref}
      class="specification-command-menu caret-command-menu glass-menu absolute z-8 grid max-h-[min(24rem,50vh)] min-w-[14rem] max-w-[calc(100%-var(--space-4))] gap-0.5 overflow-y-auto p-1.5 [&:not([data-positioned])]:invisible"
      role="menu"
      aria-label={props.ariaLabel}
      onMouseDown={(e) => e.preventDefault()}
    >
      <For each={props.items} keyed={(item) => item.id}>
        {(item, index) => (
          <Button
            role="menuitem"
            data-slash-index={index()}
            class={`flex w-full items-center justify-between gap-2 rounded-menu-item border-0 bg-transparent px-2.5 py-1.5 text-left text-sm text-ink shadow-none hover:bg-accent${props.activeIndex === index() ? " active bg-accent text-river-deep" : ""}`}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => props.onSelect(item())}
          >
            <span class="slash-menu-label min-w-0 flex-1 truncate font-medium">{item().label}</span>
            <Show when={item().command}>
              {(cmd) => (
                <span
                  class="slash-command-hint flex-none font-mono text-[11px] text-ink-faint"
                  aria-hidden="true"
                >
                  {cmd()}
                </span>
              )}
            </Show>
          </Button>
        )}
      </For>
      <Show when={!props.items.length}>
        <small class="px-2 py-1.5 text-xs text-ink-muted">
          {t("tickets.editorNoMatchingBlocks")}
        </small>
      </Show>
    </div>
  );
}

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
        class={GUTTER_BTN}
        aria-label={t("tickets.editorAddBlock")}
        title={t("tickets.editorAddBlock")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => props.onAdd()}
      >
        <Icon name="plus" />
      </button>
      <Menu open={props.menuOpen} onOpenChange={props.onMenuOpenChange}>
        <MenuTrigger
          class={GUTTER_BTN}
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
              <For each={TURN_INTO}>
                {([blockId, labelKey]) => (
                  <MenuItem
                    value={`turn:${blockId}`}
                    onSelect={() => props.onAction({ turnInto: blockId })}
                  >
                    {t(labelKey)}
                  </MenuItem>
                )}
              </For>
            </MenuGroup>
            <MenuSeparator />
          </Show>
          <MenuGroup>
            <Show when={props.block.index > 0}>
              <MenuItem value="move-up" onSelect={() => props.onAction("move-up")}>
                {t("tickets.editorMoveUp")}
              </MenuItem>
            </Show>
            <Show when={props.block.index < props.block.count - 1}>
              <MenuItem value="move-down" onSelect={() => props.onAction("move-down")}>
                {t("tickets.editorMoveDown")}
              </MenuItem>
            </Show>
            <MenuItem value="duplicate" onSelect={() => props.onAction("duplicate")}>
              {t("tickets.editorDuplicateBlock")}
            </MenuItem>
            <MenuItem value="delete" data-danger="true" onSelect={() => props.onAction("delete")}>
              {t("tickets.editorDeleteBlock")}
            </MenuItem>
          </MenuGroup>
        </MenuContent>
      </Menu>
    </div>
  );
}
