import { createSignal, For, Match, Show, Switch } from "solid-js";
import type { ProjectAgentMcpServer, RepoToolSummary } from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { SettingsScopeTabs } from "../../app/ui/settings-controls";
import { AgentOrb } from "./agent-orb";
import { CodeSnippetBlock } from "./code-snippet-block";

export type StudioAgentMcpEntry = ProjectAgentMcpServer & {
  agentId?: string | undefined;
  agentName: string;
  agentSlug: string;
};

export function ToolsAndMcpsCatalogView(props: {
  tools: readonly RepoToolSummary[];
  agentMcpServers: readonly StudioAgentMcpEntry[];
  onSelectAgent?: ((slug: string) => void) | undefined;
  onBuildTool: () => void;
  onAddMcpWithOrchestrator: () => void;
  onEditToolWithAI?: ((input: { title: string; prompt: string }) => void) | undefined;
  onOpenSettings?: ((category?: "environment") => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
}) {
  const [tab, setTab] = createSignal<"tools" | "mcps">("tools");
  const [selectedToolId, setSelectedToolId] = createSignal<string | undefined>(undefined);

  const activeTool = () =>
    props.tools.find((item) => item.id === selectedToolId()) ?? props.tools[0];

  return (
    <div class="flex h-full min-h-0 flex-col">
      <header class="border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_25%,transparent)] px-5 py-1.5">
        <div class="flex min-h-7 flex-wrap items-center justify-between gap-3">
          <SettingsScopeTabs
            label={t("desktop.agentsNavToolsAndMcps")}
            value={tab()}
            options={[
              { id: "tools", label: `${t("desktop.agentsToolsTitle")} (${props.tools.length})` },
              {
                id: "mcps",
                label: `${t("desktop.agentsMcpsTitle")} (${props.agentMcpServers.length})`,
              },
            ]}
            onChange={(next) => setTab(next)}
          />

          <div class="flex items-center gap-2">
            <Show
              when={tab() === "tools"}
              fallback={
                <>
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
                    class="primary-button h-7.5 px-3 text-xs"
                    onClick={props.onAddMcpWithOrchestrator}
                  >
                    <Icon name="plus" />
                    <span>{t("desktop.agentsShortcutAddToolMcp")}</span>
                  </Button>
                </>
              }
            >
              <Button
                type="button"
                class="primary-button h-7.5 px-3 text-xs"
                onClick={props.onBuildTool}
              >
                <Icon name="plus" />
                <span>{t("desktop.agentsBuildCodeTool")}</span>
              </Button>
            </Show>
          </div>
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
                  <Button
                    type="button"
                    class="primary-button"
                    onClick={props.onAddMcpWithOrchestrator}
                  >
                    <Icon name="plus" />
                    <span>{t("desktop.agentsShortcutAddToolMcp")}</span>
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
