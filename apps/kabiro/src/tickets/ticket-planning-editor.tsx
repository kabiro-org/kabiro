import { For, Show } from "solid-js";
import type { TechnicalDesignContent } from "#domain/requirement/technical-design";
import { type TranslationKey, t } from "../i18n/client";
import {
  appendEmptyDiagram,
  removeDiagramAt,
  updateDiagramAt,
  updateValidationCheck,
} from "./ticket-planning-state";

const proseFields = [
  { key: "context", labelKey: "tickets.designCurrentSystem" },
  { key: "proposedChanges", labelKey: "tickets.designProposedChanges" },
] as const satisfies ReadonlyArray<{
  key: "context" | "proposedChanges";
  labelKey: TranslationKey;
}>;

const listFields = [
  { key: "decisions", labelKey: "tickets.designDecisions" },
  { key: "assumptions", labelKey: "tickets.designAssumptions" },
  { key: "risks", labelKey: "tickets.designRisks" },
] as const satisfies ReadonlyArray<{
  key: "decisions" | "assumptions" | "risks";
  labelKey: TranslationKey;
}>;

export function TechnicalDesignEditorForm(props: {
  formID: string;
  draft: TechnicalDesignContent;
  disabled: boolean;
  onChange: (content: TechnicalDesignContent) => void;
  onSubmit: () => void;
}) {
  return (
    <form
      id={props.formID}
      class="ticket-design-editor"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSubmit();
      }}
    >
      <fieldset class="m-0 grid gap-4 border-0 p-0" disabled={props.disabled}>
        <div class="ticket-design-card grid gap-2 border-t border-line-subtle pt-3 first:border-t-0 first:pt-0">
          <For each={proseFields}>
            {(field) => (
              <label class="grid gap-1.5 text-sm font-medium text-ink">
                {t(field.labelKey)}
                <textarea
                  class="min-h-0 resize-y font-normal leading-[var(--leading-body)]"
                  rows={6}
                  value={props.draft[field.key]}
                  onInput={(event) =>
                    props.onChange({ ...props.draft, [field.key]: event.currentTarget.value })
                  }
                />
              </label>
            )}
          </For>
        </div>
        <div class="ticket-design-card grid gap-2 border-t border-line-subtle pt-3 first:border-t-0 first:pt-0">
          <For each={listFields}>
            {(field) => (
              <label class="grid gap-1.5 text-sm font-medium text-ink">
                {t("tickets.designOnePerLine", { label: t(field.labelKey) })}
                <textarea
                  class="min-h-0 resize-y font-normal leading-[var(--leading-body)]"
                  rows={3}
                  value={props.draft[field.key].join("\n")}
                  onInput={(event) =>
                    props.onChange({
                      ...props.draft,
                      [field.key]: event.currentTarget.value.split("\n"),
                    })
                  }
                />
              </label>
            )}
          </For>
        </div>
        <Show when={props.draft.validation.length}>
          <div class="ticket-design-card grid gap-2 border-t border-line-subtle pt-3 first:border-t-0 first:pt-0">
            <For each={props.draft.validation.map((_, index) => index)}>
              {(index) => (
                <label class="grid gap-1.5 text-sm font-medium text-ink">
                  {t("tickets.designValidationForCriterion", {
                    criterion: props.draft.validation[index]?.criterion,
                  })}
                  <textarea
                    class="min-h-0 resize-y font-normal leading-[var(--leading-body)]"
                    rows={2}
                    value={props.draft.validation[index]?.check}
                    onInput={(event) =>
                      props.onChange(
                        updateValidationCheck(props.draft, index, event.currentTarget.value),
                      )
                    }
                  />
                </label>
              )}
            </For>
          </div>
        </Show>
        <For each={props.draft.diagrams.map((_, index) => index)}>
          {(index) => (
            <div class="ticket-design-card ticket-diagram-editor grid gap-3 border-t border-line-subtle pt-3 first:border-t-0 first:pt-0">
              <label class="grid gap-1.5 text-sm font-medium text-ink">
                {t("tickets.designDiagramTitleLabel", { number: index + 1 })}
                <input
                  class="font-normal"
                  value={props.draft.diagrams[index]?.title}
                  onInput={(event) =>
                    props.onChange(
                      updateDiagramAt(props.draft, index, { title: event.currentTarget.value }),
                    )
                  }
                />
              </label>
              <label class="grid gap-1.5 text-sm font-medium text-ink">
                {t("tickets.designDiagramExplanation")}
                <textarea
                  class="min-h-0 resize-y font-normal leading-[var(--leading-body)]"
                  rows={2}
                  value={props.draft.diagrams[index]?.description}
                  onInput={(event) =>
                    props.onChange(
                      updateDiagramAt(props.draft, index, {
                        description: event.currentTarget.value,
                      }),
                    )
                  }
                />
              </label>
              <label class="grid gap-1.5 text-sm font-medium text-ink">
                {t("tickets.designPlantUmlSource")}
                <textarea
                  class="ticket-plantuml-editor min-h-0 resize-y font-mono text-xs font-normal leading-[var(--leading-body)]"
                  rows={8}
                  spellcheck={false}
                  value={props.draft.diagrams[index]?.source}
                  onInput={(event) =>
                    props.onChange(
                      updateDiagramAt(props.draft, index, { source: event.currentTarget.value }),
                    )
                  }
                />
              </label>
              <button
                type="button"
                class="workspace-action"
                onClick={() => props.onChange(removeDiagramAt(props.draft, index))}
              >
                {t("tickets.designRemoveDiagram")}
              </button>
            </div>
          )}
        </For>
        <Show when={props.draft.diagrams.length < 2}>
          <button
            type="button"
            class="workspace-action"
            onClick={() => props.onChange(appendEmptyDiagram(props.draft))}
          >
            {t("tickets.designAddDiagram")}
          </button>
        </Show>
      </fieldset>
    </form>
  );
}
