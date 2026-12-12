import { diffWords } from "diff";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import {
  buildMastraWiringPrompt,
  evaluateMastraIntegrationStatus,
  MASTRA_CHANNEL_CATALOG,
  normalizeProjectAgentCapabilities,
  type ProjectAgentCapabilities,
  type ProjectAgentChannelKind,
  type ProjectAgentKnowledgeDoc,
  type ProjectAgentRevision,
  type ProjectAgentView,
  slugifyAgentName,
} from "#domain/project-agents";
import { formatTime, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { ChoiceSelect } from "../../app/ui/select";
import { formatBytes, toggleListItem } from "./agent-detail-helpers";
import type { AgentDraftState, useAgentRepoActions } from "./agent-detail-workbench-state";
import {
  CapabilityRow,
  ChannelAndVoiceExtensionRows,
  InlineMcpFormRow,
  ReadinessBadge,
  SafetyAndScheduleExtensionRows,
} from "./agent-extensions-strip";
import { AgentOrb } from "./agent-orb";
import { CodeSnippetBlock } from "./code-snippet-block";
import type { AgentStudioDetailProps } from "./agent-studio-detail";
import { AGENT_STARTER_PRESETS } from "./agents-workspace-catalog";
import { ModelCombobox } from "./model-combobox";

const MENU_GROUP_HEADING =
  "px-2.5 pt-2 pb-1 text-[10px] font-semibold tracking-wider text-ink-faint uppercase first:pt-1";
const MENU_ITEM_BTN =
  "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-ink transition-colors hover:bg-code disabled:opacity-50";

export function AgentCoreSection(props: {
  detail: AgentStudioDetailProps;
  draft: AgentDraftState;
  isBrandNew?: boolean | undefined;
  revisions: readonly ProjectAgentRevision[];
}) {
  const dp = () => props.detail;
  const draft = () => props.draft;
  const updateField = (set: (v: string) => void) => (value: string) => {
    set(value);
    draft().scheduleAutosave();
  };
  const defaultModelLabel = () =>
    dp().defaultModelId
      ? t("desktop.agentsFieldModelDefault", { model: dp().defaultModelId ?? "" })
      : t("desktop.agentsFieldModelFallback");
  const latestVersion = () => props.revisions.at(-1)?.version ?? 1;

  return (
    <div id="agent-section-core" class="grid gap-5">
      <div class="grid min-w-0 gap-1">
        <Input
          type="text"
          autofocus={props.isBrandNew}
          class="w-full rounded-sm border-0! bg-transparent! px-0! py-0.5! font-sans text-2xl font-semibold tracking-tight text-ink shadow-none! focus:bg-card! focus:px-2! focus:outline-none focus:ring-1 focus:ring-line-accent"
          aria-label={t("desktop.agentsFieldName")}
          placeholder={t("desktop.agentsUntitled")}
          value={draft().name()}
          onValueChange={updateField(draft().setName)}
        />
        <Textarea
          rows={2}
          class="w-full resize-none rounded-sm border-0! bg-transparent! px-0! py-0.5! text-sm leading-snug text-ink-muted shadow-none! focus:bg-card! focus:px-2! focus:text-ink focus:outline-none focus:ring-1 focus:ring-line-accent"
          aria-label={t("desktop.agentsFieldDescription")}
          placeholder={t("desktop.agentsCreateDescriptionPlaceholder")}
          value={draft().description()}
          onValueChange={updateField(draft().setDescription)}
        />
      </div>

      <Show when={props.isBrandNew && !draft().instructions().trim()}>
        <div class="flex flex-wrap items-center gap-1.5">
          <For each={AGENT_STARTER_PRESETS}>
            {(preset) => (
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-card px-2.5 py-1 text-xs font-medium text-ink-soft transition-colors hover:border-line-accent hover:text-ink"
                onClick={() => {
                  const name = t(preset.nameKey);
                  const description = t(preset.descKey);
                  const instructions = t(preset.instrKey);
                  draft().setName(name);
                  draft().setDescription(description);
                  draft().setInstructions(instructions);
                  void draft().persistNow(false, { instructions });
                }}
              >
                <AgentOrb seed={preset.seed} size={14} />
                <span>{t(preset.nameKey)}</span>
              </button>
            )}
          </For>
        </div>
      </Show>

      <div class="flex flex-wrap items-center gap-x-5 gap-y-2.5 border-y border-line-subtle py-2.5">
        <div class="flex min-w-[200px] flex-1 items-center gap-2">
          <span class="flex-none text-[11px] font-medium text-ink-faint">
            {t("desktop.agentsFieldModel")}
          </span>
          <div class="min-w-0 flex-1">
            <ModelCombobox
              ariaLabel={t("desktop.agentsFieldModel")}
              value={draft().modelId()}
              defaultModelId={dp().defaultModelId}
              availableModels={dp().availableModels}
              configuredEnvKeys={dp().configuredEnvKeys}
              defaultLabel={defaultModelLabel()}
              onOpenSettings={dp().onOpenSettings}
              onChange={(next) => {
                draft().setModelId(next);
                void draft().persistNow(false, { modelId: next.trim() || null });
              }}
            />
          </div>
        </div>

        <label class="flex items-center gap-2">
          <span class="flex-none text-[11px] font-medium text-ink-faint">
            {t("desktop.agentsFieldReasoningEffort")}
          </span>
          <ChoiceSelect
            aria-label={t("desktop.agentsFieldReasoningEffort")}
            class="min-h-7 py-0.5 text-xs"
            value={draft().reasoningEffort()}
            options={[
              { value: "", label: t("desktop.agentsReasoningAuto") },
              { value: "low", label: t("desktop.agentsReasoningLow") },
              { value: "medium", label: t("desktop.agentsReasoningMedium") },
              { value: "high", label: t("desktop.agentsReasoningHigh") },
            ]}
            onChange={(next) => {
              const effort = next === "low" || next === "medium" || next === "high" ? next : "";
              draft().setReasoningEffort(effort);
              void draft().persistNow(false, { reasoningEffort: effort || null });
            }}
          />
        </label>

        <label class="inline-flex cursor-pointer items-center gap-2 text-xs text-ink-soft">
          <Checkbox
            checked={draft().memoryEnabled()}
            onCheckedChange={(checked) => {
              const next = Boolean(checked);
              draft().setMemoryEnabled(next);
              void draft().persistNow(false, { memoryEnabled: next });
            }}
          />
          <span>{t("desktop.agentsFieldMemory")}</span>
        </label>

        <Show when={dp().mastraRoots.length > 1}>
          <label class="flex items-center gap-2">
            <span class="flex-none text-[11px] font-medium text-ink-faint">
              {t("desktop.agentsPublishTargetRoot")}
            </span>
            <ChoiceSelect
              aria-label={t("desktop.agentsPublishTargetRoot")}
              class="min-h-7 max-w-[170px] py-0.5 font-mono text-[11px]"
              value={draft().selectedMastraRoot()}
              options={dp().mastraRoots.map((root) => ({ value: root, label: root }))}
              onChange={(next) => draft().setSelectedMastraRoot(next)}
            />
          </label>
        </Show>
      </div>

      <section class="grid gap-2">
        <div class="flex items-center justify-between gap-2">
          <label
            for="agent-instructions-input"
            class="text-xs font-semibold tracking-wide text-ink-soft uppercase"
          >
            {t("desktop.agentsFieldInstructions")}
          </label>
          <Show when={props.revisions.length > 0}>
            <Button
              variant="ghost"
              size="xs"
              class="text-[11px] text-ink-muted"
              onClick={() => draft().setHistoryOpen((v) => !v)}
            >
              <span>{t("desktop.agentsRevisionsHeading")}</span>
              <span class="font-mono text-[10.5px] text-ink-faint">v{latestVersion()}</span>
            </Button>
          </Show>
        </div>

        <Textarea
          id="agent-instructions-input"
          rows={11}
          class="min-h-[240px] w-full resize-y rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-3.5 font-sans text-sm leading-relaxed text-ink focus:border-line-accent focus:outline-none"
          placeholder={t("desktop.agentsCreateInstructionsPlaceholder")}
          value={draft().instructions()}
          onValueChange={updateField(draft().setInstructions)}
        />

        <Show when={draft().historyOpen() && props.revisions.length > 0}>
          <div class="grid gap-1 border-y border-line-subtle py-2.5">
            <div class="flex items-center justify-between pb-1">
              <span class="text-xs font-semibold text-ink">
                {t("desktop.agentsRevisionsHeading")}
              </span>
              <Button
                variant="icon"
                size="xs"
                aria-label="Close prompt history"
                onClick={() => draft().setHistoryOpen(false)}
              >
                <Icon name="close" />
              </Button>
            </div>
            <div class="divide-y divide-line-subtle">
              <For each={props.revisions.slice().reverse().slice(0, 6)}>
                {(rev) => {
                  const diffMeta = createMemo(() => {
                    if (rev.instructions !== draft().instructions()) {
                      return {
                        label: t("desktop.agentsRevisionsDiffVsDraft", { version: rev.version }),
                        parts: diffWords(rev.instructions, draft().instructions()),
                      };
                    }
                    const idx = props.revisions.findIndex((r) => r.version === rev.version);
                    const prior = idx > 0 ? props.revisions[idx - 1] : undefined;
                    return prior && prior.instructions !== rev.instructions
                      ? {
                          label: t("desktop.agentsRevisionsDiffVsPrev", {
                            from: prior.version,
                            to: rev.version,
                          }),
                          parts: diffWords(prior.instructions, rev.instructions),
                        }
                      : null;
                  });
                  const isShowingDiff = () => draft().diffVersion() === rev.version;

                  return (
                    <div class="grid gap-1.5 py-2 text-xs">
                      <div class="flex items-center justify-between gap-2">
                        <span class="font-mono text-[11px] font-semibold text-ink">
                          v{rev.version} · {formatTime(rev.savedAt)}
                          <Show when={rev.evalTotal && rev.evalTotal > 0}>
                            <span class="ml-1.5 font-normal text-ink-muted">
                              ({rev.evalPassed ?? 0}/{rev.evalTotal})
                            </span>
                          </Show>
                        </span>
                        <div class="flex items-center gap-2">
                          <Show when={Boolean(diffMeta())}>
                            <Button
                              variant="ghost"
                              size="xs"
                              class="text-[11px]"
                              onClick={() =>
                                draft().setDiffVersion(isShowingDiff() ? null : rev.version)
                              }
                            >
                              {isShowingDiff()
                                ? t("desktop.agentsRevisionsDiffHide")
                                : t("desktop.agentsRevisionsDiffShow")}
                            </Button>
                          </Show>
                          <Button
                            variant="link"
                            size="xs"
                            class="text-[11px]"
                            onClick={() => {
                              draft().setInstructions(rev.instructions);
                              if (rev.modelId !== undefined) draft().setModelId(rev.modelId ?? "");
                              void draft().persistNow(false, {
                                instructions: rev.instructions,
                                ...(rev.modelId !== undefined
                                  ? { modelId: rev.modelId ?? null }
                                  : {}),
                              });
                            }}
                          >
                            {t("desktop.agentsRevisionsRestore")}
                          </Button>
                        </div>
                      </div>
                      <Show when={isShowingDiff() && diffMeta()}>
                        {(meta) => (
                          <div class="grid gap-1 pt-0.5">
                            <span class="font-mono text-[10.5px] text-ink-faint">
                              {meta().label}
                            </span>
                            <div class="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] px-2.5 py-2 font-sans text-xs leading-relaxed text-ink-soft">
                              <For each={meta().parts}>
                                {(part) => (
                                  <Show
                                    when={part.added || part.removed}
                                    fallback={<span>{part.value}</span>}
                                  >
                                    <span
                                      data-diff-kind={part.added ? "add" : "del"}
                                      class="rounded-[2px] px-0.5 data-[diff-kind=add]:bg-[color-mix(in_srgb,var(--color-success)_18%,transparent)] data-[diff-kind=add]:text-ink data-[diff-kind=del]:bg-[color-mix(in_srgb,var(--color-danger)_16%,transparent)] data-[diff-kind=del]:text-ink-muted data-[diff-kind=del]:line-through"
                                    >
                                      {part.value}
                                    </span>
                                  </Show>
                                )}
                              </For>
                            </div>
                          </div>
                        )}
                      </Show>
                    </div>
                  );
                }}
              </For>
            </div>
          </div>
        </Show>
      </section>
    </div>
  );
}

export function AgentCapabilitiesSection(props: {
  detail: AgentStudioDetailProps;
  draft: AgentDraftState;
  otherAgents: readonly ProjectAgentView[];
  knowledgeDocs: readonly ProjectAgentKnowledgeDoc[];
  repoActions: ReturnType<typeof useAgentRepoActions>;
}) {
  const dp = () => props.detail;
  const draft = () => props.draft;
  const caps = () => draft().capabilities();

  const [addMenuOpen, setAddMenuOpen] = createSignal(false);
  const [mcpFormOpen, setMcpFormOpen] = createSignal(false);
  const [addingSchedule, setAddingSchedule] = createSignal(false);
  const [voiceExpanded, setVoiceExpanded] = createSignal(false);
  const [expandedToolCodeId, setExpandedToolCodeId] = createSignal<string | null>(null);
  const [guardrailsOpened, setGuardrailsOpened] = createSignal(false);
  const [guardrailsExpanded, setGuardrailsExpanded] = createSignal(false);
  let docInputRef: HTMLInputElement | undefined;

  const activeOptionKey = createMemo(() => dp().activeOptionKey);
  createEffect(activeOptionKey, () => {
    setAddMenuOpen(false);
    setMcpFormOpen(false);
    setAddingSchedule(false);
    setVoiceExpanded(false);
    setExpandedToolCodeId(null);
    setGuardrailsOpened(false);
    setGuardrailsExpanded(false);
  });

  function saveCapabilities(next: ProjectAgentCapabilities) {
    const normalized = normalizeProjectAgentCapabilities(next);
    draft().setCapabilities(normalized);
    void draft().persistNow(false, { capabilities: normalized });
  }

  function patchCaps(patch: Partial<ProjectAgentCapabilities>) {
    saveCapabilities({ ...caps(), ...patch });
  }

  const activeTools = createMemo(() =>
    caps().tools.map((id) => {
      const meta = dp().repoTools.find((item) => item.id === id);
      return {
        id,
        name: meta?.name ?? id,
        description: meta?.description || meta?.path,
        path: meta?.path ?? "",
        sourceCode: meta?.sourceCode ?? "",
      };
    }),
  );
  const inactiveRepoTools = createMemo(() =>
    dp().repoTools.filter((tool) => !caps().tools.includes(tool.id)),
  );
  const activeSubAgents = createMemo(() =>
    props.otherAgents.filter((a) => draft().subAgentIds().includes(a.id)),
  );
  const inactiveSubAgents = createMemo(() =>
    props.otherAgents.filter((a) => !draft().subAgentIds().includes(a.id)),
  );
  const voiceEnabled = () => Boolean(caps().voice && caps().voice?.mode !== "off");
  const activeChannels = createMemo(() => caps().channels.filter((ch) => ch.enabled));
  const availableChannels = createMemo(() =>
    MASTRA_CHANNEL_CATALOG.filter((opt) => !activeChannels().some((c) => c.kind === opt.kind)),
  );
  const hasActiveGuardrails = () =>
    caps().guardrails.promptInjection ||
    caps().guardrails.pii.length > 0 ||
    caps().guardrails.customProcessors.length > 0 ||
    caps().scorers.length > 0;
  const showGuardrailsRow = () => hasActiveGuardrails() || guardrailsOpened();

  const activeCount = createMemo(
    () =>
      activeTools().length +
      caps().mcpServers.length +
      props.knowledgeDocs.length +
      activeSubAgents().length +
      (voiceEnabled() ? 1 : 0) +
      activeChannels().length +
      caps().schedules.length +
      (caps().a2a.enabled ? 1 : 0) +
      (hasActiveGuardrails() ? 1 : 0),
  );

  const hasVisibleRows = () =>
    activeCount() > 0 || mcpFormOpen() || addingSchedule() || guardrailsOpened();

  function enableVoice(mode: "realtime" | "composite") {
    patchCaps({
      voice:
        mode === "realtime"
          ? {
              mode: "realtime",
              provider: "google-gemini-live",
              speaker: "Aoede",
              language: "auto",
            }
          : {
              mode: "composite",
              inputProvider: "deepgram",
              outputProvider: "elevenlabs",
              speaker: "Rachel",
              language: "auto",
            },
    });
    setVoiceExpanded(true);
  }

  function addChannel(kind: ProjectAgentChannelKind) {
    const existing = caps().channels.some((c) => c.kind === kind);
    const channels = existing
      ? caps().channels.map((c) => (c.kind === kind ? { ...c, enabled: true } : c))
      : [...caps().channels, { kind, enabled: true }];
    patchCaps({ channels });
  }

  const mastraRoot = () =>
    dp().repoAgent?.mastraRoot ||
    draft().selectedMastraRoot() ||
    dp().mastraRoots[0] ||
    "src/mastra";
  const agentSlug = () => dp().agent?.slug ?? slugifyAgentName(draft().name());

  const hasToolsGroup = () =>
    mcpFormOpen() ||
    activeTools().length > 0 ||
    caps().mcpServers.length > 0 ||
    props.knowledgeDocs.length > 0 ||
    activeSubAgents().length > 0;
  const hasChannelsGroup = () =>
    voiceEnabled() || activeChannels().length > 0 || caps().a2a.enabled;
  const hasSafetyGroup = () =>
    showGuardrailsRow() || addingSchedule() || caps().schedules.length > 0;

  const extensionRowProps = () => ({
    agentName: draft().name(),
    agentSlug: agentSlug(),
    mastraRoot: mastraRoot(),
    capabilities: caps(),
    installedPackages: dp().installedMastraPackages,
    configuredEnvKeys: dp().configuredEnvKeys,
    repoProcessors: dp().repoProcessors,
    repoScorers: dp().repoScorers,
    voiceExpanded: voiceExpanded(),
    onToggleVoiceExpand: () => setVoiceExpanded((v) => !v),
    addingSchedule: addingSchedule(),
    onCloseSchedule: () => setAddingSchedule(false),
    guardrailsOpen: showGuardrailsRow(),
    guardrailsExpanded: guardrailsExpanded(),
    onToggleGuardrailsExpand: () => setGuardrailsExpanded((v) => !v),
    onCloseGuardrails: () => {
      setGuardrailsOpened(false);
      setGuardrailsExpanded(false);
    },
    onChangeCapabilities: saveCapabilities,
    onWireExtension: dp().onIntegrateWithAI,
    onOpenSettings: dp().onOpenSettings ? () => dp().onOpenSettings?.("environment") : undefined,
  });

  return (
    <section
      id="agent-section-capabilities"
      class="grid min-w-0 gap-3 border-t border-line-subtle pt-5"
    >
      <input
        ref={docInputRef}
        type="file"
        accept=".md,.markdown,.txt,.pdf,.docx,.csv,.json"
        class="sr-only"
        onChange={(e) => {
          void props.repoActions.handleFileUpload(e.currentTarget.files?.[0]);
          if (docInputRef) docInputRef.value = "";
        }}
      />

      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <h2 class="m-0 text-xs font-semibold tracking-wide text-ink-soft uppercase">
            {t("desktop.agentsCapabilitiesTitle")}
          </h2>
          <Show when={activeCount() > 0}>
            <span class="font-mono text-[11px] tabular-nums text-ink-faint">{activeCount()}</span>
          </Show>
        </div>

        <Popover open={addMenuOpen()} onOpenChange={setAddMenuOpen}>
          <PopoverTrigger
            type="button"
            class="quiet-button inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-pill px-2.5 py-1 text-xs font-medium [&_svg]:size-3.5"
          >
            <Icon name="plus" />
            <span>{t("desktop.agentsAddIntegration")}</span>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            class="z-50 grid w-64 max-h-96 gap-0.5 overflow-y-auto rounded-xl border border-line-subtle bg-card p-1.5 shadow-float"
          >
            <div class={MENU_GROUP_HEADING}>{t("desktop.agentsCapGroupTools")}</div>
            <For each={inactiveRepoTools()}>
              {(tool) => (
                <button
                  type="button"
                  class={MENU_ITEM_BTN}
                  title={tool.description || tool.path}
                  onClick={() => {
                    setAddMenuOpen(false);
                    patchCaps({ tools: toggleListItem(caps().tools, tool.id) });
                  }}
                >
                  <span class="truncate font-mono text-[11.5px]">{tool.name}</span>
                </button>
              )}
            </For>
            <button
              type="button"
              class={MENU_ITEM_BTN}
              onClick={() => {
                setAddMenuOpen(false);
                setMcpFormOpen(true);
              }}
            >
              <span>{t("desktop.agentsMcpAddToggle")}</span>
            </button>
            <button
              type="button"
              class={MENU_ITEM_BTN}
              onClick={() => {
                setAddMenuOpen(false);
                dp().onBuildCodeTool();
              }}
            >
              <span>{t("desktop.agentsCapCustomToolAdd")}</span>
            </button>

            <div class={MENU_GROUP_HEADING}>{t("desktop.agentsConfigKnowledge")}</div>
            <button
              type="button"
              class={MENU_ITEM_BTN}
              title={t("desktop.agentsKnowledgeHint")}
              disabled={props.repoActions.uploading()}
              onClick={() => {
                setAddMenuOpen(false);
                docInputRef?.click();
              }}
            >
              <span>
                {props.repoActions.uploading()
                  ? t("desktop.agentsKnowledgeUploading")
                  : t("desktop.agentsKnowledgeUpload")}
              </span>
            </button>

            <Show when={inactiveSubAgents().length > 0}>
              <div class={MENU_GROUP_HEADING}>{t("desktop.agentsCapGroupSubAgents")}</div>
              <For each={inactiveSubAgents()}>
                {(sub) => (
                  <button
                    type="button"
                    class={MENU_ITEM_BTN}
                    onClick={() => {
                      setAddMenuOpen(false);
                      const next = toggleListItem(draft().subAgentIds(), sub.id);
                      draft().setSubAgentIds(next);
                      void draft().persistNow(false, { subAgentIds: next });
                    }}
                  >
                    <span class="flex min-w-0 items-center gap-2">
                      <AgentOrb seed={sub.slug} size={14} />
                      <span class="truncate">{sub.name}</span>
                    </span>
                  </button>
                )}
              </For>
            </Show>

            <Show when={!voiceEnabled()}>
              <div class={MENU_GROUP_HEADING}>{t("desktop.agentsCapGroupVoice")}</div>
              <button
                type="button"
                class={MENU_ITEM_BTN}
                onClick={() => {
                  setAddMenuOpen(false);
                  enableVoice("realtime");
                }}
              >
                <span>{t("desktop.agentsVoiceModeRealtime")}</span>
              </button>
              <button
                type="button"
                class={MENU_ITEM_BTN}
                onClick={() => {
                  setAddMenuOpen(false);
                  enableVoice("composite");
                }}
              >
                <span>{t("desktop.agentsVoiceModeComposite")}</span>
              </button>
            </Show>

            <Show when={availableChannels().length > 0 || !caps().a2a.enabled}>
              <div class={MENU_GROUP_HEADING}>{t("desktop.agentsCapGroupChannels")}</div>
              <For each={availableChannels()}>
                {(ch) => (
                  <button
                    type="button"
                    class={MENU_ITEM_BTN}
                    onClick={() => {
                      setAddMenuOpen(false);
                      addChannel(ch.kind);
                    }}
                  >
                    <span>{ch.label}</span>
                  </button>
                )}
              </For>
              <Show when={!caps().a2a.enabled}>
                <button
                  type="button"
                  class={MENU_ITEM_BTN}
                  onClick={() => {
                    setAddMenuOpen(false);
                    patchCaps({ a2a: { enabled: true } });
                  }}
                >
                  <span>{t("desktop.agentsA2aTitle")}</span>
                </button>
              </Show>
            </Show>

            <div class={MENU_GROUP_HEADING}>{t("desktop.agentsCapGroupSchedules")}</div>
            <button
              type="button"
              class={MENU_ITEM_BTN}
              onClick={() => {
                setAddMenuOpen(false);
                setAddingSchedule(true);
              }}
            >
              <span>{t("desktop.agentsSchedulesAdd")}</span>
            </button>

            <Show when={!showGuardrailsRow()}>
              <div class={MENU_GROUP_HEADING}>{t("desktop.agentsCapGroupGuardrails")}</div>
              <button
                type="button"
                class={MENU_ITEM_BTN}
                onClick={() => {
                  setAddMenuOpen(false);
                  setGuardrailsOpened(true);
                  setGuardrailsExpanded(true);
                }}
              >
                <span>{t("desktop.agentsCapGuardrailsConfigure")}</span>
              </button>
            </Show>
          </PopoverContent>
        </Popover>
      </div>

      <Show
        when={hasVisibleRows()}
        fallback={
          <p class="m-0 py-1 text-xs leading-relaxed text-ink-muted">
            {t("desktop.agentsCapabilitiesEmpty")}
          </p>
        }
      >
        <div class="grid min-w-0 gap-4">
          <Show when={hasToolsGroup()}>
            <div class="grid min-w-0 gap-1.5">
              <span class="px-1 text-[10.5px] font-semibold tracking-wider text-ink-faint uppercase">
                {t("desktop.agentsCapSectionTools")}
              </span>
              <div class="min-w-0 divide-y divide-line-subtle overflow-visible rounded-lg border border-line-subtle bg-card/45">
                <Show when={mcpFormOpen()}>
                  <InlineMcpFormRow
                    onAdd={(entry) => {
                      patchCaps({
                        mcpServers: [...caps().mcpServers.filter((s) => s.id !== entry.id), entry],
                      });
                      setMcpFormOpen(false);
                    }}
                    onCancel={() => setMcpFormOpen(false)}
                  />
                </Show>

                <For each={activeTools()}>
                  {(tool) => {
                    const codeOpen = () => expandedToolCodeId() === tool.id;
                    return (
                      <div class="grid min-w-0">
                        <CapabilityRow
                          kind={t("desktop.agentsCapKindTool")}
                          removeLabel={`Remove ${tool.name}`}
                          onRemove={() =>
                            patchCaps({ tools: caps().tools.filter((id) => id !== tool.id) })
                          }
                          content={
                            <>
                              <span class="flex-none font-mono text-xs font-medium text-ink">
                                {tool.name}
                              </span>
                              <Show when={tool.description}>
                                {(desc) => (
                                  <span class="truncate text-xs text-ink-faint">· {desc()}</span>
                                )}
                              </Show>
                            </>
                          }
                          action={
                            <div class="flex flex-none items-center gap-1">
                              <Show when={tool.sourceCode}>
                                <button
                                  type="button"
                                  data-active={codeOpen() ? "true" : "false"}
                                  class="cursor-pointer rounded-sm border border-line-subtle bg-window px-2 py-0.5 text-[11px] font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep"
                                  onClick={() =>
                                    setExpandedToolCodeId((cur) =>
                                      cur === tool.id ? null : tool.id,
                                    )
                                  }
                                >
                                  {codeOpen()
                                    ? t("desktop.agentsToolCodeHide")
                                    : t("desktop.agentsToolCodeShow")}
                                </button>
                              </Show>
                              <Show when={dp().onOpenIDE && tool.path}>
                                <button
                                  type="button"
                                  class="inline-flex cursor-pointer items-center gap-1 rounded-sm border border-line-subtle bg-window px-2 py-0.5 text-[11px] font-medium text-ink-muted transition-colors hover:text-ink [&_svg]:size-3"
                                  onClick={() => dp().onOpenIDE?.({ path: tool.path })}
                                >
                                  <Icon name="ide" />
                                  <span>IDE</span>
                                </button>
                              </Show>
                            </div>
                          }
                        />
                        <Show when={codeOpen() && tool.sourceCode}>
                          <div class="min-w-0 max-w-full overflow-hidden border-t border-line-subtle/70 bg-window/50 px-3.5 py-2.5">
                            <CodeSnippetBlock
                              code={tool.sourceCode}
                              filePath={tool.path}
                              language="typescript"
                              onOpenIDE={
                                dp().onOpenIDE
                                  ? () => dp().onOpenIDE?.({ path: tool.path })
                                  : undefined
                              }
                            />
                          </div>
                        </Show>
                      </div>
                    );
                  }}
                </For>

                <For each={caps().mcpServers}>
                  {(srv) => {
                    const readiness = createMemo(() =>
                      evaluateMastraIntegrationStatus({
                        installedPackages: dp().installedMastraPackages,
                        configuredEnvKeys: dp().configuredEnvKeys,
                        requiredPackages: ["@mastra/mcp"],
                        requiredEnvVars: srv.authEnvVar ? [srv.authEnvVar] : [],
                      }),
                    );
                    return (
                      <CapabilityRow
                        kind={t("desktop.agentsCapKindMcp")}
                        removeLabel={`Remove ${srv.name}`}
                        onRemove={() =>
                          patchCaps({
                            mcpServers: caps().mcpServers.filter((s) => s.id !== srv.id),
                          })
                        }
                        content={
                          <>
                            <Checkbox
                              checked={srv.enabled}
                              onCheckedChange={(checked) =>
                                patchCaps({
                                  mcpServers: caps().mcpServers.map((s) =>
                                    s.id === srv.id ? { ...s, enabled: Boolean(checked) } : s,
                                  ),
                                })
                              }
                            />
                            <span class="truncate text-xs font-medium text-ink">{srv.name}</span>
                            <span class="truncate font-mono text-[11px] text-ink-faint">
                              {srv.url}
                              {srv.authEnvVar ? ` · ${srv.authEnvVar}` : ""}
                            </span>
                          </>
                        }
                        action={
                          <ReadinessBadge
                            readiness={readiness()}
                            onInstallWithAi={() =>
                              dp().onIntegrateWithAI({
                                title: `MCP server: ${srv.name}`,
                                prompt: buildMastraWiringPrompt({
                                  kind: "mcp",
                                  agentName: draft().name(),
                                  agentSlug: agentSlug(),
                                  mastraRoot: mastraRoot(),
                                  capabilities: caps(),
                                }),
                              })
                            }
                            onOpenSettings={
                              dp().onOpenSettings
                                ? () => dp().onOpenSettings?.("environment")
                                : undefined
                            }
                          />
                        }
                      />
                    );
                  }}
                </For>

                <For each={props.knowledgeDocs}>
                  {(doc) => (
                    <CapabilityRow
                      kind={t("desktop.agentsCapKindDoc")}
                      removeLabel={`Remove ${doc.name}`}
                      onRemove={
                        dp().agent
                          ? () => void props.repoActions.removeKnowledge(doc.id)
                          : undefined
                      }
                      content={
                        <>
                          <span class="truncate text-xs font-medium text-ink">{doc.name}</span>
                          <span class="flex-none font-mono text-[11px] text-ink-faint">
                            {formatBytes(doc.bytes)}
                          </span>
                        </>
                      }
                    />
                  )}
                </For>

                <For each={activeSubAgents()}>
                  {(sub) => (
                    <CapabilityRow
                      kind={t("desktop.agentsCapKindSubAgent")}
                      removeLabel={`Remove ${sub.name}`}
                      onRemove={() => {
                        const next = draft()
                          .subAgentIds()
                          .filter((id) => id !== sub.id);
                        draft().setSubAgentIds(next);
                        void draft().persistNow(false, { subAgentIds: next });
                      }}
                      content={
                        <>
                          <AgentOrb seed={sub.slug} size={16} />
                          <span class="truncate text-xs font-medium text-ink">{sub.name}</span>
                          <Show when={sub.description}>
                            <span class="truncate text-xs text-ink-faint">· {sub.description}</span>
                          </Show>
                        </>
                      }
                    />
                  )}
                </For>
              </div>
            </div>
          </Show>

          <Show when={hasChannelsGroup()}>
            <div class="grid min-w-0 gap-1.5">
              <span class="px-1 text-[10.5px] font-semibold tracking-wider text-ink-faint uppercase">
                {t("desktop.agentsCapSectionChannels")}
              </span>
              <div class="min-w-0 divide-y divide-line-subtle overflow-visible rounded-lg border border-line-subtle bg-card/45">
                <ChannelAndVoiceExtensionRows {...extensionRowProps()} />
              </div>
            </div>
          </Show>

          <Show when={hasSafetyGroup()}>
            <div class="grid min-w-0 gap-1.5">
              <span class="px-1 text-[10.5px] font-semibold tracking-wider text-ink-faint uppercase">
                {t("desktop.agentsCapSectionSafety")}
              </span>
              <div class="min-w-0 divide-y divide-line-subtle overflow-visible rounded-lg border border-line-subtle bg-card/45">
                <SafetyAndScheduleExtensionRows {...extensionRowProps()} />
              </div>
            </div>
          </Show>
        </div>
      </Show>
    </section>
  );
}
