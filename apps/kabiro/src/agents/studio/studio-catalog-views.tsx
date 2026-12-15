import { createSignal, For, Match, Show, Switch, untrack } from "solid-js";
import type { AgentMcpServerSummary, RepoWorkflowSummary } from "#domain/project-agents";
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

export function ToolsAndFlowsCatalogView(props: {
  workflows: readonly RepoWorkflowSummary[];
  agentMcpServers: readonly StudioAgentMcpEntry[];
  initialWorkflowId?: string | undefined;
  canDevelop: boolean;
  onSelectAgent?: ((slug: string) => void) | undefined;
  onFocusWorkflowWithAI: (wf?: RepoWorkflowSummary) => void;
  onFocusMcpWithAI: () => void;
  onOpenSettings?: ((category?: "environment") => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
}) {
  const [tab, setTab] = createSignal<"workflows" | "mcps">((prev) =>
    props.initialWorkflowId
      ? "workflows"
      : (prev ?? untrack(() => (props.workflows.length > 0 ? "workflows" : "mcps"))),
  );
  const [selectedWorkflowId, setSelectedWorkflowId] = createSignal<string | undefined>(
    () => props.initialWorkflowId,
  );

  const activeWorkflow = () =>
    props.workflows.find((item) => item.id === selectedWorkflowId()) ?? props.workflows[0];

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
                          {wf.path}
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
                      <Show when={wf().sourceCode}>
                        <CodeSnippetBlock
                          code={wf().sourceCode}
                          filePath={wf().path}
                          language="typescript"
                          onOpenIDE={
                            props.onOpenIDE
                              ? () => props.onOpenIDE?.({ path: wf().path, line: 1 })
                              : undefined
                          }
                        />
                      </Show>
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
