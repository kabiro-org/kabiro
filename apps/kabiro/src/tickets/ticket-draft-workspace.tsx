import { createEffect, createSignal, Show } from "solid-js";
import { attachmentIDs } from "#domain/conversation/attachments";
import { useAttachmentProject } from "../attachments/ui";
import type { PersonalTicketDraft } from "../change/contracts";
import {
  type DocumentBlock,
  type DocumentEditor,
  type DocumentFormat,
  filterDocumentBlocks,
  localizedDocumentBlocks,
} from "../editor/client";
import {
  bindFloatingPopoverLifecycle,
  DocumentSelectionToolbar,
  DocumentSlashMenu,
  handleSlashMenuKeyDown,
  placeFloatingEditorPopover,
} from "../editor/document-editor-popovers";
import { RichDocumentSurface } from "../editor/rich-document-surface";
import { t } from "../i18n/client";
import { retainAttachmentDraft } from "../server-functions/attachments";
import { serverCall } from "../server-functions/result";
import { TicketActionBar } from "./ticket-action-bar";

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
  const [linkOpen, setLinkOpen] = createSignal(false);
  const [popoverElement, setPopoverElement] = createSignal<HTMLDivElement>();
  const [formattingElement, setFormattingElement] = createSignal<HTMLDivElement>();
  let editor: DocumentEditor | undefined;
  let frame: HTMLDivElement | undefined;

  createEffect(
    () => [props.storageKey, props.initial.id] as const,
    () => {
      setDraft(props.initial);
      setError("");
      setMenu(undefined);
      setSelection(undefined);
      setLinkOpen(false);
      attachmentKey = "";
      if (attachmentIDs(props.initial.description).length) retain({});
    },
  );

  createEffect(
    () => ({
      slash: menu(),
      selected: selection(),
      link: linkOpen(),
      popover: popoverElement(),
      formatting: formattingElement(),
    }),
    (state) => {
      const isSlash = Boolean(state.slash);
      const anchor = state.slash?.range ?? state.selected?.range;
      const element = isSlash ? state.popover : state.formatting;
      if (!anchor || !element) return;
      return bindFloatingPopoverLifecycle({
        element,
        viewport: frame?.closest<HTMLElement>(".ticket-workspace") ?? frame,
        onDismiss: () => {
          if (isSlash) setMenu(undefined);
          else {
            setSelection(undefined);
            setLinkOpen(false);
          }
        },
        position: () =>
          placeFloatingEditorPopover({
            element,
            anchor,
            root: frame,
            viewport: frame?.closest<HTMLElement>(".ticket-workspace") ?? frame,
            preferBelow: isSlash,
          }),
      });
    },
  );

  const choices = () => filterDocumentBlocks(localizedDocumentBlocks(), menu()?.query ?? "");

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

  function closeFormatting() {
    editor?.element.focus({ preventScroll: true });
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
    const currentSelection = window.getSelection();
    const range = currentSelection?.rangeCount
      ? currentSelection.getRangeAt(0).cloneRange()
      : undefined;
    const slash = element.contains(range?.startContainer ?? null) ? editor?.slash() : undefined;
    setMenu(slash && range ? { ...slash, range } : undefined);
    setIndex(0);
  }

  function insert(id: DocumentBlock) {
    if (menu()) {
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
              handleSlashMenuKeyDown(event, {
                items: choices(),
                activeIndex: index(),
                setActiveIndex: setIndex,
                onSelect: (choice) => insert(choice.id),
                onClose: () => setMenu(undefined),
              });
            }}
          />
          <Show when={error()}>
            <p role="alert">{error()}</p>
          </Show>
        </div>
        <Show when={selection()}>
          <DocumentSelectionToolbar
            ref={setFormattingElement}
            ariaLabel={t("tickets.editorTextFormattingAria")}
            linkEditing={linkOpen()}
            linkInputLabel={t("tickets.editorLinkUrl")}
            voiceDisabled={props.pending}
            onFormat={format}
            onStartLink={() => setLinkOpen(true)}
            onApplyLink={applyLink}
            onClose={closeFormatting}
            onVoiceTranscript={(transcript) => insertVoice(transcript, true)}
          />
        </Show>
        <Show when={menu()}>
          <DocumentSlashMenu
            ref={setPopoverElement}
            ariaLabel={t("tickets.specBlocksAria")}
            items={choices()}
            activeIndex={index()}
            onSelect={(choice) => insert(choice.id)}
          />
        </Show>
      </div>
    </section>
  );
}
