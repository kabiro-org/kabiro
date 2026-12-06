import { For, Show } from "solid-js";
import type { ProjectAgentRunStep, ProjectAgentRunView } from "#domain/project/agents";
import { formatPlural, t } from "../i18n/client";
import { estimateCostPer1kRuns, formatDuration } from "./format";

export type PromptVersionSummary = {
  version: string;
  count: number;
  errorRatePct: number;
  avgDurationMs: number;
  avgTokens: number | null;
  avgScorePct: number | null;
  costPer1k: ReturnType<typeof estimateCostPer1kRuns>;
};

export function summarizePromptVersions(
  runs: readonly ProjectAgentRunView[],
  sourceFilter: "all" | "production" | "studio",
): PromptVersionSummary[] {
  const groups = new Map<
    string,
    {
      version: string;
      count: number;
      errors: number;
      durationSum: number;
      inputTokenSum: number;
      outputTokenSum: number;
      tokenCount: number;
      modelId: string | null;
      scoreSum: number;
      scoreCount: number;
    }
  >();

  for (const run of runs) {
    if (sourceFilter === "production" && run.source !== "production") continue;
    if (sourceFilter === "studio" && run.source === "production") continue;
    const version = run.promptVersion;
    if (!version) continue;
    const item = groups.get(version) ?? {
      version,
      count: 0,
      errors: 0,
      durationSum: 0,
      inputTokenSum: 0,
      outputTokenSum: 0,
      tokenCount: 0,
      modelId: null,
      scoreSum: 0,
      scoreCount: 0,
    };
    item.count += 1;
    if (run.status === "error") item.errors += 1;
    item.durationSum += run.durationMs;
    if (run.modelId && !item.modelId) item.modelId = run.modelId;
    if (run.inputTokens !== null || run.outputTokens !== null) {
      item.inputTokenSum += run.inputTokens ?? 0;
      item.outputTokenSum += run.outputTokens ?? 0;
      item.tokenCount += 1;
    }
    if (run.feedbackScore !== null) {
      item.scoreSum += run.feedbackScore;
      item.scoreCount += 1;
    }
    groups.set(version, item);
  }

  return [...groups.values()].map((g) => {
    const avgInputTokens = g.tokenCount > 0 ? g.inputTokenSum / g.tokenCount : null;
    const avgOutputTokens = g.tokenCount > 0 ? g.outputTokenSum / g.tokenCount : null;
    return {
      version: g.version,
      count: g.count,
      errorRatePct: Math.round((g.errors / g.count) * 100),
      avgDurationMs: Math.round(g.durationSum / g.count),
      avgTokens:
        g.tokenCount > 0 ? Math.round((g.inputTokenSum + g.outputTokenSum) / g.tokenCount) : null,
      avgScorePct: g.scoreCount > 0 ? Math.round((g.scoreSum / g.scoreCount) * 100) : null,
      costPer1k: estimateCostPer1kRuns({
        avgInputTokens,
        avgOutputTokens,
        modelId: g.modelId,
      }),
    };
  });
}

