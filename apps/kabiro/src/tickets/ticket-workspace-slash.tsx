import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import {
  type DocumentBlock,
  type DocumentEditor,
  type DocumentFormat,
  documentBlocks,
  documentSlash,
  editorCommandHeight,
  editorPopoverPosition,
  filterDocumentBlocks,
  supportsDocumentMarkdown,
} from "../editor/client";
import { DocumentLinkEditor } from "../editor/document-link-editor";
import { RichDocumentSurface } from "../editor/rich-document-surface";
import { type TranslationKey, t } from "../i18n/client";
import { VoiceInputButton } from "../ui/voice-input";
import type {
  SelectionToolbar,
  SlashBlock,
  SlashMenu,
  TextSurfaceProps,
} from "./ticket-workspace-types";

const TICKET_DOCUMENT_BLOCK_KEYS: Record<DocumentBlock, TranslationKey> = {
  paragraph: "tickets.blockParagraph",
  heading: "tickets.blockHeading",
  "bullet-list": "tickets.blockBulletList",
  "numbered-list": "tickets.blockNumberedList",
  checklist: "tickets.blockChecklist",
  quote: "tickets.blockQuote",
  "code-block": "tickets.blockCodeBlock",
  table: "tickets.blockTable",
  divider: "tickets.blockDivider",
  image: "tickets.blockImage",
  file: "tickets.blockFile",
};

const TICKET_DOCUMENT_BLOCK_KEYWORDS: Record<DocumentBlock, readonly string[]> = {
  paragraph: ["text", "paragraph", "absatz"],
  heading: ["heading", "title", "überschrift", "titel"],
  "bullet-list": ["bullet", "list", "aufzählung", "liste", "stichpunkte"],
  "numbered-list": ["numbered", "ordered", "list", "nummeriert", "liste"],
  checklist: ["checklist", "todo", "tasks", "checkliste", "aufgaben"],
  quote: ["quote", "blockquote", "zitat"],
  "code-block": ["code", "code block", "codeblock", "snippet"],
  table: ["table", "tabelle"],
  divider: ["divider", "separator", "hr", "line", "trennlinie", "linie"],
  image: ["image", "picture", "photo", "bild", "foto"],
  file: ["file", "attachment", "datei", "anhang"],
};

export function localizedTicketDocumentBlocks() {
  return documentBlocks.map((block) => ({
    id: block.id,
    label: t(TICKET_DOCUMENT_BLOCK_KEYS[block.id]),
    keywords: TICKET_DOCUMENT_BLOCK_KEYWORDS[block.id],
  }));
}

