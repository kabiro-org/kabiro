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
  findScrollContainer,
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
    | ((ctx: { selectedText: string; dismiss: () => void }) => JSX.Element)
    | undefined;
  onTriggerVoice?: (() => void) | undefined;
  onFocus?: ((element: HTMLElement) => void) | undefined;
  onKeyDown?: ((event: KeyboardEvent, element: HTMLElement) => void) | undefined;
  onHandle?: ((handle: DocumentEditorHandle) => void) | undefined;
  onNavigate?: ((href: string) => boolean) | undefined;
  formattingAriaLabel?: string | undefined;
  slashMenuAriaLabel?: string | undefined;
};

const TITLE_EDIT_CLASS =
  "m-0 block min-h-[var(--control-height)] w-full min-w-0 resize-none overflow-hidden rounded-xs border-0 bg-transparent px-0 py-0.5 font-sans text-[1.625rem] font-semibold leading-[1.25] tracking-[-0.02em] text-ink shadow-none transition-colors hover:bg-card-hover focus:bg-transparent focus:shadow-none focus:outline-none focus-visible:outline-none [field-sizing:content] [overflow-wrap:anywhere] max-[520px]:text-[1.375rem]";
const TITLE_STATIC_CLASS =
  "m-0 min-w-0 flex-1 p-0 font-sans text-[1.625rem] font-semibold leading-[1.25] tracking-[-0.02em] text-ink [overflow-wrap:anywhere] max-[520px]:text-[1.375rem]";
