import { createEffect, createSignal, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Textarea } from "../../app/ui/input";
import { VoiceInputButton } from "../../integrations/voice/client";
import {
  bindFloatingPopoverLifecycle,
  DocumentSelectionToolbar,
  DocumentSlashMenu,
  handleSlashMenuKeyDown,
  placeFloatingEditorPopover,
} from "./document-editor-popovers";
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

const WIKI_TOOLBAR_CLASS =
  "selection-toolbar document-floating-control glass-document-popover absolute! z-[var(--layer-menu)] flex min-h-8 max-w-[calc(100%-var(--space-4))] items-center gap-0.5 rounded-sm p-1 text-ink transition-none [&>button]:min-h-7 [&>button]:rounded-xs [&>button]:px-2 [&>button]:py-1 [&>button]:text-xs [&>button]:font-medium [&>button]:text-ink [&>button:hover]:bg-accent [&.is-link-editing]:w-[min(var(--editor-link-width),calc(100%-var(--space-4)))] [&.is-link-editing]:p-2.5";

const WIKI_COMMAND_MENU_CLASS =
  "specification-command-menu caret-command-menu document-floating-control glass-menu absolute! z-[var(--layer-menu)] grid max-h-[min(24rem,50vh)] min-w-[var(--editor-command-min-width)] max-w-[calc(100%-var(--space-4))] gap-1 overflow-y-auto [&>button]:flex [&>button]:w-full [&>button]:items-center [&>button]:justify-between [&>button]:gap-3 [&>button]:rounded-menu-item [&>button]:px-2.5 [&>button]:py-1.5 [&>button]:text-left [&>button]:text-sm [&>button]:text-ink [&>button:hover]:bg-accent [&>button.active]:bg-accent [&>button.active]:text-river-deep";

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
    if (current?.slash) {
      if (
        handleSlashMenuKeyDown(event, {
          items: blocks(),
          activeIndex: index(),
          setActiveIndex: setIndex,
          onSelect: (block) => selectSlash(block.id),
          onClose: () => {
            setMenu(undefined);
            setLinkEditing(false);
          },
        })
      ) {
        return;
      }
    }
    if (event.key === "Escape") {
      if (toolbarVoiceActive()) return;
      setMenu(undefined);
      setLinkEditing(false);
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
      const viewport = root.closest<HTMLElement>(".knowledge-content");
      return bindFloatingPopoverLifecycle({
        element,
        viewport,
        shouldKeepOpen: toolbarVoiceActive,
        onDismiss: () => {
          setMenu(undefined);
          setLinkEditing(false);
        },
        position: () =>
          placeFloatingEditorPopover({
            element,
            anchor: current.range,
            root,
            viewport,
            preferBelow: current.slash,
          }),
      });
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
            <Textarea
              class="source-editor min-h-80 w-full resize-y border-0 bg-transparent p-0 font-mono text-sm leading-[var(--leading-body)] text-ink shadow-none outline-0 [field-sizing:content]"
              aria-label={t("tickets.editorMarkdownSourceAria")}
              value={props.value}
              onValueChange={props.onChange}
            />
          </div>
        }
      >
        <div
          class={`editor-voice-anchor pointer-events-none absolute top-1 right-1 z-4 inline-flex items-center rounded-pill opacity-0 transition-opacity duration-[var(--duration-fast)] ease-standard motion-reduce:transition-none not-has-[.voice-input-control]:hidden group-hover/editor:pointer-events-auto group-hover/editor:opacity-100 group-focus-within/editor:pointer-events-auto group-focus-within/editor:opacity-100 [&_.voice-error-toast]:top-[calc(100%+var(--space-1-5))] [&_.voice-error-toast]:bottom-auto${editorVoiceActive() ? " is-active pointer-events-auto bg-document-popover opacity-100 shadow-control" : ""}`}
          role="toolbar"
          aria-label={t("voice.ariaInput")}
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
              <DocumentSelectionToolbar
                ref={setControl}
                class={WIKI_TOOLBAR_CLASS}
                ariaLabel={t("tickets.editorWikiFormattingAria")}
                linkEditing={linkEditing()}
                linkInputLabel={t("tickets.editorLinkAddress")}
                voiceActive={toolbarVoiceActive()}
                onFormat={format}
                onStartLink={() => setLinkEditing(true)}
                onApplyLink={applyLink}
                onClose={closeFormatting}
                onVoiceStateChange={setToolbarVoiceActive}
                onVoiceTranscript={(transcript) => applyToolbarVoice(transcript, current().range)}
                extraActions={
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
                }
              />
            }
          >
            <DocumentSlashMenu
              ref={setControl}
              class={WIKI_COMMAND_MENU_CLASS}
              itemClass=""
              ariaLabel={t("tickets.editorWikiBlocksAria")}
              items={blocks()}
              activeIndex={index()}
              onSelect={(block) => selectSlash(block.id)}
            />
          </Show>
        )}
      </Show>
    </div>
  );
}
