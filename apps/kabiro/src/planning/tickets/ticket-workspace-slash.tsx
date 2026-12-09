import { createEffect, createSignal, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Textarea } from "../../app/ui/input";
import { VoiceInputButton } from "../../integrations/voice/client";
import {
  type DocumentEditor,
  type DocumentFormat,
  documentSlash,
  filterDocumentBlocks,
  localizedDocumentBlocks,
  supportsDocumentMarkdown,
  voiceSlashCommand,
} from "../editor/client";
import {
  bindFloatingPopoverLifecycle,
  DocumentSelectionToolbar,
  DocumentSlashMenu,
  handleSlashMenuKeyDown,
  placeFloatingEditorPopover,
} from "../editor/document-editor-popovers";
import { RichDocumentSurface } from "../editor/rich-document-surface";
import type {
  SelectionToolbar,
  SlashBlock,
  SlashMenu,
  TextSurfaceProps,
} from "./ticket-workspace-types";

export function RichTextSurface(props: TextSurfaceProps) {
  const [editor, setEditor] = createSignal<HTMLElement>();
  let sourceTextarea: HTMLTextAreaElement | undefined;
  const sourceMode = () => !props.plain && !supportsDocumentMarkdown(props.value);

  createEffect(
    () => ({ element: editor(), value: props.value }),
    ({ element, value }) => {
      if (element && document.activeElement !== element) element.textContent = value;
    },
  );
  createEffect(
    () => ({ element: editor(), onElement: props.onElement }),
    ({ element, onElement }) => {
      if (element) onElement?.(element);
    },
  );

  return (
    <Show
      when={sourceMode()}
      fallback={
        <Show
          when={props.plain}
          fallback={
            <RichDocumentSurface {...props} onFocus={(element) => props.onFocus?.(element)} />
          }
        >
          {/* biome-ignore lint/a11y: Inline title editing retains its document typography. Solid's lowercase tabindex makes this textbox keyboard focusable. */}
          <div
            ref={setEditor}
            class={`${props.class}${props.editable ? " inline-editor-surface relative cursor-text rounded-xs outline-none transition-[background,box-shadow] duration-[var(--duration-fast)] ease-standard hover:not-focus:bg-card-hover focus:bg-transparent focus:shadow-none focus:outline-none empty:before:pointer-events-none empty:before:text-ink-faint empty:before:content-[attr(data-placeholder)]" : ""}`}
            contenteditable={props.editable ? (props.plain ? "plaintext-only" : "true") : "false"}
            role="textbox"
            tabindex="0"
            aria-label={props.label}
            aria-readonly={props.editable ? "false" : "true"}
            aria-multiline={props.plain ? "false" : "true"}
            data-field={props.field}
            data-placeholder={props.placeholder}
            spellcheck="true"
            onFocus={(event) => props.onFocus?.(event.currentTarget)}
            onInput={(event) =>
              props.onInput(event.currentTarget.textContent ?? "", event.currentTarget)
            }
            onKeyDown={(event) => props.onKeyDown(event, event.currentTarget)}
            onKeyUp={(event) => {
              if (!["ArrowDown", "ArrowUp", "Enter", "Escape"].includes(event.key)) {
                props.onSelection(event.currentTarget);
              }
            }}
            onMouseUp={(event) => props.onSelection(event.currentTarget)}
          />
        </Show>
      }
    >
      <div class="inline-source-field min-w-0">
        <p class="inline-source-notice m-0 mb-2 text-xs text-ink-muted">
          {t("tickets.editorAdvancedMarkdownNotice")}
        </p>
        <Textarea
          ref={sourceTextarea}
          class="inline-markdown-source block min-h-12 w-full resize-y rounded-xs border border-line-default bg-input p-3 font-mono text-sm leading-[var(--leading-body)] text-ink"
          aria-label={props.label}
          data-field={props.field}
          rows={Math.min(12, Math.max(4, props.value.split("\n").length))}
          value={props.value}
          readonly={!props.editable}
          onFocus={(event) => props.editable && props.onFocus?.(event.currentTarget)}
          onValueChange={(next) => {
            if (sourceTextarea) props.onInput(next, sourceTextarea);
          }}
          onKeyDown={(event) => props.onKeyDown(event, event.currentTarget)}
        />
      </div>
    </Show>
  );
}

type TicketSlashMenuItem = {
  id: SlashBlock;
  label: string;
  command?: string;
  keywords?: readonly string[];
  section: "ticket" | "document";
};

