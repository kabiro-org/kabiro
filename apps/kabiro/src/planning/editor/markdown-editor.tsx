import type { JSX } from "@solidjs/web";
import { createSignal, onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Textarea } from "../../app/ui/input";
import { VoiceInputButton, type VoiceInputHandle } from "../../integrations/voice/client";
import {
  bindFloatingPopoverLifecycle,
  DocumentSelectionToolbar,
  DocumentSlashMenu,
  handleSlashMenuKeyDown,
  isLinkShortcut,
  placeFloatingEditorPopover,
} from "./document-editor-popovers";
import {
  type DocumentActiveMarks,
  type DocumentBlock,
  type DocumentEditor as DocumentEditorHandle,
  type DocumentFormat,
  documentBlocks,
  filterDocumentBlocks,
  localizedDocumentBlocks,
  supportsDocumentMarkdown,
  voiceSlashCommand,
} from "./document-model";
import { RichDocumentSurface } from "./rich-document-surface";

export type DocumentSlashItem = {
  readonly id: string;
  readonly label: string;
  readonly command?: string | undefined;
  readonly section?: string | undefined;
  readonly keywords?: readonly string[] | undefined;
};

type DocumentEditorProps = {
  value: string;
  onChange(value: string): void;
  editable?: boolean | undefined;
  variant?: "document" | "compact" | undefined;
  field?: string | undefined;
  label?: string | undefined;
  placeholder?: string | undefined;
  class?: string | undefined;
  surfaceClass?: string | undefined;
  attachmentScopeKey?: string | undefined;
  attachmentDraftId?: string | undefined;
  showInlineVoice?: boolean | undefined;
  slashEnabled?: boolean | undefined;
  extraSlashItems?: readonly DocumentSlashItem[] | undefined;
  onExtraSlashSelect?: ((id: string) => void) | undefined;
  toolbarExtraActions?:
    | ((context: { selectedText: string; dismiss: () => void }) => JSX.Element)
    | undefined;
  onTriggerVoice?: (() => void) | undefined;
  onFocus?: ((element: HTMLElement) => void) | undefined;
  onKeyDown?: ((event: KeyboardEvent, element: HTMLElement) => void) | undefined;
  onHandle?: ((handle: DocumentEditorHandle) => void) | undefined;
  onNavigate?: ((href: string) => boolean) | undefined;
  formattingAriaLabel?: string | undefined;
  slashMenuAriaLabel?: string | undefined;
};

const DOCUMENT_TITLE_CLASS =
  "m-0 block min-h-[var(--control-height)] w-full min-w-0 resize-none overflow-hidden rounded-xs border-0 bg-transparent px-0 py-0.5 font-sans text-[1.625rem] font-semibold leading-[1.25] tracking-[-0.02em] text-ink shadow-none transition-colors hover:bg-card-hover focus:bg-transparent focus:shadow-none focus:outline-none focus-visible:outline-none [field-sizing:content] [overflow-wrap:anywhere] max-[520px]:text-[1.375rem]";

const DOCUMENT_TITLE_STATIC_CLASS =
  "m-0 min-w-0 flex-1 p-0 font-sans text-[1.625rem] font-semibold leading-[1.25] tracking-[-0.02em] text-ink [overflow-wrap:anywhere] max-[520px]:text-[1.375rem]";