const BUILTIN_BLOCK_IDS = new Set<string>(documentBlocks.map((b) => b.id));
const isBuiltinBlock = (id: string): id is DocumentBlock => BUILTIN_BLOCK_IDS.has(id);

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
          class={`${TITLE_STATIC_CLASS}${props.class ? ` ${props.class}` : ""}`}
          aria-label={props.label}
        >
          {props.value || props.placeholder}
        </h2>
      }
    >
      <Textarea
        ref={props.ref}
        class={`${TITLE_EDIT_CLASS}${props.class ? ` ${props.class}` : ""}`}
        aria-label={props.label}
        placeholder={props.placeholder}
        data-field="title"
        maxlength={props.maxLength ?? 200}
        rows={1}
        value={props.value}
        onFocus={(e) => props.onFocus?.(e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.isComposing) {
            e.preventDefault();
            return props.onEnter?.();
          }
          props.onKeyDown?.(e, e.currentTarget);
        }}
        onValueChange={(next) => isEditable() && props.onChange?.(next.replace(/\s*\n+\s*/g, " "))}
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
  const filteredBlocks = () => {
    const extras = props.extraSlashItems ?? [];
    const extraIds = new Set(extras.map((i) => i.id));
    return filterDocumentBlocks(
      [
        ...extras,
        ...localizedDocumentBlocks().filter((b) => !extraIds.has(b.id)),
        voiceSlashCommand,
      ],
      menu()?.query ?? "",
    );
  };
  const refreshActiveMarks = () => setActiveMarks(editor?.activeMarks());
  const dismissMenu = () => {
    setMenu(undefined);
    setLinkEditing(false);
    setToolbarVoiceActive(false);
  };

  function updateMenu(element: HTMLElement) {
    if (toolbarVoiceActive() || !isEditable()) return;
    const sel = window.getSelection();
    if (!sel?.rangeCount || !element.contains(sel.anchorNode) || !element.contains(sel.focusNode))
      return setMenu(undefined);
    const range = sel.getRangeAt(0);
    if (!sel.isCollapsed) {
      setLinkEditing(false);
      refreshActiveMarks();
      setMenu({ range: range.cloneRange(), slash: false, query: "", length: 0 });
      return setIndex(0);
    }
    const token = slashAllowed() ? editor?.slash() : undefined;
    if (!token) return setMenu(undefined);
    setLinkEditing(false);
    setMenu({ range: range.cloneRange(), slash: true, query: token.query, length: token.length });
    setIndex(0);
  }

  function format(command: DocumentFormat) {
    const cur = menu();
    if (cur?.slash) {
      editor?.removeSlash(cur.length);
      dismissMenu();
      return editor?.format(command);
    }
    setLinkEditing(false);
    setToolbarVoiceActive(false);
    editor?.format(command, cur?.range);
    refreshActiveMarks();
  }

  function selectSlash(item: DocumentSlashItem) {
    if (isBuiltinBlock(item.id)) return format(item.id);
    editor?.removeSlash(menu()?.length);
    dismissMenu();
    if (item.id === "voice")
      return props.onTriggerVoice ? props.onTriggerVoice() : voiceHandle?.toggle();
    props.onExtraSlashSelect?.(item.id);
  }

  function handleKeyDown(event: KeyboardEvent, element: HTMLElement) {
    if (
      menu()?.slash &&
      handleSlashMenuKeyDown(event, {
        items: filteredBlocks(),
        activeIndex: index(),
        setActiveIndex: setIndex,
        onSelect: selectSlash,
        onClose: dismissMenu,
      })
    )
      return;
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
        return setLinkEditing(true);
      }
    }
    if (event.key === "Escape" && !toolbarVoiceActive() && !editorVoiceActive() && menu()) {
      event.preventDefault();
      return dismissMenu();
    }
    props.onKeyDown?.(event, element);
  }

  function closeFormatting() {
    const range = menu()?.range;
    dismissMenu();
    root?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus({ preventScroll: true });
    if (range) {
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
  }

  function openLink(href: string) {
    if (!href) return;
    dismissMenu();
    if (!props.onNavigate?.(href) && /^https?:\/\//i.test(href))
      window.open(href, "_blank", "noopener,noreferrer");
  }

  onSettled(() => {
    const el = root;
    if (!el) return;
    const onClick = (e: MouseEvent) => {
      const href =
        e.target instanceof HTMLElement
          ? e.target.closest<HTMLAnchorElement>("a[href]")?.getAttribute("href")
          : "";
      if (!href) return;
      const explicit = e.metaKey || e.ctrlKey;
      const plain = !e.shiftKey && !e.altKey;
      if (
        !explicit &&
        !(!isEditable() && plain) &&
        !(/^#wiki\//i.test(href) && plain && !window.getSelection()?.toString())
      )
        return;
      if (props.onNavigate?.(href)) return e.preventDefault();
      if (explicit && /^https?:\/\//i.test(href)) {
        e.preventDefault();
        window.open(href, "_blank", "noopener,noreferrer");
      }
    };
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  });

  createChangeEffect(
    () => ({ menu: menu(), element: control(), link: linkEditing(), voice: toolbarVoiceActive() }),
    ({ menu: current, element }) => {
      if (!current || !element || !root) return;
      const viewport = findScrollContainer(root, "y");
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

  const surfaceClass = () =>
    props.variant === "compact"
      ? "visual-editor markdown-body min-h-6 w-full rounded-xs border-0 bg-transparent px-2.5 py-2 text-sm leading-[var(--leading-body)] text-ink outline-0 [&>:first-child]:mt-0 [&>:last-child]:mb-0"
      : "visual-editor markdown-body min-h-12 w-full border-0 bg-transparent p-0 text-md leading-[var(--leading-body)] text-ink outline-0 in-[.knowledge-document]:box-border in-[.knowledge-document]:-mx-3 in-[.knowledge-document]:w-[calc(100%+2*var(--space-3))] in-[.knowledge-document]:px-3 in-[.knowledge-document]:py-2 [&>:first-child]:mt-0 [&>:last-child]:mb-0";

  return (
    <div
      class={`markdown-editor group/editor relative flex min-h-0 flex-1 flex-col${props.showInlineVoice ? " has-[.editor-voice-anchor_.voice-input-control]:[&_.visual-editor]:pe-12!" : ""}${props.class ? ` ${props.class}` : ""}`}
      ref={root}
      onScroll={() => !toolbarVoiceActive() && setMenu(undefined)}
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
              onFocus={(e) => isEditable() && props.onFocus?.(e.currentTarget)}
              onKeyDown={(e) => props.onKeyDown?.(e, e.currentTarget)}
              onValueChange={(next) => isEditable() && props.onChange(next)}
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
            onMouseDown={(e) => e.preventDefault()}
          >
            <VoiceInputButton
              compact
              hideTrigger={!(props.showInlineVoice && isEditable())}
              onHandle={(h) => {
                voiceHandle = h;
              }}
              onStateChange={setEditorVoiceActive}
              onTranscript={(text) => editor?.insertText(text)}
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
          class={`${surfaceClass()}${props.surfaceClass ? ` ${props.surfaceClass}` : ""}`}
          onEditor={(_el, h) => {
            editor = h;
            props.onHandle?.(h);
          }}
          onFocus={(el) => props.onFocus?.(el)}
          onInput={(v, el) => {
            props.onChange(v);
            updateMenu(el);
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
                onApplyLink={(href) => {
                  editor?.link(href, menu()?.range);
                  dismissMenu();
                }}
                onOpenLink={openLink}
                onUnlink={() => {
                  editor?.unlink(menu()?.range);
                  dismissMenu();
                }}
                onClose={closeFormatting}
                onVoiceStateChange={setToolbarVoiceActive}
                onVoiceTranscript={(text) => {
                  dismissMenu();
                  editor?.insertText(text, current().range);
                }}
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
