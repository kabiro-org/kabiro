import { createSignal, For, Match, Show, Switch } from "solid-js";
import {
  evaluateMastraIntegrationStatus,
  type ProjectAgentMcpServer,
  type RepoToolSummary,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { SettingsScopeTabs } from "../../app/ui/settings-controls";
import { AgentOrb } from "./agent-orb";
import { CodeSnippetBlock } from "./code-snippet-block";

function ManageMcpButton(props: {
  onOpenSettings?: ((category?: "environment") => void) | undefined;
  compact?: boolean;
}) {
  return (
    <Show when={props.onOpenSettings}>
      <Button
        type="button"
        class={props.compact ? "quiet-button h-8 px-3 text-xs" : "quiet-button"}
        onClick={() => props.onOpenSettings?.("environment")}
      >
        <Icon name="settings" />
        <span>{t("desktop.agentsMcpManage")}</span>
      </Button>
    </Show>
  );
}

export type StudioAgentMcpEntry = ProjectAgentMcpServer & {
  agentId?: string | undefined;
  agentName: string;
  agentSlug: string;
};

export function ToolsAndMcpsCatalogView(props: {
  tools: readonly RepoToolSummary[];
  agentMcpServers: readonly StudioAgentMcpEntry[];
  installedMastraPackages: readonly string[];
  configuredEnvKeys: readonly string[];
  onSelectAgent?: ((slug: string) => void) | undefined;
  onBuildTool: (input?: { name: string; description: string }) => void;
  onUpdateAgentMcp?:
    | ((input: {
        agentSlug: string;
        serverId: string;
        next: ProjectAgentMcpServer | null;
      }) => Promise<void>)
    | undefined;
  onEditToolWithAI?: ((input: { title: string; prompt: string }) => void) | undefined;
  onOpenSettings?: ((category?: "environment") => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
}) {
  const [tab, setTab] = createSignal<"tools" | "mcps">("tools");
  const [selectedToolId, setSelectedToolId] = createSignal<string | undefined>(undefined);
  const [newToolOpen, setNewToolOpen] = createSignal(false);
  const [newToolName, setNewToolName] = createSignal("");
  const [newToolDesc, setNewToolDesc] = createSignal("");
  const [buildingNotice, setBuildingNotice] = createSignal("");
  const [editingKey, setEditingKey] = createSignal<string | null>(null);
  const [editName, setEditName] = createSignal("");
  const [editUrl, setEditUrl] = createSignal("");
  const [editEnv, setEditEnv] = createSignal("");
  const [savingMcp, setSavingMcp] = createSignal(false);

  const activeTool = () =>
    props.tools.find((item) => item.id === selectedToolId()) ?? props.tools[0];

  function submitNewTool(e: SubmitEvent) {
    e.preventDefault();
    const name = newToolName().trim();
    const description = newToolDesc().trim();
    if (!name) return;
    props.onBuildTool({ name, description });
    setBuildingNotice(`Building "${name}" in session…`);
    setNewToolName("");
    setNewToolDesc("");
    setNewToolOpen(false);
  }

  function startEditMcp(srv: StudioAgentMcpEntry) {
    setEditingKey(`${srv.agentSlug}:${srv.id}`);
    setEditName(srv.name);
    setEditUrl(srv.url);
    setEditEnv(srv.authEnvVar ?? "");
  }

  async function saveEditMcp(srv: StudioAgentMcpEntry) {
    if (!props.onUpdateAgentMcp || savingMcp()) return;
    const cleanName = editName().trim();
    const cleanUrl = editUrl().trim();
    const cleanEnv = editEnv().trim();
    if (!cleanName || !/^https?:\/\/\S+/i.test(cleanUrl)) return;
    if (cleanEnv && !/^[A-Z][A-Z0-9_]{1,63}$/.test(cleanEnv)) return;
    setSavingMcp(true);
    try {
      await props.onUpdateAgentMcp({
        agentSlug: srv.agentSlug,
        serverId: srv.id,
        next: {
          id: srv.id,
          name: cleanName,
          url: cleanUrl,
          ...(cleanEnv ? { authEnvVar: cleanEnv } : {}),
          enabled: srv.enabled,
        },
      });
      setEditingKey(null);
    } finally {
      setSavingMcp(false);
    }
  }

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
            <Show when={buildingNotice()}>
              {(msg) => (
                <span class="inline-flex items-center gap-1.5 rounded-pill border border-river-deep/35 bg-accent px-2.5 py-0.5 text-[11px] font-medium text-river-deep">
                  <span class="size-1.5 animate-pulse rounded-full bg-river-deep" />
                  <span>{msg()}</span>
                </span>
              )}
            </Show>
            <Show
              when={tab() === "tools"}
              fallback={<ManageMcpButton onOpenSettings={props.onOpenSettings} compact />}
            >
              <Button
                type="button"
                class="primary-button h-7.5 px-3 text-xs"
                onClick={() => setNewToolOpen((v) => !v)}
              >
                <Icon name="plus" />
                <span>{t("desktop.agentsBuildCodeTool")}</span>
              </Button>
            </Show>
          </div>
        </div>

        <Show when={tab() === "tools" && newToolOpen()}>
          <form
            class="mt-2.5 mb-1 grid gap-2.5 rounded-xl border border-line-accent/60 bg-card p-3 shadow-control"
            onSubmit={submitNewTool}
          >
            <div class="flex flex-wrap items-center gap-2">
              <Input
                class="h-8 w-56 font-mono text-xs"
                placeholder="Tool ID (e.g. check-membership)"
                value={newToolName()}
                onValueChange={setNewToolName}
              />
              <Textarea
                rows={1}
                class="min-h-8 flex-1 resize-none rounded-sm border border-line-subtle bg-window px-2.5 py-1.5 text-xs text-ink placeholder:text-ink-faint focus:border-line-accent focus:outline-none"
                placeholder="What should this tool fetch, validate, or return?"
                value={newToolDesc()}
                onValueChange={setNewToolDesc}
              />
              <Button
                type="submit"
                class="primary-button h-8 flex-none px-3.5 text-xs"
                disabled={!newToolName().trim()}
              >
                Add to session
              </Button>
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                aria-label="Close"
                onClick={() => setNewToolOpen(false)}
              >
                ×
              </button>
            </div>
          </form>
        </Show>
      </header>

      <Switch>
        <Match when={tab() === "tools"}>
          <Show
            when={props.tools.length > 0}
            fallback={
              <div class="mx-auto flex max-w-md flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
                <p class="m-0 text-sm text-ink-muted">{t("desktop.agentsToolsEmpty")}</p>
                <Button type="button" class="primary-button" onClick={() => setNewToolOpen(true)}>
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
                  <ManageMcpButton onOpenSettings={props.onOpenSettings} />
                </div>
              }
            >
              <div class="divide-y divide-line-subtle border-b border-line-subtle px-5">
                <For each={props.agentMcpServers}>
                  {(srv) => {
                    const rowKey = `${srv.agentSlug}:${srv.id}`;
                    const isEditing = () => editingKey() === rowKey;
                    const readiness = () =>
                      evaluateMastraIntegrationStatus({
                        installedPackages: props.installedMastraPackages,
                        configuredEnvKeys: props.configuredEnvKeys,
                        requiredPackages: ["@mastra/mcp"],
                        requiredEnvVars: srv.authEnvVar ? [srv.authEnvVar] : [],
                      });
                    return (
                      <article class="grid gap-2 py-3.5">
                        <Show
                          when={!isEditing()}
                          fallback={
                            <div class="grid gap-2 rounded-md border border-line-accent/60 bg-card p-3">
                              <div class="grid gap-2 sm:grid-cols-2">
                                <Input
                                  class="h-8 text-xs"
                                  placeholder={t("desktop.agentsMcpNamePlaceholder")}
                                  value={editName()}
                                  onValueChange={setEditName}
                                />
                                <Input
                                  class="h-8 font-mono text-xs"
                                  placeholder={t("desktop.agentsMcpAuthEnvPlaceholder")}
                                  value={editEnv()}
                                  onValueChange={(v) => setEditEnv(v.toUpperCase())}
                                />
                              </div>
                              <div class="flex flex-wrap items-center gap-2">
                                <Input
                                  class="h-8 flex-1 font-mono text-xs"
                                  placeholder="https://mcp.example.com/sse"
                                  value={editUrl()}
                                  onValueChange={setEditUrl}
                                />
                                <Button
                                  type="button"
                                  class="quiet-button h-8 px-3 text-xs"
                                  onClick={() => setEditingKey(null)}
                                >
                                  {t("common.cancel")}
                                </Button>
                                <Button
                                  type="button"
                                  class="primary-button h-8 px-3 text-xs"
                                  disabled={
                                    savingMcp() ||
                                    !editName().trim() ||
                                    !/^https?:\/\/\S+/i.test(editUrl().trim())
                                  }
                                  onClick={() => void saveEditMcp(srv)}
                                >
                                  {savingMcp() ? t("common.saving") : "Save"}
                                </Button>
                              </div>
                            </div>
                          }
                        >
                          <div class="flex flex-wrap items-center justify-between gap-2">
                            <div class="flex items-center gap-2.5">
                              <Show when={props.onUpdateAgentMcp}>
                                <Checkbox
                                  checked={srv.enabled}
                                  onCheckedChange={(checked) =>
                                    void props.onUpdateAgentMcp?.({
                                      agentSlug: srv.agentSlug,
                                      serverId: srv.id,
                                      next: {
                                        id: srv.id,
                                        name: srv.name,
                                        url: srv.url,
                                        ...(srv.authEnvVar ? { authEnvVar: srv.authEnvVar } : {}),
                                        enabled: Boolean(checked),
                                      },
                                    })
                                  }
                                />
                              </Show>
                              <h2 class="m-0 font-sans text-sm font-semibold text-ink">
                                {srv.name}
                              </h2>
                              <span class="inline-flex items-center gap-1 rounded-pill border border-line-subtle bg-window px-2 py-0.5 text-[10.5px] text-ink-muted">
                                <span
                                  class={`size-1.5 rounded-full ${
                                    readiness().status === "ready" && srv.enabled
                                      ? "bg-[var(--color-success)]"
                                      : "bg-[var(--color-warning)]"
                                  }`}
                                />
                                <span>
                                  {readiness().status === "ready"
                                    ? t("desktop.agentsStatusReady")
                                    : "Needs sync"}
                                </span>
                              </span>
                            </div>
                            <div class="flex items-center gap-2">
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
                              <Show when={props.onUpdateAgentMcp}>
                                <button
                                  type="button"
                                  class="cursor-pointer rounded-sm border border-line-subtle bg-window px-2 py-0.5 text-xs font-medium text-ink-muted hover:border-line-accent hover:text-ink"
                                  onClick={() => startEditMcp(srv)}
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-danger"
                                  aria-label={`Remove ${srv.name}`}
                                  onClick={() =>
                                    void props.onUpdateAgentMcp?.({
                                      agentSlug: srv.agentSlug,
                                      serverId: srv.id,
                                      next: null,
                                    })
                                  }
                                >
                                  ×
                                </button>
                              </Show>
                            </div>
                          </div>
                          <p class="m-0 pl-6 font-mono text-xs text-ink-muted">
                            {srv.url}
                            {srv.authEnvVar ? ` · ${srv.authEnvVar}` : ""}
                          </p>
                        </Show>
                      </article>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>
        </Match>
      </Switch>
    </div>
  );
}