const getKabiroSlashBlocks = (): readonly TicketSlashMenuItem[] => [
  {
    id: "acceptance",
    label: t("tickets.acceptanceCriteria"),
    command: "/acceptance",
    keywords: [
      "acceptance",
      "acceptance criteria",
      "acceptance criterion",
      "criteria",
      "criterion",
      "akzeptanz",
      "akzeptanzkriterien",
      "kriterien",
      "kriterium",
    ],
    section: "ticket",
  },
  {
    id: "non-goal",
    label: t("tickets.outOfScope"),
    command: "/out-of-scope",
    keywords: [
      "out-of-scope",
      "out of scope",
      "non-goal",
      "non goal",
      "exclusion",
      "scope",
      "nicht im umfang",
      "ausschluss",
      "nicht-ziel",
      "abgrenzung",
    ],
    section: "ticket",
  },
];

const getDocumentSlashItems = (): readonly TicketSlashMenuItem[] => [
  ...localizedDocumentBlocks().map((block) => ({
    ...block,
    section: "document" as const,
  })),
  { ...voiceSlashCommand, section: "document" as const },
];

export type EditorPopoverState =
  | { kind: "closed" }
  | { kind: "toolbar"; toolbar: SelectionToolbar; linkEditing: boolean }
  | { kind: "slash"; menu: SlashMenu; index: number };

