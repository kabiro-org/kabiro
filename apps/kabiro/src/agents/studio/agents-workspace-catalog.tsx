import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, Repeat, Show, Switch } from "solid-js";
import {
  type ProjectAgentMcpServer,
  type ProjectAgentView,
  type RepoAgentSummary,
  type RepoToolSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { SettingsScopeTabs } from "../../app/ui/settings-controls";
import {
  type StudioWindowChrome,
  WINDOW_HEADER_TAB_CLASS,
  WINDOW_HEADER_TAB_INDICATOR_CLASS,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { AgentOrb } from "./agent-orb";
import { CodeSnippetBlock } from "./code-snippet-block";

export const STUDIO_ROW_HOVER =
  "transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]";
export const STUDIO_LIST_DIVIDER = "divide-y divide-line-subtle border-b border-line-subtle";
export const STUDIO_INLINE_BTN =
  "inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 py-1 text-xs font-medium text-ink-soft transition-colors hover:bg-code hover:text-ink disabled:opacity-50";

export const statusDotColor = (status: string) =>
  status === "pass" || status === "ok"
    ? "bg-[var(--color-success)]"
    : status === "fail" || status === "error"
      ? "bg-[var(--color-danger)]"
      : "bg-ink-faint";

export function StudioErrorBanner(props: { message: string }) {
  return (
    <Show when={props.message}>
      {(msg) => (
        <div
          class="border-b border-[color-mix(in_srgb,var(--color-danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] px-5 py-2 text-xs text-ink"
          role="alert"
        >
          {msg()}
        </div>
      )}
    </Show>
  );
}

export function StudioChromeHeader(props: {
  windowChrome?: StudioWindowChrome | undefined;
  class?: string | undefined;
  hasActions?: boolean | undefined;
  start: JSX.Element;
  center?: JSX.Element;
  actions?: JSX.Element;
}) {
  return (
    <WindowChromeBar
      class={props.class}
      draggable={props.windowChrome?.draggable}
      onDragStart={props.windowChrome?.onDragStart}
      onContextMenu={props.windowChrome?.onContextMenu}
      start={props.start}
      center={props.center}
      actions={props.actions}
      windowControls={
        <WindowControlCluster
          hasActions={props.hasActions}
          onSwap={props.windowChrome?.onSwap}
          onClose={props.windowChrome?.onClose}
          closeLabel={props.windowChrome?.closeLabel}
        />
      }
    />
  );
}

export function StudioTabNav<T extends string>(props: {
  ariaLabel: string;
  class?: string | undefined;
  active: T;
  tabs: ReadonlyArray<{
    id: T;
    label: () => string;
    count?: () => number;
    danger?: boolean;
  }>;
  onSelect: (id: T) => void;
}) {
  return (
    <nav
      aria-label={props.ariaLabel}
      class={
        props.class ??
        "ms-1 flex h-[42px] min-w-0 items-stretch gap-4 overflow-x-auto [scrollbar-width:none]"
      }
    >
      <For each={props.tabs}>
        {(item) => {
          const isActive = () => props.active === item.id;
          return (
            <button
              type="button"
              aria-current={isActive() ? "page" : undefined}
              class={WINDOW_HEADER_TAB_CLASS}
              onClick={() => props.onSelect(item.id)}
            >
              <span>{item.label()}</span>
              <Show when={item.count !== undefined && item.count() > 0}>
                <span
                  class={`font-mono text-[10.5px] tabular-nums ${item.danger ? "font-semibold text-danger" : "text-ink-faint"}`}
                >
                  {item.count?.()}
                </span>
              </Show>
              <Show when={isActive()}>
                <span class={WINDOW_HEADER_TAB_INDICATOR_CLASS} />
              </Show>
            </button>
          );
        }}
      </For>
    </nav>
  );
}

function StudioEmptyState(props: {
  message: string;
  actionLabel?: string | undefined;
  onAction?: (() => void) | undefined;
  class?: string | undefined;
}) {
  return (
    <div
      class={
        props.class ??
        "mx-auto flex max-w-md flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center"
      }
    >
      <p class="m-0 text-sm text-ink-muted">{props.message}</p>
      <Show when={props.actionLabel && props.onAction}>
        <Button type="button" class="primary-button" onClick={() => props.onAction?.()}>
          <Icon name="plus" />
          <span>{props.actionLabel}</span>
        </Button>
      </Show>
    </div>
  );
}

export const AGENT_STARTER_PRESETS: ReadonlyArray<{
  seed: string;
  nameKey: Parameters<typeof t>[0];
  descKey: Parameters<typeof t>[0];
  instrKey: Parameters<typeof t>[0];
}> = [
  {
    seed: "customer-support-agent",
    nameKey: "desktop.agentsStarterSupportName",
    descKey: "desktop.agentsStarterSupportDesc",
    instrKey: "desktop.agentsStarterSupportInstructions",
  },
  {
    seed: "document-reviewer-jade",
    nameKey: "desktop.agentsStarterDocsName",
    descKey: "desktop.agentsStarterDocsDesc",
    instrKey: "desktop.agentsStarterDocsInstructions",
  },
  {
    seed: "daily-briefing-iris",
    nameKey: "desktop.agentsStarterBriefingName",
    descKey: "desktop.agentsStarterBriefingDesc",
    instrKey: "desktop.agentsStarterBriefingInstructions",
  },
];

export type StudioSection = "agents" | "tools" | "activity";

export type UnifiedAgentEntry = {
  key: string;
  slug: string;
  name: string;
  description: string;
  model: string | null;
  mastraRoot?: string | undefined;
  published: boolean;
  knowledgeCount: number;
  evalCount: number;
  toolCount?: number | undefined;
  mcpCount?: number | undefined;
  agent?: ProjectAgentView | undefined;
  repoAgent?: RepoAgentSummary | undefined;
};

function formatToolsSummary(toolCount: number, mcpCount: number): string {
  const parts: string[] = [];
  if (toolCount > 0) {
    parts.push(
      toolCount === 1
        ? t("desktop.agentsMetaToolsOne")
        : t("desktop.agentsMetaToolsOther", { count: toolCount }),
    );
  }
  if (mcpCount > 0) parts.push(`${mcpCount} MCP`);
  return parts.join(" · ") || "—";
}

const formatTestsSummary = (count: number) =>
  count <= 0
    ? "—"
    : count === 1
      ? t("desktop.agentsMetaTestsOne")
      : t("desktop.agentsMetaTestsOther", { count });

function StarterPresetButton(props: {
  preset: (typeof AGENT_STARTER_PRESETS)[number];
  creating: boolean;
  isCreatingThis: boolean;
  layout: "row" | "card";
  onTrigger: () => void;
}) {
  const isRow = () => props.layout === "row";
  return (
    <button
      type="button"
      disabled={props.creating}
      aria-busy={props.isCreatingThis ? "true" : undefined}
      class={`${
        isRow()
          ? `flex w-full cursor-pointer items-center justify-between gap-4 border-0 bg-transparent px-2 py-3.5 text-left ${STUDIO_ROW_HOVER}`
          : "group flex min-w-0 cursor-pointer flex-col justify-between gap-3 rounded-lg border border-line-subtle bg-card/55 px-3.5 py-3 text-left transition-colors hover:border-line-accent hover:bg-card"
      } disabled:cursor-wait ${props.creating && !props.isCreatingThis ? "opacity-55" : ""}`}
      onClick={props.onTrigger}
    >
      <div class={`flex min-w-0 ${isRow() ? "items-center gap-3" : "items-start gap-2.5"}`}>
        <AgentOrb seed={props.preset.seed} size={isRow() ? 24 : 22} />
        <div class="grid min-w-0 gap-0.5">
          <strong
            class={`truncate ${isRow() ? "text-sm font-medium" : "text-xs font-semibold"} text-ink`}
          >
            {t(props.preset.nameKey)}
          </strong>
          <span
            class={
              isRow()
                ? "truncate text-xs text-ink-muted"
                : "line-clamp-2 text-[11.5px] leading-snug text-ink-muted"
            }
          >
            {t(props.preset.descKey)}
          </span>
        </div>
      </div>
      <span class={`flex-none font-medium text-river-deep ${isRow() ? "text-xs" : "text-[11px]"}`}>
        {props.isCreatingThis ? t("desktop.agentsCreating") : t("desktop.agentsUseTemplate")}
      </span>
    </button>
  );
}

export function AgentsCatalogHome(props: {
  entries: readonly UnifiedAgentEntry[];
  creating: boolean;
  onOpenCreate: () => void;
  onSelectAgent: (key: string) => void;
  onCreatePreset: (input: { name: string; description: string; instructions: string }) => void;
}) {
  const [activePresetSeed, setActivePresetSeed] = createSignal<string | null>((prev) =>
    props.creating ? (prev ?? null) : null,
  );

  const triggerPreset = (preset: (typeof AGENT_STARTER_PRESETS)[number]) => {
    setActivePresetSeed(preset.seed);
    props.onCreatePreset({
      name: t(preset.nameKey),
      description: t(preset.descKey),
      instructions: t(preset.instrKey),
    });
  };

  const remainingPresets = createMemo(() => {
    const existingNames = new Set(props.entries.map((e) => e.name.trim().toLowerCase()));
    const existingSlugs = new Set(props.entries.map((e) => e.slug));
    return AGENT_STARTER_PRESETS.filter((preset) => {
      const presetName = t(preset.nameKey).trim();
      return (
        !existingNames.has(presetName.toLowerCase()) &&
        !existingSlugs.has(preset.seed) &&
        !existingSlugs.has(slugifyAgentName(presetName))
      );
    });
  });

  return (
    <div class="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <Show
        when={props.entries.length > 0}
        fallback={
          <div class="mx-auto flex w-full max-w-2xl flex-col items-center gap-6 px-6 py-12 text-center">
            <div class="grid gap-2">
              <h2 class="m-0 font-display text-3xl font-normal leading-tight text-ink">
                {t("desktop.agentsEmptyTitle")}
              </h2>
              <p class="m-0 mx-auto max-w-xl text-sm leading-relaxed text-ink-muted">
                {t("desktop.agentsEmptyDescription")}
              </p>
            </div>
            <Button variant="primary" size="md" class="px-5 text-xs" onClick={props.onOpenCreate}>
              <Icon name="plus" />
              <span>{t("desktop.agentsNewAgent")}</span>
            </Button>
            <div class="grid w-full divide-y divide-line-subtle border-y border-line-subtle text-left">
              <For each={AGENT_STARTER_PRESETS}>
                {(preset) => (
                  <StarterPresetButton
                    preset={preset}
                    creating={props.creating}
                    isCreatingThis={props.creating && activePresetSeed() === preset.seed}
                    layout="row"
                    onTrigger={() => triggerPreset(preset)}
                  />
                )}
              </For>
            </div>
          </div>
        }
      >
        <div class="hidden grid-cols-[minmax(0,2.2fr)_180px_140px_90px_96px] items-center gap-4 border-b border-line-subtle px-5 py-2 text-[10.5px] font-semibold tracking-wider text-ink-faint uppercase md:grid">
          <span>{t("desktop.agentsColAgent")}</span>
          <span>{t("common.model")}</span>
          <span>{t("desktop.agentsNavToolsAndMcps")}</span>
          <span>{t("common.tests")}</span>
          <span class="text-right">{t("desktop.agentsColStatus")}</span>
        </div>

        <div class={STUDIO_LIST_DIVIDER}>
          <For each={props.entries}>
            {(entry) => (
              <button
                type="button"
                class={`group grid w-full cursor-pointer grid-cols-1 items-center gap-2 border-0 bg-transparent px-5 py-3.5 text-left md:grid-cols-[minmax(0,2.2fr)_180px_140px_90px_96px] md:gap-4 ${STUDIO_ROW_HOVER}`}
                onClick={() => props.onSelectAgent(entry.key)}
              >
                <div class="flex min-w-0 items-center gap-3">
                  <AgentOrb seed={entry.slug} size={28} />
                  <div class="grid min-w-0 gap-0.5">
                    <div class="flex items-center gap-2">
                      <h3 class="m-0 truncate font-sans text-sm font-semibold text-ink">
                        {entry.name}
                      </h3>
                      <Show when={entry.mastraRoot && entry.mastraRoot !== "src/mastra"}>
                        <span class="hidden truncate font-mono text-[10.5px] text-ink-faint lg:inline">
                          {entry.mastraRoot}
                        </span>
                      </Show>
                    </div>
                    <p class="m-0 line-clamp-1 text-xs text-ink-muted">
                      {entry.description ||
                        entry.agent?.instructions.slice(0, 120) ||
                        entry.repoAgent?.instructionsPreview.slice(0, 120)}
                    </p>
                  </div>
                </div>
                <div class="truncate font-mono text-[11.5px] text-ink-soft">
                  {entry.model || t("common.projectDefault")}
                </div>
                <div class="text-xs text-ink-muted">
                  {formatToolsSummary(entry.toolCount ?? 0, entry.mcpCount ?? 0)}
                </div>
                <div class="font-mono text-xs tabular-nums text-ink-muted">
                  {formatTestsSummary(entry.evalCount)}
                </div>
                <div class="flex items-center justify-end gap-2">
                  <span
                    class={`rounded-pill px-2 py-0.5 text-[11px] font-medium ${
                      entry.published
                        ? "bg-[color-mix(in_srgb,var(--color-success)_16%,transparent)] text-ink"
                        : "bg-card-subtle text-ink-muted"
                    }`}
                  >
                    {entry.published ? t("common.published") : t("common.draft")}
                  </span>
                </div>
              </button>
            )}
          </For>
        </div>

        <Show when={props.entries.length > 0 && props.entries.length < 4}>
          <section class="grid gap-3.5 px-5 py-6">
            <div class="grid min-w-0 gap-0.5">
              <h3 class="m-0 font-sans text-xs font-semibold text-ink">
                {t("desktop.agentsSparseTitle")}
              </h3>
              <p class="m-0 text-xs text-ink-muted">{t("desktop.agentsSparseSubtitle")}</p>
            </div>
            <Show when={remainingPresets().length > 0}>
              <div class="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                <For each={remainingPresets()}>
                  {(preset) => (
                    <StarterPresetButton
                      preset={preset}
                      creating={props.creating}
                      isCreatingThis={props.creating && activePresetSeed() === preset.seed}
                      layout="card"
                      onTrigger={() => triggerPreset(preset)}
                    />
                  )}
                </For>
              </div>
            </Show>
          </section>
        </Show>
      </Show>
    </div>
  );
}

export function AgentsStudioSkeleton(props: { windowChrome?: StudioWindowChrome | undefined }) {
  return (
    <div class="flex h-full min-h-0 flex-col">
      <StudioChromeHeader
        windowChrome={props.windowChrome}
        hasActions
        start={
          <div class="flex items-center gap-4">
            <div class="h-3.5 w-16 animate-pulse rounded-xs bg-code" />
            <div class="h-3.5 w-24 animate-pulse rounded-xs bg-code" />
            <div class="h-3.5 w-20 animate-pulse rounded-xs bg-code" />
          </div>
        }
        actions={<div class="h-7 w-24 animate-pulse rounded-sm bg-code" />}
      />
      <div class={STUDIO_LIST_DIVIDER}>
        <Repeat count={3}>
          {() => (
            <div class="flex items-center justify-between gap-4 px-5 py-4">
              <div class="flex min-w-0 items-center gap-3">
                <div class="size-7 flex-none animate-pulse rounded-full bg-code" />
                <div class="grid gap-1.5">
                  <div class="h-3.5 w-40 animate-pulse rounded-xs bg-code" />
                  <div class="h-3 w-72 animate-pulse rounded-xs bg-code/70" />
                </div>
              </div>
              <div class="h-3 w-28 animate-pulse rounded-xs bg-code/70" />
            </div>
          )}
        </Repeat>
      </div>
    </div>
  );
}

export function AgentsStudioTopNav(props: {
  section: StudioSection;
  agentCount: number;
  toolsAndMcpsCount: number;
  failedActivityCount: number;
  onSelectSection: (section: StudioSection) => void;
  onOpenCreateAgent: () => void;
  windowChrome?: StudioWindowChrome | undefined;
}) {
  const hasCreateAction = () => props.section === "agents" && props.agentCount > 0;
  return (
    <StudioChromeHeader
      windowChrome={props.windowChrome}
      hasActions={hasCreateAction()}
      start={
        <>
          <span
            class="desktop-pane-icon inline-grid size-4 flex-none place-items-center text-ink-muted [&_svg]:size-[15px]"
            aria-hidden="true"
          >
            <Icon name="agents" />
          </span>
          <StudioTabNav
            ariaLabel={t("desktop.agents")}
            active={props.section}
            onSelect={props.onSelectSection}
            tabs={[
              { id: "agents", label: () => t("desktop.agents"), count: () => props.agentCount },
              {
                id: "tools",
                label: () => t("desktop.agentsNavToolsAndMcps"),
                count: () => props.toolsAndMcpsCount,
              },
              {
                id: "activity",
                label: () => t("desktop.agentsNavActivity"),
                count: () => props.failedActivityCount,
                danger: true,
              },
            ]}
          />
        </>
      }
      actions={
        <Show when={hasCreateAction()}>
          <Button
            variant="primary"
            size="xs"
            class="h-7 min-h-7 px-2.5 py-0 text-xs"
            onClick={props.onOpenCreateAgent}
          >
            <Icon name="plus" />
            <span>{t("desktop.agentsNewAgent")}</span>
          </Button>
        </Show>
      }
    />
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
            onChange={setTab}
          />
          <div class="flex items-center gap-2">
            <Show when={tab() === "mcps" && props.onOpenSettings}>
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
              onClick={tab() === "tools" ? props.onBuildTool : props.onAddMcpWithOrchestrator}
            >
              <Icon name="plus" />
              <span>
                {t(
                  tab() === "tools"
                    ? "desktop.agentsBuildCodeTool"
                    : "desktop.agentsShortcutAddToolMcp",
                )}
              </span>
            </Button>
          </div>
        </div>
      </header>

      <Switch>
        <Match when={tab() === "tools"}>
          <Show
            when={props.tools.length > 0}
            fallback={
              <StudioEmptyState
                message={t("desktop.agentsToolsEmpty")}
                actionLabel={t("desktop.agentsBuildCodeTool")}
                onAction={props.onBuildTool}
              />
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
                <StudioEmptyState
                  message={t("desktop.agentsMcpEmpty")}
                  actionLabel={t("desktop.agentsShortcutAddToolMcp")}
                  onAction={props.onAddMcpWithOrchestrator}
                />
              }
            >
              <div class={`${STUDIO_LIST_DIVIDER} px-5`}>
                <For each={props.agentMcpServers}>
                  {(srv) => (
                    <article class="grid gap-1.5 py-3.5">
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex items-center gap-2.5">
                          <span
                            class={`size-1.5 rounded-full ${srv.enabled ? "bg-[var(--color-success)]" : "bg-ink-faint"}`}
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
