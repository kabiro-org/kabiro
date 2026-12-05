import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { TechnicalDesignContent } from "#domain/requirement/technical-design";
import type { TechnicalDesignRevision } from "../change/contracts";
import { t } from "../i18n/client";
import { documentationLanguage } from "../knowledge/client";
import { createClipboardFeedback, setCopyButtonState } from "../ui/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { formatTechnicalDesignHTML } from "./ticket-planning-markdown";

function TechnicalProse(props: {
  value: string;
  label: string;
  citations?: readonly TechnicalDesignRevision["citations"][number][] | undefined;
  onCitation?: ((reference: number) => void) | undefined;
}) {
  const scope = createMemo(() => props.value);
  const language = createMemo(() => documentationLanguage([props.value]));
  const rendered = createMemo(() => formatTechnicalDesignHTML(props.value, props.citations));
  const clipboard = createClipboardFeedback(scope);
  const [copyButton, setCopyButton] = createSignal<HTMLButtonElement>();
  createEffect(
    () => ({ button: copyButton(), state: clipboard.state() }),
    (current, previous) => {
      if (previous?.button && previous.button !== current.button)
        setCopyButtonState(previous.button, "idle");
      if (current.button) setCopyButtonState(current.button, current.state);
    },
  );
  onCleanup(() => {
    const button = copyButton();
    if (button) setCopyButtonState(button, "idle");
  });
  return (
    <>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: Parsed copy-code and citation buttons handle keyboard activation; this container only delegates clicks. */}
      <article
        class="markdown-body ticket-technical-prose text-md leading-[var(--leading-body)] [overflow-wrap:anywhere] [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_.inline-citation]:ms-[0.15em] [&_.inline-citation]:inline [&_.inline-citation]:min-h-0 [&_.inline-citation]:min-w-0 [&_.inline-citation]:rounded-pill [&_.inline-citation]:border-0 [&_.inline-citation]:bg-metadata [&_.inline-citation]:px-[0.25em] [&_.inline-citation]:py-0 [&_.inline-citation]:align-super [&_.inline-citation]:font-mono [&_.inline-citation]:text-[0.72em] [&_.inline-citation]:font-medium [&_.inline-citation]:leading-[1.3] [&_.inline-citation]:text-river-deep [&_.ticket-citation-ref]:ms-[0.15em] [&_.ticket-citation-ref]:inline-block [&_.ticket-citation-ref]:rounded-pill [&_.ticket-citation-ref]:bg-metadata [&_.ticket-citation-ref]:px-[0.25em] [&_.ticket-citation-ref]:py-0 [&_.ticket-citation-ref]:align-super [&_.ticket-citation-ref]:font-mono [&_.ticket-citation-ref]:text-[0.72em] [&_.ticket-citation-ref]:font-medium [&_.ticket-citation-ref]:leading-[1.3] [&_.ticket-citation-ref]:text-ink-muted"
        aria-label={props.label}
        lang={language()}
        innerHTML={rendered()}
        onClick={async (event) => {
          const target = event.target;
          if (!(target instanceof HTMLElement)) return;
          const citation = target.closest<HTMLButtonElement>("button[data-citation]");
          if (citation && event.currentTarget.contains(citation)) {
            const reference = Number(citation.dataset["citation"]);
            if (Number.isFinite(reference)) props.onCitation?.(reference);
            return;
          }
          const button = target.closest<HTMLButtonElement>('button[aria-label="Copy code"]');
          if (button) {
            if (clipboard.state() === "pending") return;
            setCopyButton(button);
            await clipboard.copy(button.closest("pre")?.querySelector("code")?.textContent ?? "");
          }
        }}
      />
      <span class="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {clipboard.state() === "success" ? t("tickets.editorCodeCopied") : ""}
      </span>
      <Show when={clipboard.state() === "error"}>
        <small class="copy-feedback-error" role="alert">
          {t("tickets.editorCopyCodeError")}
        </small>
      </Show>
    </>
  );
}

