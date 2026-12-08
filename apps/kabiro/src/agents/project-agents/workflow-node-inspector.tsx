import { For, Show } from "solid-js";
import type { RepoWorkflowNode, RepoWorkflowSummary } from "#domain/project/agents";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Button } from "../../app/ui/button";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsScopeTabs } from "../../app/ui/settings-controls";
import { AgentOrb } from "./agent-orb";
import { CodeSnippetBlock } from "./code-snippet-block";
import { nodeVisual } from "./workflow-graph-canvas";
import type { WorkflowTestRunnerState } from "./workflow-graph-view";

const STEP_DOT_CLASS: Record<string, string> = {
  ok: "bg-[var(--color-success)]",
  suspended: "bg-[var(--color-warning)]",
  error: "bg-[var(--color-danger)]",
};

export function WorkflowGraphHeader(props: {
  workflows: readonly RepoWorkflowSummary[];
  activeWorkflow: RepoWorkflowSummary | undefined;
  stats: { total: number; agentCount: number };
  onChooseWorkflow: (id: string) => void;
  onToggleSidebar?: (() => void) | undefined;
  onBackToStudio?: (() => void) | undefined;
  onBuildWorkflow: () => void;
}) {
  return (
    <header class="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle bg-transparent px-5 py-2.5">
      <div class="flex min-w-0 items-center gap-2">
        <Show when={props.onToggleSidebar}>
          <button
            type="button"
            class="inline-grid size-7 cursor-pointer place-items-center rounded-xs border-0 bg-transparent text-ink-muted hover:bg-code hover:text-ink"
            title={t("desktop.agentsToggleSidebar")}
            aria-label={t("desktop.agentsToggleSidebar")}
            onClick={() => props.onToggleSidebar?.()}
          >
            <Icon name="agent-panel" />
          </button>
        </Show>
        <Show when={props.onBackToStudio}>
          <button
            type="button"
            class="cursor-pointer rounded-xs border-0 bg-transparent px-1.5 py-1 text-xs font-medium text-ink-muted hover:bg-code hover:text-ink"
            onClick={() => props.onBackToStudio?.()}
          >
            ← {t("desktop.agentsStudioHome")}
          </button>
          <span class="text-xs text-ink-faint">/</span>
        </Show>
        <Show
          when={props.workflows.length > 1}
          fallback={
            <h1 class="m-0 truncate font-sans text-sm font-semibold leading-tight text-ink">
              {props.activeWorkflow?.name ?? t("desktop.agentsWorkflowsTitle")}
            </h1>
          }
        >
          <ChoiceSelect
            aria-label={t("desktop.agentsWorkflowsTitle")}
            class="min-h-7 max-w-[260px] py-0.5 text-xs font-semibold"
            value={props.activeWorkflow?.id ?? ""}
            options={props.workflows.map((wf) => ({ value: wf.id, label: wf.name }))}
            onChange={(next) => props.onChooseWorkflow(next)}
          />
        </Show>
        <Show when={props.stats.total > 0}>
          <span class="hidden flex-none rounded-pill border border-line-subtle bg-card/70 px-2 py-0.5 font-mono text-[10.5px] text-ink-muted sm:inline-flex">
            {t("desktop.agentsWorkflowStepsCount", { count: props.stats.total })}
            <Show when={props.stats.agentCount > 0}>
              {` · ${t("desktop.agentsWorkflowAgentsCount", { count: props.stats.agentCount })}`}
            </Show>
          </span>
        </Show>
        <Show when={props.activeWorkflow?.path}>
          {(path) => (
            <span class="hidden truncate font-mono text-[11px] text-ink-faint xl:inline">
              {path()}
            </span>
          )}
        </Show>
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          class="quiet-button h-7.5 px-2.5 text-xs"
          onClick={() => props.onBuildWorkflow()}
        >
          <Icon name="plus" />
          <span>{t("desktop.agentsWorkflowsBuildNew")}</span>
        </Button>
      </div>
    </header>
  );
}