export function VersionCompareTable(props: {
  summaries: readonly PromptVersionSummary[];
  hasCostData: boolean;
  activeVersion: string;
  onSelectVersion: (version: string) => void;
}) {
  return (
    <section class="grid gap-1.5">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h2 class="m-0 text-[11px] font-semibold tracking-[0.06em] text-ink-faint uppercase">
          {t("desktop.agentsTracesCompareTitle")}
        </h2>
        <span class="text-[11px] text-ink-faint">{t("desktop.agentsTracesCompareHint")}</span>
      </div>
      <div class="divide-y divide-line-subtle border-y border-line-subtle">
        <For each={props.summaries}>
          {(row) => {
            const successRatePct = 100 - row.errorRatePct;
            const active = () => props.activeVersion === row.version;
            return (
              <button
                type="button"
                data-active={active() ? "true" : "false"}
                data-has-cost={props.hasCostData ? "true" : "false"}
                class="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-0 bg-transparent px-2 py-2.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] data-[active=true]:bg-accent/55 sm:grid-cols-[minmax(0,1.4fr)_repeat(3,minmax(84px,auto))] data-[has-cost=true]:sm:grid-cols-[minmax(0,1.3fr)_repeat(4,minmax(84px,auto))]"
                onClick={() => props.onSelectVersion(active() ? "all" : row.version)}
              >
                <div class="flex min-w-0 items-center gap-2.5">
                  <span
                    class={`size-1.5 flex-none rounded-full ${
                      row.errorRatePct === 0
                        ? "bg-[var(--color-success)]"
                        : "bg-[var(--color-danger)]"
                    }`}
                  />
                  <span class="truncate font-mono text-xs font-semibold text-ink">
                    {row.version}
                  </span>
                  <span class="text-xs text-ink-faint">
                    {formatPlural(row.count, {
                      one: "desktop.agentsTracesRunsOne",
                      other: "desktop.agentsTracesRunsOther",
                    })}
                  </span>
                </div>

                <div class="flex items-baseline justify-end gap-1.5 text-xs tabular-nums">
                  <span class="text-[11px] text-ink-faint">
                    {t("desktop.agentsTracesMetricSuccess")}
                  </span>
                  <span
                    class={`font-mono font-semibold ${
                      row.errorRatePct === 0
                        ? "text-[var(--color-success)]"
                        : row.errorRatePct >= 40
                          ? "text-[var(--color-danger)]"
                          : "text-ink"
                    }`}
                  >
                    {successRatePct}%
                  </span>
                </div>

                <div class="hidden items-baseline justify-end gap-1.5 text-xs tabular-nums sm:flex">
                  <span class="text-[11px] text-ink-faint">
                    {t("desktop.agentsTracesMetricLatency")}
                  </span>
                  <span class="font-mono font-medium text-ink">
                    {formatDuration(row.avgDurationMs)}
                  </span>
                </div>

                <Show
                  when={row.avgScorePct !== null}
                  fallback={
                    <div class="hidden items-baseline justify-end gap-1.5 text-xs tabular-nums sm:flex">
                      <span class="text-[11px] text-ink-faint">
                        {t("desktop.agentsTracesMetricTokens")}
                      </span>
                      <span class="font-mono font-medium text-ink">{row.avgTokens ?? "—"}</span>
                    </div>
                  }
                >
                  <div class="hidden items-baseline justify-end gap-1.5 text-xs tabular-nums sm:flex">
                    <span class="text-[11px] text-ink-faint">
                      {t("desktop.agentsTracesMetricScore")}
                    </span>
                    <span class="font-mono font-medium text-ink">{row.avgScorePct}%</span>
                  </div>
                </Show>

                <Show when={props.hasCostData}>
                  <div class="hidden items-baseline justify-end gap-1.5 text-xs tabular-nums sm:flex">
                    <span class="text-[11px] text-ink-faint">
                      {t("desktop.agentsTracesMetricCost")}
                    </span>
                    <span class="font-mono font-medium text-ink">
                      {row.costPer1k?.label ?? "—"}
                    </span>
                  </div>
                </Show>
              </button>
            );
          }}
        </For>
      </div>
    </section>
  );
}

function stepBarTone(step: ProjectAgentRunStep): string {
  if (step.status === "error") return "bg-[var(--color-danger)]";
  if (step.kind === "workflow-step") return "bg-[var(--color-success)]";
  if (step.kind === "sub-agent") return "bg-river-deep";
  if (step.kind === "tool") return "bg-ink-soft";
  return "bg-river-deep/75";
}

export function TraceStepWaterfall(props: {
  runDurationMs: number;
  steps: readonly ProjectAgentRunStep[];
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <div class="pt-1">
      <button
        type="button"
        class="inline-flex cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent p-0 font-mono text-[11px] text-ink-faint transition-colors hover:text-ink"
        onClick={props.onToggle}
      >
        <span>{props.expanded ? "▾" : "▸"}</span>
        <span>
          {t("desktop.agentsTraceWaterfallTitle")} ({props.steps.length})
        </span>
        <Show when={!props.expanded}>
          <span class="truncate text-ink-faint">
            ·{" "}
            {props.steps
              .slice(0, 3)
              .map((s) => `${s.name} (${formatDuration(s.durationMs)})`)
              .join(" → ")}
          </span>
        </Show>
      </button>
      <Show when={props.expanded}>
        <div class="mt-2 grid gap-1.5 border-l border-line-subtle pl-3">
          <For each={props.steps}>
            {(step) => {
              const totalMs = Math.max(
                props.runDurationMs,
                props.steps.reduce((sum, s) => sum + s.durationMs, 0),
                1,
              );
              const widthPct = Math.max(
                6,
                Math.min(100, Math.round((step.durationMs / totalMs) * 100)),
              );
              return (
                <div class="grid gap-0.5 py-0.5 text-[11px]">
                  <div class="grid grid-cols-[minmax(0,160px)_minmax(0,1fr)_auto] items-center gap-2.5 font-mono">
                    <span class="truncate font-medium text-ink">{step.name}</span>
                    <div class="h-2 overflow-hidden rounded-pill bg-code">
                      <div
                        class={`h-full rounded-pill ${stepBarTone(step)}`}
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                    <span class="tabular-nums text-ink-faint">
                      {formatDuration(step.durationMs)}
                    </span>
                  </div>
                  <Show when={step.outputPreview || step.error}>
                    <span class="truncate font-mono text-[10.5px] text-ink-muted">
                      {step.error ?? step.outputPreview}
                    </span>
                  </Show>
                </div>
              );
            }}
          </For>
        </div>
      </Show>
    </div>
  );
}