export function RichTextSurface(props: TextSurfaceProps) {
  const [editor, setEditor] = createSignal<HTMLElement>();
  const sourceMode = () => !props.plain && !supportsDocumentMarkdown(props.value);

  function writeValue(element: HTMLElement, value: string) {
    element.textContent = value;
  }

  function readValue(element: HTMLElement) {
    return element.textContent ?? "";
  }

  createEffect(
    () => ({ element: editor(), value: props.value }),
    ({ element, value }) => {
      if (element && document.activeElement !== element) writeValue(element, value);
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
            onInput={(event) => props.onInput(readValue(event.currentTarget), event.currentTarget)}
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
        <textarea
          class="inline-markdown-source block min-h-12 w-full resize-y rounded-xs border border-line-default bg-input p-3 font-mono text-sm leading-[var(--leading-body)] text-ink"
          aria-label={props.label}
          data-field={props.field}
          rows={Math.min(12, Math.max(4, props.value.split("\n").length))}
          value={props.value}
          readonly={!props.editable}
          onFocus={(event) => props.editable && props.onFocus?.(event.currentTarget)}
          onInput={(event) => props.onInput(event.currentTarget.value, event.currentTarget)}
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

const getFactorySlashBlocks = (): readonly TicketSlashMenuItem[] => [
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

const getVoiceSlashItem = (): TicketSlashMenuItem => ({
  id: "voice",
  label: t("voice.slashLabel"),
  command: "/voice",
  keywords: [
    "voice",
    "dictate",
    "mic",
    "microphone",
    "speak",
    "speech",
    "sprache",
    "diktieren",
    "mikrofon",
    "sprechen",
    "spracheingabe",
  ],
  section: "document",
});

const getDocumentSlashItems = (): readonly TicketSlashMenuItem[] => [
  ...localizedTicketDocumentBlocks().map((block) => ({
    id: block.id,
    label: block.label,
    keywords: block.keywords,
    section: "document" as const,
  })),
  getVoiceSlashItem(),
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
    const query = (slashMenu()?.query ?? "").trim().toLocaleLowerCase();
    const documentItems = getDocumentSlashItems();
    const candidates = options.specificationVisible()
      ? [...getFactorySlashBlocks(), ...documentItems]
      : documentItems;
    if (!query) return candidates;
    const baseMatches = new Set(filterDocumentBlocks(candidates, query).map((item) => item.id));
    return candidates.filter(
      (item) =>
        baseMatches.has(item.id) ||
        item.keywords?.some((keyword) => keyword.includes(query)) ||
        item.command?.slice(1).includes(query),
    );
  };

  function placePopover(element: HTMLElement | undefined, anchor: Range, preferBelow: boolean) {
    const documentRoot = options.documentElement();
    const root = documentRoot?.closest(".ticket-editor-frame")?.getBoundingClientRect();
    const viewport = documentRoot?.closest(".ticket-workspace")?.getBoundingClientRect();
    if (!element?.isConnected || !documentRoot || !root || !viewport) return;
    const gap = Number.parseFloat(getComputedStyle(element).getPropertyValue("--space-2"));
    const anchorBounds = anchor.getBoundingClientRect();
    const bounds = {
      left: Math.max(viewport.left, 0) + gap,
      right: Math.min(viewport.right, innerWidth) - gap,
      top: Math.max(viewport.top, 0) + gap,
      bottom: Math.min(viewport.bottom, innerHeight) - gap,
    };
    if (preferBelow)
      element.style.maxHeight = `${editorCommandHeight(anchorBounds, bounds, gap, Number.parseFloat(getComputedStyle(element).getPropertyValue("--space-12")) * 2)}px`;
    const size = element.getBoundingClientRect();
    const position = editorPopoverPosition({
      anchor: anchorBounds,
      bounds,
      width: size.width,
      height: size.height,
      gap,
      preferBelow,
      align: preferBelow || element.classList.contains("is-link-editing") ? "start" : "center",
    });
    element.style.left = `${position.left - root.left}px`;
    element.style.top = `${position.top - root.top}px`;
    element.setAttribute("data-placement", "floating");
    element.setAttribute("data-positioned", "true");
  }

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
      let disposed = false;
      const position = () => {
        if (disposed) return;
        if (active.kind === "toolbar") placePopover(state.formatting, active.toolbar.range, false);
        else placePopover(state.command, active.menu.range, true);
      };
      const viewport = options.documentElement()?.closest(".ticket-workspace");
      const dismiss = (event: PointerEvent) => {
        if (toolbarVoiceActive()) return;
        if (!(event.target instanceof Node)) return;
        if (active.kind === "toolbar" && !state.formatting?.contains(event.target)) {
          setPopover({ kind: "closed" });
        } else if (active.kind === "slash" && !state.command?.contains(event.target)) {
          setPopover({ kind: "closed" });
        }
      };
      const observer = new ResizeObserver(position);
      if (active.kind === "toolbar" && state.formatting) observer.observe(state.formatting);
      if (active.kind === "slash" && state.command) observer.observe(state.command);
      if (viewport) observer.observe(viewport);
      viewport?.addEventListener("scroll", position);
      window.addEventListener("resize", position);
      document.addEventListener("pointerdown", dismiss);
      onSettled(position);
      return () => {
        disposed = true;
        observer.disconnect();
        viewport?.removeEventListener("scroll", position);
        window.removeEventListener("resize", position);
        document.removeEventListener("pointerdown", dismiss);
      };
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
    if (current.kind === "slash" && current.menu.element === element) {
      const optionsList = filteredSlashBlocks();
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!optionsList.length) return;
        setPopover((prev) =>
          prev.kind === "slash"
            ? {
                ...prev,
                index:
                  event.key === "ArrowDown"
                    ? (prev.index + 1) % optionsList.length
                    : (prev.index - 1 + optionsList.length) % optionsList.length,
              }
            : prev,
        );
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const block = optionsList[current.index] ?? optionsList[0];
        if (block) insertSpecificationBlock(block.id);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setPopover({ kind: "closed" });
        return;
      }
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

export const SELECTION_TOOLBAR_CLASS =
  "selection-toolbar glass-document-popover transition-none absolute z-8 flex min-h-8 max-w-[calc(100%-var(--space-4))] items-center gap-0.5 rounded-sm p-1 text-ink [&:not([data-positioned])]:invisible pointer-coarse:[--control-height:44px] pointer-coarse:[--editor-format-control-height:44px] [&_button]:h-[var(--editor-format-control-height)] [&_button]:min-w-[var(--editor-format-control-height)] [&_button]:rounded-xs [&_button]:border-0 [&_button]:bg-transparent [&_button]:px-2 [&_button]:text-sm [&_button]:font-semibold [&_button]:text-inherit [&_button:hover]:bg-chrome-hover [&_button:focus-visible]:bg-chrome-hover [&_.document-link-editor]:grid [&_.document-link-editor]:w-full [&_.document-link-editor]:min-w-0 [&_.document-link-editor]:gap-2 [&_.document-link-heading]:flex [&_.document-link-heading]:min-w-0 [&_.document-link-heading]:items-center [&_.document-link-heading]:justify-between [&_.document-link-heading]:gap-2 [&_.document-link-heading_label]:font-sans [&_.document-link-heading_label]:text-sm [&_.document-link-heading_label]:font-medium [&_.document-link-heading_label]:normal-case [&_.document-link-heading_label]:leading-[var(--leading-label)] [&_.document-link-heading_label]:tracking-normal [&_.document-link-heading_label]:text-ink [&_.document-link-fields]:flex [&_.document-link-fields]:min-w-0 [&_.document-link-fields]:items-center [&_.document-link-fields]:gap-2 [&_.document-link-fields_input]:h-[var(--control-height)] [&_.document-link-fields_input]:min-w-0 [&_.document-link-fields_input]:flex-1 [&_.document-link-fields_input]:rounded-control [&_.document-link-fields_input]:border [&_.document-link-fields_input]:border-line-default [&_.document-link-fields_input]:bg-input [&_.document-link-fields_input]:px-2 [&_.document-link-fields_input]:text-sm [&_.document-link-fields_input]:text-ink [&_.document-link-fields_input::placeholder]:text-ink-faint [&_.document-link-fields_input::placeholder]:opacity-100 pointer-coarse:[&_.document-link-fields_input]:text-lg [&_.document-link-error]:m-0 [&_.document-link-error]:text-sm [&_.document-link-error]:leading-[var(--leading-body)] [&_.document-link-error]:text-danger [&_.document-link-cancel]:grid [&_.document-link-cancel]:w-[var(--editor-format-control-height)] [&_.document-link-cancel]:flex-none [&_.document-link-cancel]:place-items-center [&_.document-link-cancel]:p-0 [&_.document-link-cancel]:text-ink-muted [&_.document-link-cancel_svg]:size-4 [&_.document-link-insert]:h-[var(--control-height)] [&_.document-link-insert]:flex-none [&_.document-link-insert]:whitespace-nowrap [&_.document-link-insert]:bg-accent [&_.document-link-insert]:text-river-deep [&_.document-link-insert:hover:not(:disabled)]:bg-chrome-hover [&_.voice-trigger-button]:size-[var(--editor-format-control-height)] [&_.voice-trigger-button]:min-h-[var(--editor-format-control-height)] [&_.voice-trigger-button]:min-w-[var(--editor-format-control-height)] [&_.voice-trigger-button]:rounded-xs [&_.voice-trigger-button]:p-0 [&_.voice-trigger-button]:text-ink-muted [&_.voice-trigger-button:hover:not(:disabled)]:bg-chrome-hover [&_.voice-trigger-button:hover:not(:disabled)]:text-ink [&_.voice-recording-pill]:h-[var(--editor-format-control-height)] [&_.voice-transcribing-pill]:h-[var(--editor-format-control-height)] [&_.voice-pill-action]:size-6 [&_.voice-pill-action]:min-h-6 [&_.voice-pill-action]:min-w-6 [&_.voice-pill-action]:rounded-full [&_.voice-pill-action]:p-0 [&_.voice-pill-cancel]:bg-transparent [&_.voice-pill-cancel]:text-ink-muted [&_.voice-pill-cancel:hover:not(:disabled)]:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] [&_.voice-pill-cancel:hover:not(:disabled)]:text-ink [&_.voice-pill-done]:bg-river-deep [&_.voice-pill-done]:text-ink-inverse [&_.voice-pill-done:hover:not(:disabled)]:bg-[color-mix(in_srgb,var(--color-river-deep)_88%,var(--color-ink))] [&_.voice-pill-done:hover:not(:disabled)]:text-ink-inverse";

export const COMMAND_MENU_CLASS =
  "specification-command-menu caret-command-menu glass-menu absolute z-8 grid max-h-[min(24rem,50vh)] min-w-[var(--editor-command-min-width)] max-w-[calc(100%-var(--space-4))] gap-1 overflow-y-auto [&:not([data-positioned])]:invisible";

export const COMMAND_MENU_ITEM_CLASS =
  "flex items-center gap-2 rounded-menu-item px-3 py-2 text-left text-sm hover:bg-accent";

export function TicketEditorPopovers(props: { controller: TicketEditorPopoversController }) {
  return (
    <>
      <Show when={props.controller.selectionToolbar()}>
        {(_toolbar) => (
          <div
            ref={props.controller.setFormattingElement}
            class={`${SELECTION_TOOLBAR_CLASS}${props.controller.linkEditing() ? " is-link-editing w-[var(--editor-link-width)] p-3" : ""}${props.controller.toolbarVoiceActive() ? " is-voice-active [&>:not(.selection-toolbar-voice)]:hidden [&_.selection-toolbar-voice]:before:hidden" : ""}`}
            role="toolbar"
            aria-label={t("tickets.editorTextFormattingAria")}
            onMouseDown={(event) => {
              if (!props.controller.linkEditing()) event.preventDefault();
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || props.controller.toolbarVoiceActive()) return;
              event.preventDefault();
              event.stopPropagation();
              props.controller.closeFormatting();
            }}
          >
            <Show
              when={props.controller.linkEditing()}
              fallback={
                <>
                  <button
                    type="button"
                    aria-label={t("tickets.blockHeading")}
                    title={t("tickets.blockHeading")}
                    onClick={() => props.controller.applyFormat("heading")}
                  >
                    H
                  </button>
                  <button
                    type="button"
                    aria-label={t("tickets.blockBulletList")}
                    title={t("tickets.blockBulletList")}
                    onClick={() => props.controller.applyFormat("bullet-list")}
                  >
                    •
                  </button>
                  <button
                    type="button"
                    aria-label={t("tickets.blockChecklist")}
                    title={t("tickets.blockChecklist")}
                    onClick={() => props.controller.applyFormat("checklist")}
                  >
                    ☐
                  </button>
                  <span
                    class="selection-toolbar-divider mx-1 h-4 w-px flex-none bg-line-subtle"
                    aria-hidden="true"
                  />
                  <button
                    type="button"
                    aria-label={t("tickets.editorFormatBold")}
                    onClick={() => props.controller.applyFormat("bold")}
                  >
                    B
                  </button>
                  <button
                    type="button"
                    class="italic"
                    aria-label={t("tickets.editorFormatItalic")}
                    onClick={() => props.controller.applyFormat("italic")}
                  >
                    I
                  </button>
                  <button
                    type="button"
                    aria-label={t("tickets.editorFormatCode")}
                    onClick={() => props.controller.applyFormat("code")}
                  >
                    {t("tickets.editorFormatCode")}
                  </button>
                  <button type="button" onClick={props.controller.startLinkEditing}>
                    {t("tickets.editorFormatLink")}
                  </button>
                  <span class="selection-toolbar-voice inline-flex flex-none items-center has-[.voice-input-control]:before:mx-1 has-[.voice-input-control]:before:h-4 has-[.voice-input-control]:before:w-px has-[.voice-input-control]:before:flex-none has-[.voice-input-control]:before:bg-line-subtle has-[.voice-input-control]:before:content-['']">
                    <VoiceInputButton
                      compact
                      onStateChange={props.controller.setToolbarVoiceActive}
                      onTranscript={props.controller.applyToolbarVoiceTranscript}
                    />
                  </span>
                </>
              }
            >
              <DocumentLinkEditor
                inputLabel={t("tickets.editorLinkUrl")}
                onInsert={props.controller.applyLink}
                onCancel={props.controller.closeFormatting}
              />
            </Show>
          </div>
        )}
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
        {(_menu) => (
          <div
            ref={props.controller.setCommandElement}
            class={COMMAND_MENU_CLASS}
            role="menu"
            aria-label={t("tickets.specBlocksAria")}
          >
            <For each={props.controller.filteredSlashBlocks()}>
              {(block, index) => (
                <>
                  <Show
                    when={
                      index() > 0 &&
                      block.section === "document" &&
                      props.controller.filteredSlashBlocks()[index() - 1]?.section === "ticket"
                    }
                  >
                    <hr class="slash-menu-separator mx-2 my-1 h-px border-0 bg-line-subtle" />
                  </Show>
                  <button
                    type="button"
                    role="menuitem"
                    class={`${COMMAND_MENU_ITEM_CLASS}${props.controller.slashIndex() === index() ? " active bg-accent" : ""}`}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => props.controller.insertSpecificationBlock(block.id)}
                  >
                    <span class="slash-menu-label min-w-0 flex-1">{block.label}</span>
                    <Show when={block.command}>
                      {(command) => (
                        <span
                          class="slash-command-hint font-mono text-xs font-normal leading-none text-ink-faint"
                          aria-hidden="true"
                        >
                          {command()}
                        </span>
                      )}
                    </Show>
                  </button>
                </>
              )}
            </For>
            <Show when={!props.controller.filteredSlashBlocks().length}>
              <small>{t("tickets.editorNoMatchingBlocks")}</small>
            </Show>
          </div>
        )}
      </Show>
    </>
  );
}
