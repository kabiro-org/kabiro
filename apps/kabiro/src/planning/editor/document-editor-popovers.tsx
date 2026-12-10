import type { JSX } from "@solidjs/web";
import { createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon, type IconName } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { bindSurfaceLayer } from "../../app/ui/popover";
import { VoiceInputButton } from "../../integrations/voice/client";
import {
  type DocumentActiveMarks,
  type DocumentFormat,
  editorCommandHeight,
  editorPopoverPosition,
} from "./document-model";

export function isLinkShortcut(event: KeyboardEvent): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "k"
  );
}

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

const SLASH_BLOCK_LABELS: Readonly<Record<string, string>> = {
  paragraph: "T",
  "heading-1": "H1",
  "heading-2": "H2",
  heading: "H2",
  "heading-3": "H3",
};

function SlashBlockGlyph(props: { id: string }) {
  const iconName = () => SLASH_BLOCK_ICONS[props.id];
  const textLabel = () => SLASH_BLOCK_LABELS[props.id];
  return (
    <Show
      when={iconName()}
      fallback={
        <Show
          when={textLabel()}
          fallback={
            <span class="font-mono text-[11px]" aria-hidden="true">
              /
            </span>
          }
        >
          {(label) => (
            <span
              class="font-sans text-[11px] font-bold leading-none tracking-tight"
              aria-hidden="true"
            >
              {label()}
            </span>
          )}
        </Show>
      }
    >
      {(name) => <Icon name={name()} />}
    </Show>
  );
}

function slashSectionTitle(section: string | undefined): string | undefined {
  switch (section) {
    case "ticket":
      return t("tickets.editorSlashGroupTicket");
    case "basic":
      return t("tickets.editorSlashGroupBasic");
    case "structure":
    case "document":
      return t("tickets.editorSlashGroupStructure");
    default:
      return undefined;
  }
}

