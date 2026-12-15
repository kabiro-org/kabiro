import { createMemo, createSignal, For, Repeat, Show } from "solid-js";
import { type StudioAgentSummary, slugifyAgentName } from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "../../app/ui/dialog";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  type StudioWindowChrome,
  WINDOW_HEADER_TAB_CLASS,
  WINDOW_HEADER_TAB_INDICATOR_CLASS,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { AgentOrb } from "./agent-orb";
import { ModelCombobox } from "./model-combobox";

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
  agents: readonly StudioAgentSummary[];
  defaultModelId: string | null;
  canDevelop: boolean;
  creating: boolean;
  onOpenCreate: () => void;
  onSelectAgent: (slug: string) => void;
  onCreatePreset: (input: { name: string; description: string; instructions: string }) => void;
}) {
  const [selectedPresetSeed, setSelectedPresetSeed] = createSignal<string | null>(null);
  const activePresetSeed = () => (props.creating ? selectedPresetSeed() : null);

  function triggerPreset(preset: (typeof AGENT_STARTER_PRESETS)[number]) {
    setSelectedPresetSeed(preset.seed);
    props.onCreatePreset({
      name: t(preset.nameKey),
      description: t(preset.descKey),
      instructions: t(preset.instrKey),
    });
  }

  const remainingPresets = createMemo(() => {
    const existingNames = new Set(props.agents.map((e) => e.name.trim().toLowerCase()));
    const existingSlugs = new Set(props.agents.map((e) => e.slug));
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
        when={props.agents.length > 0}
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
              <Icon name={props.canDevelop ? "plus" : "agent"} />
              <span>
                {props.canDevelop
                  ? t("desktop.agentsNewAgent")
                  : t("desktop.agentsRequestNewAgent")}
              </span>
            </Button>

            <Show when={props.canDevelop}>
              <div class="grid w-full divide-y divide-line-subtle border-y border-line-subtle text-left">
                <For each={AGENT_STARTER_PRESETS}>
                  {(preset) => {
                    const isCreatingThis = () =>
                      props.creating && activePresetSeed() === preset.seed;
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
            </Show>
          </div>
        }
      >
        <div class="hidden grid-cols-[minmax(0,2.2fr)_180px_130px_90px_148px] items-center gap-4 border-b border-line-subtle px-5 py-2 text-[10.5px] font-semibold tracking-wider text-ink-faint uppercase md:grid">
          <span>{t("desktop.agentsColAgent")}</span>
          <span>{t("common.model")}</span>
          <span>{t("desktop.agentsNavToolsAndMcps")}</span>
          <span>{t("common.tests")}</span>
          <span class="text-right">{t("desktop.agentsColStatus")}</span>
        </div>

        <div class="divide-y divide-line-subtle border-b border-line-subtle">
          <For each={props.agents}>
            {(agent) => (
              <button
                type="button"
                class="group grid w-full cursor-pointer grid-cols-1 items-center gap-2 border-0 bg-transparent px-5 py-3.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] md:grid-cols-[minmax(0,2.2fr)_180px_130px_90px_148px] md:gap-4"
                onClick={() => props.onSelectAgent(agent.slug)}
              >
                <div class="flex min-w-0 items-center gap-3">
                  <AgentOrb seed={agent.slug} size={28} />
                  <div class="grid min-w-0 gap-0.5">
                    <div class="flex items-center gap-2">
                      <h3 class="m-0 truncate font-sans text-sm font-semibold text-ink">
                        {agent.name}
                      </h3>
                      <Show when={agent.runtime}>
                        {(rt) => {
                          const adapter = rt();
                          return (
                            <span class="hidden flex-none rounded-pill border border-line-subtle bg-card px-1.5 py-0.5 font-mono text-[10px] text-ink-muted lg:inline">
                              {adapter.kind === "http" ? `HTTP · ${adapter.app}` : "CLI"}
                            </span>
                          );
                        }}
                      </Show>
                      <Show
                        when={
                          !agent.runtime && agent.mastraRoot && agent.mastraRoot !== "src/mastra"
                        }
                      >
                        <span class="hidden truncate font-mono text-[10.5px] text-ink-faint lg:inline">
                          {agent.mastraRoot}
                        </span>
                      </Show>
                    </div>
                    <p class="m-0 line-clamp-1 text-xs text-ink-muted">
                      {agent.description || agent.instructions.slice(0, 120)}
                    </p>
                  </div>
                </div>

                <div class="truncate font-mono text-[11.5px] text-ink-soft">
                  {agent.model || props.defaultModelId || t("common.projectDefault")}
                </div>

                <div class="text-xs text-ink-muted">
                  {formatToolsSummary(
                    agent.capabilities.tools.length,
                    agent.capabilities.mcpServers.filter((s) => s.enabled).length,
                  )}
                </div>

                <div class="font-mono text-xs tabular-nums text-ink-muted">
                  {formatTestsSummary(agent.evals.length)}
                </div>

                <div class="flex items-center justify-end gap-2">
                  <span
                    class={`whitespace-nowrap rounded-pill px-2.5 py-0.5 text-[11px] font-medium ${
                      agent.hasWorkspaceChanges
                        ? "bg-accent/70 text-river-deep"
                        : "bg-[color-mix(in_srgb,var(--color-success)_16%,transparent)] text-ink"
                    }`}
                  >
                    {agent.hasWorkspaceChanges
                      ? t("desktop.agentsStatusModified")
                      : t("desktop.agentsStatusLive")}
                  </span>
                </div>
              </button>
            )}
          </For>
        </div>

        <Show when={props.canDevelop && props.agents.length > 0 && props.agents.length < 4}>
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

export function ScaffoldAgentDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  creating: boolean;
  repoTargetFolders: readonly string[];
  defaultModelId: string | null;
  availableModels: readonly string[];
  configuredEnvKeys: readonly string[];
  onOpenSettings?: (() => void) | undefined;
  onSubmit: (input: {
    name: string;
    description: string;
    instructions: string;
    targetFolder?: string | undefined;
    model?: string | undefined;
  }) => void;
}) {
  const [name, setName] = createSignal(() => {
    void props.open;
    return "";
  });
  const [description, setDescription] = createSignal(() => {
    void props.open;
    return "";
  });
  const [instructions, setInstructions] = createSignal(() => {
    void props.open;
    return "";
  });
  const [targetFolder, setTargetFolder] = createSignal(() => {
    void props.open;
    return "";
  });
  const [model, setModel] = createSignal(() => {
    void props.open;
    return "";
  });

  const defaultModelLabel = () =>
    props.defaultModelId
      ? t("desktop.agentsFieldModelDefault", { model: props.defaultModelId ?? "" })
      : t("common.projectDefault");

  function handleSubmit(e: Event) {
    e.preventDefault();
    if (!name().trim() || props.creating) return;
    props.onSubmit({
      name: name().trim(),
      description: description().trim(),
      instructions: instructions().trim(),
      ...(targetFolder() ? { targetFolder: targetFolder() } : {}),
      ...(model().trim() ? { model: model().trim() } : {}),
    });
  }

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogBackdrop />
      <DialogContent class="max-w-lg">
        <div class="flex items-center justify-between gap-3">
          <DialogTitle>{t("desktop.agentsNewAgent")}</DialogTitle>
          <DialogClose class="quiet-button size-7 p-0">
            <Icon name="close" />
          </DialogClose>
        </div>
        <p class="m-0 mt-1.5 text-xs leading-relaxed text-ink-muted">
          {t("desktop.agentsScaffoldDesc")}
        </p>

        <form class="mt-4 grid gap-3" onSubmit={handleSubmit}>
          <div class="grid gap-1">
            <label for="scaffold-agent-name" class="text-[11px] font-medium text-ink-soft">
              {t("common.name")}
            </label>
            <Input
              id="scaffold-agent-name"
              class="h-8.5 text-xs"
              placeholder={t("desktop.agentsStarterSupportName")}
              value={name()}
              onValueChange={setName}
            />
          </div>
          <div class="grid gap-1">
            <label for="scaffold-agent-desc" class="text-[11px] font-medium text-ink-soft">
              {t("desktop.agentsFieldDescription")}
            </label>
            <Input
              id="scaffold-agent-desc"
              class="h-8.5 text-xs"
              placeholder={t("desktop.agentsCreateDescriptionPlaceholder")}
              value={description()}
              onValueChange={setDescription}
            />
          </div>
          <div class="grid gap-2 sm:grid-cols-2">
            <div class="grid gap-1">
              <span class="text-[11px] font-medium text-ink-soft">{t("common.model")}</span>
              <ModelCombobox
                ariaLabel={t("common.model")}
                value={model()}
                defaultModelId={props.defaultModelId}
                availableModels={props.availableModels}
                configuredEnvKeys={props.configuredEnvKeys}
                defaultLabel={defaultModelLabel()}
                onOpenSettings={props.onOpenSettings}
                onChange={setModel}
              />
            </div>
            <div class="grid gap-1">
              <span class="text-[11px] font-medium text-ink-soft">
                {t("desktop.agentsPublishTargetRoot")}
              </span>
              <ChoiceSelect
                aria-label={t("desktop.agentsPublishTargetRoot")}
                class="min-h-8.5 w-full font-mono text-xs"
                value={targetFolder()}
                options={[
                  { value: "", label: t("desktop.agentsIntegrateFolderRoot") },
                  ...props.repoTargetFolders.map((f) => ({ value: f, label: f })),
                ]}
                onChange={setTargetFolder}
              />
            </div>
          </div>
          <div class="grid gap-1">
            <label for="scaffold-agent-instructions" class="text-[11px] font-medium text-ink-soft">
              {t("desktop.agentsFieldInstructions")}
            </label>
            <Textarea
              id="scaffold-agent-instructions"
              rows={4}
              class="w-full resize-y rounded-sm border border-line-subtle bg-window p-2.5 text-xs leading-relaxed text-ink focus:border-line-accent focus:outline-none"
              placeholder={t("desktop.agentsCreateInstructionsPlaceholder")}
              value={instructions()}
              onValueChange={setInstructions}
            />
          </div>
          <div class="mt-2 flex justify-end gap-2">
            <DialogClose class="quiet-button h-8 px-3 text-xs">{t("common.cancel")}</DialogClose>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={!name().trim() || props.creating}
            >
              <Icon name="plus" />
              <span>
                {props.creating ? t("desktop.agentsCreating") : t("desktop.agentsScaffoldSubmit")}
              </span>
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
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
  toolsAndFlowsCount: number;
  failedActivityCount: number;
  canDevelop: boolean;
  onSelectSection: (section: StudioSection) => void;
  onOpenCreateAgent: () => void;
  windowChrome?: StudioWindowChrome | undefined;
}) {
  // Always 3 homogeneous top-level tabs in the 42px WindowChromeBar (Q14A)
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
      label: () => t("desktop.agentsNavToolsAndFlows"),
      count: () => props.toolsAndFlowsCount,
    },
    {
      id: "activity",
      label: () => t("desktop.agentsNavActivity"),
      count: () => props.failedActivityCount,
      danger: true,
    },
  ];

  const hasCreateAction = () => props.section === "agents" && props.agentCount > 0;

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
          <Button
            variant="primary"
            size="xs"
            class="h-7 min-h-7 px-2.5 py-0 text-xs"
            onClick={props.onOpenCreateAgent}
          >
            <Icon name={props.canDevelop ? "plus" : "agent"} />
            <span>
              {props.canDevelop ? t("desktop.agentsNewAgent") : t("desktop.agentsRequestNewAgent")}
            </span>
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
