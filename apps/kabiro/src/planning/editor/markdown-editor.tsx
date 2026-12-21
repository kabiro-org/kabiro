import type { JSX } from "@solidjs/web";
import { Editor } from "@tiptap/core";
import type { SelectionBookmark } from "@tiptap/pm/state";
import { createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../shared/change-effect";
import { AttachmentPicker, type AttachmentPickerHandle } from "../attachments/ui";
import {
  applyDocumentFormat,
  type DocumentActiveMarks,
  type DocumentBlock,
  type DocumentEditor as DocumentEditorHandle,
  type DocumentFormat,
  type DocumentSlashItem,
  documentBlocks,
  documentExtensions,
  documentSlash,
  type EditorSelectionRange,
  filterDocumentBlocks,
  insertDocumentText,
  localizedDocumentBlocks,
  markTableScroll,
  readDocumentActiveMarks,
  selectedChain,
  syncEditorMarkdown,
  voiceSlashCommand,
} from "./document-editor";
import {
  bindEditorPopover,
  DocumentSelectionToolbar,
  DocumentSlashMenu,
} from "./document-editor-popovers";
import type { EditorRectangle } from "./document-model";

export { DocumentTitle } from "./document-title";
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

const BUILTIN_IDS = new Set<string>(documentBlocks.map((b) => b.id));
type PopoverState = {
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
  let controlEl: HTMLDivElement | undefined;
  let popover: ReturnType<typeof bindEditorPopover> | undefined;
  let publishedValue = untrack(() => props.value);
  let disposed = false;
  const pendingAttachments = new Set<{ bookmark: SelectionBookmark }>();
  const [editor, setEditor] = createSignal<Editor>();
  const [menu, setMenu] = createSignal<PopoverState>();
  const [activeMarks, setActiveMarks] = createSignal<DocumentActiveMarks>();
  const [index, setIndex] = createSignal(0);
  const [linkEditing, setLinkEditing] = createSignal(false);
  const [toolbarVoice, setToolbarVoice] = createSignal(false);

  const isEditable = () => props.editable !== false;
  const field = () => props.field ?? "document";
  const label = () => props.label ?? t("tickets.editorWikiBodyLabel");
  const surfaceClass = () =>
    (props.variant === "compact"
      ? "visual-editor markdown-body min-h-6 w-full rounded-xs border-0 bg-transparent px-2.5 py-2 text-sm leading-[var(--leading-body)] text-ink outline-0 [&>:first-child]:mt-0 [&>:last-child]:mb-0"
      : "visual-editor markdown-body min-h-12 w-full border-0 bg-transparent p-0 text-md leading-[var(--leading-body)] text-ink outline-0 in-[.knowledge-document]:box-border in-[.knowledge-document]:-mx-3 in-[.knowledge-document]:w-[calc(100%+2*var(--space-3))] in-[.knowledge-document]:px-3 in-[.knowledge-document]:py-2 [&>:first-child]:mt-0 [&>:last-child]:mb-0") +
    (props.surfaceClass ? ` ${props.surfaceClass}` : "");

  createChangeEffect(
    () => [editor(), props.value, isEditable(), label(), field(), props.placeholder] as const,
    ([ed, value, editable, curLabel, curField, placeholder], prev) => {
      if (!ed) return;
      if ((!prev || prev[0] !== ed || prev[1] !== value) && value !== publishedValue) {
        publishedValue = value;
        syncEditorMarkdown(ed, value, host);
      }
      if (!prev || prev[0] !== ed || prev[2] !== editable) {
        ed.setEditable(editable, false);
        ed.view.dom.setAttribute("aria-readonly", editable ? "false" : "true");
        ed.view.dom.classList.toggle("inline-editor-surface", editable);
      }
      if (
        !prev ||
        prev[0] !== ed ||
        prev[3] !== curLabel ||
        prev[4] !== curField ||
        prev[5] !== placeholder
      ) {
        ed.view.dom.setAttribute("aria-label", curLabel);
        ed.view.dom.dataset["field"] = curField;
        ed.view.dom.dataset["placeholder"] = placeholder ?? "";
      }
    },
  );

  const dismissMenu = () => {
    setMenu(undefined);
    setLinkEditing(false);
    setToolbarVoice(false);
  };
  const detachPopover = () => {
    popover?.dispose();
    popover = undefined;
    controlEl = undefined;
  };
  const attachPopover = (el: HTMLDivElement) => {
    detachPopover();
    controlEl = el;
    if (root)
      popover = bindEditorPopover(
        el,
        root,
        () => untrack(menu)?.rect,
        () => Boolean(untrack(menu)?.slash),
        () => {
          setMenu(undefined);
          setLinkEditing(false);
        },
        toolbarVoice,
      );
  };
  onCleanup(detachPopover);

  const readSlash = (ed: Editor) => {
    const { from, to } = ed.state.selection;
    return from === to
      ? documentSlash(ed.state.doc.textBetween(Math.max(0, from - 42), from, "\n"))
      : undefined;
  };
  const removeSlash = (ed: Editor | undefined, fallback = 0) => {
    if (!ed) return;
    const { from } = ed.state.selection;
    const len = readSlash(ed)?.length ?? fallback;
    if (len > 0 && from >= len)
      ed.chain()
        .focus()
        .deleteRange({ from: from - len, to: from })
        .run();
  };
  const selectionInfo = (ed: Editor | undefined) => {
    if (!ed || disposed || !ed.view.dom.isConnected) return undefined;
    const { from, to, empty } = ed.state.selection;
    const [s, e] = [ed.view.coordsAtPos(from), ed.view.coordsAtPos(empty ? from : to)];
    return {
      empty,
      from,
      to,
      text: empty ? "" : ed.state.doc.textBetween(from, to, " ").trim(),
      rect: {
        left: Math.min(s.left, e.left),
        right: Math.max(s.right, e.right),
        top: Math.min(s.top, e.top),
        bottom: Math.max(s.bottom, e.bottom),
      },
    };
  };
  const filteredBlocks = () => {
    const extras = props.extraSlashItems ?? [];
    const ids = new Set(extras.map((i) => i.id));
    return filterDocumentBlocks(
      [
        ...extras,
        ...localizedDocumentBlocks().filter((b) => !ids.has(b.id)),
        ...(props.onTriggerVoice ? [voiceSlashCommand] : []),
      ],
      menu()?.query ?? "",
    );
  };

  function updateMenu(forceLink = false) {
    if (toolbarVoice() || !isEditable()) return;
    const ed = untrack(editor);
    const info = selectionInfo(ed);
    if (!ed || !info) return setMenu(undefined);
    const token =
      !forceLink && info.empty && props.slashEnabled !== false ? readSlash(ed) : undefined;
    if (!forceLink && info.empty && !token) return setMenu(undefined);
    setLinkEditing(forceLink);
    if (forceLink || !info.empty) setActiveMarks(readDocumentActiveMarks(ed));
    setMenu({
      range: { from: info.from, to: info.to },
      rect: info.rect,
      text: info.text,
      slash: Boolean(token),
      query: token?.query ?? "",
      length: token?.length ?? 0,
    });
    popover?.place();
    setIndex(0);
  }

  function format(cmd: DocumentFormat) {
    const [cur, ed] = [menu(), untrack(editor)];
    if (!ed) return;
    const choose = (imagesOnly: boolean) => attachments?.choose(imagesOnly);
    if (cur?.slash) {
      removeSlash(ed, cur.length);
      dismissMenu();
      return applyDocumentFormat(ed, cmd, undefined, choose);
    }
    setLinkEditing(false);
    setToolbarVoice(false);
    applyDocumentFormat(ed, cmd, cur?.range, choose);
    setActiveMarks(readDocumentActiveMarks(ed));
  }

  function selectSlash(item: DocumentSlashItem) {
    if (BUILTIN_IDS.has(item.id)) return format(item.id as DocumentBlock);
    removeSlash(untrack(editor), menu()?.length);
    dismissMenu();
    if (item.id === "voice") props.onTriggerVoice?.();
  }

  function handleSlashKey(event: KeyboardEvent) {
    const items = filteredBlocks();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!items.length) return true;
      const next = (index() + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      setIndex(next);
      controlEl
        ?.querySelector<HTMLButtonElement>(`[data-slash-index="${next}"]`)
        ?.scrollIntoView({ block: "nearest" });
      return true;
    }
    if (event.key !== "Enter" && event.key !== "Escape") return false;
    event.preventDefault();
    if (event.key === "Escape") dismissMenu();
    else {
      const chosen = items[index()] ?? items[0];
      if (chosen) selectSlash(chosen);
    }
    return true;
  }

  function handleKeyDown(event: KeyboardEvent, element: HTMLElement) {
    if (menu()?.slash && !event.isComposing && handleSlashKey(event)) return;
    const ed = untrack(editor);
    const linkKey =
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "k";
    if (
      linkKey &&
      isEditable() &&
      ed &&
      (!ed.state.selection.empty || Boolean(readDocumentActiveMarks(ed).linkHref))
    ) {
      event.preventDefault();
      return updateMenu(true);
    }
    if (event.key === "Escape" && !toolbarVoice() && menu()) {
      event.preventDefault();
      return dismissMenu();
    }
    props.onKeyDown?.(event, element);
  }

  function prepareAttachment() {
    const ed = untrack(editor);
    if (!ed) return () => {};
    const pending = { bookmark: ed.state.selection.getBookmark() };
    pendingAttachments.add(pending);
    return (markdown: string) => {
      if (!markdown) return void pendingAttachments.delete(pending);
      if (disposed) return;
      const sel = pending.bookmark.resolve(ed.state.doc);
      const parsed = ed.storage.markdown.manager.parse(markdown);
      ed.chain()
        .focus()
        .setTextSelection({ from: sel.to, to: sel.to })
        .insertContent(parsed.content ?? [])
        .run();
      pending.bookmark = ed.state.selection.getBookmark();
    };
  }

  onSettled(() => {
    if (!host) return;
    const container = host;
    const editable = untrack(isEditable);
    const ed = new Editor({
      element: container,
      content: untrack(() => props.value),
      contentType: "markdown",
      extensions: documentExtensions(),
      editable,
      injectCSS: false,
      editorProps: {
        attributes: {
          class: `${untrack(surfaceClass)}${editable ? " inline-editor-surface" : ""}`,
          role: "textbox",
          tabindex: "0",
          "aria-label": untrack(label),
          "aria-multiline": "true",
          "aria-readonly": editable ? "false" : "true",
          "data-field": untrack(field),
          "data-placeholder": untrack(() => props.placeholder ?? ""),
        },
        handleTextInput: (view, from, to, text): boolean => {
          const { $from } = view.state.selection;
          return (
            text === " " &&
            from === to &&
            $from.parentOffset === 1 &&
            $from.parent.type.name === "paragraph" &&
            ($from.parent.textContent === "-" || $from.parent.textContent === "*") &&
            $from.node($from.depth - 1).type.name === "listItem" &&
            ed
              .chain()
              .deleteRange({ from: from - 1, to: from })
              .sinkListItem("listItem")
              .run()
          );
        },
        handleDOMEvents: {
          keydown: (_v, e) => {
            handleKeyDown(e, ed.view.dom);
            return e.defaultPrevented;
          },
        },
      },
      onFocus: () => props.onFocus?.(ed.view.dom),
      onUpdate: () => {
        ed.view.dom.setAttribute("data-empty", String(ed.isEmpty));
        publishedValue = ed.getMarkdown();
        props.onChange(publishedValue);
        updateMenu();
        markTableScroll(container);
      },
      onSelectionUpdate: () => updateMenu(),
      onTransaction: ({ transaction }) => {
        for (const p of pendingAttachments) p.bookmark = p.bookmark.map(transaction.mapping);
      },
    });
    ed.view.dispatch(ed.state.tr.setMeta("preventUpdate", true).setMeta("addToHistory", false));
    markTableScroll(container);
    ed.view.dom.setAttribute("data-empty", String(ed.isEmpty));
    setEditor(ed);
    props.onHandle?.({
      element: ed.view.dom,
      insertText: (text, sel) => {
        if (ed.isEditable && insertDocumentText(ed, text, sel)) ed.view.focus();
      },
    });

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
    el?.addEventListener("click", onClick);
    return () => {
      disposed = true;
      el?.removeEventListener("click", onClick);
      ed.destroy();
    };
  });

  return (
    <div
      class={[
        "markdown-editor group/editor relative flex min-h-0 flex-1 flex-col",
        props.class ? ` ${props.class}` : "",
      ]}
      ref={root}
      onScroll={() => !toolbarVoice() && setMenu(undefined)}
    >
      <div class="rich-editor-host relative">
        <div ref={host} />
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
            target={() => editor()?.view.dom}
            prepare={prepareAttachment}
            ref={(h) => {
              attachments = h;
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
                  voiceActive={toolbarVoice()}
                  voiceDisabled={!isEditable()}
                  onFormat={format}
                  onStartLink={() => {
                    const ed = untrack(editor);
                    if (ed) setActiveMarks(readDocumentActiveMarks(ed));
                    setLinkEditing(true);
                    popover?.place();
                  }}
                  onApplyLink={(href) => {
                    const ed = untrack(editor);
                    if (ed) {
                      const clean = href.trim();
                      const chain = selectedChain(ed, menu()?.range);
                      if (clean) chain.setLink({ href: clean }).run();
                      else chain.extendMarkRange("link").unsetLink().run();
                    }
                    dismissMenu();
                  }}
                  onUnlink={() => {
                    const ed = untrack(editor);
                    if (ed)
                      selectedChain(ed, menu()?.range).extendMarkRange("link").unsetLink().run();
                    dismissMenu();
                  }}
                  onClose={() => {
                    const range = menu()?.range;
                    dismissMenu();
                    const ed = untrack(editor);
                    if (ed) selectedChain(ed, range).run();
                  }}
                  onVoiceState={(toolbar) => {
                    setToolbarVoice(toolbar);
                    popover?.place();
                  }}
                  onVoiceTranscript={(text) => {
                    dismissMenu();
                    const ed = untrack(editor);
                    if (ed?.isEditable && insertDocumentText(ed, text, current().range))
                      ed.view.focus();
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