function DocumentLinkEditor(props: {
  inputLabel: string;
  initialHref?: string | null | undefined;
  onInsert(href: string): void;
  onOpenLink?: ((href: string) => void) | undefined;
  onUnlink?: (() => void) | undefined;
  onCancel(): void;
}) {
  const id = createUniqueId();
  const [address, setAddress] = createSignal(props.initialHref ?? "");
  const [error, setError] = createSignal(false);
  let input: HTMLInputElement | undefined;
  onSettled(() => {
    input?.focus({ preventScroll: true });
    input?.select();
  });

  function insert() {
    const value = address().trim();
    if (!value) return;
    if (/^#wiki\/[a-z0-9-]+$/i.test(value)) {
      props.onInsert(value);
      return;
    }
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
      aria-label={props.initialHref ? t("tickets.editorLinkUpdate") : t("tickets.editorLinkInsert")}
      onSubmit={(event) => {
        event.preventDefault();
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
          {props.initialHref ? t("tickets.editorLinkUpdate") : t("tickets.editorLinkInsert")}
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

const SELECTION_TOOLBAR_CLASS =
  "selection-toolbar glass-document-popover transition-none absolute z-8 flex min-h-8 max-w-[calc(100%-var(--space-4))] items-center gap-0.5 rounded-sm p-1 text-ink [&:not([data-positioned])]:invisible";

const TOOLBAR_BUTTON_CLASS =
  "selection-toolbar-btn h-[var(--editor-format-control-height)] min-h-0 min-w-[var(--editor-format-control-height)] px-1.5 text-xs font-semibold text-ink aria-pressed:bg-accent aria-pressed:text-river-deep";

const COMMAND_MENU_CLASS =
  "specification-command-menu caret-command-menu glass-menu absolute z-8 grid max-h-[min(24rem,50vh)] min-w-[15.5rem] max-w-[calc(100%-var(--space-4))] gap-0.5 overflow-y-auto p-1.5 [&:not([data-positioned])]:invisible";

const COMMAND_MENU_ITEM_CLASS =
  "flex w-full items-center gap-2.5 rounded-menu-item border-0 bg-transparent px-2 py-1.5 text-left text-sm text-ink shadow-none transition-colors duration-[var(--duration-fast)] hover:bg-accent";

export interface EditorSlashMenuItem {
  readonly id: string;
  readonly label: string;
  readonly command?: string | undefined;
  readonly section?: string | undefined;
}

export function placeFloatingEditorPopover(options: {
  element: HTMLElement | undefined;
  anchor: Range | undefined;
  root: HTMLElement | undefined;
  viewport?: HTMLElement | null | undefined;
  preferBelow: boolean;
  setPlacementAttr?: boolean;
}) {
  const { element, anchor, root, preferBelow, setPlacementAttr } = options;
  if (!element?.isConnected || !anchor || !root) return;
  const origin = root.getBoundingClientRect();
  const viewportRect = (options.viewport ?? root).getBoundingClientRect();
  const style = getComputedStyle(element);
  const gap = Number.parseFloat(style.getPropertyValue("--space-2"));
  const anchorBounds = anchor.getBoundingClientRect();
  const bounds = {
    left: Math.max(viewportRect.left, 0) + gap,
    right: Math.min(viewportRect.right, innerWidth) - gap,
    top: Math.max(viewportRect.top, 0) + gap,
    bottom: Math.min(viewportRect.bottom, innerHeight) - gap,
  };
  if (preferBelow) {
    const minHeight = Number.parseFloat(style.getPropertyValue("--space-12")) * 2;
    element.style.maxHeight = `${editorCommandHeight(anchorBounds, bounds, gap, minHeight)}px`;
  }
  const size = element.getBoundingClientRect();
  const position = editorPopoverPosition({
    anchor: anchorBounds,
    bounds,
    width: size.width,
    height: size.height,
    gap,
    preferBelow,
    align: preferBelow || element.classList.contains("is-link-editing") ? "start" : "center",
  });
  if (!position) return;
  element.style.left = `${position.left - origin.left}px`;
  element.style.top = `${position.top - origin.top}px`;
  if (setPlacementAttr) element.setAttribute("data-placement", "floating");
  element.setAttribute("data-positioned", "true");
}

export function bindFloatingPopoverLifecycle(options: {
  element: HTMLElement | undefined;
  viewport?: HTMLElement | null | undefined;
  position: () => void;
  onDismiss: () => void;
  shouldKeepOpen?: () => boolean;
}): () => void {
  let disposed = false;
  const place = () => {
    if (!disposed) options.position();
  };
  const observer = new ResizeObserver(place);
  if (options.element) observer.observe(options.element);
  if (options.viewport) observer.observe(options.viewport);
  options.viewport?.addEventListener("scroll", place);
  window.addEventListener("resize", place);
  const unbindLayer = options.element
    ? bindSurfaceLayer(options.element, {
        onDismiss: () => {
          if (!options.shouldKeepOpen?.()) options.onDismiss();
        },
        closeOnFocusOut: false,
        autoFocus: false,
      })
    : undefined;
  onSettled(place);
  return () => {
    disposed = true;
    observer.disconnect();
    options.viewport?.removeEventListener("scroll", place);
    window.removeEventListener("resize", place);
    unbindLayer?.();
  };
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
    if (!options.items.length) return true;
    const delta = event.key === "ArrowDown" ? 1 : -1;
    options.setActiveIndex(
      (options.activeIndex + delta + options.items.length) % options.items.length,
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
  class?: string | undefined;
  ariaLabel: string;
  linkEditing: boolean;
  linkInputLabel: string;
  activeMarks?: DocumentActiveMarks | undefined;
  voiceActive?: boolean | undefined;
  voiceDisabled?: boolean | undefined;
  onFormat: (command: DocumentFormat) => void;
  onStartLink: () => void;
  onApplyLink: (href: string) => void;
  onOpenLink?: ((href: string) => void) | undefined;
  onUnlink?: (() => void) | undefined;
  onClose: () => void;
  onVoiceStateChange?: ((active: boolean) => void) | undefined;
  onVoiceTranscript: (transcript: string) => void;
  extraActions?: JSX.Element | undefined;
}) {
  const blockType = () => props.activeMarks?.block ?? "paragraph";

  return (
    <div
      ref={props.ref}
      class={`${props.class ?? SELECTION_TOOLBAR_CLASS}${props.linkEditing ? " is-link-editing w-[var(--editor-link-width)] p-3" : ""}${props.voiceActive ? " is-voice-active" : ""}`}
      role="toolbar"
      aria-label={props.ariaLabel}
      onMouseDown={(event) => {
        if (!props.linkEditing) event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || props.voiceActive) return;
        event.preventDefault();
        event.stopPropagation();
        props.onClose();
      }}
    >
      <Show
        when={props.linkEditing}
        fallback={
          <>
            <Button
              variant="ghost"
              size="xs"
              class={TOOLBAR_BUTTON_CLASS}
              aria-label={t("tickets.blockParagraph")}
              title={t("tickets.blockParagraph")}
              aria-pressed={blockType() === "paragraph" ? "true" : "false"}
              onClick={() => props.onFormat("paragraph")}
            >
              T
            </Button>
            <Button
              variant="ghost"
              size="xs"
              class={TOOLBAR_BUTTON_CLASS}
              aria-label={t("tickets.blockHeading1")}
              title={t("tickets.blockHeading1")}
              aria-pressed={blockType() === "heading-1" ? "true" : "false"}
              onClick={() => props.onFormat("heading-1")}
            >
              H1
            </Button>
            <Button
              variant="ghost"
              size="xs"
              class={TOOLBAR_BUTTON_CLASS}
              aria-label={t("tickets.blockHeading2")}
              title={t("tickets.blockHeading2")}
              aria-pressed={blockType() === "heading-2" ? "true" : "false"}
              onClick={() => props.onFormat("heading-2")}
            >
              H2
            </Button>
            <Button
              variant="ghost"
              size="xs"
              class={TOOLBAR_BUTTON_CLASS}
              aria-label={t("tickets.blockHeading3")}
              title={t("tickets.blockHeading3")}
              aria-pressed={blockType() === "heading-3" ? "true" : "false"}
              onClick={() => props.onFormat("heading-3")}
            >
              H3
            </Button>
            <span
              class="selection-toolbar-divider mx-1 h-4 w-px flex-none bg-line-subtle"
              aria-hidden="true"
            />
            <Button
              variant="ghost"
              size="xs"
              class={TOOLBAR_BUTTON_CLASS}
              aria-label={t("tickets.editorFormatBold")}
              title={t("tickets.editorFormatBold")}
              aria-pressed={props.activeMarks?.bold ? "true" : "false"}
              onClick={() => props.onFormat("bold")}
            >
              <Icon name="bold" />
            </Button>
            <Button
              variant="ghost"
              size="xs"
              class={TOOLBAR_BUTTON_CLASS}
              aria-label={t("tickets.editorFormatItalic")}
              title={t("tickets.editorFormatItalic")}
              aria-pressed={props.activeMarks?.italic ? "true" : "false"}
              onClick={() => props.onFormat("italic")}
            >
              <Icon name="italic" />
            </Button>
            <Button
              variant="ghost"
              size="xs"
              class={TOOLBAR_BUTTON_CLASS}
              aria-label={t("tickets.editorFormatStrike")}
              title={t("tickets.editorFormatStrike")}
              aria-pressed={props.activeMarks?.strike ? "true" : "false"}
              onClick={() => props.onFormat("strike")}
            >
              <Icon name="strike" />
            </Button>
            <Button
              variant="ghost"
              size="xs"
              class={TOOLBAR_BUTTON_CLASS}
              aria-label={t("tickets.editorFormatCode")}
              title={t("tickets.editorFormatCode")}
              aria-pressed={props.activeMarks?.code ? "true" : "false"}
              onClick={() => props.onFormat("code")}
            >
              <Icon name="code" />
            </Button>
            <Button
              variant="ghost"
              size="xs"
              class={TOOLBAR_BUTTON_CLASS}
              aria-label={t("tickets.editorFormatLink")}
              title={`${t("tickets.editorFormatLink")} (⌘K)`}
              aria-pressed={props.activeMarks?.linkHref ? "true" : "false"}
              onClick={props.onStartLink}
            >
              <Icon name="link" />
            </Button>
            <span class="selection-toolbar-voice inline-flex flex-none items-center">
              <VoiceInputButton
                compact
                disabled={props.voiceDisabled}
                onStateChange={props.onVoiceStateChange}
                onTranscript={props.onVoiceTranscript}
              />
            </span>
            {props.extraActions}
          </>
        }
      >
        <DocumentLinkEditor
          inputLabel={props.linkInputLabel}
          initialHref={props.activeMarks?.linkHref}
          onInsert={props.onApplyLink}
          onOpenLink={props.onOpenLink}
          onUnlink={props.onUnlink}
          onCancel={props.onClose}
        />
      </Show>
    </div>
  );
}

export function DocumentSlashMenu<T extends EditorSlashMenuItem>(props: {
  ref?: ((element: HTMLDivElement) => void) | undefined;
  class?: string | undefined;
  itemClass?: string | undefined;
  ariaLabel: string;
  items: readonly T[];
  activeIndex: number;
  onSelect: (item: T) => void;
}) {
  let menuRoot: HTMLDivElement | undefined;

  createChangeEffect(
    () => ({ index: props.activeIndex, count: props.items.length }),
    ({ index }) => {
      const target = menuRoot?.querySelector<HTMLButtonElement>(`[data-slash-index="${index}"]`);
      target?.scrollIntoView({ block: "nearest" });
    },
  );

  return (
    <div
      ref={(el) => {
        menuRoot = el;
        props.ref?.(el);
      }}
      class={props.class ?? COMMAND_MENU_CLASS}
      role="menu"
      aria-label={props.ariaLabel}
      onMouseDown={(event) => event.preventDefault()}
    >
      <For each={props.items}>
        {(item, index) => {
          const isNewSection = () =>
            item.section !== undefined &&
            (index() === 0 || props.items[index() - 1]?.section !== item.section);
          const groupTitle = () => slashSectionTitle(item.section);
          return (
            <>
              <Show when={isNewSection() && groupTitle()}>
                {(title) => (
                  <div
                    class={`slash-menu-group-label px-2 pt-1.5 pb-1 font-mono text-[10px] font-medium tracking-[0.06em] uppercase text-ink-faint${index() > 0 ? " mt-1 border-t border-line-subtle pt-2" : ""}`}
                    role="presentation"
                  >
                    {title()}
                  </div>
                )}
              </Show>
              <Button
                role="menuitem"
                data-slash-index={index()}
                class={`${props.itemClass || COMMAND_MENU_ITEM_CLASS}${props.activeIndex === index() ? " active bg-accent text-river-deep" : ""}`}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => props.onSelect(item)}
              >
                <span
                  class={`slash-menu-icon inline-grid size-[26px] flex-none place-items-center rounded-xs border border-line-subtle bg-metadata text-ink-muted [&>svg]:size-3.5 ${props.activeIndex === index() ? "border-line-accent bg-document text-river-deep" : ""}`}
                  aria-hidden="true"
                >
                  <SlashBlockGlyph id={item.id} />
                </span>
                <span class="slash-menu-label min-w-0 flex-1 truncate font-medium">
                  {item.label}
                </span>
                <Show when={item.command}>
                  {(command) => (
                    <span
                      class="slash-command-hint flex-none rounded-xs bg-metadata px-1.5 py-0.5 font-mono text-[11px] font-normal leading-none text-ink-faint"
                      aria-hidden="true"
                    >
                      {command()}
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
