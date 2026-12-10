import { createSignal, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { TicketActionBar } from "../../app/ui/ticket-action-bar";
import type { PersonalTicketDraft } from "../../coding/change/contracts";
import type { DocumentEditor as DocumentEditorHandle } from "../editor/client";
import { DocumentEditor, DocumentTitle } from "../editor/markdown-editor";
import { getTicketSlashItems } from "./ticket-workspace-slash";

export function TicketDraftWorkspace(props: {
  storageKey: string;
  initial: PersonalTicketDraft;
  pending: boolean;
  onChange(draft: PersonalTicketDraft): void;
  onCreate(draft: PersonalTicketDraft, stage: "inbox" | "ready"): Promise<boolean>;
}) {
  const [draft, setDraft] = createSignal(props.initial);
  const [error, setError] = createSignal("");
  let editor: DocumentEditorHandle | undefined;

  createChangeEffect(
    () => [props.storageKey, props.initial.id] as const,
    () => {
      setDraft(props.initial);
      setError("");
    },
  );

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
      <div class="ticket-editor-frame relative flex min-h-0 min-w-0 flex-1 flex-col overflow-visible bg-transparent">
        <div class="ticket-document relative mx-auto w-[min(var(--document-width),100%)] px-[var(--document-padding-inline)] pt-4 pb-[var(--document-tail-space)] outline-none max-[760px]:px-4 max-[760px]:pt-4 max-[760px]:pb-8 [&_.markdown-body_a]:text-river-deep [&_.markdown-body_a]:underline-offset-4">
          <header class="ticket-document-heading workspace-heading mb-3 border-b border-line-subtle pb-4 [&>.ticket-document-notice]:mt-2">
            <DocumentTitle
              class="ticket-draft-title workspace-heading-title w-auto max-[520px]:basis-full"
              label={t("tickets.ticketTitleLabel")}
              placeholder={t("tickets.draftTitlePlaceholder")}
              value={draft().title}
              editable={!props.pending}
              onEnter={() => editor?.element.focus()}
              onChange={(title) => retain({ title })}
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
          <DocumentEditor
            attachmentDraftId={draft().id}
            attachmentScopeKey={`ticket-draft:${draft().id}`}
            value={draft().description}
            label={t("tickets.ticketDescriptionLabel")}
            field="description"
            editable={!props.pending}
            surfaceClass="ticket-inline-description ticket-description -mx-1.5 p-1.5"
            placeholder={t("tickets.draftDescriptionPlaceholder")}
            extraSlashItems={getTicketSlashItems()}
            slashMenuAriaLabel={t("tickets.specBlocksAria")}
            onHandle={(handle) => {
              editor = handle;
            }}
            onChange={(description) => retain({ description })}
          />
          <Show when={error()}>
            <p role="alert">{error()}</p>
          </Show>
        </div>
      </div>
    </section>
  );
}