export function createTicketEditorPopovers(options: {
  documentElement: () => HTMLElement | undefined;
  specificationVisible: () => boolean;
  canEdit?: () => boolean;
  hasChanges: () => boolean;
  onSaveChanges: () => void;
  onCancelEditing: () => void;
  onAppendAcceptance: () => void;
  onAppendNonGoal: () => void;
}) {
  const [popover, setPopover] = createSignal<EditorPopoverState>({ kind: "closed" });
  const [formattingElement, setFormattingElement] = createSignal<HTMLDivElement>();
  const [commandElement, setCommandElement] = createSignal<HTMLDivElement>();
  const [toolbarVoiceActive, setToolbarVoiceActive] = createSignal(false);
  const [editorVoiceActive, setEditorVoiceActive] = createSignal(false);
  const editors = new WeakMap<HTMLElement, DocumentEditor>();
  let activeEditorElement: HTMLElement | undefined;
  let primaryEditorElement: HTMLElement | undefined;
  let pendingVoiceTarget: HTMLElement | undefined;
  let editorVoiceHost: HTMLDivElement | undefined;

  const voiceEditable = () => options.canEdit?.() ?? true;

  const selectionToolbar = () => {
    const current = popover();
    return current.kind === "toolbar" ? current.toolbar : undefined;
  };
  const slashMenu = () => {
    const current = popover();
    return current.kind === "slash" ? current.menu : undefined;
  };
  const slashIndex = () => {
    const current = popover();
    return current.kind === "slash" ? current.index : 0;
  };
  const linkEditing = () => {
    const current = popover();
    return current.kind === "toolbar" && current.linkEditing;
  };

  function resolveVoiceEditor(preferred?: HTMLElement): DocumentEditor | undefined {
    for (const candidate of [preferred, activeEditorElement, primaryEditorElement]) {
      if (candidate?.isConnected) {
        const handle = editors.get(candidate);
        if (handle) return handle;
      }
    }
    const documentRoot = options.documentElement();
    if (!documentRoot) return undefined;
    for (const surface of documentRoot.querySelectorAll<HTMLElement>('[contenteditable="true"]')) {
      const handle = editors.get(surface);
      if (handle) return handle;
    }
    return undefined;
  }

  function triggerEditorVoice() {
    editorVoiceHost?.querySelector<HTMLButtonElement>(".voice-trigger-button")?.click();
  }

  function setEditorVoiceElement(element: HTMLDivElement | undefined) {
    editorVoiceHost = element;
  }

  function trackFocusedElement(target: EventTarget | null) {
    if (!(target instanceof Element)) return;
    const surface = target.closest<HTMLElement>('[contenteditable="true"]');
    if (surface && editors.has(surface)) activeEditorElement = surface;
  }

  const filteredSlashBlocks = (): readonly TicketSlashMenuItem[] => {
    const documentItems = getDocumentSlashItems();
    const candidates = options.specificationVisible()
      ? [...getKabiroSlashBlocks(), ...documentItems]
      : documentItems;
    return filterDocumentBlocks(candidates, slashMenu()?.query ?? "");
  };

  createEffect(
    () => ({
      popover: popover(),
      formatting: formattingElement(),
      command: commandElement(),
      toolbarVoice: toolbarVoiceActive(),
    }),
    (state) => {
      if (state.popover.kind === "closed") return;
      const active = state.popover;
      const documentRoot = options.documentElement();
      const root = documentRoot?.closest<HTMLElement>(".ticket-editor-frame") ?? undefined;
      const viewport = documentRoot?.closest<HTMLElement>(".ticket-workspace") ?? undefined;
      const element = active.kind === "toolbar" ? state.formatting : state.command;
      const anchor = active.kind === "toolbar" ? active.toolbar.range : active.menu.range;
      return bindFloatingPopoverLifecycle({
        element,
        viewport,
        shouldKeepOpen: toolbarVoiceActive,
        onDismiss: () => setPopover({ kind: "closed" }),
        position: () =>
          placeFloatingEditorPopover({
            element,
            anchor,
            root,
            viewport,
            preferBelow: active.kind === "slash",
            setPlacementAttr: true,
          }),
      });
    },
  );

  function updateSelectionToolbar(element: HTMLElement) {
    if (editors.has(element)) activeEditorElement = element;
    if (toolbarVoiceActive()) return;
    if (element.getAttribute("contenteditable") !== "true") {
      setPopover((current) => (current.kind === "toolbar" ? { kind: "closed" } : current));
      return;
    }
    const selection = window.getSelection();
    if (
      !selection ||
      selection.rangeCount === 0 ||
      selection.isCollapsed ||
      !element.contains(selection.anchorNode)
    ) {
      setPopover((current) =>
        current.kind === "toolbar" && !current.linkEditing ? { kind: "closed" } : current,
      );
      return;
    }
    const range = selection.getRangeAt(0).cloneRange();
    setPopover({ kind: "toolbar", toolbar: { element, range }, linkEditing: false });
  }

  function restoreSelection(range: Range) {
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  function syncSurface(element: HTMLElement) {
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "formatBackColor" }));
  }

  function applyFormat(command: DocumentFormat) {
    const current = popover();
    if (current.kind !== "toolbar") return;
    setToolbarVoiceActive(false);
    editors.get(current.toolbar.element)?.format(command, current.toolbar.range);
    setPopover({ kind: "closed" });
  }

  function applyToolbarVoiceTranscript(transcript: string) {
    const current = popover();
    setToolbarVoiceActive(false);
    setPopover({ kind: "closed" });
    if (current.kind !== "toolbar") return;
    editors.get(current.toolbar.element)?.insertText(transcript, current.toolbar.range);
  }

  function handleEditorVoiceStateChange(active: boolean) {
    setEditorVoiceActive(active);
    if (!active) pendingVoiceTarget = undefined;
  }

  function applyEditorVoiceTranscript(transcript: string) {
    const target = pendingVoiceTarget ?? activeEditorElement;
    pendingVoiceTarget = undefined;
    resolveVoiceEditor(target)?.insertText(transcript);
  }

  function startLinkEditing() {
    setPopover((current) =>
      current.kind === "toolbar" ? { ...current, linkEditing: true } : current,
    );
  }

  function closeFormatting() {
    const current = popover();
    setToolbarVoiceActive(false);
    setPopover({ kind: "closed" });
    if (current.kind === "toolbar") {
      current.toolbar.element.focus({ preventScroll: true });
      restoreSelection(current.toolbar.range);
    }
  }

  function applyLink(href: string) {
    const current = popover();
    if (current.kind !== "toolbar") return;
    setToolbarVoiceActive(false);
    editors.get(current.toolbar.element)?.link(href, current.toolbar.range);
    setPopover({ kind: "closed" });
  }

  function slashRange(element: HTMLElement) {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const container = range.startContainer;
    if (
      container.nodeType !== Node.TEXT_NODE ||
      !element.contains(container) ||
      range.startOffset < 1
    ) {
      return;
    }
    const token = documentSlash((container.textContent ?? "").slice(0, range.startOffset));
    if (token) return { range: range.cloneRange(), ...token };
  }

  function updateSlashMenu(element: HTMLElement) {
    if (editors.has(element)) activeEditorElement = element;
    const command = slashRange(element);
    if (!command) {
      setPopover((current) => (current.kind === "slash" ? { kind: "closed" } : current));
      return;
    }
    setPopover({ kind: "slash", menu: { element, ...command }, index: 0 });
  }

  function removeSlash(menu: SlashMenu) {
    const handle = editors.get(menu.element);
    if (handle) {
      handle.removeSlash();
      return;
    }
    const container = menu.range.startContainer;
    if (container.nodeType !== Node.TEXT_NODE || menu.range.startOffset < 1) return;
    const text = container as Text;
    const nextOffset = menu.range.startOffset - menu.length;
    if (text.data.at(nextOffset) !== "/") return;
    text.deleteData(nextOffset, menu.length);
    menu.range.setStart(text, nextOffset);
    menu.range.collapse(true);
    restoreSelection(menu.range);
    syncSurface(menu.element);
  }

  function insertSpecificationBlock(block: SlashBlock) {
    const current = popover();
    if (current.kind !== "slash") return;
    removeSlash(current.menu);
    setPopover({ kind: "closed" });
    if (block === "voice") {
      activeEditorElement = current.menu.element;
      pendingVoiceTarget = current.menu.element;
      triggerEditorVoice();
      return;
    }
    if (block !== "acceptance" && block !== "non-goal") {
      editors.get(current.menu.element)?.format(block);
      return;
    }
    if (block === "acceptance") options.onAppendAcceptance();
    else options.onAppendNonGoal();
  }

  function editorKeyDown(event: KeyboardEvent, element: HTMLElement) {
    const current = popover();
    if (
      current.kind === "slash" &&
      current.menu.element === element &&
      handleSlashMenuKeyDown(event, {
        items: filteredSlashBlocks(),
        activeIndex: current.index,
        setActiveIndex: (index) =>
          setPopover((prev) => (prev.kind === "slash" ? { ...prev, index } : prev)),
        onSelect: (block) => insertSpecificationBlock(block.id),
        onClose: () => setPopover({ kind: "closed" }),
      })
    ) {
      return;
    }
    if (element.getAttribute("data-field") === "title" && event.key === "Enter") {
      event.preventDefault();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && options.hasChanges()) {
      event.preventDefault();
      options.onSaveChanges();
      return;
    }
    if (event.key === "Escape") {
      if (toolbarVoiceActive() || editorVoiceActive()) return;
      event.preventDefault();
      options.onCancelEditing();
    }
  }

  function clearPopovers() {
    setToolbarVoiceActive(false);
    setPopover({ kind: "closed" });
  }

  function resetTicketPopovers() {
    setToolbarVoiceActive(false);
    pendingVoiceTarget = undefined;
    activeEditorElement = undefined;
    setPopover({ kind: "closed" });
  }

  function registerEditor(element: HTMLElement, handle: DocumentEditor) {
    editors.set(element, handle);
    if (element.dataset["field"] === "summary" || !primaryEditorElement?.isConnected) {
      primaryEditorElement = element;
    }
  }

  return {
    popover,
    selectionToolbar,
    slashMenu,
    slashIndex,
    linkEditing,
    toolbarVoiceActive,
    setToolbarVoiceActive,
    editorVoiceActive,
    voiceEditable,
    filteredSlashBlocks,
    setFormattingElement,
    setCommandElement,
    setEditorVoiceElement,
    trackFocusedElement,
    applyFormat,
    applyToolbarVoiceTranscript,
    handleEditorVoiceStateChange,
    applyEditorVoiceTranscript,
    startLinkEditing,
    closeFormatting,
    applyLink,
    insertSpecificationBlock,
    updateSelectionToolbar,
    updateSlashMenu,
    editorKeyDown,
    clearPopovers,
    resetTicketPopovers,
    registerEditor,
  };
}

