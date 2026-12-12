import { createEffect, createSignal, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import type { KnowledgeGeneration } from "./contracts";
import { localizeWikiGenerationFailure, wikiGenerationProgress } from "./draft";

const MAX_GENERATION_START_TIMES = 64;
const generationStartTimes = new Map<string, number>();

function useGenerationElapsed(getGeneration: () => KnowledgeGeneration | undefined) {
  const [startedAt, setStartedAt] = createSignal<number>();
  const [now, setNow] = createSignal(Date.now());
  createEffect(
    () => {
      const generation = getGeneration();
      return ["pending", "running"].includes(generation?.state ?? "") ? generation?.id : undefined;
    },
    (id) => {
      if (!id) {
        setStartedAt(undefined);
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
      setStartedAt(started);
      setNow(Date.now());
      const timer = setInterval(() => setNow(Date.now()), 15_000);
      return () => clearInterval(timer);
    },
  );
  return () => {
    const started = startedAt();
    return started === undefined ? undefined : now() - started;
  };
}

function generationDotClass(state: KnowledgeGeneration["state"] | undefined) {
  if (state === "pending" || state === "running") {
    return `generation-dot ${state} size-[0.4rem] rounded-full bg-river-deep animate-[activity-pulse_var(--duration-activity)_var(--ease-standard)_infinite]`;
  }
  if (state === "succeeded")
    return "generation-dot succeeded size-[0.4rem] rounded-full bg-success";
  if (state === "failed") return "generation-dot failed size-[0.4rem] rounded-full bg-danger";
  return `generation-dot${state ? ` ${state}` : ""} size-[0.4rem] rounded-full bg-ink-faint`;
}

export function WorkspaceGenerationBanner(props: {
  generation?: KnowledgeGeneration | undefined;
  loading: boolean;
  hasPublishedPages: boolean;
  pending: boolean;
  onGenerate(): void;
}) {
  const elapsed = useGenerationElapsed(() => props.generation);

  return (
    <Show when={["pending", "running", "failed"].includes(props.generation?.state ?? "")}>
      <div class="knowledge-generation flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-3 py-2">
        <Show when={["pending", "running"].includes(props.generation?.state ?? "")}>
          <div class="flex items-center gap-1.5">
            <span class={generationDotClass(props.generation?.state)} />
            <small role="status">{t("knowledge.wikiUpdating")}</small>
          </div>
          <Show when={props.generation}>
            {(generation) => (
              <p
                class="generation-detail m-0 max-w-[72ch] basis-full text-sm text-ink-muted"
                aria-live="polite"
              >
                {wikiGenerationProgress(generation(), elapsed())}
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
                    {localizeWikiGenerationFailure(failure())}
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
  const elapsed = useGenerationElapsed(() => props.generation);
  const isGenerating = () => ["pending", "running"].includes(props.generation?.state ?? "");
  const isFailed = () => props.generation?.state === "failed";

  return (
    <div class="empty-workspace">
      <Icon name="knowledge" />
      <Show when={!props.loading} fallback={<p role="status">{t("knowledge.wikiLoading")}</p>}>
        <Show when={!props.hasPublishedPages} fallback={<p>{t("knowledge.wikiChoosePage")}</p>}>
          <Show when={isGenerating()}>
            <div class="flex items-center gap-1.5">
              <span class={generationDotClass(props.generation?.state)} />
              <p class="m-0" role="status">
                {t("knowledge.wikiGenerating")}
              </p>
            </div>
            <Show when={props.generation}>
              {(generation) => (
                <p
                  class="generation-detail m-0 max-w-[56ch] text-sm text-ink-muted"
                  aria-live="polite"
                >
                  {wikiGenerationProgress(generation(), elapsed())}
                </p>
              )}
            </Show>
          </Show>
          <Show when={isFailed()}>
            <p class="m-0 text-danger" role="alert">
              {t("knowledge.wikiCreationFailed")}
            </p>
            <Show when={props.generation?.failure}>
              {(failure) => (
                <p class="m-0 max-w-[56ch] text-sm text-ink-muted">
                  {localizeWikiGenerationFailure(failure())}
                </p>
              )}
            </Show>
            <button
              type="button"
              class="workspace-action"
              data-primary="true"
              disabled={props.pending}
              onClick={props.onGenerate}
            >
              {t("knowledge.wikiRetryCreation")}
            </button>
          </Show>
          <Show when={!isGenerating() && !isFailed()}>
            <p>{t("knowledge.wikiGeneratePrompt")}</p>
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
