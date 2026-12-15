import { createMemo, createStore, For, Show } from "solid-js";
import {
  type AgentEvalView,
  type ProjectAgentRunStep,
  type ProjectAgentRunView,
  type StudioAgentSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { formatPlural, formatTime, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsScopeTabs } from "../../app/ui/settings-controls";
import { markdownHTML } from "../../planning/editor/client";
import {
  runProjectAgentEvals,
  upsertProjectAgentEval,
} from "../../platform/server-functions/agents";
import { MARKDOWN_BODY_CLASS } from "../conversations/conversation-components";
import {
  errorText,
  formatDuration,
  formatScorePct,
  totalRunTokens,
  visibleRunSteps,
} from "./agent-detail-helpers";
import { AgentOrb } from "./agent-orb";
import {
  EvalStatusTitle,
  STUDIO_INLINE_BTN,
  STUDIO_LIST_DIVIDER,
  STUDIO_ROW_HOVER,
  statusDotColor,
} from "./agent-studio-evals-pane";

export function ActivityCatalogView(props: {
  projectID: string;
  agents: readonly StudioAgentSummary[];
  evals: readonly AgentEvalView[];
  runs: readonly ProjectAgentRunView[];
  hasMonitoringHook: boolean;
  canContribute?: boolean | undefined;
  onSelectAgent: (agentSlug: string) => void;
  onReplayInChat?: ((agentSlug: string, prompt: string) => void) | undefined;
  onReplayWorkflow?: ((workflowId: string, inputJson: string) => void) | undefined;
  onRefresh: () => Promise<void>;
  onInvestigateWithAI: (input: { title: string; prompt: string }) => void;
  onOpenSettings?: (() => void) | undefined;
}) {
  const [state, setState] = createStore({
    tab: "evals" as "evals" | "traces",
    runningTarget: null as string | null,
    runError: "",
  });
  const agentNameBySlug = createMemo(() => new Map(props.agents.map((a) => [a.slug, a.name])));

  async function runEvals(item?: AgentEvalView) {
    if (state.runningTarget || (!item && props.evals.length === 0)) return;
    setState((s) => {
      s.runningTarget = item ? `${item.agentSlug}:${item.evalKey}` : "__all__";
      s.runError = "";
    });
    try {
      if (item) {
        await runProjectAgentEvals({ data: [props.projectID, item.agentSlug, item.evalKey] });
      } else {
        const errors: string[] = [];
        for (const agentSlug of new Set(props.evals.map((e) => e.agentSlug))) {
          await runProjectAgentEvals({ data: [props.projectID, agentSlug] }).catch((cause) =>
            errors.push(`${agentSlug}: ${errorText(cause)}`),
          );
        }
        if (errors.length > 0)
          setState((s) => {
            s.runError = errors.join(" · ");
          });
      }
      await props.onRefresh();
    } catch (cause) {
      setState((s) => {
        s.runError = errorText(cause);
      });
    } finally {
      setState((s) => {
        s.runningTarget = null;
      });
    }
  }

  return (
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <header class="flex h-10 flex-none items-center justify-between gap-3 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_25%,transparent)] px-5">
        <SettingsScopeTabs
          label={t("desktop.agentsNavActivity")}
          value={state.tab}
          options={[
            { id: "evals", label: `${t("common.tests")} (${props.evals.length})` },
            {
              id: "traces",
              label: `${t("desktop.agentsTracesCatalogTitle")} (${props.runs.length})`,
            },
          ]}
          onChange={(next) =>
            setState((s) => {
              s.tab = next;
            })
          }
        />
        <Show when={state.tab === "evals" && props.evals.length > 0}>
          <button
            type="button"
            disabled={state.runningTarget !== null}
            class="primary-button inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-sm px-2.5 text-xs font-medium disabled:opacity-50 [&_svg]:size-3"
            onClick={() => void runEvals()}
          >
            <Icon name="play" />
            <span>
              {state.runningTarget === "__all__"
                ? t("desktop.agentsEvalsRunning")
                : `${t("desktop.agentsEvalsRunAll")} (${props.evals.length})`}
            </span>
          </button>
        </Show>
      </header>

      <Show when={state.runError}>
        {(msg) => (
          <div
            class="border-b border-[color-mix(in_srgb,var(--color-danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] px-5 py-2 text-xs text-ink"
            role="alert"
          >
            {msg()}
          </div>
        )}
      </Show>

      <div class="min-h-0 flex-1 overflow-y-auto">
        <Show
          when={state.tab === "evals"}
          fallback={
            <div class="px-5 py-4">
              <TracesList
                projectID={props.projectID}
                agents={props.agents}
                runs={props.runs}
                hasMonitoringHook={props.hasMonitoringHook}
                canContribute={props.canContribute}
                onCreatedEval={props.onRefresh}
                onReplayInChat={props.onReplayInChat}
                onReplayWorkflow={props.onReplayWorkflow}
                onInvestigateWithAI={props.onInvestigateWithAI}
                onOpenSettings={props.onOpenSettings}
              />
            </div>
          }
        >
          <Show
            when={props.evals.length > 0}
            fallback={
              <p class="m-0 py-12 text-center text-sm text-ink-muted">
                {t("desktop.agentsEvalsEmpty")}
              </p>
            }
          >
            <div class="hidden grid-cols-[minmax(0,2fr)_160px_80px_110px] items-center gap-4 border-b border-line-subtle px-5 py-2 text-[10.5px] font-semibold tracking-wider text-ink-faint uppercase md:grid">
              <span>{t("desktop.agentsColTestCase")}</span>
              <span>{t("desktop.agentsColAgent")}</span>
              <span>{t("desktop.agentsColScore")}</span>
              <span class="text-right">{t("desktop.agentsColAction")}</span>
            </div>
            <div class={STUDIO_LIST_DIVIDER}>
              <For each={props.evals}>
                {(item) => {
                  const agentName = () => agentNameBySlug().get(item.agentSlug) ?? item.agentSlug;
                  const rowKey = () => `${item.agentSlug}:${item.evalKey}`;
                  return (
                    <article
                      class={`grid grid-cols-1 items-center gap-2 px-5 py-3.5 md:grid-cols-[minmax(0,2fr)_160px_80px_110px] md:gap-4 ${STUDIO_ROW_HOVER}`}
                    >
                      <div class="grid min-w-0 gap-0.5">
                        <EvalStatusTitle item={item} />
                        <p class="m-0 line-clamp-1 pl-4 text-xs text-ink-muted">{item.prompt}</p>
                        <Show when={item.lastReason}>
                          {(reason) => (
                            <p class="m-0 line-clamp-1 pl-4 text-xs text-ink-soft">{reason()}</p>
                          )}
                        </Show>
                      </div>
                      <button
                        type="button"
                        class="inline-flex w-fit cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-xs text-ink-muted hover:text-ink"
                        onClick={() => props.onSelectAgent(item.agentSlug)}
                      >
                        <AgentOrb seed={item.agentSlug} size={16} />
                        <span class="truncate">{agentName()}</span>
                      </button>
                      <div class="font-mono text-xs tabular-nums text-ink-muted">
                        {formatScorePct(item.lastScore)}
                      </div>
                      <div class="flex justify-end">
                        <button
                          type="button"
                          class={STUDIO_INLINE_BTN}
                          disabled={state.runningTarget !== null}
                          onClick={() => void runEvals(item)}
                        >
                          <Icon name="play" />
                          <span>
                            {t(
                              state.runningTarget === rowKey()
                                ? "desktop.agentsEvalsRunning"
                                : "desktop.agentsEvalsRunOne",
                            )}
                          </span>
                        </button>
                      </div>
                    </article>
                  );
                }}
              </For>
            </div>
          </Show>
        </Show>
      </div>
    </div>
  );
}

type PromptVersionSummary = {
  version: string;
  count: number;
  errorRatePct: number;
  avgDurationMs: number;
  avgTokens: number | null;
  avgScorePct: number | null;
};

const matchesSourceFilter = (
  run: ProjectAgentRunView,
  sourceFilter: "all" | "production" | "studio",
) =>
  sourceFilter === "all" ||
  (sourceFilter === "production" ? run.source === "production" : run.source !== "production");

function summarizePromptVersions(
  runs: readonly ProjectAgentRunView[],
  sourceFilter: "all" | "production" | "studio",
): PromptVersionSummary[] {
  const groups = new Map<
    string,
    {
      count: number;
      errors: number;
      dur: number;
      tok: number;
      tokN: number;
      sc: number;
      scN: number;
    }
  >();
  for (const run of runs) {
    if (!matchesSourceFilter(run, sourceFilter) || !run.promptVersion) continue;
    const g = groups.get(run.promptVersion) ?? {
      count: 0,
      errors: 0,
      dur: 0,
      tok: 0,
      tokN: 0,
      sc: 0,
      scN: 0,
    };
    g.count += 1;
    if (run.status === "error") g.errors += 1;
    g.dur += run.durationMs;
    const tokens = totalRunTokens(run.inputTokens, run.outputTokens);
    if (tokens !== undefined) {
      g.tok += tokens;
      g.tokN += 1;
    }
    if (run.feedbackScore !== null) {
      g.sc += run.feedbackScore;
      g.scN += 1;
    }
    groups.set(run.promptVersion, g);
  }
  return [...groups.entries()].map(([version, g]) => ({
    version,
    count: g.count,
    errorRatePct: Math.round((g.errors / g.count) * 100),
    avgDurationMs: Math.round(g.dur / g.count),
    avgTokens: g.tokN > 0 ? Math.round(g.tok / g.tokN) : null,
    avgScorePct: g.scN > 0 ? Math.round((g.sc / g.scN) * 100) : null,
  }));
}

function MetricCell(props: {
  label: string;
  value: string | number;
  valueClass?: string;
  hideOnMobile?: boolean;
}) {
  return (
    <div
      class={`${props.hideOnMobile ? "hidden sm:flex" : "flex"} items-baseline justify-end gap-1.5 text-xs tabular-nums`}
    >
      <span class="text-[11px] text-ink-faint">{props.label}</span>
      <span class={`font-mono ${props.valueClass ?? "font-medium text-ink"}`}>{props.value}</span>
    </div>
  );
}

function VersionCompareTable(props: {
  summaries: readonly PromptVersionSummary[];
  hasScoreData: boolean;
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
          {(row) => (
            <button
              type="button"
              data-active={props.activeVersion === row.version ? "true" : "false"}
              data-has-score={props.hasScoreData ? "true" : "false"}
              class={`grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-0 bg-transparent px-2 py-2.5 text-left data-[active=true]:bg-accent/55 sm:grid-cols-[minmax(0,1.4fr)_repeat(3,minmax(84px,auto))] data-[has-score=true]:sm:grid-cols-[minmax(0,1.3fr)_repeat(4,minmax(84px,auto))] ${STUDIO_ROW_HOVER}`}
              onClick={() =>
                props.onSelectVersion(props.activeVersion === row.version ? "all" : row.version)
              }
            >
              <div class="flex min-w-0 items-center gap-2.5">
                <span
                  class={`size-1.5 flex-none rounded-full ${statusDotColor(row.errorRatePct === 0 ? "ok" : "error")}`}
                />
                <span class="truncate font-mono text-xs font-semibold text-ink">{row.version}</span>
                <span class="text-xs text-ink-faint">
                  {formatPlural(row.count, {
                    one: "desktop.agentsTracesRunsOne",
                    other: "desktop.agentsTracesRunsOther",
                  })}
                </span>
              </div>
              <MetricCell
                label={t("desktop.agentsTracesMetricSuccess")}
                value={`${100 - row.errorRatePct}%`}
                valueClass={`font-semibold ${
                  row.errorRatePct === 0
                    ? "text-[var(--color-success)]"
                    : row.errorRatePct >= 40
                      ? "text-[var(--color-danger)]"
                      : "text-ink"
                }`}
              />
              <MetricCell
                hideOnMobile
                label={t("desktop.agentsTracesMetricLatency")}
                value={formatDuration(row.avgDurationMs)}
              />
              <MetricCell
                hideOnMobile
                label={t("desktop.agentsTracesMetricTokens")}
                value={row.avgTokens ?? "—"}
              />
              <Show when={props.hasScoreData}>
                <MetricCell
                  hideOnMobile
                  label={t("desktop.agentsTracesMetricScore")}
                  value={row.avgScorePct !== null ? `${row.avgScorePct}%` : "—"}
                />
              </Show>
            </button>
          )}
        </For>
      </div>
    </section>
  );
}

const STEP_KIND_TONE: Record<string, string> = {
  "workflow-step": "bg-[var(--color-success)]",
  "sub-agent": "bg-river-deep",
  tool: "bg-ink-soft",
};

function TraceStepWaterfall(props: {
  runDurationMs: number;
  steps: readonly ProjectAgentRunStep[];
  expanded: boolean;
  onToggle: () => void;
}) {
  const totalMs = () =>
    Math.max(
      props.runDurationMs,
      props.steps.reduce((sum, s) => sum + s.durationMs, 0),
      1,
    );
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
            {(step) => (
              <div class="grid gap-0.5 py-0.5 text-[11px]">
                <div class="grid grid-cols-[minmax(0,160px)_minmax(0,1fr)_auto] items-center gap-2.5 font-mono">
                  <span class="truncate font-medium text-ink">{step.name}</span>
                  <div class="h-2 overflow-hidden rounded-pill bg-code">
                    <div
                      class={`h-full rounded-pill ${
                        step.status === "error"
                          ? "bg-[var(--color-danger)]"
                          : (STEP_KIND_TONE[step.kind] ?? "bg-river-deep/75")
                      }`}
                      style={{
                        width: `${Math.max(6, Math.min(100, Math.round((step.durationMs / totalMs()) * 100)))}%`,
                      }}
                    />
                  </div>
                  <span class="tabular-nums text-ink-faint">{formatDuration(step.durationMs)}</span>
                </div>
                <Show when={step.outputPreview || step.error}>
                  <span class="truncate font-mono text-[10.5px] text-ink-muted">
                    {step.error ?? step.outputPreview}
                  </span>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

const buildInvestigatePrompt = (run: ProjectAgentRunView) =>
  [
    `Investigate this ${run.source} trace for **${run.entityName}** (\`${run.agentSlug}\`)${run.promptVersion ? ` (${run.promptVersion})` : ""}.`,
    run.errorMessage ? `Error: ${run.errorMessage}` : "",
    `Input: ${run.inputText}`,
    run.outputText ? `Output: ${run.outputText.slice(0, 600)}` : "",
    "Diagnose the root cause in code or prompt instructions and propose a clean fix + regression test.",
  ]
    .filter(Boolean)
    .join("\n\n");

function TraceRunCard(props: {
  run: ProjectAgentRunView;
  canPromote: boolean;
  expanded: boolean;
  promoted: boolean;
  promoting: boolean;
  onToggleExpanded: () => void;
  onPromoteToEval: () => void;
  onReplayInChat?: ((agentSlug: string, prompt: string) => void) | undefined;
  onReplayWorkflow?: ((workflowId: string, inputJson: string) => void) | undefined;
  onInvestigateWithAI?: ((input: { title: string; prompt: string }) => void) | undefined;
}) {
  const scorePct = () =>
    props.run.feedbackScore !== null ? Math.round(props.run.feedbackScore * 100) : null;
  const steps = () => visibleRunSteps(props.run.steps);
  const tokens = () => totalRunTokens(props.run.inputTokens, props.run.outputTokens);

  return (
    <article class={`grid gap-1.5 px-2 py-3.5 ${STUDIO_ROW_HOVER}`}>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span class={`size-2 flex-none rounded-full ${statusDotColor(props.run.status)}`} />
          <AgentOrb
            seed={slugifyAgentName(props.run.agentSlug || props.run.entityName)}
            size={16}
          />
          <span class="truncate font-semibold text-ink">{props.run.entityName}</span>
          <span class="text-ink-faint">·</span>
          <span class="text-ink-muted">
            {props.run.source === "production"
              ? props.run.environment || t("desktop.agentsTracesSourceProd")
              : t("desktop.agentsTracesSourceStudio")}
          </span>
          <Show when={props.run.promptVersion}>
            {(ver) => (
              <span class="font-mono text-[11px] text-ink-soft">
                <span class="mr-2 font-sans text-ink-faint">·</span>
                {ver()}
              </span>
            )}
          </Show>
          <Show when={scorePct() !== null}>
            <span
              class={`text-[11px] font-medium tabular-nums ${
                (scorePct() ?? 0) >= 80
                  ? "text-[var(--color-success)]"
                  : (scorePct() ?? 0) < 50
                    ? "text-danger"
                    : "text-ink-soft"
              }`}
            >
              <span class="mr-2 font-normal text-ink-faint">·</span>
              {t("desktop.agentsTracesScoreLabel", { score: scorePct() ?? 0 })}
            </span>
          </Show>
        </div>
        <div class="flex flex-none flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums text-ink-faint">
          <Show when={props.run.modelId}>{(m) => <span class="text-ink-muted">{m()}</span>}</Show>
          <span>· {formatDuration(props.run.durationMs)}</span>
          <Show when={tokens() !== undefined}>
            <span>· {t("desktop.agentsTracesTokensLabel", { count: tokens() ?? 0 })}</span>
          </Show>
          <span>· {formatTime(props.run.createdAt)}</span>
        </div>
      </div>

      <div class="flex flex-wrap items-end justify-between gap-4 pl-4">
        <div class="grid min-w-0 flex-1 gap-0.5 text-xs leading-relaxed">
          <p class="m-0 line-clamp-2 whitespace-pre-wrap font-medium text-ink">
            {props.run.inputText}
          </p>
          <Show when={props.run.outputText}>
            <div
              class={`${MARKDOWN_BODY_CLASS} line-clamp-2 text-xs text-ink-muted`}
              innerHTML={markdownHTML(props.run.outputText)}
            />
          </Show>
          <Show when={props.run.errorMessage}>
            {(err) => <p class="m-0 text-xs font-medium text-danger">{err()}</p>}
          </Show>
          <Show when={steps().length > 0}>
            <TraceStepWaterfall
              runDurationMs={props.run.durationMs}
              steps={steps()}
              expanded={props.expanded}
              onToggle={props.onToggleExpanded}
            />
          </Show>
        </div>

        <div class="flex flex-none flex-wrap items-center gap-1">
          <Show when={props.onReplayWorkflow && props.run.kind === "workflow"}>
            <button
              type="button"
              class={STUDIO_INLINE_BTN}
              onClick={() =>
                props.onReplayWorkflow?.(
                  props.run.threadId || props.run.entityName,
                  props.run.inputText || "{}",
                )
              }
            >
              {t("desktop.agentsTraceReplayWorkflow")}
            </button>
          </Show>
          <Show when={props.onReplayInChat && props.run.kind !== "workflow" && props.run.inputText}>
            <button
              type="button"
              class={STUDIO_INLINE_BTN}
              onClick={() => props.onReplayInChat?.(props.run.agentSlug, props.run.inputText)}
            >
              {t("desktop.agentsTraceReplayInChat")}
            </button>
          </Show>
          <Show when={props.canPromote}>
            <button
              type="button"
              class={STUDIO_INLINE_BTN}
              disabled={props.promoted || props.promoting}
              onClick={props.onPromoteToEval}
            >
              {props.promoted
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
                  title: `Investigate trace: ${props.run.entityName}`,
                  prompt: buildInvestigatePrompt(props.run),
                })
              }
            >
              {t("desktop.agentsTraceInvestigateAi")}
            </button>
          </Show>
        </div>
      </div>
    </article>
  );
}

export function TracesList(props: {
  projectID: string;
  agents: readonly StudioAgentSummary[];
  runs: readonly ProjectAgentRunView[];
  hasMonitoringHook: boolean;
  canContribute?: boolean | undefined;
  onCreatedEval?: (() => Promise<void>) | undefined;
  onReplayInChat?: ((agentSlug: string, prompt: string) => void) | undefined;
  onReplayWorkflow?: ((workflowId: string, inputJson: string) => void) | undefined;
  onInvestigateWithAI?: ((input: { title: string; prompt: string }) => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
}) {
  const [state, setState] = createStore({
    sourceFilter: "all" as "all" | "production" | "studio",
    versionFilter: "all",
    promotedIds: {} as Record<string, boolean>,
    promotingId: null as string | null,
    promoteError: "",
    expandedRunId: null as string | null,
  });

  const prodCount = createMemo(() => props.runs.filter((r) => r.source === "production").length);
  const availableVersions = createMemo(() =>
    [...new Set(props.runs.flatMap((r) => (r.promptVersion ? [r.promptVersion] : [])))].sort(),
  );
  const filteredRuns = createMemo(() =>
    props.runs.filter(
      (run) =>
        matchesSourceFilter(run, state.sourceFilter) &&
        (state.versionFilter === "all" || run.promptVersion === state.versionFilter),
    ),
  );
  const versionSummaries = createMemo(() =>
    summarizePromptVersions(props.runs, state.sourceFilter),
  );

  function resolveEvalTargetSlug(run: ProjectAgentRunView): string | undefined {
    if (props.canContribute === false) return undefined;
    return props.agents.find((a) => a.slug === run.agentSlug && Boolean(a.evalsPath))?.slug;
  }

  async function promoteToEval(run: ProjectAgentRunView) {
    const targetSlug = resolveEvalTargetSlug(run);
    if (!targetSlug || state.promotingId) return;
    setState((s) => {
      s.promotingId = run.id;
      s.promoteError = "";
    });
    try {
      await upsertProjectAgentEval({
        data: [
          props.projectID,
          targetSlug,
          {
            category: run.source === "production" ? "Production" : "Studio",
            name: `${run.source === "production" ? "Prod" : "Trace"}: ${run.inputText.slice(0, 48)}`,
            prompt: run.inputText.slice(0, 3500),
            expected: run.errorMessage
              ? `Avoid previous error (${run.errorMessage.slice(0, 200)}) and answer accurately.`
              : run.outputText
                ? `Consistent, verified response comparable to: ${run.outputText.slice(0, 240)}`
                : "Answer accurately using verified context.",
          },
        ],
      });
      setState((s) => {
        s.promotedIds[run.id] = true;
      });
      await props.onCreatedEval?.();
    } catch (cause) {
      setState((s) => {
        s.promoteError = errorText(cause);
      });
    } finally {
      setState((s) => {
        s.promotingId = null;
      });
    }
  }

  return (
    <div class="grid gap-6">
      <Show when={state.promoteError}>
        {(msg) => (
          <div
            class="rounded-sm border border-[color-mix(in_srgb,var(--color-danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] px-3 py-2 text-xs text-ink"
            role="alert"
          >
            {msg()}
          </div>
        )}
      </Show>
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
            value={state.sourceFilter}
            options={[
              { id: "all", label: `${t("common.all")} (${props.runs.length})` },
              {
                id: "production",
                label: `${t("desktop.agentsTracesSourceProd")} (${prodCount()})`,
              },
              {
                id: "studio",
                label: `${t("desktop.agentsTracesSourceStudio")} (${props.runs.length - prodCount()})`,
              },
            ]}
            onChange={(next) =>
              setState((s) => {
                s.sourceFilter = next;
              })
            }
          />
          <Show when={availableVersions().length > 0}>
            <ChoiceSelect
              aria-label={t("desktop.agentsTracesVersionFilter")}
              class="min-h-8 py-1 text-xs"
              value={state.versionFilter}
              options={[
                { value: "all", label: t("desktop.agentsTracesAllVersions") },
                ...availableVersions().map((v) => ({ value: v, label: v })),
              ]}
              onChange={(next) =>
                setState((s) => {
                  s.versionFilter = next;
                })
              }
            />
          </Show>
        </div>
      </Show>

      <Show when={versionSummaries().length > 0}>
        <VersionCompareTable
          summaries={versionSummaries()}
          hasScoreData={versionSummaries().some((row) => row.avgScorePct !== null)}
          activeVersion={state.versionFilter}
          onSelectVersion={(next) =>
            setState((s) => {
              s.versionFilter = next;
            })
          }
        />
      </Show>

      <Show
        when={filteredRuns().length > 0}
        fallback={
          <p class="m-0 py-10 text-center text-sm text-ink-muted">
            {t("desktop.agentsTracesEmpty")}
          </p>
        }
      >
        <div class={STUDIO_LIST_DIVIDER}>
          <For each={filteredRuns()}>
            {(run) => (
              <TraceRunCard
                run={run}
                canPromote={Boolean(resolveEvalTargetSlug(run))}
                expanded={state.expandedRunId === run.id}
                promoted={Boolean(state.promotedIds[run.id])}
                promoting={state.promotingId === run.id}
                onToggleExpanded={() =>
                  setState((s) => {
                    s.expandedRunId = s.expandedRunId === run.id ? null : run.id;
                  })
                }
                onPromoteToEval={() => void promoteToEval(run)}
                onReplayInChat={props.onReplayInChat}
                onReplayWorkflow={props.onReplayWorkflow}
                onInvestigateWithAI={props.onInvestigateWithAI}
              />
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
