import { For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { localizedDocumentBlocks, markdownHTML } from "../editor/client";
import { DocumentEditor } from "../editor/markdown-editor";
import { formatRequirementMarkdown, type TicketDraftController } from "./ticket-workspace-draft";
import {
  parseRequirement,
  type RequirementRevisionView,
  type TicketWorkspaceProps,
} from "./ticket-workspace-types";

export function TicketHistoricalDocument(props: {
  revision: RequirementRevisionView | undefined;
  fallbackTitle: string;
  versions: readonly RequirementRevisionView[];
  canRestore?: boolean | undefined;
  saving?: boolean | undefined;
  onBackToCurrent?: (() => void) | undefined;
  onRestore?: ((revision: RequirementRevisionView) => void) | undefined;
}) {
  return (
    <Show when={props.revision}>
      {(rev) => {
        const content = () => parseRequirement(rev());
        return (
          <article
            class="ticket-document historical-document relative mx-auto w-[min(var(--document-width),100%)] pt-4 pb-[var(--document-tail-space)] outline-none max-[760px]:px-4"
            aria-label={t("tickets.revisionDocAria")}
          >
            <header class="ticket-document-heading mb-3 grid gap-2 border-b border-line-subtle pb-4">
              <h2 class="my-0 -mx-1 p-1 font-sans text-xl font-medium text-ink [overflow-wrap:anywhere]">
                {rev().title ?? props.fallbackTitle}
              </h2>
              <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted">
                <small>
                  {t("tickets.revisionReadOnly", {
                    version: props.versions.length - props.versions.indexOf(rev()),
                  })}
                </small>
                <div class="flex flex-wrap items-center gap-2">
                  <Show when={props.onBackToCurrent}>
                    {(onBack) => (
                      <Button variant="quiet" size="xs" onClick={() => onBack()()}>
                        {t("tickets.backToCurrentVersion")}
                      </Button>
                    )}
                  </Show>
                  <Show when={props.canRestore && props.onRestore}>
                    <Button
                      variant="primary"
                      size="xs"
                      disabled={Boolean(props.saving)}
                      onClick={() => props.onRestore?.(rev())}
                    >
                      {t("common.restoreVersion")}
                    </Button>
                  </Show>
                </div>
              </div>
            </header>
            <Show
              when={content()}
              fallback={
                rev().description ? (
                  <div class="markdown-body" innerHTML={markdownHTML(rev().description ?? "")} />
                ) : (
                  <p>{t("tickets.revisionContentUnavailable")}</p>
                )
              }
            >
              {(c) => (
                <>
                  <Show when={rev().description && c().summary !== rev().description}>
                    <div class="markdown-body" innerHTML={markdownHTML(rev().description ?? "")} />
                  </Show>
                  <div
                    class="markdown-body"
                    innerHTML={markdownHTML(formatRequirementMarkdown(c()))}
                  />
                </>
              )}
            </Show>
          </article>
        );
      }}
    </Show>
  );
}

export function TicketSpecificationSection(props: {
  workspace: TicketWorkspaceProps;
  draft: TicketDraftController;
  canEditSpecification: boolean;
  onRegisterBody?: ((element: HTMLElement) => void) | undefined;
  onEditBody: (value: string) => void;
  onEditorKeyDown: (event: KeyboardEvent) => void;
}) {
  const deps = () => props.workspace.dependencies;
  return (
    <section
      id="ticket-product"
      tabindex="-1"
      class={`ticket-requirements ticket-chapter is-open-canvas mt-0 min-w-0 pt-1 outline-none${props.workspace.change ? " is-review-context" : ""}`}
      aria-label={t("tickets.ticketRequirementsAria")}
    >
      <DocumentEditor
        attachmentScopeKey={`ticket:${props.workspace.current.ticket.id}:summary`}
        value={props.draft.bodyMarkdown()}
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
      <Show when={deps().prerequisites.length}>
        <section
          class="ticket-dependencies mt-4 grid gap-1.5 border-t border-line-subtle py-3 text-sm"
          aria-label={t("tickets.blockedBy")}
        >
          <header class="flex flex-wrap justify-between gap-2">
            <span>{t("tickets.blockedBy")}</span>
            <Show when={deps().prerequisites.some((p) => !p.delivered)}>
              <small class="text-xs text-ink-muted" role="status">
                {t("tickets.depsAwaitingLinked")}
              </small>
            </Show>
          </header>
          <ul class="m-0 grid list-none gap-1.5 p-0">
            <For each={deps().prerequisites} keyed={(p) => p.id}>
              {(p) => (
                <li class="flex items-center justify-between gap-2">
                  <div class="grid min-w-0 gap-1">
                    <button
                      type="button"
                      class="dependency-link min-h-0 border-0 bg-transparent p-0 text-left text-ink hover:underline"
                      onClick={() => deps().onOpen(p().id)}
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
                    disabled={props.workspace.pending || Boolean(deps().pending)}
                    onClick={() => deps().onRemove(p().id)}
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
