import { For, Show } from "solid-js";
import { useDesktopShell } from "../../app/desktop/desktop-space-state";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { localizedDocumentBlocks } from "../editor/client";
import { DocumentEditor } from "../editor/markdown-editor";
import type { TicketDraftController } from "./ticket-workspace-draft";

export function TicketSpecificationSection(props: {
  ticketID: string;
  draft: TicketDraftController;
  canEditSpecification: boolean;
  onRegisterBody?: ((element: HTMLElement) => void) | undefined;
  onEditBody: (value: string) => void;
  onEditorKeyDown: (event: KeyboardEvent) => void;
}) {
  const s = useDesktopShell();
  const prerequisites = () => s.board.prerequisitesFor(props.ticketID);
  return (
    <section
      id="ticket-product"
      tabindex="-1"
      class={`ticket-requirements ticket-chapter is-open-canvas mt-0 min-w-0 pt-1 outline-none${s.presentation.selectedChange() ? " is-review-context" : ""}`}
      aria-label={t("tickets.ticketRequirementsAria")}
    >
      <DocumentEditor
        attachmentScopeKey={`ticket:${props.ticketID}:summary`}
        value={props.draft.fields().body}
        label={t(
          props.draft.separateSummary()
            ? "tickets.specSummaryLabel"
            : "tickets.ticketDescriptionLabel",
        )}
        field="summary"
        editable={props.canEditSpecification}
        placeholder={t("tickets.specBodyPlaceholder")}
        surfaceClass="ticket-inline-description ticket-specification-summary -mx-1.5 min-h-10 px-1.5 py-2"
        extraSlashItems={localizedDocumentBlocks("ticket")}
        slashMenuAriaLabel={t("tickets.specBlocksAria")}
        onHandle={(h) => props.onRegisterBody?.(h.element)}
        onChange={props.onEditBody}
        onKeyDown={props.onEditorKeyDown}
      />
      <Show when={prerequisites().length}>
        <section
          class="ticket-dependencies mt-4 grid gap-1.5 border-t border-line-subtle py-3 text-sm"
          aria-label={t("tickets.blockedBy")}
        >
          <header class="flex flex-wrap justify-between gap-2">
            <span>{t("tickets.blockedBy")}</span>
            <Show when={prerequisites().some((p) => !p.delivered)}>
              <small class="text-xs text-ink-muted" role="status">
                {t("tickets.depsAwaitingLinked")}
              </small>
            </Show>
          </header>
          <ul class="m-0 grid list-none gap-1.5 p-0">
            <For each={prerequisites()} keyed={(p) => p.id}>
              {(p) => (
                <li class="flex items-center justify-between gap-2">
                  <div class="grid min-w-0 gap-1">
                    <button
                      type="button"
                      class="dependency-link min-h-0 border-0 bg-transparent p-0 text-left text-ink hover:underline"
                      onClick={() => s.nav.selectTicket(p().id)}
                    >
                      {p().title}
                    </button>
                    <small class="text-xs text-ink-muted">
                      {t(
                        p().delivered
                          ? "common.published"
                          : p().state === "cancelled"
                            ? "tickets.depsCancelledBlocking"
                            : "tickets.depsAwaitingDelivery",
                      )}
                    </small>
                  </div>
                  <button
                    type="button"
                    class="bare-icon"
                    aria-label={t("tickets.depsRemoveAria", { title: p().title })}
                    disabled={s.pending()}
                    onClick={() => void s.commands.project.editDependency("remove", p().id)}
                  >
                    <Icon name="close" />
                  </button>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
    </section>
  );
}