function findScrollViewport(element: HTMLElement): HTMLElement | null {
  let current = element.parentElement;
  while (current && current !== document.documentElement) {
    const style = getComputedStyle(current);
    if (/(?:auto|scroll|overlay)/.test(style.overflowY || style.overflow)) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

const BUILTIN_BLOCK_IDS = new Set<string>(documentBlocks.map((block) => block.id));

function isBuiltinBlock(id: string): id is DocumentBlock {
  return BUILTIN_BLOCK_IDS.has(id);
}

export function DocumentTitle(props: {
  value: string;
  onChange?: ((value: string) => void) | undefined;
  editable?: boolean | undefined;
  label: string;
  placeholder?: string | undefined;
  maxLength?: number | undefined;
  class?: string | undefined;
  onEnter?: (() => void) | undefined;
  onKeyDown?: ((event: KeyboardEvent, element: HTMLElement) => void) | undefined;
  onFocus?: ((element: HTMLElement) => void) | undefined;
  ref?: ((element: HTMLTextAreaElement) => void) | undefined;
}) {
  const isEditable = () => props.editable !== false && Boolean(props.onChange);

  return (
    <Show
      when={isEditable()}
      fallback={
        <h2
          class={`${DOCUMENT_TITLE_STATIC_CLASS}${props.class ? ` ${props.class}` : ""}`}
          aria-label={props.label}
        >
          {props.value || props.placeholder}
        </h2>
      }
    >
      <Textarea
        ref={props.ref}
        class={`${DOCUMENT_TITLE_CLASS}${props.class ? ` ${props.class}` : ""}`}
        aria-label={props.label}
        placeholder={props.placeholder}
        data-field="title"
        maxlength={props.maxLength ?? 200}
        rows={1}
        value={props.value}
        onFocus={(event) => props.onFocus?.(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.isComposing) {
            event.preventDefault();
            props.onEnter?.();
            return;
          }
          props.onKeyDown?.(event, event.currentTarget);
        }}
        onValueChange={(next) => {
          if (!isEditable()) return;
          props.onChange?.(next.replace(/\s*\n+\s*/g, " "));
        }}
      />
    </Show>
  );
}

export function DocumentEditor(props: DocumentEditorProps) {
  let editor: DocumentEditorHandle | undefined;
  let root: HTMLDivElement | undefined;
  let voiceHandle: VoiceInputHandle | undefined;
  const [menu, setMenu] = createSignal<{
    range: Range;
    slash: boolean;
    query: string;
    length: number;
  }>();
  const [activeMarks, setActiveMarks] = createSignal<DocumentActiveMarks>();
  const [control, setControl] = createSignal<HTMLDivElement>();
  const [index, setIndex] = createSignal(0);
  const [linkEditing, setLinkEditing] = createSignal(false);
  const [toolbarVoiceActive, setToolbarVoiceActive] = createSignal(false);
  const [editorVoiceActive, setEditorVoiceActive] = createSignal(false);

  const isEditable = () => props.editable !== false;
  const slashAllowed = () => props.slashEnabled !== false && isEditable();

  const slashCandidates = (): readonly DocumentSlashItem[] => {
    const extras = props.extraSlashItems ?? [];
    const extraIds = new Set(extras.map((item) => item.id));
    return [
      ...extras,
      ...localizedDocumentBlocks().filter((block) => !extraIds.has(block.id)),
      voiceSlashCommand,
    ];
  };
  const filteredBlocks = () => filterDocumentBlocks(slashCandidates(), menu()?.query ?? "");

  function triggerEditorVoice() {
    if (props.onTriggerVoice) {
      props.onTriggerVoice();
      return;
    }
    voiceHandle?.toggle();
  }

  function refreshActiveMarks() {
    setActiveMarks(editor?.activeMarks());
  }

  function dismissMenu() {
    setMenu(undefined);
    setLinkEditing(false);
    setToolbarVoiceActive(false);
  }

  function updateMenu(element: HTMLElement) {
    if (toolbarVoiceActive() || !isEditable()) return;
    const selection = window.getSelection();
    if (
      !selection?.rangeCount ||
      !element.contains(selection.anchorNode) ||
      !element.contains(selection.focusNode)
    ) {
      setMenu(undefined);
      return;
    }
    const range = selection.getRangeAt(0);
    if (!selection.isCollapsed) {
      setLinkEditing(false);
      refreshActiveMarks();
      setMenu({ range: range.cloneRange(), slash: false, query: "", length: 0 });
      setIndex(0);
      return;
    }
    if (slashAllowed()) {
      const token = editor?.slash();
      if (token) {
        setLinkEditing(false);
        setMenu({
          range: range.cloneRange(),
          slash: true,
          query: token.query,
          length: token.length,
        });
        setIndex(0);
        return;
      }
    }
    setMenu(undefined);
  }

  function format(command: DocumentFormat) {
    const current = menu();
    const selected = current?.slash ? undefined : current?.range;
    if (current?.slash) {
      editor?.removeSlash(current.length);
      dismissMenu();
      editor?.format(command);
      return;
    }
    setLinkEditing(false);
    setToolbarVoiceActive(false);
    editor?.format(command, selected);
    refreshActiveMarks();
  }

  function selectSlash(item: DocumentSlashItem) {
    const current = menu();
    if (item.id === "voice") {
      editor?.removeSlash(current?.length);
      dismissMenu();
      triggerEditorVoice();
      return;
    }
    if (isBuiltinBlock(item.id)) {
      format(item.id);
      return;
    }
    editor?.removeSlash(current?.length);
    dismissMenu();
    props.onExtraSlashSelect?.(item.id);
  }

  function handleKeyDown(event: KeyboardEvent, element: HTMLElement) {
    const current = menu();
    if (current?.slash) {
      if (
        handleSlashMenuKeyDown(event, {
          items: filteredBlocks(),
          activeIndex: index(),
          setActiveIndex: setIndex,
          onSelect: selectSlash,
          onClose: dismissMenu,
        })
      ) {
        return;
      }
    }
    if (isLinkShortcut(event) && isEditable()) {
      const sel = window.getSelection();
      if (
        sel?.rangeCount &&
        element.contains(sel.anchorNode) &&
        (!sel.isCollapsed || Boolean(editor?.activeMarks().linkHref))
      ) {
        event.preventDefault();
        refreshActiveMarks();
        setMenu({ range: sel.getRangeAt(0).cloneRange(), slash: false, query: "", length: 0 });
        setLinkEditing(true);
        return;
      }
    }
    if (event.key === "Escape") {
      if (toolbarVoiceActive() || editorVoiceActive()) return;
      if (menu()) {
        event.preventDefault();
        dismissMenu();
        return;
      }
    }
    props.onKeyDown?.(event, element);
  }

  function closeFormatting() {
    const range = menu()?.range;
    dismissMenu();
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
    dismissMenu();
  }

  function openLink(href: string) {
    if (!href) return;
    dismissMenu();
    if (props.onNavigate?.(href)) return;
    if (/^https?:\/\//i.test(href)) {
      window.open(href, "_blank", "noopener,noreferrer");
    }
  }

  function unlinkSelection() {
    editor?.unlink(menu()?.range);
    dismissMenu();
  }

  function applyToolbarVoice(transcript: string, range: Range) {
    dismissMenu();
    editor?.insertText(transcript, range);
  }

  function handleSurfaceClick(event: MouseEvent) {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const link = target.closest<HTMLAnchorElement>("a[href]");
    if (!link) return;
    const href = link.getAttribute("href") ?? "";
    if (!href) return;
    const explicitFollow = event.metaKey || event.ctrlKey;
    const readOnlyFollow = !isEditable() && !event.shiftKey && !event.altKey;
    if (!explicitFollow && !readOnlyFollow) return;
    if (props.onNavigate?.(href)) {
      event.preventDefault();
      return;
    }
    if (explicitFollow && /^https?:\/\//i.test(href)) {
      event.preventDefault();
      window.open(href, "_blank", "noopener,noreferrer");
    }
  }

  onSettled(() => {
    const element = root;
    if (!element) return;
    element.addEventListener("click", handleSurfaceClick);
    return () => element.removeEventListener("click", handleSurfaceClick);
  });

  createChangeEffect(
    () => ({
      menu: menu(),
      element: control(),
      link: linkEditing(),
      voice: toolbarVoiceActive(),
    }),
    ({ menu: current, element }) => {
      if (!current || !element || !root) return;
      const viewport = findScrollViewport(root);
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
            setPlacementAttr: true,
          }),
      });
    },
  );

  const surfaceVariantClass = () =>
    props.variant === "compact"
      ? "visual-editor markdown-body min-h-6 w-full rounded-xs border-0 bg-transparent px-2.5 py-2 text-sm leading-[var(--leading-body)] text-ink outline-0 [&>:first-child]:mt-0 [&>:last-child]:mb-0"
      : "visual-editor markdown-body min-h-12 w-full border-0 bg-transparent p-0 text-md leading-[var(--leading-body)] text-ink outline-0 in-[.knowledge-document]:box-border in-[.knowledge-document]:-mx-3 in-[.knowledge-document]:w-[calc(100%+2*var(--space-3))] in-[.knowledge-document]:px-3 in-[.knowledge-document]:py-2 [&>:first-child]:mt-0 [&>:last-child]:mb-0";

  return (
    <div
      class={`markdown-editor group/editor relative flex min-h-0 flex-1 flex-col${props.showInlineVoice ? " has-[.editor-voice-anchor_.voice-input-control]:[&_.visual-editor]:pe-12!" : ""}${props.class ? ` ${props.class}` : ""}`}
      ref={root}
      onScroll={() => {
        if (!toolbarVoiceActive()) setMenu(undefined);
      }}
    >
      <Show
        when={supportsDocumentMarkdown(props.value)}
        fallback={
          <div class="inline-source-field min-w-0">
            <p class="inline-source-notice m-0 mb-2 text-xs text-ink-muted">
              {t("tickets.editorAdvancedMarkdownNotice")}
            </p>
            <Textarea
              class="source-editor min-h-32 w-full resize-y border-0 bg-transparent p-0 font-mono text-sm leading-[var(--leading-body)] text-ink shadow-none outline-0 [field-sizing:content]"
              aria-label={props.label ?? t("tickets.editorMarkdownSourceAria")}
              data-field={props.field ?? "document"}
              readonly={!isEditable()}
              value={props.value}
              onFocus={(event) => isEditable() && props.onFocus?.(event.currentTarget)}
              onKeyDown={(event) => props.onKeyDown?.(event, event.currentTarget)}
              onValueChange={(next) => {
                if (isEditable()) props.onChange(next);
              }}
            />
          </div>
        }
      >
        <Show
          when={
            (props.showInlineVoice && isEditable()) || (!props.onTriggerVoice && slashAllowed())
          }
        >
          <div
            class={`editor-voice-anchor pointer-events-none absolute top-1.5 right-1.5 z-4 inline-flex items-center rounded-pill opacity-0 transition-opacity duration-[var(--duration-fast)] ease-standard motion-reduce:transition-none not-has-[.voice-input-control]:hidden group-hover/editor:pointer-events-auto group-hover/editor:opacity-100 group-focus-within/editor:pointer-events-auto group-focus-within/editor:opacity-100 [&_.voice-error-toast]:top-[calc(100%+var(--space-1-5))] [&_.voice-error-toast]:bottom-auto${editorVoiceActive() ? " is-active pointer-events-auto bg-document-popover opacity-100 shadow-control" : ""}`}
            role="toolbar"
            aria-label={t("voice.ariaInput")}
            onMouseDown={(event) => event.preventDefault()}
          >
            <VoiceInputButton
              compact
              hideTrigger={!(props.showInlineVoice && isEditable())}
              onHandle={(handle) => {
                voiceHandle = handle;
              }}
              onStateChange={setEditorVoiceActive}
              onTranscript={(transcript) => {
                editor?.insertText(transcript);
              }}
            />
          </div>
        </Show>
        <RichDocumentSurface
          attachmentDraftId={props.attachmentDraftId}
          attachmentScopeKey={props.attachmentScopeKey}
          value={props.value}
          editable={isEditable()}
          field={props.field ?? "document"}
          label={props.label ?? t("tickets.editorWikiBodyLabel")}
          placeholder={props.placeholder}
          emptyLineHint={slashAllowed() ? () => t("tickets.editorEmptyLineHint") : () => ""}
          class={`${surfaceVariantClass()}${props.surfaceClass ? ` ${props.surfaceClass}` : ""}`}
          onEditor={(_element, handle) => {
            editor = handle;
            props.onHandle?.(handle);
          }}
          onFocus={(element) => props.onFocus?.(element)}
          onInput={(value, element) => {
            props.onChange(value);
            updateMenu(element);
          }}
          onKeyDown={handleKeyDown}
          onSelection={updateMenu}
        />
      </Show>
      <Show when={menu()}>
        {(current) => (
          <Show
            when={current().slash}
            fallback={
              <DocumentSelectionToolbar
                ref={setControl}
                ariaLabel={props.formattingAriaLabel ?? t("tickets.editorTextFormattingAria")}
                linkEditing={linkEditing()}
                linkInputLabel={t("tickets.editorLinkAddress")}
                activeMarks={activeMarks()}
                voiceActive={toolbarVoiceActive()}
                voiceDisabled={!isEditable()}
                onFormat={format}
                onStartLink={() => {
                  refreshActiveMarks();
                  setLinkEditing(true);
                }}
                onApplyLink={applyLink}
                onOpenLink={openLink}
                onUnlink={unlinkSelection}
                onClose={closeFormatting}
                onVoiceStateChange={setToolbarVoiceActive}
                onVoiceTranscript={(transcript) => applyToolbarVoice(transcript, current().range)}
                extraActions={props.toolbarExtraActions?.({
                  selectedText: current().range.toString().trim(),
                  dismiss: dismissMenu,
                })}
              />
            }
          >
            <DocumentSlashMenu
              ref={setControl}
              ariaLabel={props.slashMenuAriaLabel ?? t("tickets.specBlocksAria")}
              items={filteredBlocks()}
              activeIndex={index()}
              onSelect={selectSlash}
            />
          </Show>
        )}
      </Show>
    </div>
  );
}
