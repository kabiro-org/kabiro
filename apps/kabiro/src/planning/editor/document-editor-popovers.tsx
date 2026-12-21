import type { JSX } from "@solidjs/web";
import { createSignal, For, onSettled, Show } from "solid-js";
import { type TranslationKey, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon, type IconName } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { bindSurfaceLayer } from "../../app/ui/popover";
import { VoiceInputButton } from "../../integrations/voice/voice-input";
import type { DocumentActiveMarks, DocumentFormat, DocumentSlashItem } from "./document-editor";
import { type EditorRectangle, editorPopoverPosition } from "./document-model";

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
const TOOLBAR_BTN =
  "selection-toolbar-btn h-[var(--editor-format-control-height)] min-h-0 min-w-[var(--editor-format-control-height)] px-1.5 text-xs font-semibold text-ink aria-pressed:bg-accent aria-pressed:text-river-deep";

export function bindEditorPopover(
  element: HTMLElement,
  root: HTMLElement,
  anchor: () => EditorRectangle | undefined,
  preferBelow: () => boolean,
  onDismiss: () => void,
  keepOpen: () => boolean,
) {
  const place = () => {
    const rect = anchor();
    if (!rect || !element.isConnected) return;
    const [origin, size, below] = [
      root.getBoundingClientRect(),
      element.getBoundingClientRect(),
      preferBelow(),
    ];
    const pos = editorPopoverPosition({
      anchor: rect,
      bounds: { left: 8, top: 8, right: window.innerWidth - 8, bottom: window.innerHeight - 8 },
      width: size.width,
      height: size.height,
      gap: 8,
      preferBelow: below,
      align: below || element.classList.contains("is-link-editing") ? "start" : "center",
    });
    element.style.left = `${pos.left - origin.left}px`;
    element.style.top = `${pos.top - origin.top}px`;
    element.setAttribute("data-placement", "floating");
    element.setAttribute("data-positioned", "true");
  };
  queueMicrotask(place);
  window.addEventListener("resize", place, { passive: true });
  const unbind = bindSurfaceLayer(element, {
    onDismiss: () => !keepOpen() && onDismiss(),
    closeOnFocusOut: false,
    autoFocus: false,
  });
  return {
    place: () => queueMicrotask(place),
    dispose: () => {
      window.removeEventListener("resize", place);
      unbind();
    },
  };
}

function DocumentLinkEditor(props: {
  initialHref?: string | null | undefined;
  onInsert(href: string): void;
  onUnlink(): void;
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
        <Show when={props.initialHref}>
          <Button
            variant="icon"
            size="xs"
            aria-label={t("tickets.editorLinkRemove")}
            onClick={props.onUnlink}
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

export function DocumentSelectionToolbar(props: {
  ref: (el: HTMLDivElement) => void;
  ariaLabel: string;
  linkEditing: boolean;
  activeMarks?: DocumentActiveMarks | undefined;
  voiceActive: boolean;
  voiceDisabled: boolean;
  onFormat(cmd: DocumentFormat): void;
  onStartLink(): void;
  onApplyLink(href: string): void;
  onUnlink(): void;
  onClose(): void;
  onVoiceState(active: boolean): void;
  onVoiceTranscript(transcript: string): void;
  extraActions?: JSX.Element | undefined;
}) {
  const blockType = () => props.activeMarks?.block ?? "paragraph";
  return (
    <div
      ref={props.ref}
      class={[
        "selection-toolbar glass-document-popover transition-none absolute z-8 flex min-h-8 max-w-[calc(100%-var(--space-4))] items-center gap-0.5 rounded-sm p-1 text-ink [&:not([data-positioned])]:invisible",
        {
          "is-link-editing w-[var(--editor-link-width)] p-2": props.linkEditing,
          "is-voice-active": props.voiceActive,
        },
      ]}
      role="toolbar"
      aria-label={props.ariaLabel}
      onMouseDown={(e) => !props.linkEditing && e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || props.voiceActive) return;
        e.preventDefault();
        e.stopPropagation();
        props.onClose();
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
                  onClick={() => props.onFormat(cmd)}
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
                  onClick={() => props.onFormat(cmd)}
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
              onClick={props.onStartLink}
            >
              <Icon name="link" />
            </Button>
            <span class="selection-toolbar-voice inline-flex flex-none items-center">
              <VoiceInputButton
                compact
                disabled={props.voiceDisabled}
                onStateChange={props.onVoiceState}
                onTranscript={props.onVoiceTranscript}
              />
            </span>
            {props.extraActions}
          </>
        }
      >
        <DocumentLinkEditor
          initialHref={props.activeMarks?.linkHref}
          onInsert={props.onApplyLink}
          onUnlink={props.onUnlink}
          onCancel={props.onClose}
        />
      </Show>
    </div>
  );
}

export function DocumentSlashMenu<T extends DocumentSlashItem>(props: {
  ref: (el: HTMLDivElement) => void;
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