function WorkflowNodeCodeInspector(props: {
  workflow: RepoWorkflowSummary | undefined;
  node: RepoWorkflowNode | undefined;
  nodeLabelById: ReadonlyMap<string, string>;
  onSelectNode: (nodeId: string) => void;
  onEditStepWithAI: (input: { title: string; prompt: string }) => void;
  onOpenReferencedAgent?: ((agentId: string) => void) | undefined;
  onOpenIDE?: (() => void) | undefined;
}) {
  return (
    <Show
      when={props.node}
      fallback={<p class="m-0 text-xs text-ink-muted">{t("desktop.agentsWorkflowsSelectNode")}</p>}
    >
      {(node) => {
        const visual = () => nodeVisual(node().kind);
        const snippetLines = () => {
          const snippet = node().codeSnippet;
          return snippet ? snippet.replace(/\n$/, "").split("\n").length : 1;
        };
        const hlStart = () => node().line;
        const hlEnd = () =>
          node().line ? (node().line ?? 1) + Math.max(0, snippetLines() - 1) : undefined;

        return (
          <div class="flex min-h-0 flex-1 flex-col gap-3.5">
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="flex min-w-0 items-start gap-2.5">
                <Show
                  when={node().kind === "agent"}
                  fallback={
                    <span
                      class={`mt-0.5 inline-grid size-8 flex-none place-items-center rounded-xl [&_svg]:size-4 ${visual().tile}`}
                    >
                      <Icon name={visual().icon} />
                    </span>
                  }
                >
                  <AgentOrb seed={node().referencedAgentId ?? node().id} size={32} class="mt-0.5" />
                </Show>
                <div class="grid min-w-0 gap-0.5">
                  <h2 class="m-0 font-sans text-base font-semibold leading-tight text-ink">
                    {node().label}
                  </h2>
                  <Show
                    when={node().description}
                    fallback={<span class="text-xs text-ink-muted">{visual().label}</span>}
                  >
                    {(desc) => <p class="m-0 text-xs leading-relaxed text-ink-muted">{desc()}</p>}
                  </Show>
                </div>
              </div>

              <Show when={node().kind !== "end"}>
                <Button
                  type="button"
                  class="primary-button h-7.5 flex-none px-3 text-xs"
                  onClick={() => {
                    const wf = props.workflow;
                    props.onEditStepWithAI({
                      title: `Update workflow step: ${node().label}`,
                      prompt: `Update the workflow step "${node().label}" in ${wf?.path ?? "src/mastra/workflows/"}${node().line ? `:${node().line}` : ""} (workflow "${wf?.id ?? ""}"). Ask me what behavior, condition, or schema change I want for this step before editing.`,
                    });
                  }}
                >
                  <Icon name="agent" />
                  <span>{t("desktop.agentsWorkflowEditStep")}</span>
                </Button>
              </Show>
            </div>

            <Show
              when={
                (node().referencedAgentId && props.onOpenReferencedAgent) ||
                node().nextIds.length > 0
              }
            >
              <div class="flex flex-wrap items-center gap-1.5">
                <Show when={node().referencedAgentId && props.onOpenReferencedAgent}>
                  <button
                    type="button"
                    class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border-0 bg-accent py-1 pr-2.5 pl-1.5 text-xs font-medium text-river-deep transition-colors hover:bg-accent-strong"
                    onClick={() => {
                      const refId = node().referencedAgentId;
                      if (refId) props.onOpenReferencedAgent?.(refId);
                    }}
                  >
                    <AgentOrb seed={node().referencedAgentId ?? "agent"} size={16} />
                    <span>
                      {t("desktop.agentsWorkflowReferencedAgent")}: {node().referencedAgentId} →
                    </span>
                  </button>
                </Show>
                <For each={node().nextIds}>
                  {(nextId) => (
                    <button
                      type="button"
                      class="cursor-pointer rounded-pill border border-line-subtle bg-transparent px-2.5 py-0.5 font-mono text-[11px] text-ink-soft hover:border-line-accent hover:text-ink"
                      onClick={() => props.onSelectNode(nextId)}
                    >
                      → {props.nodeLabelById.get(nextId) ?? nextId}
                    </button>
                  )}
                </For>
              </div>
            </Show>

            <Show when={props.workflow?.sourceCode ?? node().codeSnippet}>
              {(fullSource) => (
                <CodeSnippetBlock
                  code={fullSource()}
                  filePath={
                    props.workflow?.path
                      ? `${props.workflow.path}${node().line ? `:${node().line}` : ""}`
                      : undefined
                  }
                  startLine={props.workflow?.sourceCode ? 1 : node().line}
                  highlightStartLine={hlStart()}
                  highlightEndLine={hlEnd()}
                  language="typescript"
                  onOpenIDE={props.onOpenIDE}
                />
              )}
            </Show>
          </div>
        );
      }}
    </Show>
  );
}

