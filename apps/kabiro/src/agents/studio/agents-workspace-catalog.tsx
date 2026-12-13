import { createMemo, createSignal, For, Show } from "solid-js";
import {
  type ProjectAgentView,
  type RepoAgentSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import {
  type StudioWindowChrome,
  WINDOW_HEADER_TAB_CLASS,
  WINDOW_HEADER_TAB_INDICATOR_CLASS,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { AgentOrb } from "./agent-orb";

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
  return parts.length > 0 ? parts.join(" · ") : "—";
}

function formatTestsSummary(count: number): string {
  if (count <= 0) return "—";
  return count === 1
    ? t("desktop.agentsMetaTestsOne")
    : t("desktop.agentsMetaTestsOther", { count });
}

export function AgentsCatalogHome(props: {
  entries: readonly UnifiedAgentEntry[];
  creating: boolean;
  repoToolsCount?: number | undefined;
  mcpCount?: number | undefined;
  totalEvalsCount?: number | undefined;
  onOpenCreate: () => void;
  onSelectAgent: (key: string) => void;
  onCreatePreset: (input: { name: string; description: string; instructions: string }) => void;
}) {
  const [activePresetSeed, setActivePresetSeed] = createSignal<string | null>(null);
  createChangeEffect(
    () => props.creating,
    (busy) => {
      if (!busy) setActivePresetSeed(null);
    },
  );

  function triggerPreset(preset: (typeof AGENT_STARTER_PRESETS)[number]) {
    setActivePresetSeed(preset.seed);
    props.onCreatePreset({
      name: t(preset.nameKey),
      description: t(preset.descKey),
      instructions: t(preset.instrKey),
    });
  }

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
                {(preset) => {
                  const isCreatingThis = () => props.creating && activePresetSeed() === preset.seed;
                  return (
                    <button
                      type="button"
                      disabled={props.creating}
                      aria-busy={isCreatingThis() ? "true" : undefined}
                      class={`flex w-full cursor-pointer items-center justify-between gap-4 border-0 bg-transparent px-2 py-3.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] disabled:cursor-wait ${
                        props.creating && !isCreatingThis() ? "opacity-55" : ""
                      }`}
                      onClick={() => triggerPreset(preset)}
                    >
                      <div class="flex min-w-0 items-center gap-3">
                        <AgentOrb seed={preset.seed} size={24} />
                        <div class="grid min-w-0 gap-0.5">
                          <strong class="truncate text-sm font-medium text-ink">
                            {t(preset.nameKey)}
                          </strong>
                          <span class="truncate text-xs text-ink-muted">{t(preset.descKey)}</span>
                        </div>
                      </div>
                      <span class="flex-none text-xs font-medium text-river-deep">
                        {isCreatingThis()
                          ? t("desktop.agentsCreating")
                          : t("desktop.agentsUseTemplate")}
                      </span>
                    </button>
                  );
                }}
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

        <div class="divide-y divide-line-subtle border-b border-line-subtle">
          <For each={props.entries}>
            {(entry) => (
              <button
                type="button"
                class="group grid w-full cursor-pointer grid-cols-1 items-center gap-2 border-0 bg-transparent px-5 py-3.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] md:grid-cols-[minmax(0,2.2fr)_180px_140px_90px_96px] md:gap-4"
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
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div class="grid min-w-0 gap-0.5">
                <h3 class="m-0 font-sans text-xs font-semibold text-ink">
                  {t("desktop.agentsSparseTitle")}
                </h3>
                <p class="m-0 text-xs text-ink-muted">{t("desktop.agentsSparseSubtitle")}</p>
              </div>
              <Button variant="quiet" size="sm" onClick={props.onOpenCreate}>
                <Icon name="plus" />
                <span>{t("desktop.agentsNewAgent")}</span>
              </Button>
            </div>

            <Show when={remainingPresets().length > 0}>
              <div class="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                <For each={remainingPresets()}>
                  {(preset) => {
                    const isCreatingThis = () =>
                      props.creating && activePresetSeed() === preset.seed;
                    return (
                      <button
                        type="button"
                        disabled={props.creating}
                        aria-busy={isCreatingThis() ? "true" : undefined}
                        class={`group flex min-w-0 cursor-pointer flex-col justify-between gap-3 rounded-lg border border-line-subtle bg-card/55 px-3.5 py-3 text-left transition-colors hover:border-line-accent hover:bg-card disabled:cursor-wait ${
                          props.creating && !isCreatingThis() ? "opacity-55" : ""
                        }`}
                        onClick={() => triggerPreset(preset)}
                      >
                        <div class="flex min-w-0 items-start gap-2.5">
                          <AgentOrb seed={preset.seed} size={22} />
                          <div class="grid min-w-0 gap-0.5">
                            <strong class="truncate text-xs font-semibold text-ink">
                              {t(preset.nameKey)}
                            </strong>
                            <span class="line-clamp-2 text-[11.5px] leading-snug text-ink-muted">
                              {t(preset.descKey)}
                            </span>
                          </div>
                        </div>
                        <span class="text-[11px] font-medium text-river-deep">
                          {isCreatingThis()
                            ? t("desktop.agentsCreating")
                            : t("desktop.agentsUseTemplate")}
                        </span>
                      </button>
                    );
                  }}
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
      <WindowChromeBar
        draggable={props.windowChrome?.draggable}
        onDragStart={props.windowChrome?.onDragStart}
        onContextMenu={props.windowChrome?.onContextMenu}
        start={
          <div class="flex items-center gap-4">
            <div class="h-3.5 w-16 animate-pulse rounded-xs bg-code" />
            <div class="h-3.5 w-24 animate-pulse rounded-xs bg-code" />
            <div class="h-3.5 w-20 animate-pulse rounded-xs bg-code" />
          </div>
        }
        actions={<div class="h-7 w-24 animate-pulse rounded-sm bg-code" />}
        windowControls={
          <WindowControlCluster
            hasActions
            onSwap={props.windowChrome?.onSwap}
            onClose={props.windowChrome?.onClose}
            closeLabel={props.windowChrome?.closeLabel}
          />
        }
      />
      <div class="divide-y divide-line-subtle border-b border-line-subtle">
        <For each={[0, 1, 2]}>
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
        </For>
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
  const tabs = (): ReadonlyArray<{
    id: StudioSection;
    label: () => string;
    count: () => number;
    danger?: boolean;
  }> => [
    {
      id: "agents",
      label: () => t("desktop.agents"),
      count: () => props.agentCount,
    },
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
  ];

  const hasCreateAction = () => props.section === "agents";

  return (
    <WindowChromeBar
      draggable={props.windowChrome?.draggable}
      onDragStart={props.windowChrome?.onDragStart}
      onContextMenu={props.windowChrome?.onContextMenu}
      start={
        <>
          <span
            class="desktop-pane-icon inline-grid size-4 flex-none place-items-center text-ink-muted [&_svg]:size-[15px]"
            aria-hidden="true"
          >
            <Icon name="agents" />
          </span>
          <nav
            class="ms-1 flex h-[42px] min-w-0 items-stretch gap-4 overflow-x-auto [scrollbar-width:none]"
            aria-label={t("desktop.agents")}
          >
            <For each={tabs()}>
              {(item) => {
                const active = () => props.section === item.id;
                return (
                  <button
                    type="button"
                    aria-current={active() ? "page" : undefined}
                    class={WINDOW_HEADER_TAB_CLASS}
                    onClick={() => props.onSelectSection(item.id)}
                  >
                    <span>{item.label()}</span>
                    <Show when={item.count() > 0}>
                      <span
                        class={`font-mono text-[10.5px] tabular-nums ${
                          item.danger ? "font-semibold text-danger" : "text-ink-faint"
                        }`}
                      >
                        {item.count()}
                      </span>
                    </Show>
                    <Show when={active()}>
                      <span class={WINDOW_HEADER_TAB_INDICATOR_CLASS} />
                    </Show>
                  </button>
                );
              }}
            </For>
          </nav>
        </>
      }
      actions={
        <Show when={hasCreateAction()}>
          <Button variant="primary" size="sm" onClick={props.onOpenCreateAgent}>
            <Icon name="plus" />
            <span>{t("desktop.agentsNewAgent")}</span>
          </Button>
        </Show>
      }
      windowControls={
        <WindowControlCluster
          hasActions={hasCreateAction()}
          onSwap={props.windowChrome?.onSwap}
          onClose={props.windowChrome?.onClose}
          closeLabel={props.windowChrome?.closeLabel}
        />
      }
    />
  );
}