export type TicketEditorPopoversController = ReturnType<typeof createTicketEditorPopovers>;

export function TicketEditorPopovers(props: { controller: TicketEditorPopoversController }) {
  return (
    <>
      <Show when={props.controller.selectionToolbar()}>
        <DocumentSelectionToolbar
          ref={props.controller.setFormattingElement}
          ariaLabel={t("tickets.editorTextFormattingAria")}
          linkEditing={props.controller.linkEditing()}
          linkInputLabel={t("tickets.editorLinkUrl")}
          voiceActive={props.controller.toolbarVoiceActive()}
          onFormat={props.controller.applyFormat}
          onStartLink={props.controller.startLinkEditing}
          onApplyLink={props.controller.applyLink}
          onClose={props.controller.closeFormatting}
          onVoiceStateChange={props.controller.setToolbarVoiceActive}
          onVoiceTranscript={props.controller.applyToolbarVoiceTranscript}
        />
      </Show>

      <Show when={props.controller.voiceEditable()}>
        <div class="sr-only" ref={props.controller.setEditorVoiceElement}>
          <VoiceInputButton
            compact
            onStateChange={props.controller.handleEditorVoiceStateChange}
            onTranscript={props.controller.applyEditorVoiceTranscript}
          />
        </div>
      </Show>

      <Show when={props.controller.slashMenu()}>
        <DocumentSlashMenu
          ref={props.controller.setCommandElement}
          ariaLabel={t("tickets.specBlocksAria")}
          items={props.controller.filteredSlashBlocks()}
          activeIndex={props.controller.slashIndex()}
          onSelect={(block) => props.controller.insertSpecificationBlock(block.id)}
        />
      </Show>
    </>
  );
}
