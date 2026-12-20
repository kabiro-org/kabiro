import type { JSX } from "@solidjs/web";
import { createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { Textarea } from "../../app/ui/input";
import { VoiceInputButton, type VoiceInputHandle } from "../../integrations/voice/client";
import { createChangeEffect } from "../../shared/change-effect";
import { AttachmentPicker, type AttachmentPickerHandle } from "../attachments/ui";
import { createDocumentEditor } from "./document-editor";
import {
  bindEditorPopover,
  DocumentSelectionToolbar,
  DocumentSlashMenu,
  EditorBlockGutter,
  handleSlashMenuKeyDown,
  isLinkShortcut,
  TableActionsMenu,
} from "./document-editor-popovers";
import {
  type BlockHandleInfo,
  type DocumentActiveMarks,
  type DocumentBlock,
  type DocumentEditor as DocumentEditorHandle,
  type DocumentFormat,
  type DocumentSlashItem,
  documentBlocks,
  type EditorRectangle,
  type EditorSelectionRange,
  filterDocumentBlocks,
  localizedDocumentBlocks,
  voiceSlashCommand,
} from "./document-model";

export type { DocumentSlashItem };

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
  slashEnabled?: boolean | undefined;
  extraSlashItems?: readonly DocumentSlashItem[] | undefined;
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
  "m-0 block min-h-[var(--control-height)] w-full min-w-0 resize-none overflow-hidden rounded-xs border-0 bg-transparent px-0 py-0.5 font-sans text-[1.625rem] font-semibold leading-[1.25] tracking-[-0.02em] text-ink shadow-none transition-colors focus:bg-transparent focus:shadow-none focus:outline-none focus-visible:outline-none [field-sizing:content] [overflow-wrap:anywhere] max-[520px]:text-[1.375rem]";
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
          class={[TITLE_STATIC_CLASS, props.class ? ` ${props.class}` : ""]}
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

type PopoverMenuState = {
  range: EditorSelectionRange;
  rect: EditorRectangle;
  text: string;
  slash: boolean;
  query: string;
  length: number;
};

export function DocumentEditor(props: DocumentEditorProps) {
  let root: HTMLDivElement | undefined;
  let host: HTMLDivElement | undefined;
  let attachments: AttachmentPickerHandle | undefined;
  let voiceHandle: VoiceInputHandle | undefined;
  let controlEl: HTMLDivElement | undefined;
  let popoverBinding: { place: () => void; dispose: () => void } | undefined;
  const [editor, setEditor] = createSignal<DocumentEditorHandle>();
  const [inTable, setInTable] = createSignal(false);
  const [menu, setMenu] = createSignal<PopoverMenuState>();
  const [activeMarks, setActiveMarks] = createSignal<DocumentActiveMarks>();
  const [index, setIndex] = createSignal(0);
  const [linkEditing, setLinkEditing] = createSignal(false);
  const [toolbarVoiceActive, setToolbarVoiceActive] = createSignal(false);
  const [editorVoiceActive, setEditorVoiceActive] = createSignal(false);
  const [gutterBlock, setGutterBlock] = createSignal<BlockHandleInfo>();
  const [gutterMenuOpen, setGutterMenuOpen] = createSignal(false);

  const isEditable = () => props.editable !== false;
  const slashAllowed = () => props.slashEnabled !== false && isEditable();
  const showGutter = () => props.variant !== "compact" && slashAllowed();
  const field = () => props.field ?? "document";
  const label = () => props.label ?? t("tickets.editorWikiBodyLabel");
  const surfaceClass = () =>
    (props.variant === "compact"
      ? "visual-editor markdown-body min-h-6 w-full rounded-xs border-0 bg-transparent px-2.5 py-2 text-sm leading-[var(--leading-body)] text-ink outline-0 [&>:first-child]:mt-0 [&>:last-child]:mb-0"
      : "visual-editor markdown-body min-h-12 w-full border-0 bg-transparent p-0 text-md leading-[var(--leading-body)] text-ink outline-0 in-[.knowledge-document]:box-border in-[.knowledge-document]:-mx-3 in-[.knowledge-document]:w-[calc(100%+2*var(--space-3))] in-[.knowledge-document]:px-3 in-[.knowledge-document]:py-2 [&>:first-child]:mt-0 [&>:last-child]:mb-0") +
    (props.surfaceClass ? ` ${props.surfaceClass}` : "");

  createChangeEffect(
    () => [editor(), props.value, isEditable(), label(), field(), props.placeholder] as const,
    ([instance, value, editable, curLabel, curField, placeholder], prev) => {
      if (!instance) return;
      if (!prev || prev[0] !== instance || prev[1] !== value) instance.value(value);
      if (!prev || prev[0] !== instance || prev[2] !== editable) instance.editable(editable);
      if (
        !prev ||
        prev[0] !== instance ||
        prev[3] !== curLabel ||
        prev[4] !== curField ||
        prev[5] !== placeholder
      ) {
        instance.element.setAttribute("aria-label", curLabel);
        instance.element.dataset["field"] = curField;
        instance.element.dataset["placeholder"] = placeholder ?? "";
      }
    },
  );

  const initial = untrack(() => ({
    value: props.value,
    editable: isEditable(),
    label: label(),
    className: `${surfaceClass()}${isEditable() ? " inline-editor-surface" : ""}`,
    field: field(),
    ...(props.placeholder ? { placeholder: props.placeholder } : {}),
  }));

  let autoInsertedSlash = false;
  const clearAutoSlash = () => {
    if (!autoInsertedSlash) return;
    autoInsertedSlash = false;
    untrack(editor)?.removeSlash(untrack(menu)?.length);
  };
  const attachPopover = (el: HTMLDivElement) => {
    controlEl = el;
    popoverBinding?.dispose();
    popoverBinding = root
      ? bindEditorPopover({
          element: el,
          anchor: () => untrack(menu)?.rect,
          root,
          preferBelow: () => Boolean(untrack(menu)?.slash),
          shouldKeepOpen: toolbarVoiceActive,
          onDismiss: () => {
            clearAutoSlash();
            setMenu(undefined);
            setLinkEditing(false);
          },
        })
      : undefined;
  };
  const detachPopover = () => {
    popoverBinding?.dispose();
    popoverBinding = undefined;
    controlEl = undefined;
  };
  onCleanup(detachPopover);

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
  const refreshActiveMarks = () => setActiveMarks(untrack(editor)?.activeMarks());
  const dismissMenu = (keepSlash = false) => {
    if (!keepSlash) clearAutoSlash();
    else autoInsertedSlash = false;
    setMenu(undefined);
    setLinkEditing(false);
    setToolbarVoiceActive(false);
  };

  function updateMenu() {
    if (toolbarVoiceActive() || !isEditable()) return;
    const ed = untrack(editor);
    const info = ed?.selectionInfo();
    if (!info) return setMenu(undefined);
    const range = { from: info.from, to: info.to };
    if (!info.empty) {
      setLinkEditing(false);
      refreshActiveMarks();
      setMenu({ range, rect: info.rect, text: info.text, slash: false, query: "", length: 0 });
      popoverBinding?.place();
      return setIndex(0);
    }
    const token = slashAllowed() ? ed?.slash() : undefined;
    if (!token) return setMenu(undefined);
    setLinkEditing(false);
    setMenu({
      range,
      rect: info.rect,
      text: "",
      slash: true,
      query: token.query,
      length: token.length,
    });
    popoverBinding?.place();
    setIndex(0);
  }

  function format(command: DocumentFormat) {
    const cur = menu();
    const ed = untrack(editor);
    if (cur?.slash) {
      autoInsertedSlash = false;
      ed?.removeSlash(cur.length);
      dismissMenu(true);
      return ed?.format(command);
    }
    setLinkEditing(false);
    setToolbarVoiceActive(false);
    ed?.format(command, cur?.range);
    refreshActiveMarks();
  }

  function selectSlash(item: DocumentSlashItem) {
    if (isBuiltinBlock(item.id)) return format(item.id);
    autoInsertedSlash = false;
    untrack(editor)?.removeSlash(menu()?.length);
    dismissMenu(true);
    if (item.id === "voice")
      return props.onTriggerVoice ? props.onTriggerVoice() : voiceHandle?.toggle();
  }

  function handleKeyDown(event: KeyboardEvent, element: HTMLElement) {
    if (
      menu()?.slash &&
      handleSlashMenuKeyDown(event, {
        items: filteredBlocks(),
        activeIndex: index(),
        setActiveIndex: (next) => {
          setIndex(next);
          controlEl
            ?.querySelector<HTMLButtonElement>(`[data-slash-index="${next}"]`)
            ?.scrollIntoView({ block: "nearest" });
        },
        onSelect: selectSlash,
        onClose: dismissMenu,
      })
    )
      return;
    const ed = untrack(editor);
    if (isLinkShortcut(event) && isEditable()) {
      const info = ed?.selectionInfo();
      if (info && (!info.empty || Boolean(ed?.activeMarks().linkHref))) {
        event.preventDefault();
        refreshActiveMarks();
        setMenu({
          range: { from: info.from, to: info.to },
          rect: info.rect,
          text: info.text,
          slash: false,
          query: "",
          length: 0,
        });
        setLinkEditing(true);
        popoverBinding?.place();
        return;
      }
    }
    if (event.key === "Escape" && !toolbarVoiceActive() && !editorVoiceActive() && menu()) {
      event.preventDefault();
      return dismissMenu();
    }
    props.onKeyDown?.(event, element);
  }

  onSettled(() => {
    if (!host) return;
    const instance = createDocumentEditor({
      host,
      ...initial,
      emptyLineHint: slashAllowed() ? () => t("tickets.editorEmptyLineHint") : () => "",
      onFocus: (el) => props.onFocus?.(el),
      onInput: (v) => {
        setInTable(instance.inTable());
        props.onChange(v);
        updateMenu();
      },
      onKeyDown: handleKeyDown,
      onSelection: () => {
        setInTable(instance.inTable());
        updateMenu();
      },
      onChooseAttachment: (imagesOnly) => attachments?.choose(imagesOnly),
    });
    setEditor(instance);
    props.onHandle?.(instance);
    const el = root;
    const onClick = (e: MouseEvent) => {
      const href =
        e.target instanceof HTMLElement
          ? e.target.closest<HTMLAnchorElement>("a[href]")?.getAttribute("href")
          : "";
      if (!href) return;
      const [explicit, plain] = [e.metaKey || e.ctrlKey, !e.shiftKey && !e.altKey];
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
    const onMouseMove = (e: MouseEvent) => {
      if (!showGutter() || untrack(gutterMenuOpen)) return;
      if (e.target instanceof Element && e.target.closest(".editor-block-gutter")) return;
      const hit = instance.hoveredBlock(e.target);
      if (hit) setGutterBlock(hit);
    };
    const onMouseLeave = () => {
      if (!untrack(gutterMenuOpen)) setGutterBlock(undefined);
    };
    el?.addEventListener("click", onClick);
    el?.addEventListener("mousemove", onMouseMove, { passive: true });
    el?.addEventListener("mouseleave", onMouseLeave, { passive: true });
    return () => {
      el?.removeEventListener("click", onClick);
      el?.removeEventListener("mousemove", onMouseMove);
      el?.removeEventListener("mouseleave", onMouseLeave);
      instance.destroy();
    };
  });

  return (
    <div
      class={[
        "markdown-editor group/editor relative flex min-h-0 flex-1 flex-col",
        props.class ? ` ${props.class}` : "",
      ]}
      ref={root}
      onScroll={() => !toolbarVoiceActive() && setMenu(undefined)}
    >
      <Show when={!props.onTriggerVoice && slashAllowed()}>
        <div
          class={[
            "editor-voice-anchor pointer-events-none absolute top-1.5 right-1.5 z-4 inline-flex items-center rounded-pill opacity-0 transition-opacity duration-[var(--duration-fast)] ease-standard motion-reduce:transition-none not-has-[.voice-input-control]:hidden group-hover/editor:pointer-events-auto group-hover/editor:opacity-100 group-focus-within/editor:pointer-events-auto group-focus-within/editor:opacity-100 [&_.voice-error-toast]:top-[calc(100%+var(--space-1-5))] [&_.voice-error-toast]:bottom-auto",
            {
              "is-active pointer-events-auto bg-document-popover opacity-100 shadow-control":
                Boolean(editorVoiceActive()),
            },
          ]}
          role="toolbar"
          aria-label={t("voice.ariaInput")}
          onMouseDown={(e) => e.preventDefault()}
        >
          <VoiceInputButton
            compact
            hideTrigger
            onHandle={(h) => {
              voiceHandle = h;
            }}
            onStateChange={setEditorVoiceActive}
            onTranscript={(text) => untrack(editor)?.insertText(text)}
          />
        </div>
      </Show>
      <div class="rich-editor-host relative">
        <Show when={showGutter() ? gutterBlock() : undefined}>
          {(block) => (
            <EditorBlockGutter
              block={block()}
              menuOpen={gutterMenuOpen()}
              onMenuOpenChange={(open) => {
                setGutterMenuOpen(open);
                if (!open) setGutterBlock(undefined);
              }}
              onAdd={() => {
                const inserted = untrack(editor)?.prepareInsertAt(block().pos);
                if (!inserted) return;
                autoInsertedSlash = true;
                setGutterBlock(undefined);
                setLinkEditing(false);
                setMenu({
                  range: inserted.range,
                  rect: inserted.rect,
                  text: "",
                  slash: true,
                  query: "",
                  length: 1,
                });
                popoverBinding?.place();
                setIndex(0);
              }}
              onAction={(action) => {
                untrack(editor)?.blockAction(block().pos, action);
                setGutterMenuOpen(false);
                setGutterBlock(undefined);
              }}
            />
          )}
        </Show>
        <div ref={host} />
        <Show when={isEditable() && inTable()}>
          <TableActionsMenu onCommand={(cmd) => editor()?.table(cmd)} />
        </Show>
        <Show when={isEditable()}>
          <AttachmentPicker
            compact
            disabled={!isEditable()}
            draftId={props.attachmentDraftId}
            scopeKey={props.attachmentScopeKey}
            fieldKey={label()}
            content={props.value}
            privacy={
              props.attachmentDraftId ? "create" : field() === "knowledge" ? "autosave" : "save"
            }
            target={() => editor()?.element}
            prepare={() => editor()?.prepareAttachment() ?? (() => {})}
            ref={(handle) => {
              attachments = handle;
            }}
          />
        </Show>
      </div>
      <Show when={menu()}>
        {(current) => {
          onCleanup(detachPopover);
          return (
            <Show
              when={current().slash}
              fallback={
                <DocumentSelectionToolbar
                  ref={attachPopover}
                  ariaLabel={props.formattingAriaLabel ?? t("tickets.editorTextFormattingAria")}
                  linkEditing={linkEditing()}
                  activeMarks={activeMarks()}
                  voiceActive={toolbarVoiceActive()}
                  voiceDisabled={!isEditable()}
                  actions={{
                    format,
                    startLink: () => {
                      refreshActiveMarks();
                      setLinkEditing(true);
                      popoverBinding?.place();
                    },
                    applyLink: (href) => {
                      untrack(editor)?.link(href, menu()?.range);
                      dismissMenu();
                    },
                    openLink: (href) => {
                      if (!href) return;
                      dismissMenu();
                      if (!props.onNavigate?.(href) && /^https?:\/\//i.test(href))
                        window.open(href, "_blank", "noopener,noreferrer");
                    },
                    unlink: () => {
                      untrack(editor)?.unlink(menu()?.range);
                      dismissMenu();
                    },
                    close: () => {
                      const range = menu()?.range;
                      dismissMenu();
                      untrack(editor)?.focusSelection(range);
                    },
                    voiceState: (active) => {
                      setToolbarVoiceActive(active);
                      popoverBinding?.place();
                    },
                    voiceTranscript: (text) => {
                      dismissMenu();
                      untrack(editor)?.insertText(text, current().range);
                    },
                  }}
                  extraActions={props.toolbarExtraActions?.({
                    selectedText: current().text,
                    dismiss: dismissMenu,
                  })}
                />
              }
            >
              <DocumentSlashMenu
                ref={attachPopover}
                ariaLabel={props.slashMenuAriaLabel ?? t("tickets.specBlocksAria")}
                items={filteredBlocks()}
                activeIndex={index()}
                onSelect={selectSlash}
              />
            </Show>
          );
        }}
      </Show>
    </div>
  );
}
