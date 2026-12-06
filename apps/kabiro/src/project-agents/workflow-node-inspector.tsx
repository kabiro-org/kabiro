import { For, Show } from "solid-js";
import type {
  ProjectAgentWorkflowRunResult,
  ProjectAgentWorkflowStepState,
  RepoWorkflowNode,
  RepoWorkflowSummary,
} from "#domain/project/agents";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Button } from "../ui/button";
import { ChoiceSelect } from "../ui/select";
import { SettingsScopeTabs } from "../ui/settings-controls";
import { AgentOrb } from "./agent-orb";
import { CodeSnippetBlock } from "./code-snippet-block";
import { nodeVisual } from "./workflow-graph-canvas";
import { WorkflowRunPanel } from "./workflow-run-panel";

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

export function WorkflowNodeCodeInspector(props: {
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

export function WorkflowInspectorAside(props: {
  hasProject: boolean;
  inspectorTab: "code" | "run";
  onInspectorTabChange: (tab: "code" | "run") => void;
  workflow: RepoWorkflowSummary | undefined;
  activeNode: RepoWorkflowNode | undefined;
  nodeLabelById: ReadonlyMap<string, string>;
  runInputJson: string;
  onRunInputJsonChange: (val: string) => void;
  replayHintVisible: boolean;
  onDismissReplayHint: () => void;
  runningWorkflow: boolean;
  runError: string;
  runResult: ProjectAgentWorkflowRunResult | null;
  runStepByNodeId: Map<string, ProjectAgentWorkflowStepState>;
  resumeNote: string;
  onResumeNoteChange: (val: string) => void;
  onResetRun: () => void;
  onRun: () => void;
  onResume: (nodeId: string, decision: "approve" | "reject") => void;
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
          <Show when={props.inspectorTab === "run" && props.runResult}>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted hover:text-ink"
              onClick={props.onResetRun}
            >
              {t("desktop.agentsWorkflowRunReset")}
            </button>
          </Show>
        </div>
      </Show>

      <Show
        when={props.inspectorTab === "code"}
        fallback={
          <WorkflowRunPanel
            inputJson={props.runInputJson}
            onInputJsonChange={props.onRunInputJsonChange}
            replayHintVisible={props.replayHintVisible}
            onDismissReplayHint={props.onDismissReplayHint}
            running={props.runningWorkflow}
            error={props.runError}
            result={props.runResult}
            stepByNodeId={props.runStepByNodeId}
            resumeNote={props.resumeNote}
            onResumeNoteChange={props.onResumeNoteChange}
            onRun={props.onRun}
            onResume={props.onResume}
            onSelectNode={props.onSelectNode}
          />
        }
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
