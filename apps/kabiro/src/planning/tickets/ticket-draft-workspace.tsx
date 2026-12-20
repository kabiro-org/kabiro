import { createSignal, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { useAttachmentPending } from "../../app/ui/workspace-actions";
import {
  type StudioWindowChrome,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import type { PersonalTicketDraft } from "../../coding/change/contracts";
import {
  type DocumentEditor as DocumentEditorHandle,
  localizedDocumentBlocks,
} from "../editor/client";
import { DocumentEditor, DocumentTitle } from "../editor/markdown-editor";
import { writeLocalDraft } from "../local-draft";

type TicketDraftMode = "idea" | "refine";
type TicketDraftWorkspaceProps = {
  windowChrome?: StudioWindowChrome | undefined;
  storageKey: string;
  initial: PersonalTicketDraft;
  pending: boolean;
  onChange(draft: PersonalTicketDraft): void;
  onCreate(draft: PersonalTicketDraft, mode: TicketDraftMode): Promise<boolean>;
};

export const TicketDraftWorkspace = (props: TicketDraftWorkspaceProps) => (
  <Show when={`${props.storageKey}\0${props.initial.id}`} keyed>
    {(_scope) => <TicketDraftBody {...props} />}
  </Show>
);

function TicketDraftBody(props: TicketDraftWorkspaceProps) {
  let editor: DocumentEditorHandle | undefined;
  const uploading = useAttachmentPending();
  const [draft, setDraft] = createSignal(untrack(() => props.initial));
  const [error, setError] = createSignal("");
  const [saving, setSaving] = createSignal(false);

  const retain = (patch: Partial<PersonalTicketDraft>) => {
    const next = {
      ...draft(),
      ...patch,
      attachmentSequence: Math.max((draft().attachmentSequence ?? 0) + 1, Date.now() * 1000),
    };
    setDraft(next);
    setError("");
    writeLocalDraft(props.storageKey, next);
    props.onChange(next);
  };

  async function create(mode: TicketDraftMode) {
    if (saving() || props.pending || uploading()) return;
    const title = draft().title.trim();
    if (!title) return setError(t("tickets.draftTitleRequired"));
    setSaving(true);
    setError("");
    try {
      if (!(await props.onCreate({ ...draft(), title }, mode)))
        setError(t("tickets.draftCreateFailed"));
    } finally {
      setSaving(false);
    }
  }

  const canSubmit = () =>
    !props.pending && !saving() && !uploading() && Boolean(draft().title.trim());
  const disabledReason = () =>
    uploading()
      ? t("tickets.waitFilePreparation")
      : !draft().title.trim()
        ? t("tickets.draftTitleRequired")
        : undefined;
  const onShortcut = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSubmit()) {
      e.preventDefault();
      void create("refine");
    }
  };

  return (
    <section
      class="ticket-workspace ticket-draft-workspace col-span-full flex h-full min-h-0 min-w-0 flex-1 flex-col bg-transparent"
      aria-label={t("tickets.draftWorkspaceAria")}
    >
      <WindowChromeBar
        draggable={props.windowChrome?.draggable}
        onDragStart={props.windowChrome?.onDragStart}
        onContextMenu={props.windowChrome?.onContextMenu}
        start={
          <span class="inline-flex min-w-0 items-center gap-1.5">
            <Icon name="ticket" />
            <strong class="desktop-pane-title min-w-0 truncate text-sm font-semibold text-ink">
              {draft().title.trim() || t("common.newTicket")}
            </strong>
          </span>
        }
        actions={
          <div class="flex min-w-0 items-center gap-1.5">
            <Button
              variant="ghost"
              size="xs"
              class="h-7 min-h-7 px-2.5 text-xs whitespace-nowrap"
              data-tip={disabledReason() ?? t("tickets.draftCreateAsIdeaTip")}
              disabled={!canSubmit()}
              onClick={() => void create("idea")}
            >
              {t("tickets.draftCreateAsIdea")}
            </Button>
            <Button
              variant="primary"
              size="xs"
              class="h-7 min-h-7 px-2.5 text-xs whitespace-nowrap"
              data-tip={disabledReason() ?? t("tickets.draftWriteRequirementsTip")}
              disabled={!canSubmit()}
              onClick={() => void create("refine")}
            >
              {t("tickets.draftWriteRequirements")}
            </Button>
          </div>
        }
        windowControls={
          <WindowControlCluster
            hasActions
            onSwap={props.windowChrome?.onSwap}
            onClose={props.windowChrome?.onClose}
            closeLabel={props.windowChrome?.closeLabel}
          />
        }
      />
      <div class="ticket-editor-frame relative flex min-h-0 min-w-0 flex-1 flex-col overflow-auto bg-transparent">
        <div class="ticket-document relative mx-auto w-[min(var(--document-width),100%)] pt-4 pb-[var(--document-tail-space)] outline-none max-[760px]:px-4">
          <header class="ticket-document-heading mb-3 grid gap-1.5 border-b border-line-subtle pb-4">
            <DocumentTitle
              class="ticket-draft-title w-full"
              label={t("tickets.ticketTitleLabel")}
              placeholder={t("tickets.draftTitlePlaceholder")}
              value={draft().title}
              editable={!props.pending}
              onEnter={() => editor?.element.focus()}
              onKeyDown={onShortcut}
              onChange={(title) => retain({ title })}
            />
            <small class="ticket-draft-status text-xs text-ink-muted">
              {t("tickets.draftPersonalStatus")}
            </small>
            <Show when={error()}>
              <p class="m-0 text-xs text-danger" role="alert">
                {error()}
              </p>
            </Show>
          </header>
          <DocumentEditor
            attachmentDraftId={draft().id}
            attachmentScopeKey={`ticket-draft:${draft().id}`}
            value={draft().description}
            label={t("tickets.ticketDescriptionLabel")}
            field="description"
            editable={!props.pending}
            surfaceClass="ticket-inline-description ticket-description -mx-1.5 p-1.5"
            placeholder={t("tickets.draftDescriptionPlaceholder")}
            extraSlashItems={localizedDocumentBlocks("ticket")}
            slashMenuAriaLabel={t("tickets.specBlocksAria")}
            onHandle={(h) => {
              editor = h;
            }}
            onKeyDown={onShortcut}
            onChange={(description) => retain({ description })}
          />
        </div>
      </div>
    </section>
  );
}