export function ArchitectureFigure(props: {
  diagram: TechnicalDesignContent["diagrams"][number];
  svg: string | null;
}) {
  const [url, setURL] = createSignal("");
  createEffect(
    () => props.svg,
    (svg) => {
      if (!svg) {
        setURL("");
        return;
      }
      const value = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
      setURL(value);
      return () => URL.revokeObjectURL(value);
    },
  );
  return (
    <figure class="ticket-architecture-figure m-0 grid min-w-0 gap-2 [.ticket-architecture-figure+&]:mt-5 [.ticket-architecture-figure+&]:border-t [.ticket-architecture-figure+&]:border-line-subtle [.ticket-architecture-figure+&]:pt-4">
      <figcaption class="grid gap-1">
        <div class="ticket-architecture-heading flex flex-wrap items-baseline justify-between gap-3">
          <h3>{props.diagram.title}</h3>
          <Show when={url()}>
            <a
              class="workspace-action text-xs no-underline"
              href={url()}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t("tickets.designOpenDiagram")}
            </a>
          </Show>
        </div>
        <p class="m-0 text-sm leading-[var(--leading-body)] text-ink-muted">
          {props.diagram.description}
        </p>
      </figcaption>
      <Show when={url()}>
        <a
          class="block overflow-auto rounded-sm border border-line-subtle bg-document p-3 max-[760px]:p-2"
          href={url()}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={t("tickets.designOpenNamedDiagramAria", { title: props.diagram.title })}
        >
          <img class="block h-auto w-full" src={url()} alt={props.diagram.description} />
        </a>
      </Show>
      <Show when={!props.svg}>
        <p
          class="ticket-diagram-status m-0 text-sm leading-[var(--leading-body)] text-ink-muted"
          role="status"
        >
          {t("tickets.designDiagramNotRendered")}
        </p>
      </Show>
      <Collapsible
        class="ticket-diagram-source mt-1 text-xs text-ink-muted"
        defaultOpen={!props.svg}
      >
        <CollapsibleTrigger class="w-fit cursor-pointer py-1.5 text-xs font-medium text-ink-muted pointer-coarse:box-border pointer-coarse:min-h-[44px] pointer-coarse:py-3">
          {t("tickets.designPlantUmlSource")}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <pre class="mt-2 mb-0 max-h-80 overflow-auto rounded-sm bg-code p-3 font-mono text-xs leading-[1.6]">
            <code>{props.diagram.source}</code>
          </pre>
        </CollapsiblePanel>
      </Collapsible>
    </figure>
  );
}

export function TechnicalDesignReadView(props: { revision: TechnicalDesignRevision }) {
  const [sourcesOpen, setSourcesOpen] = createSignal(false);
  let sourcesContainer: HTMLDivElement | undefined;
  const revealSources = () => {
    setSourcesOpen(true);
    sourcesContainer?.scrollIntoView({ block: "nearest" });
  };
  const groups = () =>
    [
      { label: t("tickets.designDecisions"), values: props.revision.content.decisions },
      { label: t("tickets.designAssumptions"), values: props.revision.content.assumptions },
      { label: t("tickets.designRisks"), values: props.revision.content.risks },
    ].filter((group) => group.values.length);
  return (
    <div class="ticket-design-sections grid gap-3">
      <div class="ticket-design-card grid gap-2 border-t border-line-subtle pt-3 first:border-t-0 first:pt-0">
        <div class="specification-block-heading flex items-center justify-between gap-2">
          <h3>{t("tickets.designCurrentSystem")}</h3>
        </div>
        <TechnicalProse
          value={props.revision.content.context}
          label={t("tickets.designCurrentSystem")}
          citations={props.revision.citations}
          onCitation={revealSources}
        />
      </div>
      <div class="ticket-design-card grid gap-2 border-t border-line-subtle pt-3 first:border-t-0 first:pt-0">
        <div class="specification-block-heading flex items-center justify-between gap-2">
          <h3>{t("tickets.designProposedChanges")}</h3>
        </div>
        <TechnicalProse
          value={props.revision.content.proposedChanges}
          label={t("tickets.designProposedChangesAria")}
          citations={props.revision.citations}
          onCitation={revealSources}
        />
      </div>
      <For each={groups()}>
        {(group) => (
          <div class="ticket-design-card ticket-design-list grid gap-2 border-t border-line-subtle pt-3 first:border-t-0 first:pt-0">
            <div class="specification-block-heading flex items-center justify-between gap-2">
              <h3>{group.label}</h3>
              <span
                class="specification-block-count inline-flex min-w-5 items-center justify-center rounded-pill bg-code px-1.5 py-0.5 font-mono text-xs font-medium leading-[1.2] tabular-nums text-ink-muted"
                aria-hidden="true"
              >
                {group.values.length}
              </span>
            </div>
            <ul class="m-0 ps-5 [&>li+li]:mt-1.5">
              <For each={group.values}>
                {(value) => (
                  <li>
                    <TechnicalProse
                      value={value}
                      label={group.label}
                      citations={props.revision.citations}
                      onCitation={revealSources}
                    />
                  </li>
                )}
              </For>
            </ul>
          </div>
        )}
      </For>
      <Show when={props.revision.citations.length}>
        <Collapsible
          ref={sourcesContainer}
          class="ticket-design-sources mt-1 text-xs text-ink-muted"
          open={sourcesOpen()}
          onOpenChange={setSourcesOpen}
        >
          <CollapsibleTrigger class="w-fit cursor-pointer py-1.5 text-xs font-medium text-ink-muted pointer-coarse:box-border pointer-coarse:min-h-[44px] pointer-coarse:py-3">
            {t("tickets.designInspectedSources", { count: props.revision.citations.length })}
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <ul class="mt-2 mb-0 ps-4 [overflow-wrap:anywhere]">
              <For each={props.revision.citations}>
                {(citation) => (
                  <li>
                    {citation.source === "code" ? (
                      <code>
                        {citation.path} · {citation.commitSha?.slice(0, 8)}
                      </code>
                    ) : (
                      citation.label
                    )}
                  </li>
                )}
              </For>
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      </Show>
    </div>
  );
}

