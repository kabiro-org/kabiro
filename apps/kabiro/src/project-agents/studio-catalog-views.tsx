import { createSignal, For, Match, Show, Switch } from "solid-js";
import type {
  ProjectAgentEvalView,
  ProjectAgentRunView,
  ProjectAgentView,
  ProjectMcpOption,
  RepoToolSummary,
} from "#domain/project/agents";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { runProjectAgentEvals } from "../server-functions/project-agents";
import { serverCall } from "../server-functions/result";
import { Button } from "../ui/button";
import { SettingsScopeTabs } from "../ui/settings-controls";
import { AgentOrb } from "./agent-orb";
import { CodeSnippetBlock } from "./code-snippet-block";
import { TracesList } from "./traces-list";

export { TracesList };

export function ToolsAndMcpsCatalogView(props: {
  tools: readonly RepoToolSummary[];
  mcps: readonly ProjectMcpOption[];
  onBuildTool: () => void;
  onEditToolWithAI?: ((input: { title: string; prompt: string }) => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
  onOpenIDE?: (() => void) | undefined;
}) {
  const [tab, setTab] = createSignal<"tools" | "mcps">("tools");
  const [selectedToolId, setSelectedToolId] = createSignal<string | undefined>(undefined);
  const activeTool = () =>
    props.tools.find((item) => item.id === selectedToolId()) ?? props.tools[0];

  return (
    <div class="flex h-full min-h-0 flex-col">
      <header class="border-b border-line-subtle px-7 pt-6 pb-3.5">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-4">
            <h1 class="m-0 font-sans text-xl font-semibold tracking-[var(--tracking-tight)] text-ink">
              {t("desktop.agentsNavToolsAndMcps")}
            </h1>
            <SettingsScopeTabs
              label={t("desktop.agentsNavToolsAndMcps")}
              value={tab()}
              options={[
                { id: "tools", label: `${t("desktop.agentsToolsTitle")} (${props.tools.length})` },
                { id: "mcps", label: `${t("desktop.agentsMcpsTitle")} (${props.mcps.length})` },
              ]}
              onChange={(next) => setTab(next)}
            />
          </div>

          <Show
            when={tab() === "tools"}
            fallback={
              <Show when={props.onOpenSettings}>
                <Button
                  type="button"
                  class="quiet-button h-8 px-3 text-xs"
                  onClick={() => props.onOpenSettings?.()}
                >
                  <Icon name="settings" />
                  <span>{t("desktop.agentsMcpManage")}</span>
                </Button>
              </Show>
            }
          >
            <Button
              type="button"
              class="primary-button h-8 px-3.5 text-xs"
              onClick={props.onBuildTool}
            >
              <Icon name="plus" />
              <span>{t("desktop.agentsBuildCodeTool")}</span>
            </Button>
          </Show>
        </div>
      </header>

      <Switch>
        <Match when={tab() === "tools"}>
          <Show
            when={props.tools.length > 0}
            fallback={
              <div class="mx-auto flex max-w-md flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
                <p class="m-0 text-sm text-ink-muted">{t("desktop.agentsToolsEmpty")}</p>
                <Button type="button" class="primary-button" onClick={props.onBuildTool}>
                  <Icon name="plus" />
                  <span>{t("desktop.agentsBuildCodeTool")}</span>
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
                        <Show when={props.onEditToolWithAI}>
                          <Button
                            type="button"
                            class="quiet-button h-8 px-3 text-xs"
                            onClick={() =>
                              props.onEditToolWithAI?.({
                                title: `Update tool: ${tool().name}`,
                                prompt: `Update the custom tool "${tool().name}" in ${tool().path}. Ask me what input/output schema or behavior change I want first.`,
                              })
                            }
                          >
                            <Icon name="agent" />
                            <span>{t("desktop.agentsToolEditWithAi")}</span>
                          </Button>
                        </Show>
                      </div>
                      <CodeSnippetBlock
                        code={tool().sourceCode}
                        filePath={tool().path}
                        language="typescript"
                        onOpenIDE={props.onOpenIDE}
                      />
                    </div>
                  )}
                </Show>
              </div>
            </div>
          </Show>
        </Match>

        <Match when={tab() === "mcps"}>
          <div class="min-h-0 flex-1 overflow-y-auto p-6">
            <Show
              when={props.mcps.length > 0}
              fallback={
                <div class="mx-auto flex max-w-md flex-col items-center gap-3 py-12 text-center">
                  <p class="m-0 text-sm text-ink-muted">{t("desktop.agentsMcpEmpty")}</p>
                  <Show when={props.onOpenSettings}>
                    <Button
                      type="button"
                      class="quiet-button"
                      onClick={() => props.onOpenSettings?.()}
                    >
                      <Icon name="settings" />
                      <span>{t("desktop.agentsMcpManage")}</span>
                    </Button>
                  </Show>
                </div>
              }
            >
              <div class="mx-auto w-full max-w-[52rem] divide-y divide-line-subtle border-b border-line-subtle">
                <For each={props.mcps}>
                  {(mcp) => (
                    <article class="grid gap-1.5 py-3.5">
                      <div class="flex items-center justify-between gap-2">
                        <div class="flex items-center gap-2">
                          <span
                            class={`size-2 flex-none rounded-full ${
                              mcp.connected ? "bg-[var(--color-success)]" : "bg-ink-faint"
                            }`}
                          />
                          <h2 class="m-0 font-sans text-sm font-semibold text-ink">{mcp.name}</h2>
                          <span class="text-xs text-ink-faint">
                            {mcp.connected
                              ? t("desktop.agentsMcpConnected")
                              : t("desktop.agentsMcpPending")}
                          </span>
                        </div>
                      </div>
                      <Show when={mcp.description}>
                        <p class="m-0 pl-4 text-xs leading-relaxed text-ink-muted">
                          {mcp.description}
                        </p>
                      </Show>
                      <Show when={mcp.toolNames.length > 0}>
                        <div class="flex flex-wrap gap-x-2.5 gap-y-1 pl-4 font-mono text-[11px] text-ink-faint">
                          <For each={mcp.toolNames.slice(0, 12)}>
                            {(toolName) => <span>{toolName}</span>}
                          </For>
                        </div>
                      </Show>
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

export function ActivityCatalogView(props: {
  projectID: string;
  agents: readonly ProjectAgentView[];
  evals: readonly ProjectAgentEvalView[];
  runs: readonly ProjectAgentRunView[];
  hasMonitoringHook: boolean;
  onSelectAgent: (agentID: string) => void;
  onReplayInChat?: ((agentID: string, prompt: string) => void) | undefined;
  onReplayWorkflow?: ((workflowId: string, inputJson: string) => void) | undefined;
  onRefresh: () => Promise<void>;
  onInvestigateWithAI: (input: { title: string; prompt: string }) => void;
  onOpenSettings?: (() => void) | undefined;
}) {
  const [tab, setTab] = createSignal<"evals" | "traces">("evals");
  const [runningEvalId, setRunningEvalId] = createSignal<string | null>(null);
  const agentNameById = () => new Map(props.agents.map((a) => [a.id, a.name]));

  async function runSingleEval(item: ProjectAgentEvalView) {
    if (runningEvalId()) return;
    setRunningEvalId(item.id);
    try {
      await serverCall(runProjectAgentEvals({ data: [props.projectID, item.agentId, item.id] }));
      await props.onRefresh();
    } finally {
      setRunningEvalId(null);
    }
  }

  return (
    <div class="min-h-0 flex-1 overflow-y-auto px-7 pt-6 pb-8">
      <div class="mx-auto w-full max-w-[52rem]">
        <header class="mb-5 flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3.5">
          <h1 class="m-0 font-sans text-xl font-semibold tracking-[var(--tracking-tight)] text-ink">
            {t("desktop.agentsNavActivity")}
          </h1>
          <SettingsScopeTabs
            label={t("desktop.agentsNavActivity")}
            value={tab()}
            options={[
              {
                id: "evals",
                label: `${t("desktop.agentsEvalsCatalogTitle")} (${props.evals.length})`,
              },
              {
                id: "traces",
                label: `${t("desktop.agentsTracesCatalogTitle")} (${props.runs.length})`,
              },
            ]}
            onChange={(next) => setTab(next)}
          />
        </header>

        <Show
          when={tab() === "evals"}
          fallback={
            <TracesList
              projectID={props.projectID}
              agents={props.agents}
              runs={props.runs}
              hasMonitoringHook={props.hasMonitoringHook}
              onCreatedEval={props.onRefresh}
              onReplayInChat={props.onReplayInChat}
              onReplayWorkflow={props.onReplayWorkflow}
              onInvestigateWithAI={props.onInvestigateWithAI}
              onOpenSettings={props.onOpenSettings}
            />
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
            <div class="divide-y divide-line-subtle border-b border-line-subtle">
              <For each={props.evals}>
                {(item) => (
                  <article class="flex flex-wrap items-center justify-between gap-4 px-2 py-3.5 transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]">
                    <div class="grid min-w-0 flex-1 gap-0.5">
                      <div class="flex flex-wrap items-center gap-2">
                        <span
                          class={`size-2 flex-none rounded-full ${
                            item.lastStatus === "pass"
                              ? "bg-[var(--color-success)]"
                              : item.lastStatus === "fail"
                                ? "bg-[var(--color-danger)]"
                                : "bg-ink-faint"
                          }`}
                          title={
                            item.lastStatus === "pass"
                              ? t("desktop.agentsEvalsPass")
                              : item.lastStatus === "fail"
                                ? t("desktop.agentsEvalsFail")
                                : t("desktop.agentsEvalsPending")
                          }
                        />
                        <strong class="text-xs font-semibold text-ink">{item.name}</strong>
                        <Show when={item.lastScore !== null}>
                          <span class="font-mono text-[11px] tabular-nums text-ink-muted">
                            {Math.round((item.lastScore ?? 0) * 100)}%
                          </span>
                        </Show>
                      </div>
                      <p class="m-0 pl-4 text-xs text-ink-muted">{item.prompt}</p>
                      <Show when={item.lastReason}>
                        {(reason) => <p class="m-0 pl-4 text-xs text-ink-soft">{reason()}</p>}
                      </Show>
                    </div>
                    <div class="flex flex-none items-center gap-3">
                      <button
                        type="button"
                        class="inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-xs text-ink-muted hover:text-ink"
                        onClick={() => props.onSelectAgent(item.agentId)}
                      >
                        <AgentOrb
                          seed={(agentNameById().get(item.agentId) ?? "agent").toLowerCase()}
                          size={16}
                        />
                        <span>{agentNameById().get(item.agentId) ?? "Agent"} →</span>
                      </button>
                      <button
                        type="button"
                        class="inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-soft transition-colors hover:bg-code hover:text-ink disabled:opacity-50"
                        disabled={runningEvalId() !== null}
                        onClick={() => void runSingleEval(item)}
                      >
                        <Icon name="play" />
                        <span>
                          {runningEvalId() === item.id
                            ? t("desktop.agentsEvalsRunning")
                            : t("desktop.agentsEvalsRunOne")}
                        </span>
                      </button>
                    </div>
                  </article>
                )}
              </For>
            </div>
          </Show>
        </Show>
      </div>
    </div>
  );
}
