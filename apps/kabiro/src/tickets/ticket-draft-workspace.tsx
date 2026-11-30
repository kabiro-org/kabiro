import { createEffect, createSignal, For, Show } from "solid-js";
import { attachmentIDs } from "#conversation-domain/attachments";
import { useAttachmentProject } from "../attachments/ui";
import type { PersonalTicketDraft } from "../change/contracts";
import {
  type DocumentBlock,
  type DocumentEditor,
  type DocumentFormat,
  editorPopoverPosition,
  filterDocumentBlocks,
} from "../editor/client";
import { DocumentLinkEditor } from "../editor/document-link-editor";
import { RichDocumentSurface } from "../editor/rich-document-surface";
import { type TranslationKey, t } from "../i18n/client";
import { retainAttachmentDraft } from "../server-functions/attachments";
import { serverCall } from "../server-functions/result";
import { VoiceInputButton } from "../ui/voice-input";
import { TicketActionBar } from "./ticket-action-bar";
import {
  COMMAND_MENU_CLASS,
  COMMAND_MENU_ITEM_CLASS,
  localizedTicketDocumentBlocks,
  SELECTION_TOOLBAR_CLASS,
} from "./ticket-workspace-slash";

export function TicketDraftWorkspace(props: {
  storageKey: string;
  initial: PersonalTicketDraft;
  pending: boolean;
  onChange(draft: PersonalTicketDraft): void;
  onCreate(draft: PersonalTicketDraft, stage: "inbox" | "ready"): Promise<boolean>;
}) {
  const [draft, setDraft] = createSignal(props.initial);
  const [error, setError] = createSignal("");
  const attachmentProject = useAttachmentProject();
  let attachmentKey = attachmentIDs(props.initial.description).join(",");
  const [menu, setMenu] = createSignal<{ query: string; range: Range; length: number }>();
  const [index, setIndex] = createSignal(0);
  const [selection, setSelection] = createSignal<{ range: Range }>();
  createEffect(
    () => [props.storageKey, props.initial.id] as const,
    () => {
      setDraft(props.initial);
      setError("");
      setMenu(undefined);
      setSelection(undefined);
      attachmentKey = "";
      if (attachmentIDs(props.initial.description).length) retain({});
    },
  );
  createEffect(
    () => Boolean(menu() || selection()),
    (open) => {
      if (!open) return;
      const dismiss = (event: PointerEvent) => {
        if (!(event.target instanceof Node)) return;
        if (menu() && !popover?.contains(event.target)) setMenu(undefined);
        if (selection() && !formatting?.contains(event.target)) {
          setSelection(undefined);
          setLinkOpen(false);
        }
      };
      document.addEventListener("pointerdown", dismiss);
      return () => document.removeEventListener("pointerdown", dismiss);
    },
  );
  let editor: DocumentEditor | undefined;
  let frame: HTMLDivElement | undefined;
  let popover: HTMLDivElement | undefined;
  let formatting: HTMLDivElement | undefined;
  const [linkOpen, setLinkOpen] = createSignal(false);
  const choices = () => filterDocumentBlocks(localizedTicketDocumentBlocks(), menu()?.query ?? "");
  function position(element: HTMLDivElement | undefined, range: Range | undefined, below: boolean) {
    const anchor = range?.getBoundingClientRect();
    const bounds = frame?.getBoundingClientRect();
    if (!element || !anchor || !bounds) return;
    const size = element.getBoundingClientRect();
    const location = editorPopoverPosition({
      anchor,
      bounds,
      width: size.width,
      height: size.height,
      gap: Number.parseFloat(getComputedStyle(element).getPropertyValue("--space-2")),
      preferBelow: below,
    });
    if (!location) return;
    element.style.left = `${location.left - bounds.left}px`;
    element.style.top = `${location.top - bounds.top}px`;
    element.setAttribute("data-positioned", "true");
  }
  function select(element: HTMLElement) {
    const value = window.getSelection();
    const range =
      value &&
      !value.isCollapsed &&
      value.rangeCount &&
      element.contains(value.anchorNode) &&
      element.contains(value.focusNode)
        ? value.getRangeAt(0).cloneRange()
        : undefined;
    setSelection(range ? { range } : undefined);
    if (range) setMenu(undefined);
    queueMicrotask(() => position(formatting, range, false));
  }
  function format(command: DocumentFormat) {
    editor?.format(command, selection()?.range);
    setSelection(undefined);
    setLinkOpen(false);
  }
  function applyLink(href: string) {
    editor?.link(href, selection()?.range);
    setSelection(undefined);
    setLinkOpen(false);
  }
  function insertVoice(transcript: string, replaceSelection = false) {
    const clean = transcript.trim();
    if (!clean || !editor) return;
    const range = replaceSelection ? selection()?.range : undefined;
    editor.insertText(clean, range);
    if (replaceSelection) setSelection(undefined);
  }
  function retain(update: Partial<PersonalTicketDraft>) {
    const value = {
      ...draft(),
      ...update,
      attachmentSequence: Math.max((draft().attachmentSequence ?? 0) + 1, Date.now() * 1000),
    };
    setDraft(value);
    props.onChange(value);
    try {
      localStorage.setItem(props.storageKey, JSON.stringify(value));
    } catch {
      /* Memory retains this draft. */
    }
    const ids = attachmentIDs(value.description);
    if (ids.join(",") !== attachmentKey) {
      attachmentKey = ids.join(",");
      const projectID = attachmentProject();
      const storageKey = props.storageKey;
      if (projectID)
        void serverCall(
          retainAttachmentDraft({
            data: [
              projectID,
              value.id,
              {
                sequence: value.attachmentSequence,
                ids,
              },
            ],
          }),
        ).catch(() => {
          if (props.storageKey !== storageKey || draft().id !== value.id) return;
          setError(t("tickets.draftAttachmentSaveError"));
        });
    }
  }
  function updateMenu(element: HTMLElement) {
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : undefined;
    const slash = element.contains(range?.startContainer ?? null) ? editor?.slash() : undefined;
    setMenu(slash && range ? { ...slash, range } : undefined);
    setIndex(0);
    queueMicrotask(() => position(popover, menu()?.range, true));
  }
  function insert(id: DocumentBlock) {
    const current = menu();
    if (current) {
      editor?.removeSlash();
      editor?.format(id);
    }
    setMenu(undefined);
  }
  async function create(stage: "inbox" | "ready") {
    if (!draft().title.trim()) {
      setError(t("tickets.draftTitleRequired"));
      return;
    }
    setError("");
    if (!(await props.onCreate({ ...draft(), title: draft().title.trim() }, stage)))
      setError(t("tickets.draftCreateFailed"));
  }
  return (
    <section
      class="ticket-workspace ticket-draft-workspace col-span-full flex min-h-0 min-w-0 flex-1 flex-col overflow-auto bg-transparent"
      aria-label={t("tickets.draftWorkspaceAria")}
    >
      <div
        class="ticket-editor-frame relative flex min-h-0 min-w-0 flex-1 flex-col overflow-visible bg-transparent"
        ref={frame}
      >
        <div class="ticket-document relative mx-auto w-[min(var(--document-width),100%)] px-[var(--document-padding-inline)] pt-4 pb-[var(--document-tail-space)] outline-none max-[760px]:px-4 max-[760px]:pt-4 max-[760px]:pb-8 [&_.markdown-body_a]:text-river-deep [&_.markdown-body_a]:underline-offset-4">
          <header class="ticket-document-heading workspace-heading mb-3 border-b border-line-subtle pb-4 [&>.ticket-document-notice]:mt-2">
            <textarea
              class="ticket-draft-title workspace-heading-title m-0 block min-h-[var(--control-height)] w-auto resize-none overflow-hidden rounded-xs border-0 bg-transparent px-0 py-1 font-sans text-xl font-medium leading-[var(--leading-label)] text-ink shadow-none [field-sizing:content] [overflow-wrap:anywhere] max-[520px]:basis-full"
              aria-label={t("tickets.ticketTitleLabel")}
              placeholder={t("tickets.draftTitlePlaceholder")}
              maxlength={200}
              rows={1}
              value={draft().title}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.preventDefault();
              }}
              onInput={(event) => {
                const flat = event.currentTarget.value.replace(/\s*\n+\s*/g, " ");
                if (flat !== event.currentTarget.value) event.currentTarget.value = flat;
                retain({ title: flat });
              }}
            />
            <TicketActionBar
              actions={[
                {
                  id: "idea",
                  label: t("tickets.draftCreateAsIdea"),
                  title: t("tickets.draftCreateAsIdeaTip"),
                  disabled: props.pending || !draft().title.trim(),
                  run: () => void create("inbox"),
                },
                {
                  id: "requirements",
                  label: t("tickets.draftWriteRequirements"),
                  title: t("tickets.draftWriteRequirementsTip"),
                  primary: true,
                  disabled: props.pending || !draft().title.trim(),
                  run: () => void create("ready"),
                },
              ]}
            />
            <small class="ticket-draft-status workspace-heading-meta text-xs text-ink-muted">
              {t("tickets.draftPersonalStatus")}
            </small>
          </header>
          <RichDocumentSurface
            attachmentDraftId={draft().id}
            attachmentScopeKey={`ticket-draft:${draft().id}`}
            value={draft().description}
            label={t("tickets.ticketDescriptionLabel")}
            field="description"
            editable={!props.pending}
            class="ticket-inline-description ticket-description markdown-body -mx-1.5 min-h-12 p-1.5 text-md leading-[var(--leading-body)] text-ink-muted [&>:first-child]:mt-0 [&>:last-child]:mb-0"
            placeholder={t("tickets.draftDescriptionPlaceholder")}
            onFocus={() => {}}
            onSelection={select}
            onEditor={(_element, handle) => {
              editor = handle;
            }}
            onInput={(value, element) => {
              retain({ description: value });
              updateMenu(element);
            }}
            onKeyDown={(event) => {
              if (!menu()) return;
              if (event.key === "Escape") {
                event.preventDefault();
                setMenu(undefined);
              }
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                if (!choices().length) return;
                setIndex(
                  (value) =>
                    (value + (event.key === "ArrowDown" ? 1 : -1) + choices().length) %
                    choices().length,
                );
              }
              if (event.key === "Enter") {
                event.preventDefault();
                const choice = choices()[index()];
                if (choice) insert(choice.id);
              }
            }}
          />
          <Show when={error()}>
            <p role="alert">{error()}</p>
          </Show>
        </div>
        <Show when={selection()}>
          <div
            class={`${SELECTION_TOOLBAR_CLASS}${linkOpen() ? " is-link-editing w-[var(--editor-link-width)] p-3" : ""}`}
            role="toolbar"
            aria-label={t("tickets.editorTextFormattingAria")}
            ref={formatting}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                editor?.element.focus({ preventScroll: true });
                setSelection(undefined);
                setLinkOpen(false);
              }
            }}
          >
            <Show
              when={!linkOpen()}
              fallback={
                <DocumentLinkEditor
                  inputLabel={t("tickets.editorLinkUrl")}
                  onInsert={applyLink}
                  onCancel={() => {
                    setLinkOpen(false);
                    setSelection(undefined);
                  }}
                />
              }
            >
              <For
                each={
                  [
                    {
                      id: "heading",
                      labelKey: "tickets.blockHeading",
                      text: "H",
                    },
                    {
                      id: "bullet-list",
                      labelKey: "tickets.blockBulletList",
                      text: "•",
                    },
                    {
                      id: "checklist",
                      labelKey: "tickets.blockChecklist",
                      text: "☑",
                    },
                  ] as const satisfies ReadonlyArray<{
                    id: DocumentFormat;
                    labelKey: TranslationKey;
                    text: string;
                  }>
                }
              >
                {(item) => (
                  <button
                    type="button"
                    aria-label={t(item.labelKey)}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => format(item.id)}
                  >
                    {item.text}
                  </button>
                )}
              </For>
              <span
                class="selection-toolbar-divider mx-1 h-4 w-px flex-none bg-line-subtle"
                aria-hidden="true"
              />
              <For
                each={
                  [
                    { id: "bold", labelKey: "tickets.editorFormatBold", text: "B" },
                    { id: "italic", labelKey: "tickets.editorFormatItalic", text: "I" },
                    { id: "code", labelKey: "tickets.editorFormatCode", text: "<>" },
                  ] as const satisfies ReadonlyArray<{
                    id: DocumentFormat;
                    labelKey: TranslationKey;
                    text: string;
                  }>
                }
              >
                {(item) => (
                  <button
                    type="button"
                    aria-label={t(item.labelKey)}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => format(item.id)}
                  >
                    {item.text}
                  </button>
                )}
              </For>
              <button
                type="button"
                aria-label={t("tickets.editorFormatLink")}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => setLinkOpen(true)}
              >
                {t("tickets.editorFormatLink")}
              </button>
              <span class="selection-toolbar-voice inline-flex flex-none items-center has-[.voice-input-control]:before:mx-1 has-[.voice-input-control]:before:h-4 has-[.voice-input-control]:before:w-px has-[.voice-input-control]:before:flex-none has-[.voice-input-control]:before:bg-line-subtle has-[.voice-input-control]:before:content-['']">
                <VoiceInputButton
                  compact
                  disabled={props.pending}
                  onTranscript={(transcript) => insertVoice(transcript, true)}
                />
              </span>
            </Show>
          </div>
        </Show>
        <Show when={menu()}>
          <div
            class={COMMAND_MENU_CLASS}
            role="menu"
            aria-label={t("tickets.specBlocksAria")}
            ref={popover}
          >
            <For each={choices()}>
              {(choice, choiceIndex) => (
                <button
                  type="button"
                  role="menuitem"
                  class={`${COMMAND_MENU_ITEM_CLASS}${index() === choiceIndex() ? " active bg-accent" : ""}`}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => insert(choice.id)}
                >
                  {choice.label}
                </button>
              )}
            </For>
            <Show when={!choices().length}>
              <small>{t("tickets.editorNoMatchingBlocks")}</small>
            </Show>
          </div>
        </Show>
      </div>
    </section>
  );
}
