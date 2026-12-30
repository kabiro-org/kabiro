import type { JSX } from "@solidjs/web";
import { createSignal, For, onSettled, Show } from "solid-js";
import { type TranslationKey, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { FLOATING_MENU_ITEM_CLASS } from "../../app/ui/client";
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

const SLASH_SECTION_LABELS: Readonly<Record<string, TranslationKey>> = {
  basic: "tickets.blockSectionBasic",
  structure: "tickets.blockSectionStructure",
  ticket: "tickets.blockSectionTicket",
};

const SLASH_GLYPHS: Readonly<Record<string, { icon?: IconName; text?: string }>> = {
  paragraph: { text: "T" },
  "heading-1": { text: "H1" },
  "heading-2": { text: "H2" },
  "heading-3": { text: "H3" },
  "bullet-list": { text: "•" },
  "numbered-list": { text: "1." },
  checklist: { icon: "check" },
  quote: { icon: "quote" },
  "code-block": { icon: "code" },
  table: { icon: "table" },
  divider: { icon: "divider" },
  image: { icon: "image" },
  file: { icon: "file" },
  acceptance: { icon: "shield-check" },
  "non-goal": { icon: "minus" },
  voice: { icon: "mic" },
};

export function bindEditorPopover(
  element: HTMLElement,
  anchor: () => EditorRectangle | undefined,
  preferBelow: () => boolean,
  onDismiss: () => void,
  keepOpen: () => boolean,
) {
  const place = () => {
    const rect = anchor();
    if (!rect || !element.isConnected) return;
    const [size, below] = [element.getBoundingClientRect(), preferBelow()];
    const pos = editorPopoverPosition({
      anchor: rect,
      bounds: { left: 8, top: 8, right: window.innerWidth - 8, bottom: window.innerHeight - 8 },
      width: size.width,
      height: size.height,
      gap: 6,
      preferBelow: below,
      align: below || element.classList.contains("is-link-editing") ? "start" : "center",
    });
    element.style.left = `${pos.left}px`;
    element.style.top = `${pos.top}px`;
    element.setAttribute("data-placement", "floating");
    element.setAttribute("data-positioned", "true");
  };
  const onScroll = (event: Event) => {
    if (keepOpen()) return;
    if (event.target instanceof Node && element.contains(event.target)) return;
    onDismiss();
  };
  queueMicrotask(place);
  window.addEventListener("resize", place, { passive: true });
  window.addEventListener("scroll", onScroll, { capture: true, passive: true });
  const unbind = bindSurfaceLayer(element, {
    onDismiss: () => !keepOpen() && onDismiss(),
    closeOnFocusOut: false,
    autoFocus: false,
  });
  return {
    place: () => queueMicrotask(place),
    dispose: () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", onScroll, true);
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
        "selection-toolbar glass-document-popover transition-none fixed z-[var(--layer-menu)] flex min-h-8 max-w-[calc(100vw-var(--space-4))] items-center gap-0.5 rounded-sm p-1 text-ink [&:not([data-positioned])]:invisible",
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
  onHighlight?: (index: number) => void;
  onSelect: (item: T) => void;
}) {
  const hasMultipleSections = () =>
    new Set(props.items.map((item) => item.section).filter(Boolean)).size > 1;

  let scroller: HTMLDivElement | undefined;

  return (
    <div
      ref={props.ref}
      class="specification-command-menu caret-command-menu glass-menu fixed z-[var(--layer-menu)] flex w-[min(17.5rem,calc(100vw-16px))] flex-col overflow-hidden p-0! text-ink [&:not([data-positioned])]:invisible"
      role="menu"
      aria-label={props.ariaLabel}
      onMouseDown={(e) => {
        if (scroller && e.target === scroller) {
          const rect = scroller.getBoundingClientRect();
          if (
            e.clientX >= rect.left + scroller.clientWidth ||
            e.clientY >= rect.top + scroller.clientHeight
          )
            return;
        }
        e.preventDefault();
      }}
    >
      <div
        ref={scroller}
        class="flex max-h-[min(20rem,46vh)] flex-col gap-0.5 overflow-y-auto overscroll-contain p-[var(--menu-padding)]"
      >
        <For each={props.items} keyed={(item) => item.id}>
          {(item, index) => {
            const sectionKey = () => {
              const sec = item().section;
              if (!sec || !hasMultipleSections()) return undefined;
              if (index() > 0 && props.items[index() - 1]?.section === sec) return undefined;
              return SLASH_SECTION_LABELS[sec];
            };
            const glyph = () => SLASH_GLYPHS[item().id];
            const highlighted = () => props.activeIndex === index();
            return (
              <>
                <Show when={sectionKey()}>
                  {(key) => (
                    <div
                      role="presentation"
                      class={
                        index() > 0
                          ? "mt-1 border-t border-line-subtle px-2 pt-1.5 pb-0.5 font-mono text-2xs font-semibold uppercase tracking-[var(--tracking-wide)] text-ink-faint select-none"
                          : "px-2 pt-1 pb-0.5 font-mono text-2xs font-semibold uppercase tracking-[var(--tracking-wide)] text-ink-faint select-none"
                      }
                    >
                      {t(key())}
                    </div>
                  )}
                </Show>
                <Button
                  role="menuitem"
                  data-slash-index={index()}
                  data-highlighted={highlighted() ? "" : undefined}
                  class={`${FLOATING_MENU_ITEM_CLASS} justify-between px-2 font-medium pointer-coarse:min-h-11${highlighted() ? " active" : ""}`}
                  onPointerDown={(e) => e.preventDefault()}
                  onPointerMove={() => {
                    if (!highlighted()) props.onHighlight?.(index());
                  }}
                  onClick={() => props.onSelect(item())}
                >
                  <span class="flex min-w-0 flex-1 items-center gap-2">
                    <Show when={glyph()}>
                      {(g) => (
                        <span
                          class="inline-grid size-5 flex-none place-items-center rounded-xs bg-subpane text-2xs font-semibold text-ink-muted group-data-[highlighted]:bg-accent-strong/40 group-data-[highlighted]:text-river-deep [&_svg]:size-3.5"
                          aria-hidden="true"
                        >
                          <Show when={g().icon} fallback={g().text}>
                            {(iconName) => <Icon name={iconName()} />}
                          </Show>
                        </span>
                      )}
                    </Show>
                    <span class="slash-menu-label min-w-0 flex-1 truncate">{item().label}</span>
                  </span>
                  <Show when={item().command}>
                    {(cmd) => (
                      <span
                        class="slash-command-hint flex-none font-mono text-2xs text-ink-faint group-data-[highlighted]:text-river-deep/80"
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
          <p class="m-0 px-2.5 py-2 text-xs text-ink-muted">
            {t("tickets.editorNoMatchingBlocks")}
          </p>
        </Show>
      </div>
    </div>
  );
}
