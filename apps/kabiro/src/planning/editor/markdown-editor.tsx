import type { JSX } from "@solidjs/web";
import { createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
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
const isBuiltinBlock = (id: string): id is DocumentBlock => BUILTIN_IDS.has(id);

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
  let popoverBinding: { place: () => void; dispose: () => void } | undefined;
  const [editor, setEditor] = createSignal<DocumentEditorHandle>();
  const [menu, setMenu] = createSignal<PopoverState>();
  const [activeMarks, setActiveMarks] = createSignal<DocumentActiveMarks>();
  const [index, setIndex] = createSignal(0);
  const [linkEditing, setLinkEditing] = createSignal(false);
  const [toolbarVoice, setToolbarVoice] = createSignal(false);
  const [gutter, setGutter] = createSignal<{ block?: BlockHandleInfo | undefined; open: boolean }>({
    open: false,
  });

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
    ([inst, value, editable, curLabel, curField, placeholder], prev) => {
      if (!inst) return;
      if (!prev || prev[0] !== inst || prev[1] !== value) inst.value(value);
      if (!prev || prev[0] !== inst || prev[2] !== editable) inst.editable(editable);
      if (
        !prev ||
        prev[0] !== inst ||
        prev[3] !== curLabel ||
        prev[4] !== curField ||
        prev[5] !== placeholder
      ) {
        inst.element.setAttribute("aria-label", curLabel);
        inst.element.dataset["field"] = curField;
        inst.element.dataset["placeholder"] = placeholder ?? "";
      }
    },
  );

  let autoSlash = false;
  const clearAutoSlash = () => {
    if (!autoSlash) return;
    autoSlash = false;
    untrack(editor)?.removeSlash(untrack(menu)?.length);
  };
  const detachPopover = () => {
    popoverBinding?.dispose();
    popoverBinding = undefined;
    controlEl = undefined;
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
          shouldKeepOpen: toolbarVoice,
          onDismiss: () => {
            clearAutoSlash();
            setMenu(undefined);
            setLinkEditing(false);
          },
        })
      : undefined;
  };
  onCleanup(detachPopover);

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
  const refreshMarks = () => setActiveMarks(untrack(editor)?.activeMarks());
  const dismissMenu = (keepSlash = false) => {
    if (!keepSlash) clearAutoSlash();
    else autoSlash = false;
    setMenu(undefined);
    setLinkEditing(false);
    setToolbarVoice(false);
  };

  function updateMenu() {
    if (toolbarVoice() || !isEditable()) return;
    const ed = untrack(editor);
    const info = ed?.selectionInfo();
    if (!info) return setMenu(undefined);
    const range = { from: info.from, to: info.to };
    if (!info.empty) {
      setLinkEditing(false);
      refreshMarks();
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

  function format(cmd: DocumentFormat) {
    const cur = menu();
    const ed = untrack(editor);
    if (cur?.slash) {
      autoSlash = false;
      ed?.removeSlash(cur.length);
      dismissMenu(true);
      return ed?.format(cmd);
    }
    setLinkEditing(false);
    setToolbarVoice(false);
    ed?.format(cmd, cur?.range);
    refreshMarks();
  }

  function selectSlash(item: DocumentSlashItem) {
    if (isBuiltinBlock(item.id)) return format(item.id);
    autoSlash = false;
    untrack(editor)?.removeSlash(menu()?.length);
    dismissMenu(true);
    if (item.id === "voice") props.onTriggerVoice?.();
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
        refreshMarks();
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
    if (event.key === "Escape" && !toolbarVoice() && menu()) {
      event.preventDefault();
      return dismissMenu();
    }
    props.onKeyDown?.(event, element);
  }

  const initial = untrack(() => ({
    value: props.value,
    editable: isEditable(),
    label: label(),
    className: `${surfaceClass()}${isEditable() ? " inline-editor-surface" : ""}`,
    field: field(),
    ...(props.placeholder ? { placeholder: props.placeholder } : {}),
  }));

  onSettled(() => {
    if (!host) return;
    const instance = createDocumentEditor({
      host,
      ...initial,
      emptyLineHint: slashAllowed() ? () => t("tickets.editorEmptyLineHint") : () => "",
      onFocus: (el) => props.onFocus?.(el),
      onInput: (v) => {
        props.onChange(v);
        updateMenu();
      },
      onKeyDown: handleKeyDown,
      onSelection: () => updateMenu(),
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
      if (!showGutter() || untrack(gutter).open) return;
      if (e.target instanceof Element && e.target.closest(".editor-block-gutter")) return;
      const hit = instance.hoveredBlock(e.target);
      if (hit) setGutter((g) => ({ ...g, block: hit }));
    };
    const onMouseLeave = () => {
      if (!untrack(gutter).open) setGutter({ open: false });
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
      onScroll={() => !toolbarVoice() && setMenu(undefined)}
    >
      <div class="rich-editor-host relative">
        <Show when={showGutter() ? gutter().block : undefined}>
          {(block) => (
            <EditorBlockGutter
              block={block()}
              menuOpen={gutter().open}
              onMenuOpenChange={(open) =>
                setGutter((g) => ({ block: open ? g.block : undefined, open }))
              }
              onAdd={() => {
                const inserted = untrack(editor)?.prepareInsertAt(block().pos);
                if (!inserted) return;
                autoSlash = true;
                setGutter({ open: false });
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
                setGutter({ open: false });
              }}
            />
          )}
        </Show>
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
            target={() => editor()?.element}
            prepare={() => editor()?.prepareAttachment() ?? (() => {})}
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
                  actions={{
                    format,
                    startLink: () => {
                      refreshMarks();
                      setLinkEditing(true);
                      popoverBinding?.place();
                    },
                    applyLink: (href) => {
                      untrack(editor)?.link(href, menu()?.range);
                      dismissMenu();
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
                    voiceState: (toolbar) => {
                      setToolbarVoice(toolbar);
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
