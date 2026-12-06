import { createMemo, createSignal, For, Show } from "solid-js";
import type { ProjectAgentRunView, ProjectAgentView } from "#domain/project/agents";
import { MARKDOWN_BODY_CLASS } from "../conversation-components";
import { markdownHTML } from "../editor/client";
import { formatPlural, formatTime, t } from "../i18n/client";
import { Icon } from "../icon";
import { createProjectAgentEval } from "../server-functions/project-agents";
import { serverCall } from "../server-functions/result";
import { Button } from "../ui/button";
import { ChoiceSelect } from "../ui/select";
import { SettingsScopeTabs } from "../ui/settings-controls";
import { AgentOrb } from "./agent-orb";
import { estimateCostPer1kRuns, formatDuration } from "./format";

export function TracesList(props: {
  projectID: string;
  agents: readonly ProjectAgentView[];
  runs: readonly ProjectAgentRunView[];
  hasMonitoringHook: boolean;
  onCreatedEval?: (() => Promise<void>) | undefined;
  onReplayInChat?: ((agentId: string, prompt: string) => void) | undefined;
  onReplayWorkflow?: ((workflowId: string, inputJson: string) => void) | undefined;
  onInvestigateWithAI?: ((input: { title: string; prompt: string }) => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
}) {
  const [sourceFilter, setSourceFilter] = createSignal<"all" | "production" | "studio">("all");
  const [versionFilter, setVersionFilter] = createSignal<string>("all");
  const [promotedIds, setPromotedIds] = createSignal<Record<string, boolean>>({});
  const [promotingId, setPromotingId] = createSignal<string | null>(null);
  const [expandedRunId, setExpandedRunId] = createSignal<string | null>(null);

  const prodCount = createMemo(() => props.runs.filter((r) => r.source === "production").length);
  const studioCount = createMemo(() => props.runs.filter((r) => r.source !== "production").length);

  const availableVersions = createMemo(() => {
    const versions = new Set<string>();
    for (const run of props.runs) {
      if (run.promptVersion) versions.add(run.promptVersion);
    }
    return [...versions].sort();
  });

  const filteredRuns = createMemo(() =>
    props.runs.filter((run) => {
      if (sourceFilter() === "production" && run.source !== "production") return false;
      if (sourceFilter() === "studio" && run.source === "production") return false;
      if (versionFilter() !== "all" && run.promptVersion !== versionFilter()) return false;
      return true;
    }),
  );

  // Lean Tag & Compare summary grouped by promptVersion
  const versionSummaries = createMemo(() => {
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
    for (const run of props.runs) {
      if (sourceFilter() === "production" && run.source !== "production") continue;
      if (sourceFilter() === "studio" && run.source === "production") continue;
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
  });

  const hasVersionCostData = createMemo(() =>
    versionSummaries().some((row) => row.costPer1k !== null),
  );

  async function promoteToEval(run: ProjectAgentRunView) {
    const targetAgentId = run.agentId ?? props.agents[0]?.id;
    if (!targetAgentId || promotingId()) return;
    setPromotingId(run.id);
    try {
      await serverCall(
        createProjectAgentEval({
          data: [
            props.projectID,
            targetAgentId,
            {
              name: `${run.source === "production" ? "Prod" : "Trace"}: ${run.inputText.slice(0, 48)}`,
              prompt: run.inputText.slice(0, 3500),
              expected: run.errorMessage
                ? `Avoid previous error (${run.errorMessage.slice(0, 200)}) and answer accurately.`
                : run.outputText
                  ? `Consistent, verified response comparable to: ${run.outputText.slice(0, 240)}`
                  : "Answer accurately using verified context.",
            },
          ],
        }),
      );
      setPromotedIds((prev) => ({ ...prev, [run.id]: true }));
      await props.onCreatedEval?.();
    } finally {
      setPromotingId(null);
    }
  }

  return (
    <div class="grid gap-6">
      <Show when={!props.hasMonitoringHook && props.onOpenSettings}>
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-4 text-xs">
          <div class="grid gap-0.5">
            <strong class="font-semibold text-ink">{t("desktop.agentsOtelConnectTitle")}</strong>
            <span class="text-ink-muted">{t("desktop.agentsOtelConnectDesc")}</span>
          </div>
          <Button
            type="button"
            class="quiet-button h-7.5 px-3 text-xs"
            onClick={() => props.onOpenSettings?.()}
          >
            <Icon name="settings" />
            <span>{t("desktop.agentsOtelConnectAction")}</span>
          </Button>
        </div>
      </Show>

      <Show when={props.runs.length > 0}>
        <div class="flex flex-wrap items-center justify-between gap-3">
          <SettingsScopeTabs
            label={t("desktop.agentsTracesCatalogTitle")}
            value={sourceFilter()}
            options={[
              { id: "all", label: `${t("desktop.agentsTracesFilterAll")} (${props.runs.length})` },
              {
                id: "production",
                label: `${t("desktop.agentsTracesSourceProd")} (${prodCount()})`,
              },
              {
                id: "studio",
                label: `${t("desktop.agentsTracesSourceStudio")} (${studioCount()})`,
              },
            ]}
            onChange={(next) => setSourceFilter(next)}
          />

          <Show when={availableVersions().length > 0}>
            <ChoiceSelect
              aria-label={t("desktop.agentsTracesVersionFilter")}
              class="min-h-8 py-1 text-xs"
              value={versionFilter()}
              options={[
                { value: "all", label: t("desktop.agentsTracesAllVersions") },
                ...availableVersions().map((v) => ({ value: v, label: v })),
              ]}
              onChange={(next) => setVersionFilter(next)}
            />
          </Show>
        </div>
      </Show>

      <Show when={versionSummaries().length > 0}>
        <section class="grid gap-1.5">
          <div class="flex flex-wrap items-baseline justify-between gap-2">
            <h2 class="m-0 text-[11px] font-semibold tracking-[0.06em] text-ink-faint uppercase">
              {t("desktop.agentsTracesCompareTitle")}
            </h2>
            <span class="text-[11px] text-ink-faint">{t("desktop.agentsTracesCompareHint")}</span>
          </div>
          <div class="divide-y divide-line-subtle border-y border-line-subtle">
            <For each={versionSummaries()}>
              {(row) => {
                const successRatePct = 100 - row.errorRatePct;
                const active = () => versionFilter() === row.version;
                return (
                  <button
                    type="button"
                    data-active={active() ? "true" : "false"}
                    data-has-cost={hasVersionCostData() ? "true" : "false"}
                    class="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-0 bg-transparent px-2 py-2.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] data-[active=true]:bg-accent/55 sm:grid-cols-[minmax(0,1.4fr)_repeat(3,minmax(84px,auto))] data-[has-cost=true]:sm:grid-cols-[minmax(0,1.3fr)_repeat(4,minmax(84px,auto))]"
                    onClick={() => setVersionFilter(active() ? "all" : row.version)}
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

                    <Show when={hasVersionCostData()}>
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
      </Show>

      <Show
        when={filteredRuns().length > 0}
        fallback={
          <p class="m-0 py-10 text-center text-sm text-ink-muted">
            {t("desktop.agentsTracesEmpty")}
          </p>
        }
      >
        <div class="divide-y divide-line-subtle border-b border-line-subtle">
          <For each={filteredRuns()}>
            {(run) => {
              const scorePct = () =>
                run.feedbackScore !== null ? Math.round(run.feedbackScore * 100) : null;
              const visibleSteps = () =>
                run.steps.filter((s) => s.kind !== "model" || run.steps.length > 1);
              return (
                <article class="grid gap-1.5 px-2 py-3.5 transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                      <span
                        class={`size-2 flex-none rounded-full ${
                          run.status === "ok"
                            ? "bg-[var(--color-success)]"
                            : "bg-[var(--color-danger)]"
                        }`}
                      />
                      <AgentOrb seed={run.entityName.toLowerCase()} size={16} />
                      <span class="truncate font-semibold text-ink">{run.entityName}</span>
                      <span class="text-ink-faint">·</span>
                      <span class="text-ink-muted">
                        {run.source === "production"
                          ? run.environment || t("desktop.agentsTracesSourceProd")
                          : t("desktop.agentsTracesSourceStudio")}
                      </span>
                      <Show when={run.promptVersion}>
                        {(ver) => (
                          <>
                            <span class="text-ink-faint">·</span>
                            <span class="font-mono text-[11px] text-ink-soft">{ver()}</span>
                          </>
                        )}
                      </Show>
                      <Show when={scorePct() !== null}>
                        <span class="text-ink-faint">·</span>
                        <span
                          class={`text-[11px] font-medium tabular-nums ${
                            (scorePct() ?? 0) >= 80
                              ? "text-[var(--color-success)]"
                              : (scorePct() ?? 0) < 50
                                ? "text-danger"
                                : "text-ink-soft"
                          }`}
                        >
                          {t("desktop.agentsTracesScoreLabel", { score: scorePct() ?? 0 })}
                        </span>
                      </Show>
                    </div>
                    <div class="flex flex-none flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums text-ink-faint">
                      <Show when={run.modelId}>
                        {(m) => <span class="text-ink-muted">{m()}</span>}
                      </Show>
                      <span>· {formatDuration(run.durationMs)}</span>
                      <Show when={run.inputTokens !== null || run.outputTokens !== null}>
                        <span>
                          ·{" "}
                          {t("desktop.agentsTracesTokensLabel", {
                            count: (run.inputTokens ?? 0) + (run.outputTokens ?? 0),
                          })}
                        </span>
                      </Show>
                      <span>· {formatTime(run.createdAt)}</span>
                    </div>
                  </div>

                  <div class="flex flex-wrap items-end justify-between gap-4 pl-4">
                    <div class="grid min-w-0 flex-1 gap-0.5 text-xs leading-relaxed">
                      <p class="m-0 line-clamp-2 whitespace-pre-wrap font-medium text-ink">
                        {run.inputText}
                      </p>
                      <Show when={run.outputText}>
                        <div
                          class={`${MARKDOWN_BODY_CLASS} line-clamp-2 text-xs text-ink-muted`}
                          innerHTML={markdownHTML(run.outputText)}
                        />
                      </Show>
                      <Show when={run.errorMessage}>
                        {(err) => <p class="m-0 text-xs font-medium text-danger">{err()}</p>}
                      </Show>
                      <Show when={visibleSteps().length > 0}>
                        <div class="pt-1">
                          <button
                            type="button"
                            class="inline-flex cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent p-0 font-mono text-[11px] text-ink-faint transition-colors hover:text-ink"
                            onClick={() =>
                              setExpandedRunId(expandedRunId() === run.id ? null : run.id)
                            }
                          >
                            <span>{expandedRunId() === run.id ? "▾" : "▸"}</span>
                            <span>
                              {t("desktop.agentsTraceWaterfallTitle")} ({visibleSteps().length})
                            </span>
                            <Show when={expandedRunId() !== run.id}>
                              <span class="truncate text-ink-faint">
                                ·{" "}
                                {visibleSteps()
                                  .slice(0, 3)
                                  .map((s) => `${s.name} (${formatDuration(s.durationMs)})`)
                                  .join(" → ")}
                              </span>
                            </Show>
                          </button>
                          <Show when={expandedRunId() === run.id}>
                            <div class="mt-2 grid gap-1.5 border-l border-line-subtle pl-3">
                              <For each={visibleSteps()}>
                                {(step) => {
                                  const totalMs = Math.max(
                                    run.durationMs,
                                    visibleSteps().reduce((sum, s) => sum + s.durationMs, 0),
                                    1,
                                  );
                                  const widthPct = Math.max(
                                    6,
                                    Math.min(100, Math.round((step.durationMs / totalMs) * 100)),
                                  );
                                  const barTone =
                                    step.status === "error"
                                      ? "bg-[var(--color-danger)]"
                                      : step.kind === "workflow-step"
                                        ? "bg-[var(--color-success)]"
                                        : step.kind === "sub-agent"
                                          ? "bg-river-deep"
                                          : step.kind === "tool"
                                            ? "bg-ink-soft"
                                            : "bg-river-deep/75";
                                  return (
                                    <div class="grid gap-0.5 py-0.5 text-[11px]">
                                      <div class="grid grid-cols-[minmax(0,160px)_minmax(0,1fr)_auto] items-center gap-2.5 font-mono">
                                        <span class="truncate font-medium text-ink">
                                          {step.name}
                                        </span>
                                        <div class="h-2 overflow-hidden rounded-pill bg-code">
                                          <div
                                            class={`h-full rounded-pill ${barTone}`}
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
                      </Show>
                    </div>

                    <Show
                      when={
                        props.agents.length > 0 ||
                        props.onReplayInChat ||
                        props.onReplayWorkflow ||
                        props.onInvestigateWithAI
                      }
                    >
                      <div class="flex flex-none flex-wrap items-center gap-1">
                        <Show when={props.onReplayWorkflow && run.kind === "workflow"}>
                          <button
                            type="button"
                            class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-soft transition-colors hover:bg-code hover:text-ink"
                            onClick={() =>
                              props.onReplayWorkflow?.(
                                run.threadId || run.entityName,
                                run.inputText || "{}",
                              )
                            }
                          >
                            {t("desktop.agentsTraceReplayWorkflow")}
                          </button>
                        </Show>
                        <Show
                          when={
                            props.onReplayInChat &&
                            run.kind !== "workflow" &&
                            props.agents.length > 0 &&
                            run.inputText
                          }
                        >
                          <button
                            type="button"
                            class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-soft transition-colors hover:bg-code hover:text-ink"
                            onClick={() => {
                              const targetAgentId = run.agentId ?? props.agents[0]?.id;
                              if (targetAgentId) {
                                props.onReplayInChat?.(targetAgentId, run.inputText);
                              }
                            }}
                          >
                            {t("desktop.agentsTraceReplayInChat")}
                          </button>
                        </Show>
                        <Show when={props.agents.length > 0}>
                          <button
                            type="button"
                            class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-soft transition-colors hover:bg-code hover:text-ink disabled:opacity-50"
                            disabled={Boolean(promotedIds()[run.id]) || promotingId() === run.id}
                            onClick={() => void promoteToEval(run)}
                          >
                            {promotedIds()[run.id]
                              ? `${t("desktop.agentsTracePromoted")} ✓`
                              : t("desktop.agentsTracePromoteEval")}
                          </button>
                        </Show>
                        <Show when={props.onInvestigateWithAI}>
                          <button
                            type="button"
                            class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-river-deep transition-colors hover:bg-accent"
                            onClick={() =>
                              props.onInvestigateWithAI?.({
                                title: `Investigate trace: ${run.entityName}`,
                                prompt: [
                                  `Investigate this ${run.source} trace for **${run.entityName}**${run.promptVersion ? ` (${run.promptVersion})` : ""}.`,
                                  run.errorMessage ? `Error: ${run.errorMessage}` : "",
                                  `Input: ${run.inputText}`,
                                  run.outputText ? `Output: ${run.outputText.slice(0, 600)}` : "",
                                  "Diagnose the root cause in code or prompt instructions and propose a clean fix + regression test.",
                                ]
                                  .filter(Boolean)
                                  .join("\n\n"),
                              })
                            }
                          >
                            {t("desktop.agentsTraceInvestigateAi")}
                          </button>
                        </Show>
                      </div>
                    </Show>
                  </div>
                </article>
              );
            }}
          </For>
        </div>
      </Show>
    </div>
  );
}
