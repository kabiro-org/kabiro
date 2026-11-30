import { For, Show } from "solid-js";
import type { RequirementContent } from "#requirement-domain/content";
import { markdownHTML } from "../editor/client";
import { t } from "../i18n/client";

export function RequirementDocument(props: {
  title: string;
  content: RequirementContent | undefined;
  ordinal: number;
  description?: string | undefined;
}) {
  return (
    <article
      class="ticket-document historical-document relative mx-auto w-[min(var(--document-width),100%)] px-[var(--document-padding-inline)] pt-4 pb-[var(--document-tail-space)] outline-none max-[760px]:px-4 max-[760px]:pt-4 max-[760px]:pb-8 [&_li_p]:m-0 [&_.markdown-body_a]:text-river-deep [&_.markdown-body_a]:underline-offset-4"
      aria-label={t("tickets.revisionDocAria")}
    >
      <header class="ticket-document-heading mb-3 grid gap-2 border-b border-line-subtle pb-4">
        <h2 class="my-0 -mx-1 min-h-8 p-1 font-sans text-xl font-medium leading-[1.3] tracking-[var(--tracking-tight)] text-ink [overflow-wrap:anywhere]">
          {props.title}
        </h2>
        <div class="ticket-status-context mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs leading-[var(--leading-label)] text-ink-muted">
          <small class="inline-flex items-center gap-1.5 whitespace-nowrap rounded-none bg-transparent p-0 text-xs font-normal leading-[var(--leading-label)] text-ink-muted">
            {t("tickets.revisionReadOnly", { version: props.ordinal })}
          </small>
        </div>
      </header>
      <Show when={props.description}>
        <div class="markdown-body" innerHTML={markdownHTML(props.description ?? "")} />
      </Show>
      <Show
        when={props.content}
        fallback={props.description ? null : <p>{t("tickets.revisionContentUnavailable")}</p>}
      >
        {(content) => (
          <>
            <Show when={content().summary !== props.description}>
              <div class="markdown-body" innerHTML={markdownHTML(content().summary)} />
            </Show>
            <section class="specification-block mt-3 grid gap-2 border-t border-line-subtle pt-3">
              <div class="specification-block-heading flex items-center justify-between gap-2">
                <h3 class="m-0 font-sans text-sm font-semibold leading-[var(--leading-label)] text-ink">
                  {t("tickets.acceptanceCriteria")}
                </h3>
                <Show when={content().acceptanceCriteria.length > 0}>
                  <span
                    class="specification-block-count inline-flex min-w-5 items-center justify-center rounded-pill bg-code px-1.5 py-0.5 font-mono text-xs font-medium leading-[1.2] tabular-nums text-ink-muted"
                    aria-hidden="true"
                  >
                    {content().acceptanceCriteria.length}
                  </span>
                </Show>
              </div>
              <ul class="requirement-checklist m-0 grid list-none gap-2 p-0 [&_.markdown-body>p]:m-0">
                <For each={content().acceptanceCriteria}>
                  {(value) => (
                    <li class="flex items-baseline gap-3">
                      <span
                        class="requirement-marker pt-1 leading-[var(--leading-body)] text-ink-muted"
                        aria-hidden="true"
                      >
                        ·
                      </span>
                      <div class="markdown-body" innerHTML={markdownHTML(value)} />
                    </li>
                  )}
                </For>
              </ul>
            </section>
            <Show when={content().nonGoals.length}>
              <section class="specification-block mt-3 grid gap-2 border-t border-line-subtle pt-3">
                <div class="specification-block-heading flex items-center justify-between gap-2">
                  <h3 class="m-0 font-sans text-sm font-semibold leading-[var(--leading-label)] text-ink">
                    {t("tickets.nonGoals")}
                  </h3>
                  <span
                    class="specification-block-count inline-flex min-w-5 items-center justify-center rounded-pill bg-code px-1.5 py-0.5 font-mono text-xs font-medium leading-[1.2] tabular-nums text-ink-muted"
                    aria-hidden="true"
                  >
                    {content().nonGoals.length}
                  </span>
                </div>
                <ul class="m-0 grid gap-1.5 ps-5 [&_.markdown-body>p]:m-0">
                  <For each={content().nonGoals}>
                    {(value) => <li class="markdown-body" innerHTML={markdownHTML(value)} />}
                  </For>
                </ul>
              </section>
            </Show>
          </>
        )}
      </Show>
    </article>
  );
}
