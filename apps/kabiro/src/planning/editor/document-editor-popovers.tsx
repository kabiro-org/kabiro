import type { JSX } from "@solidjs/web";
import { createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { bindSurfaceLayer } from "../../app/ui/popover";
import { VoiceInputButton } from "../../integrations/voice/client";
import { type DocumentFormat, editorCommandHeight, editorPopoverPosition } from "./document-model";

function DocumentLinkEditor(props: {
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

const SELECTION_TOOLBAR_CLASS =
  "selection-toolbar glass-document-popover transition-none absolute z-8 flex min-h-8 max-w-[calc(100%-var(--space-4))] items-center gap-0.5 rounded-sm p-1 text-ink [&:not([data-positioned])]:invisible pointer-coarse:[--control-height:44px] pointer-coarse:[--editor-format-control-height:44px] [&_button]:h-[var(--editor-format-control-height)] [&_button]:min-w-[var(--editor-format-control-height)] [&_button]:rounded-xs [&_button]:border-0 [&_button]:bg-transparent [&_button]:px-2 [&_button]:text-sm [&_button]:font-semibold [&_button]:text-inherit [&_button:hover]:bg-chrome-hover [&_button:focus-visible]:bg-chrome-hover [&_.document-link-editor]:grid [&_.document-link-editor]:w-full [&_.document-link-editor]:min-w-0 [&_.document-link-editor]:gap-2 [&_.document-link-heading]:flex [&_.document-link-heading]:min-w-0 [&_.document-link-heading]:items-center [&_.document-link-heading]:justify-between [&_.document-link-heading]:gap-2 [&_.document-link-heading_label]:font-sans [&_.document-link-heading_label]:text-sm [&_.document-link-heading_label]:font-medium [&_.document-link-heading_label]:normal-case [&_.document-link-heading_label]:leading-[var(--leading-label)] [&_.document-link-heading_label]:tracking-normal [&_.document-link-heading_label]:text-ink [&_.document-link-fields]:flex [&_.document-link-fields]:min-w-0 [&_.document-link-fields]:items-center [&_.document-link-fields]:gap-2 [&_.document-link-fields_input]:h-[var(--control-height)] [&_.document-link-fields_input]:min-w-0 [&_.document-link-fields_input]:flex-1 [&_.document-link-fields_input]:rounded-control [&_.document-link-fields_input]:border [&_.document-link-fields_input]:border-line-default [&_.document-link-fields_input]:bg-input [&_.document-link-fields_input]:px-2 [&_.document-link-fields_input]:text-sm [&_.document-link-fields_input]:text-ink [&_.document-link-fields_input::placeholder]:text-ink-faint [&_.document-link-fields_input::placeholder]:opacity-100 pointer-coarse:[&_.document-link-fields_input]:text-lg [&_.document-link-error]:m-0 [&_.document-link-error]:text-sm [&_.document-link-error]:leading-[var(--leading-body)] [&_.document-link-error]:text-danger [&_.document-link-cancel]:grid [&_.document-link-cancel]:w-[var(--editor-format-control-height)] [&_.document-link-cancel]:flex-none [&_.document-link-cancel]:place-items-center [&_.document-link-cancel]:p-0 [&_.document-link-cancel]:text-ink-muted [&_.document-link-cancel_svg]:size-4 [&_.document-link-insert]:h-[var(--control-height)] [&_.document-link-insert]:flex-none [&_.document-link-insert]:whitespace-nowrap [&_.document-link-insert]:bg-accent [&_.document-link-insert]:text-river-deep [&_.document-link-insert:hover:not(:disabled)]:bg-chrome-hover [&_.voice-trigger-button]:size-[var(--editor-format-control-height)] [&_.voice-trigger-button]:min-h-[var(--editor-format-control-height)] [&_.voice-trigger-button]:min-w-[var(--editor-format-control-height)] [&_.voice-trigger-button]:rounded-xs [&_.voice-trigger-button]:p-0 [&_.voice-trigger-button]:text-ink-muted [&_.voice-trigger-button:hover:not(:disabled)]:bg-chrome-hover [&_.voice-trigger-button:hover:not(:disabled)]:text-ink [&_.voice-recording-pill]:h-[var(--editor-format-control-height)] [&_.voice-transcribing-pill]:h-[var(--editor-format-control-height)] [&_.voice-pill-action]:size-6 [&_.voice-pill-action]:min-h-6 [&_.voice-pill-action]:min-w-6 [&_.voice-pill-action]:rounded-full [&_.voice-pill-action]:p-0 [&_.voice-pill-cancel]:bg-transparent [&_.voice-pill-cancel]:text-ink-muted [&_.voice-pill-cancel:hover:not(:disabled)]:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] [&_.voice-pill-cancel:hover:not(:disabled)]:text-ink [&_.voice-pill-done]:bg-river-deep [&_.voice-pill-done]:text-ink-inverse [&_.voice-pill-done:hover:not(:disabled)]:bg-[color-mix(in_srgb,var(--color-river-deep)_88%,var(--color-ink))] [&_.voice-pill-done:hover:not(:disabled)]:text-ink-inverse";

const COMMAND_MENU_CLASS =
  "specification-command-menu caret-command-menu glass-menu absolute z-8 grid max-h-[min(24rem,50vh)] min-w-[var(--editor-command-min-width)] max-w-[calc(100%-var(--space-4))] gap-1 overflow-y-auto [&:not([data-positioned])]:invisible";

const COMMAND_MENU_ITEM_CLASS =
  "flex items-center gap-2 rounded-menu-item px-3 py-2 text-left text-sm hover:bg-accent";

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
  voiceActive?: boolean | undefined;
  voiceDisabled?: boolean | undefined;
  onFormat: (command: DocumentFormat) => void;
  onStartLink: () => void;
  onApplyLink: (href: string) => void;
  onClose: () => void;
  onVoiceStateChange?: ((active: boolean) => void) | undefined;
  onVoiceTranscript: (transcript: string) => void;
  extraActions?: JSX.Element | undefined;
}) {
  return (
    <div
      ref={props.ref}
      class={`${props.class ?? SELECTION_TOOLBAR_CLASS}${props.linkEditing ? " is-link-editing w-[var(--editor-link-width)] p-3" : ""}${props.voiceActive ? " is-voice-active [&>:not(.selection-toolbar-voice)]:hidden [&_.selection-toolbar-voice]:before:hidden" : ""}`}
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
            <button
              type="button"
              aria-label={t("tickets.blockHeading")}
              title={t("tickets.blockHeading")}
              onClick={() => props.onFormat("heading")}
            >
              H
            </button>
            <button
              type="button"
              aria-label={t("tickets.blockBulletList")}
              title={t("tickets.blockBulletList")}
              onClick={() => props.onFormat("bullet-list")}
            >
              •
            </button>
            <button
              type="button"
              aria-label={t("tickets.blockChecklist")}
              title={t("tickets.blockChecklist")}
              onClick={() => props.onFormat("checklist")}
            >
              ☐
            </button>
            <span
              class="selection-toolbar-divider mx-1 h-4 w-px flex-none bg-line-subtle"
              aria-hidden="true"
            />
            <button
              type="button"
              aria-label={t("tickets.editorFormatBold")}
              onClick={() => props.onFormat("bold")}
            >
              B
            </button>
            <button
              type="button"
              class="italic"
              aria-label={t("tickets.editorFormatItalic")}
              onClick={() => props.onFormat("italic")}
            >
              I
            </button>
            <button
              type="button"
              aria-label={t("tickets.editorFormatCode")}
              onClick={() => props.onFormat("code")}
            >
              {t("tickets.editorFormatCode")}
            </button>
            <button type="button" onClick={props.onStartLink}>
              {t("tickets.editorFormatLink")}
            </button>
            <span class="selection-toolbar-voice inline-flex flex-none items-center has-[.voice-input-control]:before:mx-1 has-[.voice-input-control]:before:h-4 has-[.voice-input-control]:before:w-px has-[.voice-input-control]:before:flex-none has-[.voice-input-control]:before:bg-line-subtle has-[.voice-input-control]:before:content-['']">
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
          onInsert={props.onApplyLink}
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
  return (
    <div
      ref={props.ref}
      class={props.class ?? COMMAND_MENU_CLASS}
      role="menu"
      aria-label={props.ariaLabel}
      onMouseDown={(event) => event.preventDefault()}
    >
      <For each={props.items}>
        {(item, index) => (
          <>
            <Show
              when={
                index() > 0 &&
                item.section !== undefined &&
                props.items[index() - 1]?.section !== undefined &&
                props.items[index() - 1]?.section !== item.section
              }
            >
              <hr class="slash-menu-separator mx-2 my-1 h-px border-0 bg-line-subtle" />
            </Show>
            <button
              type="button"
              role="menuitem"
              class={`${props.itemClass ?? COMMAND_MENU_ITEM_CLASS}${props.activeIndex === index() ? " active bg-accent" : ""}`}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => props.onSelect(item)}
            >
              <span class="slash-menu-label min-w-0 flex-1">{item.label}</span>
              <Show when={item.command}>
                {(command) => (
                  <span
                    class="slash-command-hint font-mono text-xs font-normal leading-none text-ink-faint"
                    aria-hidden="true"
                  >
                    {command()}
                  </span>
                )}
              </Show>
            </button>
          </>
        )}
      </For>
      <Show when={!props.items.length}>
        <small class="px-2 py-1 text-xs text-ink-muted">
          {t("tickets.editorNoMatchingBlocks")}
        </small>
      </Show>
    </div>
  );
}