function WorkflowRunPanel(props: {
  runner: WorkflowTestRunnerState;
  onSelectNode: (nodeId: string) => void;
}) {
  const r = () => props.runner;
  return (
    <div class="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto">
      <Show when={r().replayHintVisible()}>
        <div class="flex items-center justify-between gap-2 rounded-sm border border-line-subtle bg-accent/55 px-3 py-1.5 text-xs text-ink">
          <span>{t("desktop.agentsWorkflowReplayBanner")}</span>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-muted hover:text-ink"
            aria-label="Dismiss replay notice"
            onClick={() => r().setReplayHintVisible(false)}
          >
            ×
          </button>
        </div>
      </Show>

      <label class="grid gap-1.5">
        <span class="text-xs font-medium text-ink-soft">
          {t("desktop.agentsWorkflowRunInputLabel")}
        </span>
        <Textarea
          rows={4}
          class="w-full resize-y rounded-lg border border-line-subtle bg-card p-2.5 font-mono text-xs text-ink focus:border-line-accent focus:outline-none"
          value={r().runInputJson()}
          onValueChange={r().setRunInputJson}
        />
      </label>

      <Show when={r().runError()}>
        {(err) => (
          <div
            class="rounded-md border border-[color-mix(in_srgb,var(--color-danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] px-3 py-2 text-xs text-ink"
            role="alert"
          >
            {err()}
          </div>
        )}
      </Show>

      <Show
        when={r().runResult()?.status === "suspended" && r().runResult()?.suspendedNodeId}
        fallback={
          <div class="flex items-center justify-end">
            <Button
              type="button"
              class="primary-button h-8 px-3.5 text-xs"
              disabled={r().runningWorkflow()}
              onClick={() => void r().execute()}
            >
              <Icon name="play" />
              <span>
                {r().runningWorkflow()
                  ? t("desktop.agentsWorkflowRunRunning")
                  : t("desktop.agentsWorkflowRunStart")}
              </span>
            </Button>
          </div>
        }
      >
        {(suspendedId) => {
          const suspendedStep = () => r().runStepByNodeId().get(suspendedId());
          return (
            <div class="grid gap-2.5 rounded-xl border border-[color-mix(in_srgb,var(--color-warning)_45%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_10%,transparent)] p-3.5">
              <div class="grid gap-0.5">
                <span class="text-xs font-semibold text-ink">
                  ⏸ {t("desktop.agentsWorkflowRunWaitingApproval")} ·{" "}
                  {suspendedStep()?.label ?? suspendedId()}
                </span>
                <Show when={suspendedStep()?.suspendReason}>
                  {(reason) => <span class="text-xs text-ink-muted">{reason()}</span>}
                </Show>
              </div>
              <Input
                class="h-8 text-xs"
                placeholder={t("desktop.agentsWorkflowRunNotePlaceholder")}
                value={r().resumeNote()}
                onValueChange={r().setResumeNote}
              />
              <div class="flex items-center justify-end gap-2">
                <Button
                  type="button"
                  class="quiet-button h-7.5 px-2.5 text-xs text-danger"
                  disabled={r().runningWorkflow()}
                  onClick={() => void r().execute({ nodeId: suspendedId(), decision: "reject" })}
                >
                  {t("desktop.agentsWorkflowRunReject")}
                </Button>
                <Button
                  type="button"
                  class="primary-button h-7.5 px-3 text-xs"
                  disabled={r().runningWorkflow()}
                  onClick={() => void r().execute({ nodeId: suspendedId(), decision: "approve" })}
                >
                  <Icon name="check" />
                  <span>{t("desktop.agentsWorkflowRunApprove")}</span>
                </Button>
              </div>
            </div>
          );
        }}
      </Show>

      <Show when={r().runResult()}>
        {(res) => (
          <div class="grid gap-2 border-t border-line-subtle pt-3">
            <div class="flex items-center justify-between text-xs">
              <span class="font-semibold text-ink">{t("desktop.agentsTraceWaterfallTitle")}</span>
              <span class="font-mono text-[11px] tabular-nums text-ink-faint">
                {res().durationMs} ms
              </span>
            </div>
            <div class="divide-y divide-line-subtle border-y border-line-subtle">
              <For each={res().steps}>
                {(step) => (
                  <button
                    type="button"
                    class="flex w-full cursor-pointer items-start justify-between gap-2 border-0 bg-transparent px-1 py-2 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]"
                    onClick={() => props.onSelectNode(step.nodeId)}
                  >
                    <div class="grid min-w-0 flex-1 gap-0.5">
                      <div class="flex items-center gap-1.5">
                        <span
                          class={`size-1.5 flex-none rounded-full ${STEP_DOT_CLASS[step.status] ?? "bg-ink-faint"}`}
                        />
                        <span class="truncate text-xs font-medium text-ink">{step.label}</span>
                      </div>
                      <Show when={step.outputPreview}>
                        {(preview) => (
                          <span class="truncate pl-3 font-mono text-[10.5px] text-ink-muted">
                            {preview()}
                          </span>
                        )}
                      </Show>
                    </div>
                    <span class="flex-none font-mono text-[10.5px] tabular-nums text-ink-faint">
                      {step.status === "skipped"
                        ? t("desktop.agentsWorkflowRunSkipped")
                        : step.durationMs !== undefined
                          ? `${step.durationMs}ms`
                          : "—"}
                    </span>
                  </button>
                )}
              </For>
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}

export function WorkflowInspectorAside(props: {
  hasProject: boolean;
  inspectorTab: "code" | "run";
  onInspectorTabChange: (tab: "code" | "run") => void;
  workflow: RepoWorkflowSummary | undefined;
  activeNode: RepoWorkflowNode | undefined;
  nodeLabelById: ReadonlyMap<string, string>;
  runner: WorkflowTestRunnerState;
  onSelectNode: (nodeId: string) => void;
  onEditStepWithAI: (input: { title: string; prompt: string }) => void;
  onOpenReferencedAgent?: ((agentId: string) => void) | undefined;
  onOpenIDE?: (() => void) | undefined;
}) {
  return (
    <aside
      class="flex min-h-0 flex-col gap-3.5 overflow-hidden bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] p-5"
      aria-label={t("desktop.agentsWorkflowsNodeInspector")}
    >
      <Show when={props.hasProject}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle pb-3">
          <SettingsScopeTabs
            label={t("desktop.agentsWorkflowsNodeInspector")}
            value={props.inspectorTab}
            options={[
              { id: "code", label: t("desktop.agentsWorkflowTabCode") },
              { id: "run", label: t("desktop.agentsWorkflowTabRun") },
            ]}
            onChange={props.onInspectorTabChange}
          />
          <Show when={props.inspectorTab === "run" && props.runner.runResult()}>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted hover:text-ink"
              onClick={() => {
                props.runner.setRunResult(null);
                props.runner.setRunError("");
              }}
            >
              {t("desktop.agentsWorkflowRunReset")}
            </button>
          </Show>
        </div>
      </Show>

      <Show
        when={props.inspectorTab === "code"}
        fallback={<WorkflowRunPanel runner={props.runner} onSelectNode={props.onSelectNode} />}
      >
        <WorkflowNodeCodeInspector
          workflow={props.workflow}
          node={props.activeNode}
          nodeLabelById={props.nodeLabelById}
          onSelectNode={props.onSelectNode}
          onEditStepWithAI={props.onEditStepWithAI}
          onOpenReferencedAgent={props.onOpenReferencedAgent}
          onOpenIDE={props.onOpenIDE}
        />
      </Show>
    </aside>
  );
}