export function TechnicalArchitectureSection(props: { revision: TechnicalDesignRevision }) {
  return (
    <Show when={props.revision.content.diagrams.length}>
      <section
        id="ticket-architecture"
        class="ticket-chapter min-w-0 scroll-mt-6 outline-none max-[760px]:scroll-mt-[calc(var(--space-12)+var(--space-5))] [.ticket-chapter+&]:mt-6 [.ticket-chapter+&]:border-t [.ticket-chapter+&]:border-line-subtle [.ticket-chapter+&]:pt-5 [&_h3]:m-0 [&_h3]:font-sans [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:leading-[var(--leading-label)] [&_h3]:text-ink"
        aria-label={t("tickets.chapterArchitecture")}
        tabindex="-1"
      >
        <div class="ticket-chapter-heading mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
          <h2 class="m-0 font-display text-2xl font-normal italic leading-[1.2] text-ink">
            {t("tickets.chapterArchitecture")}
          </h2>
        </div>
        <For each={props.revision.content.diagrams} keyed={false}>
          {(diagram, index) => (
            <ArchitectureFigure
              diagram={diagram()}
              svg={props.revision.diagramRenders[index] ?? null}
            />
          )}
        </For>
      </section>
    </Show>
  );
}

export function TechnicalValidationSection(props: { revision: TechnicalDesignRevision }) {
  return (
    <section
      id="ticket-validation"
      class="ticket-chapter min-w-0 scroll-mt-6 outline-none max-[760px]:scroll-mt-[calc(var(--space-12)+var(--space-5))] [.ticket-chapter+&]:mt-6 [.ticket-chapter+&]:border-t [.ticket-chapter+&]:border-line-subtle [.ticket-chapter+&]:pt-5 [&_h3]:m-0 [&_h3]:font-sans [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:leading-[var(--leading-label)] [&_h3]:text-ink"
      aria-label={t("tickets.chapterValidation")}
      tabindex="-1"
    >
      <div class="ticket-chapter-heading mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <h2 class="m-0 font-display text-2xl font-normal italic leading-[1.2] text-ink">
          {t("tickets.chapterValidation")}
        </h2>
      </div>
      <p class="ticket-chapter-description mt-0 mb-3 text-sm leading-[var(--leading-body)] text-ink-muted">
        {t("tickets.designValidationDescription")}
      </p>
      <ol class="ticket-validation-list m-0 grid list-none gap-2 p-0">
        <For each={props.revision.content.validation} keyed={false}>
          {(item) => (
            <li class="grid gap-1.5 [&+li]:border-t [&+li]:border-line-subtle [&+li]:pt-2">
              <span class="ticket-validation-reference inline-flex w-fit items-center rounded-pill bg-metadata px-2 py-0.5 font-mono text-xs font-medium leading-[var(--leading-label)] text-ink-muted">
                {t("tickets.designCriterionBadge", { criterion: item().criterion })}
              </span>
              <TechnicalProse
                value={item().check}
                label={t("tickets.designValidationForCriterion", {
                  criterion: item().criterion,
                })}
                citations={props.revision.citations}
              />
            </li>
          )}
        </For>
      </ol>
    </section>
  );
}
