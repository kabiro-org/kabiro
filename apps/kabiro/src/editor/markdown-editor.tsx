import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import { t } from "../i18n/client";
import { VoiceInputButton } from "../ui/voice-input";
import { DocumentLinkEditor } from "./document-link-editor";
import {
  type DocumentEditor,
  type DocumentFormat,
  supportsDocumentMarkdown,
} from "./document-model";
import {
  documentSlash,
  filterDocumentBlocks,
  localizedDocumentBlocks,
  voiceSlashCommand,
} from "./document-slash";
import { editorCommandHeight, editorPopoverPosition } from "./editor-popover-position";
import { RichDocumentSurface } from "./rich-document-surface";

type MarkdownSlashItem = {
  id: DocumentFormat | "voice";
  label: string;
  command?: string;
  keywords?: readonly string[];
};

const getMarkdownSlashItems = (): readonly MarkdownSlashItem[] => [
  ...localizedDocumentBlocks(),
  voiceSlashCommand,
];

export function MarkdownEditor(props: {
  value: string;
  onChange(value: string): void;
  label?: string;
  attachmentScopeKey?: string | undefined;
  onCreateTicket?: ((selectedText: string) => void) | undefined;
}) {
  let editor: DocumentEditor | undefined;
  let root: HTMLDivElement | undefined;
  let editorVoiceHost: HTMLDivElement | undefined;
  const [menu, setMenu] = createSignal<{ range: Range; slash: boolean; query: string }>();
  const [control, setControl] = createSignal<HTMLDivElement>();
  const [index, setIndex] = createSignal(0);
  const [linkEditing, setLinkEditing] = createSignal(false);
  const [toolbarVoiceActive, setToolbarVoiceActive] = createSignal(false);
  const [editorVoiceActive, setEditorVoiceActive] = createSignal(false);
  const blocks = () => filterDocumentBlocks(getMarkdownSlashItems(), menu()?.query ?? "");

  function triggerEditorVoice() {
    editorVoiceHost?.querySelector<HTMLButtonElement>(".voice-trigger-button")?.click();
  }

  function selection(element: HTMLElement) {
    if (toolbarVoiceActive()) return;
    const value = window.getSelection();
    if (
      !value?.rangeCount ||
      !element.contains(value.anchorNode) ||
      !element.contains(value.focusNode)
    ) {
      setMenu(undefined);
      return;
    }
    const range = value.getRangeAt(0);
    const token =
      value.isCollapsed &&
      range.startContainer.nodeType === Node.TEXT_NODE &&
      documentSlash((range.startContainer.textContent ?? "").slice(0, range.startOffset));
    if (!value.isCollapsed || token) {
      setLinkEditing(false);
      setMenu({ range: range.cloneRange(), slash: !!token, query: token ? token.query : "" });
      setIndex(0);
    } else setMenu(undefined);
  }
  function format(command: DocumentFormat) {
    const selected = menu()?.slash ? undefined : menu()?.range;
    if (menu()?.slash) editor?.removeSlash();
    setMenu(undefined);
    setLinkEditing(false);
    setToolbarVoiceActive(false);
    editor?.format(command, selected);
  }
  function selectSlash(command: MarkdownSlashItem["id"]) {
    if (command === "voice") {
      editor?.removeSlash();
      setMenu(undefined);
      setLinkEditing(false);
      setToolbarVoiceActive(false);
      triggerEditorVoice();
      return;
    }
    format(command);
  }
  function keyDown(event: KeyboardEvent) {
    const current = menu();
    if (event.key === "Escape") {
      if (toolbarVoiceActive()) return;
      setMenu(undefined);
      setLinkEditing(false);
      return;
    }
    if (!current?.slash || event.isComposing) return;
    const options = blocks();
    if (!options.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setIndex(
        (value) => (value + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length,
      );
    } else if (event.key === "Enter") {
      event.preventDefault();
      const block = options[index()];
      if (block) selectSlash(block.id);
    }
  }
  function closeFormatting() {
    const range = menu()?.range;
    setMenu(undefined);
    setLinkEditing(false);
    setToolbarVoiceActive(false);
    const surface = root?.querySelector<HTMLElement>('[contenteditable="true"]');
    surface?.focus({ preventScroll: true });
    if (range) {
      const selected = window.getSelection();
      selected?.removeAllRanges();
      selected?.addRange(range);
    }
  }
  function applyLink(href: string) {
    editor?.link(href, menu()?.range);
    setMenu(undefined);
    setLinkEditing(false);
    setToolbarVoiceActive(false);
  }
  function applyToolbarVoice(transcript: string, range: Range) {
    setToolbarVoiceActive(false);
    setMenu(undefined);
    setLinkEditing(false);
    editor?.insertText(transcript, range);
  }
  createEffect(
    () => ({
      menu: menu(),
      element: control(),
      link: linkEditing(),
      voice: toolbarVoiceActive(),
    }),
    ({ menu: current, element }) => {
      if (!current || !element || !root) return;
      let disposed = false;
      const place = () => {
        if (disposed) return;
        if (!element.isConnected || !root) return;
        const viewport =
          root.closest(".knowledge-content")?.getBoundingClientRect() ??
          root.getBoundingClientRect();
        const gap = parseFloat(getComputedStyle(element).getPropertyValue("--space-2"));
        const anchor = current.range.getBoundingClientRect();
        const bounds = {
          left: Math.max(0, viewport.left) + gap,
          right: Math.min(innerWidth, viewport.right) - gap,
          top: Math.max(0, viewport.top) + gap,
          bottom: Math.min(innerHeight, viewport.bottom) - gap,
        };
        if (current.slash)
          element.style.maxHeight = `${editorCommandHeight(anchor, bounds, gap, parseFloat(getComputedStyle(element).getPropertyValue("--space-12")) * 2)}px`;
        const size = element.getBoundingClientRect();
        const position = editorPopoverPosition({
          anchor,
          bounds,
          width: size.width,
          height: size.height,
          gap,
          preferBelow: current.slash,
          align:
            current.slash || element.classList.contains("is-link-editing") ? "start" : "center",
        });
        if (!position) return;
        const origin = root.getBoundingClientRect();
        element.style.left = `${position.left - origin.left}px`;
        element.style.top = `${position.top - origin.top}px`;
        element.setAttribute("data-positioned", "true");
      };
      const viewport = root.closest(".knowledge-content");
      const dismiss = (event: PointerEvent) => {
        if (toolbarVoiceActive()) return;
        if (event.target instanceof Node && !element.contains(event.target)) {
          setMenu(undefined);
          setLinkEditing(false);
        }
      };
      const observer = new ResizeObserver(place);
      observer.observe(element);
      if (viewport) observer.observe(viewport);
      viewport?.addEventListener("scroll", place);
      window.addEventListener("resize", place);
      document.addEventListener("pointerdown", dismiss);
      onSettled(place);
      return () => {
        disposed = true;
        observer.disconnect();
        viewport?.removeEventListener("scroll", place);
        window.removeEventListener("resize", place);
        document.removeEventListener("pointerdown", dismiss);
      };
    },
  );
  return (
    <div
      class="markdown-editor group/editor relative flex min-h-0 flex-1 flex-col has-[.editor-voice-anchor_.voice-input-control]:[&_.visual-editor]:pe-10"
      ref={root}
      onScroll={() => {
        if (!toolbarVoiceActive()) setMenu(undefined);
      }}
    >
      <Show
        when={supportsDocumentMarkdown(props.value)}
        fallback={
          <div class="inline-source-field">
            <p class="inline-source-notice m-0 mb-2 text-xs text-ink-muted">
              {t("tickets.editorAdvancedMarkdownNotice")}
            </p>
            <textarea
              class="source-editor min-h-80 w-full resize-y border-0 bg-transparent p-0 font-mono text-sm leading-[var(--leading-body)] text-ink shadow-none outline-0 [field-sizing:content]"
              aria-label={t("tickets.editorMarkdownSourceAria")}
              value={props.value}
              onInput={(event) => props.onChange(event.currentTarget.value)}
            />
          </div>
        }
      >
        <div
          class={`editor-voice-anchor pointer-events-none absolute top-1 right-1 z-4 inline-flex items-center rounded-pill opacity-0 transition-opacity duration-[var(--duration-fast)] ease-standard motion-reduce:transition-none not-has-[.voice-input-control]:hidden group-hover/editor:pointer-events-auto group-hover/editor:opacity-100 group-focus-within/editor:pointer-events-auto group-focus-within/editor:opacity-100 [&_.voice-error-toast]:top-[calc(100%+var(--space-1-5))] [&_.voice-error-toast]:bottom-auto${editorVoiceActive() ? " is-active pointer-events-auto bg-document-popover opacity-100 shadow-control" : ""}`}
          role="toolbar"
          aria-label={t("common.dictationLanguageLabel")}
          ref={editorVoiceHost}
          onMouseDown={(event) => event.preventDefault()}
        >
          <VoiceInputButton
            compact
            onStateChange={setEditorVoiceActive}
            onTranscript={(transcript) => {
              editor?.insertText(transcript);
            }}
          />
        </div>
        <RichDocumentSurface
          attachmentScopeKey={props.attachmentScopeKey}
          value={props.value}
          editable={true}
          field="knowledge"
          label={props.label ?? t("tickets.editorWikiBodyLabel")}
          class="visual-editor markdown-body min-h-48 w-full border-0 bg-transparent p-0 text-md leading-[var(--leading-body)] text-ink outline-0 in-[.knowledge-document]:box-border in-[.knowledge-document]:-mx-3 in-[.knowledge-document]:w-[calc(100%+2*var(--space-3))] in-[.knowledge-document]:px-3 in-[.knowledge-document]:py-2 [&>:first-child]:mt-0"
          onEditor={(_element, handle) => {
            editor = handle;
          }}
          onFocus={() => {}}
          onInput={(value, element) => {
            props.onChange(value);
            selection(element);
          }}
          onKeyDown={keyDown}
          onSelection={selection}
        />
      </Show>
      <Show when={menu()}>
        {(current) => (
          <Show
            when={current().slash}
            fallback={
              <div
                class={`selection-toolbar document-floating-control glass-document-popover absolute! z-[var(--layer-menu)] flex min-h-8 max-w-[calc(100%-var(--space-4))] items-center gap-0.5 rounded-sm p-1 text-ink transition-none [&>button]:min-h-7 [&>button]:rounded-xs [&>button]:px-2 [&>button]:py-1 [&>button]:text-xs [&>button]:font-medium [&>button]:text-ink [&>button:hover]:bg-accent [&.is-link-editing]:w-[min(var(--editor-link-width),calc(100%-var(--space-4)))] [&.is-link-editing]:p-2.5${linkEditing() ? " is-link-editing" : ""}${toolbarVoiceActive() ? " is-voice-active" : ""}`}
                role="toolbar"
                aria-label={t("tickets.editorWikiFormattingAria")}
                ref={setControl}
                onMouseDown={(event) => {
                  if (!linkEditing()) event.preventDefault();
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || toolbarVoiceActive()) return;
                  event.preventDefault();
                  event.stopPropagation();
                  closeFormatting();
                }}
              >
                <Show
                  when={!linkEditing()}
                  fallback={
                    <DocumentLinkEditor
                      inputLabel={t("tickets.editorLinkAddress")}
                      onInsert={applyLink}
                      onCancel={closeFormatting}
                    />
                  }
                >
                  <button
                    type="button"
                    onClick={() => format("heading")}
                    aria-label={t("tickets.blockHeading")}
                    title={t("tickets.blockHeading")}
                  >
                    H
                  </button>
                  <button
                    type="button"
                    onClick={() => format("bullet-list")}
                    aria-label={t("tickets.blockBulletList")}
                    title={t("tickets.blockBulletList")}
                  >
                    •
                  </button>
                  <button
                    type="button"
                    onClick={() => format("checklist")}
                    aria-label={t("tickets.blockChecklist")}
                    title={t("tickets.blockChecklist")}
                  >
                    ☐
                  </button>
                  <span
                    class="selection-toolbar-divider mx-1 h-4 w-px flex-none bg-line-subtle"
                    aria-hidden="true"
                  />
                  <button
                    type="button"
                    onClick={() => format("bold")}
                    aria-label={t("tickets.editorFormatBold")}
                  >
                    B
                  </button>
                  <button
                    type="button"
                    class="italic"
                    onClick={() => format("italic")}
                    aria-label={t("tickets.editorFormatItalic")}
                  >
                    I
                  </button>
                  <button
                    type="button"
                    onClick={() => format("code")}
                    aria-label={t("tickets.editorFormatCode")}
                  >
                    {t("tickets.editorFormatCode")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setLinkEditing(true);
                    }}
                  >
                    {t("tickets.editorFormatLink")}
                  </button>
                  <span class="selection-toolbar-voice inline-flex flex-none items-center">
                    <VoiceInputButton
                      compact
                      onStateChange={setToolbarVoiceActive}
                      onTranscript={(transcript) => applyToolbarVoice(transcript, current().range)}
                    />
                  </span>
                  <Show when={props.onCreateTicket}>
                    {(onCreateTicket) => (
                      <>
                        <span
                          class="selection-toolbar-divider mx-1 h-4 w-px flex-none bg-line-subtle"
                          aria-hidden="true"
                        />
                        <button
                          type="button"
                          aria-label={t("tickets.editorCreateTicketAria")}
                          data-tip={t("tickets.editorCreateTicketTip")}
                          data-tip-speed="quick"
                          onClick={() => {
                            const text = current().range.toString().trim();
                            setMenu(undefined);
                            if (text) onCreateTicket()(text);
                          }}
                        >
                          {t("tickets.editorCreateTicketButton")}
                        </button>
                      </>
                    )}
                  </Show>
                </Show>
              </div>
            }
          >
            <div
              class="specification-command-menu caret-command-menu document-floating-control glass-menu absolute! z-[var(--layer-menu)] grid max-h-[min(24rem,50vh)] min-w-[var(--editor-command-min-width)] max-w-[calc(100%-var(--space-4))] gap-1 overflow-y-auto [&>button]:flex [&>button]:w-full [&>button]:items-center [&>button]:justify-between [&>button]:gap-3 [&>button]:rounded-menu-item [&>button]:px-2.5 [&>button]:py-1.5 [&>button]:text-left [&>button]:text-sm [&>button]:text-ink [&>button:hover]:bg-accent [&>button.active]:bg-accent [&>button.active]:text-river-deep"
              role="menu"
              aria-label={t("tickets.editorWikiBlocksAria")}
              ref={setControl}
              onMouseDown={(event) => event.preventDefault()}
            >
              <For each={blocks()}>
                {(block, position) => (
                  <button
                    type="button"
                    role="menuitem"
                    class={position() === index() ? "active" : ""}
                    onClick={() => selectSlash(block.id)}
                  >
                    <span class="slash-menu-label min-w-0 flex-1">{block.label}</span>
                    <Show when={block.command}>
                      {(command) => (
                        <span
                          class="slash-command-hint font-mono text-xs leading-none font-normal text-ink-faint"
                          aria-hidden="true"
                        >
                          {command()}
                        </span>
                      )}
                    </Show>
                  </button>
                )}
              </For>
              <Show when={!blocks().length}>
                <small class="px-2 py-1 text-xs text-ink-muted">
                  {t("tickets.editorNoMatchingBlocks")}
                </small>
              </Show>
            </div>
          </Show>
        )}
      </Show>
    </div>
  );
}
