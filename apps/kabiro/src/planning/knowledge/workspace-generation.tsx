import { createEffect, createSignal, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import type { KnowledgeGeneration } from "./contracts";
import { wikiGenerationProgress } from "./wiki-progress";

const MAX_GENERATION_START_TIMES = 64;
const generationStartTimes = new Map<string, number>();

export function WorkspaceGenerationBanner(props: {
  generation?: KnowledgeGeneration | undefined;
  loading: boolean;
  hasPublishedPages: boolean;
  pending: boolean;
  onGenerate(): void;
}) {
  const [generationStartedAt, setGenerationStartedAt] = createSignal<number>();
  const [generationNow, setGenerationNow] = createSignal(Date.now());
  createEffect(
    () =>
      ["pending", "running"].includes(props.generation?.state ?? "")
        ? props.generation?.id
        : undefined,
    (id) => {
      if (!id) {
        setGenerationStartedAt(undefined);
        return;
      }
      let started = generationStartTimes.get(id);
      if (started === undefined) {
        if (generationStartTimes.size >= MAX_GENERATION_START_TIMES) {
          const oldest = generationStartTimes.keys().next().value;
          if (oldest !== undefined) generationStartTimes.delete(oldest);
        }
        started = Date.now();
        generationStartTimes.set(id, started);
      }
      setGenerationStartedAt(started);
      setGenerationNow(Date.now());
      const timer = setInterval(() => setGenerationNow(Date.now()), 15_000);
      return () => clearInterval(timer);
    },
  );

  const dotClass = () => {
    const state = props.generation?.state;
    if (state === "pending" || state === "running") {
      return `generation-dot ${state} size-[0.4rem] rounded-full bg-river-deep animate-[activity-pulse_var(--duration-activity)_var(--ease-standard)_infinite]`;
    }
    if (state === "succeeded")
      return "generation-dot succeeded size-[0.4rem] rounded-full bg-success";
    if (state === "failed") return "generation-dot failed size-[0.4rem] rounded-full bg-danger";
    return `generation-dot${state ? ` ${state}` : ""} size-[0.4rem] rounded-full bg-ink-faint`;
  };

  return (
    <Show when={["pending", "running", "failed"].includes(props.generation?.state ?? "")}>
      <div class="knowledge-generation flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle px-3 py-2">
        <Show when={["pending", "running"].includes(props.generation?.state ?? "")}>
          <div class="flex items-center gap-1.5">
            <span class={dotClass()} />
            <small role="status">{t("knowledge.wikiUpdating")}</small>
          </div>
          <Show when={props.generation}>
            {(generation) => (
              <p
                class="generation-detail m-0 max-w-[72ch] basis-full text-sm text-ink-muted"
                aria-live="polite"
              >
                {wikiGenerationProgress(
                  generation(),
                  generationStartedAt() === undefined
                    ? undefined
                    : generationNow() - (generationStartedAt() ?? 0),
                )}
              </p>
            )}
          </Show>
        </Show>
        <Show when={props.generation?.failure}>
          {(failure) => (
            <div class="knowledge-update-error block min-w-0 basis-full">
              <p class="m-0 basis-full text-sm text-danger" role="alert">
                {props.loading
                  ? t("knowledge.wikiUpdateFailed")
                  : props.hasPublishedPages
                    ? t("knowledge.wikiUpdateFailedRetained")
                    : t("knowledge.wikiCreationFailed")}
              </p>
              <Collapsible class="mt-2 text-xs text-ink-muted">
                <CollapsibleTrigger class="text-xs text-ink-muted">
                  {t("knowledge.wikiUpdateDetails")}
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <pre class="m-0 mt-2 font-mono text-xs leading-[var(--leading-body)] whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {failure()}
                  </pre>
                </CollapsiblePanel>
              </Collapsible>
            </div>
          )}
        </Show>
        <Show when={props.generation?.state === "failed"}>
          <button
            type="button"
            class="quiet-button"
            disabled={
              props.pending || ["pending", "running"].includes(props.generation?.state ?? "")
            }
            onClick={props.onGenerate}
          >
            {props.hasPublishedPages
              ? t("knowledge.wikiRetryUpdate")
              : t("knowledge.wikiRetryCreation")}
          </button>
        </Show>
      </div>
    </Show>
  );
}

export function WorkspaceEmptyState(props: {
  loading: boolean;
  hasPublishedPages: boolean;
  generation?: KnowledgeGeneration | undefined;
  pending: boolean;
  onGenerate(): void;
}) {
  return (
    <div class="empty-workspace">
      <Icon name="knowledge" />
      <Show when={!props.loading} fallback={<p role="status">{t("knowledge.wikiLoading")}</p>}>
        <Show when={!props.hasPublishedPages} fallback={<p>{t("knowledge.wikiChoosePage")}</p>}>
          <p>
            {["pending", "running"].includes(props.generation?.state ?? "")
              ? t("knowledge.wikiGenerating")
              : props.generation?.state === "failed"
                ? t("knowledge.wikiNoPublishedPages")
                : t("knowledge.wikiGeneratePrompt")}
          </p>
          <Show when={!["pending", "running", "failed"].includes(props.generation?.state ?? "")}>
            <button
              type="button"
              class="workspace-action"
              data-primary="true"
              disabled={props.pending}
              onClick={props.onGenerate}
            >
              {t("knowledge.wikiCreateProject")}
            </button>
          </Show>
        </Show>
      </Show>
    </div>
  );
}
