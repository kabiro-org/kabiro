import { createMemo, createSignal, For, Show } from "solid-js";
import type { ProjectAgentRunView, ProjectAgentView } from "#domain/project/agents";
import { MARKDOWN_BODY_CLASS } from "../conversations/conversation-components";
import { markdownHTML } from "../editor/client";
import { formatTime, t } from "../i18n/client";
import { Icon } from "../icon";
import { createProjectAgentEval } from "../server-functions/project-agents";
import { serverCall } from "../server-functions/result";
import { Button } from "../ui/button";
import { ChoiceSelect } from "../ui/select";
import { SettingsScopeTabs } from "../ui/settings-controls";
import { AgentOrb } from "./agent-orb";
import { formatDuration } from "./format";
import {
  summarizePromptVersions,
  TraceStepWaterfall,
  VersionCompareTable,
} from "./traces-list-helpers";

function buildInvestigatePrompt(run: ProjectAgentRunView): string {
  return [
    `Investigate this ${run.source} trace for **${run.entityName}**${run.promptVersion ? ` (${run.promptVersion})` : ""}.`,
    run.errorMessage ? `Error: ${run.errorMessage}` : "",
    `Input: ${run.inputText}`,
    run.outputText ? `Output: ${run.outputText.slice(0, 600)}` : "",
    "Diagnose the root cause in code or prompt instructions and propose a clean fix + regression test.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function TraceRunCard(props: {
  run: ProjectAgentRunView;
  agents: readonly ProjectAgentView[];
  expanded: boolean;
  promoted: boolean;
  promoting: boolean;
  onToggleExpanded: () => void;
  onPromoteToEval: () => void;
  onReplayInChat?: ((agentId: string, prompt: string) => void) | undefined;
  onReplayWorkflow?: ((workflowId: string, inputJson: string) => void) | undefined;
  onInvestigateWithAI?: ((input: { title: string; prompt: string }) => void) | undefined;
}) {
  const scorePct = () =>
    props.run.feedbackScore !== null ? Math.round(props.run.feedbackScore * 100) : null;
  const visibleSteps = () =>
    props.run.steps.filter((s) => s.kind !== "model" || props.run.steps.length > 1);

  return (
    <article class="grid gap-1.5 px-2 py-3.5 transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span
            class={`size-2 flex-none rounded-full ${
              props.run.status === "ok" ? "bg-[var(--color-success)]" : "bg-[var(--color-danger)]"
            }`}
          />
          <AgentOrb seed={props.run.entityName.toLowerCase()} size={16} />
          <span class="truncate font-semibold text-ink">{props.run.entityName}</span>
          <span class="text-ink-faint">·</span>
          <span class="text-ink-muted">
            {props.run.source === "production"
              ? props.run.environment || t("desktop.agentsTracesSourceProd")
              : t("desktop.agentsTracesSourceStudio")}
          </span>
          <Show when={props.run.promptVersion}>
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
          <Show when={props.run.modelId}>{(m) => <span class="text-ink-muted">{m()}</span>}</Show>
          <span>· {formatDuration(props.run.durationMs)}</span>
          <Show when={props.run.inputTokens !== null || props.run.outputTokens !== null}>
            <span>
              ·{" "}
              {t("desktop.agentsTracesTokensLabel", {
                count: (props.run.inputTokens ?? 0) + (props.run.outputTokens ?? 0),
              })}
            </span>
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
          <Show when={visibleSteps().length > 0}>
            <TraceStepWaterfall
              runDurationMs={props.run.durationMs}
              steps={visibleSteps()}
              expanded={props.expanded}
              onToggle={props.onToggleExpanded}
            />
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
            <Show when={props.onReplayWorkflow && props.run.kind === "workflow"}>
              <button
                type="button"
                class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-soft transition-colors hover:bg-code hover:text-ink"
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
            <Show
              when={
                props.onReplayInChat &&
                props.run.kind !== "workflow" &&
                props.agents.length > 0 &&
                props.run.inputText
              }
            >
              <button
                type="button"
                class="cursor-pointer rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-soft transition-colors hover:bg-code hover:text-ink"
                onClick={() => {
                  const targetAgentId = props.run.agentId ?? props.agents[0]?.id;
                  if (targetAgentId) {
                    props.onReplayInChat?.(targetAgentId, props.run.inputText);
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
        </Show>
      </div>
    </article>
  );
}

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

  const versionSummaries = createMemo(() => summarizePromptVersions(props.runs, sourceFilter()));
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
        <VersionCompareTable
          summaries={versionSummaries()}
          hasCostData={hasVersionCostData()}
          activeVersion={versionFilter()}
          onSelectVersion={setVersionFilter}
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
        <div class="divide-y divide-line-subtle border-b border-line-subtle">
          <For each={filteredRuns()}>
            {(run) => (
              <TraceRunCard
                run={run}
                agents={props.agents}
                expanded={expandedRunId() === run.id}
                promoted={Boolean(promotedIds()[run.id])}
                promoting={promotingId() === run.id}
                onToggleExpanded={() =>
                  setExpandedRunId(expandedRunId() === run.id ? null : run.id)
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
