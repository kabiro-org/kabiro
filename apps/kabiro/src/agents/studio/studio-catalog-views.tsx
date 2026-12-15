import { createMemo, createSignal, For, Match, Show, Switch, untrack } from "solid-js";
import type {
  AgentMcpServerSummary,
  RepoToolSummary,
  RepoWorkflowNode,
  RepoWorkflowSummary,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { SettingsScopeTabs } from "../../app/ui/settings-controls";
import { AgentOrb } from "./agent-orb";
import { CodeSnippetBlock } from "./code-snippet-block";

export type StudioAgentMcpEntry = AgentMcpServerSummary & {
  agentName: string;
  agentSlug: string;
};

const NODE_KIND_STYLE: Record<RepoWorkflowNode["kind"], { badge: string; dot: string }> = {
  start: { badge: "bg-card-subtle text-ink-muted", dot: "bg-ink-faint" },
  step: { badge: "bg-card text-ink", dot: "bg-ink-soft" },
  agent: { badge: "bg-accent text-river-deep", dot: "bg-river-deep" },
  tool: { badge: "bg-card text-ink-soft", dot: "bg-[var(--color-warning)]" },
  branch: { badge: "bg-card text-ink", dot: "bg-river-deep" },
  parallel: { badge: "bg-card text-ink", dot: "bg-[var(--color-success)]" },
  suspend: { badge: "bg-card text-ink-muted", dot: "bg-[var(--color-warning)]" },
  end: { badge: "bg-card-subtle text-ink-muted", dot: "bg-[var(--color-success)]" },
};

function WorkflowGraphInspector(props: {
  workflow: RepoWorkflowSummary;
  onSelectAgent?: ((slug: string) => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
}) {
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(() => {
    void props.workflow.id;
    return null;
  });
  const nodeMap = createMemo(() => new Map(props.workflow.nodes.map((n) => [n.id, n])));
  const selectedNode = createMemo(() => {
    const id = selectedNodeId();
    return id ? nodeMap().get(id) : undefined;
  });

  const orderedLayers = createMemo(() => {
    const nodes = props.workflow.nodes;
    const layers: RepoWorkflowNode[][] = [];
    const visited = new Set<string>();
    const start = nodes.find((n) => n.kind === "start") ?? nodes[0];
    if (!start) return layers;
    let frontier: RepoWorkflowNode[] = [start];
    visited.add(start.id);
    while (frontier.length > 0 && layers.length < 24) {
      layers.push(frontier);
      const next: RepoWorkflowNode[] = [];
      for (const node of frontier) {
        for (const nextId of node.nextIds) {
          if (visited.has(nextId)) continue;
          const target = nodeMap().get(nextId);
          if (target) {
            visited.add(nextId);
            next.push(target);
          }
        }
      }
      frontier = next;
    }
    const leftovers = nodes.filter((n) => !visited.has(n.id));
    if (leftovers.length > 0) layers.push(leftovers);
    return layers;
  });

  const incomingLabel = (targetId: string): string | undefined => {
    for (const node of props.workflow.nodes) {
      const label = node.edgeLabels?.[targetId];
      if (label) return label;
    }
    return undefined;
  };

  return (
    <div class="grid gap-5">
      <div class="rounded-xl border border-line-subtle bg-window/55 p-4">
        <div class="grid gap-3">
          <For each={orderedLayers()}>
            {(layer, layerIdx) => (
              <div class="grid gap-2">
                <Show when={layerIdx() > 0}>
                  <div class="flex justify-center" aria-hidden="true">
                    <span class="h-4 w-px bg-line-default" />
                  </div>
                </Show>
                <div class="flex flex-wrap items-stretch justify-center gap-2.5">
                  <For each={layer}>
                    {(node) => {
                      const tone = NODE_KIND_STYLE[node.kind];
                      const edgeLbl = incomingLabel(node.id);
                      const isSelected = () => selectedNodeId() === node.id;
                      return (
                        <div class="grid min-w-[150px] max-w-[240px] content-start gap-1">
                          <Show when={edgeLbl}>
                            {(lbl) => (
                              <span class="mx-auto rounded-pill border border-line-subtle bg-card px-2 py-0.5 font-mono text-[10px] text-ink-muted">
                                {lbl()}
                              </span>
                            )}
                          </Show>
                          <button
                            type="button"
                            data-active={isSelected() ? "true" : "false"}
                            class={`grid cursor-pointer gap-1 rounded-lg border px-3 py-2 text-left transition-colors data-[active=true]:border-line-accent data-[active=true]:ring-1 data-[active=true]:ring-line-accent ${
                              node.kind === "start" || node.kind === "end"
                                ? "border-line-subtle bg-card/70 text-center"
                                : "border-line-subtle bg-card hover:border-line-accent"
                            }`}
                            onClick={() =>
                              setSelectedNodeId((cur) => (cur === node.id ? null : node.id))
                            }
                          >
                            <div class="flex items-center justify-between gap-2">
                              <span class="inline-flex min-w-0 items-center gap-1.5">
                                <span class={`size-1.5 flex-none rounded-full ${tone.dot}`} />
                                <span class="truncate font-mono text-xs font-semibold text-ink">
                                  {node.label}
                                </span>
                              </span>
                              <span
                                class={`flex-none rounded-pill px-1.5 py-0.5 text-[9.5px] font-medium uppercase ${tone.badge}`}
                              >
                                {node.kind}
                              </span>
                            </div>
                            <Show when={node.description}>
                              <span class="line-clamp-2 text-[11px] leading-snug text-ink-muted">
                                {node.description}
                              </span>
                            </Show>
                          </button>
                          <Show when={node.referencedAgentId && props.onSelectAgent}>
                            <button
                              type="button"
                              class="mx-auto inline-flex w-fit cursor-pointer items-center gap-1 rounded-pill border border-line-accent/50 bg-accent/60 px-2 py-0.5 text-[10.5px] font-medium text-river-deep transition-colors hover:border-line-accent hover:bg-accent"
                              onClick={() => {
                                if (node.referencedAgentId) {
                                  props.onSelectAgent?.(node.referencedAgentId);
                                }
                              }}
                            >
                              <AgentOrb seed={node.referencedAgentId ?? "agent"} size={12} />
                              <span>{node.referencedAgentId} →</span>
                            </button>
                          </Show>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </div>
            )}
          </For>
        </div>
      </div>

      <Show
        when={selectedNode()?.codeSnippet}
        fallback={
          <Show when={props.workflow.sourceCode}>
            <CodeSnippetBlock
              code={props.workflow.sourceCode}
              filePath={props.workflow.path}
              language="typescript"
              onOpenIDE={
                props.onOpenIDE
                  ? () => props.onOpenIDE?.({ path: props.workflow.path, line: 1 })
                  : undefined
              }
            />
          </Show>
        }
      >
        {(snippet) => (
          <div class="grid gap-2">
            <div class="flex items-center justify-between text-xs">
              <span class="font-mono font-semibold text-ink">
                {selectedNode()?.label}
                <Show when={selectedNode()?.line}>
                  <span class="ml-2 font-normal text-ink-faint">L{selectedNode()?.line}</span>
                </Show>
              </span>
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent p-0 text-xs text-ink-muted hover:text-ink"
                onClick={() => setSelectedNodeId(null)}
              >
                {t("desktop.agentsWorkflowShowFullSource")}
              </button>
            </div>
            <CodeSnippetBlock
              code={snippet()}
              filePath={props.workflow.path}
              language="typescript"
              onOpenIDE={
                props.onOpenIDE
                  ? () =>
                      props.onOpenIDE?.({
                        path: props.workflow.path,
                        line: selectedNode()?.line ?? 1,
                      })
                  : undefined
              }
            />
          </div>
        )}
      </Show>
    </div>
  );
}

export function ToolsAndFlowsCatalogView(props: {
  workflows: readonly RepoWorkflowSummary[];
  tools: readonly RepoToolSummary[];
  agentMcpServers: readonly StudioAgentMcpEntry[];
  initialWorkflowId?: string | undefined;
  canDevelop: boolean;
  onSelectAgent?: ((slug: string) => void) | undefined;
  onFocusWorkflowWithAI: (wf?: RepoWorkflowSummary) => void;
  onFocusToolWithAI: (tool?: RepoToolSummary) => void;
  onFocusMcpWithAI: () => void;
  onOpenSettings?: ((category?: "environment") => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
}) {
  const [tab, setTab] = createSignal<"workflows" | "tools" | "mcps">((prev) =>
    props.initialWorkflowId
      ? "workflows"
      : (prev ?? untrack(() => (props.workflows.length > 0 ? "workflows" : "tools"))),
  );
  const [selectedWorkflowId, setSelectedWorkflowId] = createSignal<string | undefined>(
    () => props.initialWorkflowId,
  );
  const [selectedToolId, setSelectedToolId] = createSignal<string | undefined>(undefined);

  const activeWorkflow = () =>
    props.workflows.find((item) => item.id === selectedWorkflowId()) ?? props.workflows[0];
  const activeTool = () =>
    props.tools.find((item) => item.id === selectedToolId()) ?? props.tools[0];

  return (
    <div class="flex h-full min-h-0 flex-col">
      <header class="border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_25%,transparent)] px-5 py-1.5">
        <div class="flex min-h-7 flex-wrap items-center justify-between gap-3">
          <SettingsScopeTabs
            label={t("desktop.agentsNavToolsAndFlows")}
            value={tab()}
            options={[
              {
                id: "workflows",
                label: `${t("desktop.agentsCapCardWorkflowsTitle")} (${props.workflows.length})`,
              },
              {
                id: "tools",
                label: `${t("desktop.agentsToolsTitle")} (${props.tools.length})`,
              },
              {
                id: "mcps",
                label: `${t("desktop.agentsMcpsTitle")} (${props.agentMcpServers.length})`,
              },
            ]}
            onChange={(next) => setTab(next)}
          />

          <div class="flex items-center gap-2">
            <Switch>
              <Match when={tab() === "workflows"}>
                <Button
                  type="button"
                  class="quiet-button h-7.5 px-3 text-xs"
                  onClick={() => props.onFocusWorkflowWithAI(undefined)}
                >
                  <Icon name="agent" />
                  <span>
                    {props.canDevelop
                      ? t("desktop.agentsCapActionAddAi")
                      : t("desktop.agentsCapActionRequest")}
                  </span>
                </Button>
              </Match>
              <Match when={tab() === "tools"}>
                <Button
                  type="button"
                  class="quiet-button h-7.5 px-3 text-xs"
                  onClick={() => props.onFocusToolWithAI(undefined)}
                >
                  <Icon name="agent" />
                  <span>
                    {props.canDevelop
                      ? t("desktop.agentsBuildCodeTool")
                      : t("desktop.agentsCapActionRequest")}
                  </span>
                </Button>
              </Match>
              <Match when={tab() === "mcps"}>
                <Show when={props.onOpenSettings}>
                  <Button
                    type="button"
                    class="quiet-button h-7.5 px-3 text-xs"
                    onClick={() => props.onOpenSettings?.("environment")}
                  >
                    <Icon name="settings" />
                    <span>{t("desktop.agentsMcpManage")}</span>
                  </Button>
                </Show>
                <Button
                  type="button"
                  class="quiet-button h-7.5 px-3 text-xs"
                  onClick={props.onFocusMcpWithAI}
                >
                  <Icon name="agent" />
                  <span>
                    {props.canDevelop
                      ? t("desktop.agentsShortcutAddToolMcp")
                      : t("desktop.agentsCapActionRequest")}
                  </span>
                </Button>
              </Match>
            </Switch>
          </div>
        </div>
      </header>

      <Switch>
        <Match when={tab() === "workflows"}>
          <Show
            when={props.workflows.length > 0}
            fallback={
              <div class="mx-auto flex max-w-md flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
                <p class="m-0 text-sm text-ink-muted">{t("desktop.agentsWorkflowsEmpty")}</p>
                <Button
                  type="button"
                  class="quiet-button"
                  onClick={() => props.onFocusWorkflowWithAI(undefined)}
                >
                  <Icon name="agent" />
                  <span>
                    {props.canDevelop
                      ? t("desktop.agentsCapActionAddAi")
                      : t("desktop.agentsCapActionRequest")}
                  </span>
                </Button>
              </div>
            }
          >
            <div class="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[260px_minmax(0,1fr)]">
              <div class="min-h-0 overflow-y-auto border-b border-line-subtle p-3 lg:border-r lg:border-b-0">
                <div class="grid gap-1">
                  <For each={props.workflows}>
                    {(wf) => (
                      <button
                        type="button"
                        class={`grid w-full cursor-pointer gap-0.5 rounded-md border px-3 py-2 text-left transition-colors ${
                          activeWorkflow()?.id === wf.id
                            ? "border-line-accent bg-accent text-river-deep"
                            : "border-transparent bg-transparent text-ink hover:bg-card"
                        }`}
                        onClick={() => setSelectedWorkflowId(wf.id)}
                      >
                        <span class="truncate text-xs font-semibold">{wf.name}</span>
                        <span class="truncate font-mono text-[10.5px] text-ink-muted">
                          {t("desktop.codingToolStepsOther", {
                            count: wf.nodes.filter((n) => n.kind !== "start" && n.kind !== "end")
                              .length,
                          })}{" "}
                          · {wf.id}
                        </span>
                      </button>
                    )}
                  </For>
                </div>
              </div>

              <div class="min-h-0 overflow-y-auto p-6">
                <Show when={activeWorkflow()}>
                  {(wf) => (
                    <div class="grid gap-4">
                      <div class="flex flex-wrap items-start justify-between gap-3">
                        <div class="min-w-0">
                          <h2 class="m-0 font-sans text-base font-semibold text-ink">
                            {wf().name}
                          </h2>
                          <span class="mt-0.5 inline-block font-mono text-xs text-ink-faint">
                            {wf().path}
                          </span>
                        </div>
                        <div class="flex items-center gap-2">
                          <Show when={props.onOpenIDE}>
                            <Button
                              type="button"
                              class="quiet-button h-8 px-3 text-xs"
                              onClick={() => props.onOpenIDE?.({ path: wf().path, line: 1 })}
                            >
                              <Icon name="ide" />
                              <span>{t("desktop.agentsCodeOpenIde")}</span>
                            </Button>
                          </Show>
                          <Button
                            type="button"
                            class="quiet-button h-8 px-3 text-xs"
                            onClick={() => props.onFocusWorkflowWithAI(wf())}
                          >
                            <Icon name="agent" />
                            <span>
                              {props.canDevelop
                                ? t("desktop.agentsCapActionEditAi")
                                : t("desktop.agentsCapActionRequest")}
                            </span>
                          </Button>
                        </div>
                      </div>
                      <WorkflowGraphInspector
                        workflow={wf()}
                        onSelectAgent={props.onSelectAgent}
                        onOpenIDE={props.onOpenIDE}
                      />
                    </div>
                  )}
                </Show>
              </div>
            </div>
          </Show>
        </Match>

        <Match when={tab() === "tools"}>
          <Show
            when={props.tools.length > 0}
            fallback={
              <div class="mx-auto flex max-w-md flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
                <p class="m-0 text-sm text-ink-muted">{t("desktop.agentsToolsEmpty")}</p>
                <Button
                  type="button"
                  class="quiet-button"
                  onClick={() => props.onFocusToolWithAI(undefined)}
                >
                  <Icon name="agent" />
                  <span>
                    {props.canDevelop
                      ? t("desktop.agentsBuildCodeTool")
                      : t("desktop.agentsCapActionRequest")}
                  </span>
                </Button>
              </div>
            }
          >
            <div class="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[260px_minmax(0,1fr)]">
              <div class="min-h-0 overflow-y-auto border-b border-line-subtle p-3 lg:border-r lg:border-b-0">
                <div class="grid gap-1">
                  <For each={props.tools}>
                    {(tool) => (
                      <button
                        type="button"
                        class={`grid w-full cursor-pointer gap-0.5 rounded-md border px-3 py-2 text-left transition-colors ${
                          activeTool()?.id === tool.id
                            ? "border-line-accent bg-accent text-river-deep"
                            : "border-transparent bg-transparent text-ink hover:bg-card"
                        }`}
                        onClick={() => setSelectedToolId(tool.id)}
                      >
                        <span class="font-mono text-xs font-semibold">{tool.name}</span>
                        <Show when={tool.description}>
                          <span class="truncate text-xs text-ink-muted">{tool.description}</span>
                        </Show>
                        <Show when={tool.mastraRoot !== "src/mastra"}>
                          <span class="truncate font-mono text-[10px] text-ink-faint">
                            {tool.mastraRoot}
                          </span>
                        </Show>
                      </button>
                    )}
                  </For>
                </div>
              </div>

              <div class="min-h-0 overflow-y-auto p-6">
                <Show when={activeTool()}>
                  {(tool) => (
                    <div class="grid gap-4">
                      <div class="flex flex-wrap items-start justify-between gap-3">
                        <div class="min-w-0">
                          <h2 class="m-0 font-mono text-base font-semibold text-ink">
                            {tool().name}
                          </h2>
                          <Show when={tool().description}>
                            <p class="m-0 mt-1 text-sm text-ink-muted">{tool().description}</p>
                          </Show>
                          <span class="mt-1 inline-block font-mono text-xs text-ink-faint">
                            {tool().path}
                          </span>
                        </div>
                        <Button
                          type="button"
                          class="quiet-button h-8 px-3 text-xs"
                          onClick={() => props.onFocusToolWithAI(tool())}
                        >
                          <Icon name="agent" />
                          <span>
                            {props.canDevelop
                              ? t("desktop.agentsToolEditWithAi")
                              : t("desktop.agentsCapActionRequest")}
                          </span>
                        </Button>
                      </div>
                      <CodeSnippetBlock
                        code={tool().sourceCode}
                        filePath={tool().path}
                        language="typescript"
                        onOpenIDE={
                          props.onOpenIDE
                            ? () => props.onOpenIDE?.({ path: tool().path, line: 1 })
                            : undefined
                        }
                      />
                    </div>
                  )}
                </Show>
              </div>
            </div>
          </Show>
        </Match>

        <Match when={tab() === "mcps"}>
          <div class="min-h-0 flex-1 overflow-y-auto">
            <Show
              when={props.agentMcpServers.length > 0}
              fallback={
                <div class="mx-auto flex max-w-md flex-col items-center gap-3 px-6 py-12 text-center">
                  <p class="m-0 text-sm text-ink-muted">{t("desktop.agentsMcpEmpty")}</p>
                  <Button type="button" class="quiet-button" onClick={props.onFocusMcpWithAI}>
                    <Icon name="agent" />
                    <span>
                      {props.canDevelop
                        ? t("desktop.agentsShortcutAddToolMcp")
                        : t("desktop.agentsCapActionRequest")}
                    </span>
                  </Button>
                </div>
              }
            >
              <div class="divide-y divide-line-subtle border-b border-line-subtle px-5">
                <For each={props.agentMcpServers}>
                  {(srv) => (
                    <article class="grid gap-1.5 py-3.5">
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex items-center gap-2.5">
                          <span
                            class={`size-1.5 rounded-full ${
                              srv.enabled ? "bg-[var(--color-success)]" : "bg-ink-faint"
                            }`}
                          />
                          <h2 class="m-0 font-sans text-sm font-semibold text-ink">{srv.name}</h2>
                        </div>
                        <Show when={props.onSelectAgent}>
                          <button
                            type="button"
                            class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-card py-0.5 pr-2.5 pl-1.5 text-xs font-medium text-ink-soft hover:border-line-accent hover:text-ink"
                            onClick={() => props.onSelectAgent?.(srv.agentSlug)}
                          >
                            <AgentOrb seed={srv.agentSlug} size={14} />
                            <span>{srv.agentName}</span>
                          </button>
                        </Show>
                      </div>
                      <p class="m-0 pl-4 font-mono text-xs text-ink-muted">
                        {srv.url}
                        {srv.authEnvVar ? ` · ${srv.authEnvVar}` : ""}
                      </p>
                    </article>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </Match>
      </Switch>
    </div>
  );
}
