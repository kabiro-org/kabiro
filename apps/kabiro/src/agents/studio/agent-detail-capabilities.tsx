import { diffWords } from "diff";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import {
  type ProjectAgentKnowledgeDoc,
  type ProjectAgentRevision,
  slugifyAgentName,
} from "#domain/project-agents";
import { formatTime, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { formatBytes } from "./agent-detail-helpers";
import type { AgentDraftState, useAgentRepoActions } from "./agent-detail-workbench-state";
import { AgentOrb } from "./agent-orb";
import type { AgentStudioDetailProps } from "./agent-studio-detail";
import { AGENT_STARTER_PRESETS } from "./agents-workspace-catalog";
import { CodeSnippetBlock } from "./code-snippet-block";
import { ModelCombobox } from "./model-combobox";

const REASONING_OPTIONS = [
  { value: "", key: "desktop.agentsReasoningAuto" },
  { value: "low", key: "desktop.agentsReasoningLow" },
  { value: "medium", key: "desktop.agentsReasoningMedium" },
  { value: "high", key: "desktop.agentsReasoningHigh" },
] as const;

export function AgentCoreSection(props: {
  detail: AgentStudioDetailProps;
  draft: AgentDraftState;
  isBrandNew?: boolean | undefined;
  readOnly?: boolean | undefined;
  revisions: readonly ProjectAgentRevision[];
}) {
  const dp = () => props.detail;
  const draft = () => props.draft;
  const isReadOnly = () => Boolean(props.readOnly);
  const updateField = (set: (v: string) => void) => (value: string) => {
    set(value);
    draft().scheduleAutosave();
  };
  const defaultModelLabel = () =>
    dp().defaultModelId
      ? t("desktop.agentsFieldModelDefault", { model: dp().defaultModelId ?? "" })
      : t("desktop.agentsFieldModelFallback");
  const reasoningLabel = () =>
    t(
      (
        REASONING_OPTIONS.find((opt) => opt.value === draft().reasoningEffort()) ??
        REASONING_OPTIONS[0]
      ).key,
    );
  const readOnlyMeta = () => [
    {
      label: t("desktop.agentsFieldModel"),
      value: draft().modelId() || defaultModelLabel(),
      mono: true,
    },
    { label: t("desktop.agentsFieldReasoningEffort"), value: reasoningLabel(), mono: false },
    {
      label: t("desktop.agentsFieldMemory"),
      value: t(draft().memoryEnabled() ? "common.enabled" : "common.disabled"),
      mono: false,
    },
    ...(dp().mastraRoots.length > 1
      ? [
          {
            label: t("desktop.agentsPublishTargetRoot"),
            value: draft().selectedMastraRoot(),
            mono: true,
          },
        ]
      : []),
  ];
  const latestVersion = () => props.revisions.at(-1)?.version ?? 1;

  return (
    <div id="agent-section-core" class="grid gap-5">
      <Show
        when={!isReadOnly()}
        fallback={
          <>
            <div class="grid min-w-0 gap-1">
              <h2 class="m-0 font-sans text-2xl font-semibold tracking-tight text-ink">
                {draft().name() || t("desktop.agentsUntitled")}
              </h2>
              <Show when={draft().description().trim()}>
                <p class="m-0 whitespace-pre-wrap text-sm leading-snug text-ink-muted">
                  {draft().description()}
                </p>
              </Show>
            </div>
            <div class="flex flex-wrap items-center gap-x-5 gap-y-2 border-y border-line-subtle py-2.5 text-xs">
              <For each={readOnlyMeta()}>
                {(item) => (
                  <span class="inline-flex min-w-0 items-center gap-2">
                    <span class="text-[11px] font-medium text-ink-faint">{item.label}</span>
                    <span class={item.mono ? "truncate font-mono text-ink" : "text-ink"}>
                      {item.value}
                    </span>
                  </span>
                )}
              </For>
            </div>
          </>
        }
      >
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
                    const instructions = t(preset.instrKey);
                    draft().setName(t(preset.nameKey));
                    draft().setDescription(t(preset.descKey));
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
              options={REASONING_OPTIONS.map((opt) => ({ value: opt.value, label: t(opt.key) }))}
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
      </Show>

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

        <Show
          when={!isReadOnly()}
          fallback={
            <div class="min-h-[120px] whitespace-pre-wrap break-words rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-3.5 font-sans text-sm leading-relaxed text-ink">
              {draft().instructions() || t("desktop.agentsCreateInstructionsPlaceholder")}
            </div>
          }
        >
          <Textarea
            id="agent-instructions-input"
            rows={11}
            class="min-h-[240px] w-full resize-y rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-3.5 font-sans text-sm leading-relaxed text-ink focus:border-line-accent focus:outline-none"
            placeholder={t("desktop.agentsCreateInstructionsPlaceholder")}
            value={draft().instructions()}
            onValueChange={updateField(draft().setInstructions)}
          />
        </Show>

        <Show when={draft().historyOpen() && props.revisions.length > 0}>
          <div class="grid gap-1 border-y border-line-subtle py-2.5">
            <div class="flex items-center justify-between pb-1">
              <span class="text-xs font-semibold text-ink">
                {t("desktop.agentsRevisionsHeading")}
              </span>
              <Button
                variant="icon"
                size="xs"
                aria-label={t("desktop.agentsClosePromptHistoryAria")}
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
                          <Show when={!isReadOnly()}>
                            <Button
                              variant="link"
                              size="xs"
                              class="text-[11px]"
                              onClick={() => {
                                draft().setInstructions(rev.instructions);
                                if (rev.modelId !== undefined)
                                  draft().setModelId(rev.modelId ?? "");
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
                          </Show>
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

type CapabilityCardId =
  | "tools"
  | "memory"
  | "guardrails"
  | "voice"
  | "knowledge"
  | "channels"
  | "workflows";
type CapabilityPill = {
  key: string;
  label: string;
  detail?: string | undefined;
  path?: string | undefined;
  sourceCode?: string | undefined;
  docId?: string | undefined;
};
type CapabilityCardModel = {
  id: CapabilityCardId;
  title: string;
  description: string;
  items: readonly CapabilityPill[];
  buildGuidance: string;
  requestSummary: string;
};

const CAP_CARD_CLASS =
  "grid min-w-0 content-start gap-2.5 rounded-lg border border-line-subtle bg-card/55 p-3.5 transition-colors data-[selected=true]:border-line-accent data-[selected=true]:bg-accent/25";
const CAP_ACTION_BTN_CLASS =
  "inline-flex h-6.5 flex-none cursor-pointer items-center gap-1 rounded-pill border border-line-subtle bg-window px-2.5 text-[11px] font-medium text-ink-soft transition-colors hover:border-line-accent hover:bg-accent/65 hover:text-river-deep [&_svg]:size-3";
const CAP_PILL_BTN_CLASS =
  "inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-window px-2 py-0.5 text-[11px] font-mono text-ink transition-colors hover:border-line-accent hover:text-river-deep data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-2.5";
const CAP_PILL_STATIC_CLASS =
  "inline-flex max-w-full items-center gap-1.5 rounded-pill border border-line-subtle/80 bg-window/75 px-2 py-0.5 text-[11px] font-mono text-ink-soft";

function CapabilityItemPill(props: {
  pill: CapabilityPill;
  active: boolean;
  canRemoveDoc: boolean;
  onToggleCode: (pill: CapabilityPill) => void;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onRemoveDoc: (docId: string) => void;
}) {
  const interactive = () => Boolean(props.pill.sourceCode || (props.pill.path && props.onOpenIDE));

  return (
    <Show
      when={interactive()}
      fallback={
        <span class={CAP_PILL_STATIC_CLASS} title={props.pill.detail || props.pill.label}>
          <span class="truncate">{props.pill.label}</span>
          <Show when={props.pill.detail && props.pill.docId}>
            <span class="flex-none text-[10px] text-ink-faint">{props.pill.detail}</span>
          </Show>
          <Show when={props.pill.docId && props.canRemoveDoc}>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 text-xs leading-none text-ink-faint hover:text-ink"
              aria-label={t("desktop.agentsRemoveItemAria", { name: props.pill.label })}
              onClick={() => props.pill.docId && props.onRemoveDoc(props.pill.docId)}
            >
              ×
            </button>
          </Show>
        </span>
      }
    >
      <button
        type="button"
        data-active={props.active ? "true" : "false"}
        title={props.pill.detail || props.pill.path || props.pill.label}
        class={CAP_PILL_BTN_CLASS}
        onClick={() => {
          if (props.pill.sourceCode) props.onToggleCode(props.pill);
          else if (props.pill.path) props.onOpenIDE?.({ path: props.pill.path });
        }}
      >
        <span class="truncate">{props.pill.label}</span>
        <Show when={!props.pill.sourceCode && props.pill.path}>
          <Icon name="ide" />
        </Show>
      </button>
    </Show>
  );
}

export function AgentRepoInventorySection(props: {
  detail: AgentStudioDetailProps;
  draft: AgentDraftState;
  knowledgeDocs: readonly ProjectAgentKnowledgeDoc[];
  repoActions: ReturnType<typeof useAgentRepoActions>;
}) {
  const dp = () => props.detail;
  const draft = () => props.draft;
  const caps = () => draft().capabilities();
  const isDeveloper = () => dp().canPublishToRepo;
  const [expandedPillKey, setExpandedPillKey] = createSignal<string | null>(null);
  const [selectedIds, setSelectedIds] = createSignal<CapabilityCardId[]>([]);
  let docInputRef: HTMLInputElement | undefined;

  const activeOptionKey = createMemo(() => dp().activeOptionKey);
  createEffect(activeOptionKey, () => {
    setExpandedPillKey(null);
    setSelectedIds([]);
  });

  const mastraRoot = () =>
    dp().repoAgent?.mastraRoot ||
    draft().selectedMastraRoot() ||
    dp().mastraRoots[0] ||
    "src/mastra";
  const agentName = () => draft().name() || t("desktop.agentsUntitled");
  const agentSlug = () => dp().agent?.slug ?? slugifyAgentName(agentName());
  const agentPath = () => dp().repoAgent?.path || `${mastraRoot()}/agents/${agentSlug()}`;
  const filterRoot = <T extends { mastraRoot: string }>(items: readonly T[]): readonly T[] => {
    if (dp().mastraRoots.length <= 1) return items;
    const scoped = items.filter((item) => item.mastraRoot === mastraRoot());
    return scoped.length > 0 ? scoped : items;
  };

  const repoTools = createMemo(() => filterRoot(dp().repoTools));
  const repoProcessors = createMemo(() => filterRoot(dp().repoProcessors));
  const repoScorers = createMemo(() => filterRoot(dp().repoScorers));
  const repoWorkflows = createMemo(() => filterRoot(dp().repoWorkflows));
  const mapRepoPill = (
    prefix: string,
    item: { id: string; name: string; description?: string; path: string; sourceCode?: string },
  ): CapabilityPill => ({
    key: `${prefix}:${item.id}`,
    label: item.name,
    detail: item.description || item.path,
    path: item.path,
    sourceCode: item.sourceCode,
  });

  const capabilityCards = createMemo<CapabilityCardModel[]>(() => {
    const root = mastraRoot();
    const pkgs = dp().installedMastraPackages;
    const toolNames = new Set(repoTools().flatMap((item) => [item.id, item.name]));
    const procNames = new Set(repoProcessors().flatMap((item) => [item.id, item.name]));
    const v = caps().voice;
    const voiceSummary =
      !v || v.mode === "off"
        ? ""
        : [v.mode, v.provider || v.inputProvider, v.speaker, v.language]
            .filter(Boolean)
            .join(" · ");
    return [
      {
        id: "tools",
        title: t("desktop.agentsCapCardToolsTitle"),
        description: t("desktop.agentsCapCardToolsDesc"),
        items: [
          ...repoTools().map((item) => mapRepoPill("tool", item)),
          ...caps().mcpServers.map((srv) => ({
            key: `mcp:${srv.id}`,
            label: srv.name,
            detail: srv.authEnvVar ? `${srv.url} · ${srv.authEnvVar}` : srv.url,
          })),
          ...(caps().mcpServers.length === 0 && pkgs.includes("@mastra/mcp")
            ? [{ key: "mcp:pkg", label: "@mastra/mcp" }]
            : []),
          ...caps()
            .tools.filter((id) => !toolNames.has(id))
            .map((id) => ({ key: `cap-tool:${id}`, label: id })),
        ],
        buildGuidance: `Add or update typed Mastra tools in \`${root}/tools/\` or an \`@mastra/mcp\` client in \`${root}/mcp.ts\`, wire them into \`${root}/index.ts\`, and read any auth secrets strictly from Project Environment variables.`,
        requestSummary: "tools or external integrations",
      },
      {
        id: "memory",
        title: t("desktop.agentsCapCardMemoryTitle"),
        description: t("desktop.agentsCapCardMemoryDesc"),
        items: [
          ...pkgs
            .filter((pkg) => /^@mastra\/(?:memory(?:$|[-])|pg$|libsql$)/.test(pkg))
            .map((pkg) => ({ key: `mem-pkg:${pkg}`, label: pkg })),
          ...(draft().memoryEnabled()
            ? [{ key: "mem:thread", label: t("desktop.agentsCapCardMemoryThreadPill") }]
            : []),
        ],
        buildGuidance: `Configure \`@mastra/memory\` (and \`@mastra/pg\` if persistent storage is needed — wiring PostgreSQL into \`.kabiro/actor-template.json\` and reading \`DATABASE_URL\` from Project Environment) for this agent.`,
        requestSummary: "persistent conversation memory and recall",
      },
      {
        id: "guardrails",
        title: t("desktop.agentsCapCardGuardrailsTitle"),
        description: t("desktop.agentsCapCardGuardrailsDesc"),
        items: [
          ...repoProcessors().map((item) => mapRepoPill("proc", item)),
          ...repoScorers().map((item) => mapRepoPill("scorer", item)),
          ...caps().guardrails.pii.map((rule) => ({ key: `pii:${rule}`, label: `PII: ${rule}` })),
          ...(caps().guardrails.promptInjection
            ? [{ key: "guard:pi", label: t("desktop.agentsCapCardGuardrailsPromptInjection") }]
            : []),
          ...caps()
            .guardrails.customProcessors.filter((name) => !procNames.has(name))
            .map((name) => ({ key: `proc-cap:${name}`, label: name })),
        ],
        buildGuidance: `Add or update Mastra input/output processors in \`${root}/processors/\` (e.g. PII redaction, prompt-injection defense, or domain policy guardrails), wire them in \`${root}/index.ts\`, and add unit tests.`,
        requestSummary: "safety guardrails, PII redaction, or policy checks",
      },
      {
        id: "voice",
        title: t("desktop.agentsCapCardVoiceTitle"),
        description: t("desktop.agentsCapCardVoiceDesc"),
        items: [
          ...(voiceSummary ? [{ key: "voice:cfg", label: voiceSummary }] : []),
          ...pkgs
            .filter((pkg) => pkg.startsWith("@mastra/voice-"))
            .map((pkg) => ({ key: `voice-pkg:${pkg}`, label: pkg })),
        ],
        buildGuidance: `Configure Voice Mode using \`@mastra/core/voice\` (Gemini Live or OpenAI Realtime) and update \`capabilities.json\` so Live Voice connects cleanly using credentials from Project Environment.`,
        requestSummary: "live voice or speech capabilities",
      },
      {
        id: "knowledge",
        title: t("desktop.agentsCapCardKnowledgeTitle"),
        description: t("desktop.agentsCapCardKnowledgeDesc"),
        items: props.knowledgeDocs.map((doc) => ({
          key: `doc:${doc.id}`,
          label: doc.name,
          detail: formatBytes(doc.bytes),
          docId: doc.id,
        })),
        buildGuidance: `Wire structured knowledge retrieval (RAG / vector store or knowledge MCP server) cleanly for this agent in \`${root}/\` with env-based configuration and tests.`,
        requestSummary: "knowledge sources or document retrieval",
      },
      {
        id: "channels",
        title: t("desktop.agentsCapCardChannelsTitle"),
        description: t("desktop.agentsCapCardChannelsDesc"),
        items: [
          ...caps()
            .channels.filter((ch) => ch.enabled)
            .map((ch) => ({ key: `ch:${ch.kind}`, label: ch.kind })),
          ...caps()
            .schedules.filter((s) => s.enabled)
            .map((s) => ({ key: `cron:${s.id}`, label: s.cron, detail: s.prompt })),
          ...(caps().a2a.enabled ? [{ key: "ch:a2a", label: "A2A" }] : []),
        ],
        buildGuidance: `Connect a messaging channel or trigger (Slack, Microsoft Teams, Webhook, or Cron schedule), read credentials strictly from Project Environment variables, and emit OTLP traces to \`KABIRO_OTEL_ENDPOINT\`.`,
        requestSummary: "messaging channels or scheduled triggers (Slack, Teams, webhook, cron)",
      },
      {
        id: "workflows",
        title: t("desktop.agentsCapCardWorkflowsTitle"),
        description: t("desktop.agentsCapCardWorkflowsDesc"),
        items: repoWorkflows().map((wf) => ({
          key: `wf:${wf.id}`,
          label: wf.name,
          detail: `${t("desktop.agentsCapStepsCount", { count: wf.nodes.filter((n) => n.kind !== "start" && n.kind !== "end").length })} · ${wf.path}`,
          path: wf.path,
        })),
        buildGuidance: `Create or update a typed Mastra workflow in \`${root}/workflows/\`, wire it into \`${root}/index.ts\`, emit OTLP traces to \`KABIRO_OTEL_ENDPOINT\`, and add unit tests.`,
        requestSummary: "multi-step automated workflows",
      },
    ];
  });

  const expandedPill = createMemo(() => {
    const key = expandedPillKey();
    return key
      ? capabilityCards()
          .flatMap((card) => card.items)
          .find((item) => item.key === key && item.sourceCode)
      : undefined;
  });
  const activeCapabilityCount = createMemo(
    () => capabilityCards().filter((card) => card.items.length > 0).length,
  );

  function buildRepoContext(): string {
    const pkgs = dp().installedMastraPackages.join(", ") || "none detected";
    const existingFiles = [
      ...repoTools(),
      ...repoProcessors(),
      ...repoScorers(),
      ...repoWorkflows(),
    ]
      .map((item) => item.path)
      .filter(Boolean);
    return [
      `- Agent: **${agentName()}** (slug: \`${agentSlug()}\`, path: \`${agentPath()}\`)`,
      `- Mastra root: \`${mastraRoot()}\``,
      `- Installed Mastra packages: ${pkgs}`,
      ...(existingFiles.length > 0
        ? [
            `- Existing discovered files: ${existingFiles
              .slice(0, 12)
              .map((p) => `\`${p}\``)
              .join(", ")}`,
          ]
        : []),
    ].join("\n");
  }

  function dispatchPrompt(input: {
    focus: StudioFocus;
    title: string;
    message: string;
    mode: "build" | "plan";
  }) {
    if (dp().onAskOrchestrator) {
      dp().onAskOrchestrator?.({ ...input, autoSend: true });
      return;
    }
    dp().onIntegrateWithAI({ title: input.title, prompt: input.message });
  }

  function handleCardAction(card: CapabilityCardModel) {
    const focus: StudioFocus = {
      studio: "agents",
      kind: "agent",
      id: agentSlug(),
      label: `${agentName()} · ${card.title}`,
    };
    if (!isDeveloper()) {
      dispatchPrompt({
        focus,
        title: `Request ${card.title}: ${agentName()}`,
        mode: "plan",
        message: `Help me create a clear product feature request Ticket to add ${card.requestSummary} for the **${agentName()}** agent. Ask me 2–3 concise product questions about the desired user experience, acceptance criteria, and any accounts or policies involved, then draft the Ticket for our engineering team.`,
      });
      return;
    }
    dispatchPrompt({
      focus,
      title: `${card.items.length > 0 ? "Configure" : "Add"} ${card.title}: ${agentName()}`,
      mode: "build",
      message: [
        `${card.items.length > 0 ? "Configure" : "Add"} **${card.title}** for **${agentName()}**.`,
        "",
        "Repository context:",
        buildRepoContext(),
        "",
        `Goal: ${card.buildGuidance}`,
        "Inspect the repository and Mastra docs first. Ask 1 concise question form only for real product choices, then implement cleanly and run & self-fix typecheck and tests until passing.",
      ].join("\n"),
    });
  }

  function handleBatchConfigure() {
    const selected = capabilityCards().filter((card) => selectedIds().includes(card.id));
    if (selected.length < 2) return;
    const includesMemory = selected.some((card) => card.id === "memory");
    const titles = selected.map((card) => card.title).join(", ");
    dispatchPrompt({
      focus: {
        studio: "agents",
        kind: "agent",
        id: agentSlug(),
        label: `${agentName()} · ${selected.length} capabilities`,
      },
      title: `Configure ${selected.length} capabilities: ${agentName()}`,
      mode: "build",
      message: [
        `Configure these ${selected.length} capabilities together for **${agentName()}**: ${titles}.`,
        "",
        "Repository context:",
        buildRepoContext(),
        "",
        "Selected capabilities:",
        ...selected.map((card, i) => `${i + 1}. **${card.title}**: ${card.buildGuidance}`),
        "",
        ...(includesMemory
          ? [
              "Note: Since Memory is selected, include PostgreSQL in `.kabiro/actor-template.json` if persistent DB storage is needed.",
            ]
          : []),
        "Inspect the repository and Mastra docs once, present **one consolidated question form** for the selected capabilities (only for real product choices), wire everything cleanly with env-based secrets and OTLP tracing, and verify typecheck and tests pass.",
      ].join("\n"),
    });
    setSelectedIds([]);
  }

  const toggleCardSelection = (id: CapabilityCardId) =>
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );

  return (
    <section
      id="agent-section-inventory"
      class="grid min-w-0 gap-3.5 border-t border-line-subtle pt-5"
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

      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <h2 class="m-0 text-xs font-semibold tracking-wide text-ink-soft uppercase">
            {t("desktop.agentsCapabilitiesTitle")}
          </h2>
          <span class="font-mono text-[11px] tabular-nums text-ink-faint">
            {activeCapabilityCount()}/{capabilityCards().length}
          </span>
        </div>

        <Show when={isDeveloper()}>
          <button
            type="button"
            title={t("desktop.agentsKnowledgeHint")}
            disabled={props.repoActions.uploading()}
            class="quiet-button inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-pill px-2.5 py-1 text-xs font-medium disabled:opacity-50 [&_svg]:size-3.5"
            onClick={() => docInputRef?.click()}
          >
            <Icon name="attachment" />
            <span>
              {props.repoActions.uploading()
                ? t("desktop.agentsKnowledgeUploading")
                : t("desktop.agentsKnowledgeUpload")}
            </span>
          </button>
        </Show>
      </div>

      <div class="grid min-w-0 grid-cols-1 gap-2.5 sm:grid-cols-2">
        <For each={capabilityCards()}>
          {(card) => {
            const active = () => card.items.length > 0;
            const selected = () => selectedIds().includes(card.id);
            return (
              <div
                data-capability={card.id}
                data-selected={selected() ? "true" : "false"}
                class={CAP_CARD_CLASS}
              >
                <div class="flex min-w-0 items-start justify-between gap-2">
                  <div class="flex min-w-0 items-start gap-2">
                    <Show when={isDeveloper()}>
                      <Checkbox
                        class="mt-0.5"
                        aria-label={card.title}
                        checked={selected()}
                        onCheckedChange={() => toggleCardSelection(card.id)}
                      />
                    </Show>
                    <div class="grid min-w-0 gap-0.5">
                      <span class="truncate text-xs font-semibold text-ink">{card.title}</span>
                      <span class="inline-flex items-center gap-1.5 text-[11px] text-ink-muted">
                        <span
                          class={`size-1.5 flex-none rounded-full ${
                            active() ? "bg-[var(--color-success)]" : "bg-ink-faint/60"
                          }`}
                        />
                        <span>
                          {active()
                            ? t("desktop.agentsCapStatusActive", { count: card.items.length })
                            : t("desktop.agentsCapStatusNotConfigured")}
                        </span>
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    class={CAP_ACTION_BTN_CLASS}
                    onClick={() => handleCardAction(card)}
                  >
                    <Show when={isDeveloper() && !active()}>
                      <Icon name="plus" />
                    </Show>
                    <span>
                      {isDeveloper()
                        ? active()
                          ? t("desktop.agentsCapActionConfigure")
                          : t("desktop.agentsCapActionAdd")
                        : t("desktop.agentsCapActionRequest")}
                    </span>
                  </button>
                </div>

                <Show
                  when={active()}
                  fallback={
                    <p class="m-0 text-[11.5px] leading-snug text-ink-muted">{card.description}</p>
                  }
                >
                  <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                    <For each={card.items}>
                      {(pill) => (
                        <CapabilityItemPill
                          pill={pill}
                          active={expandedPillKey() === pill.key}
                          canRemoveDoc={Boolean(dp().agent && isDeveloper())}
                          onToggleCode={(item) =>
                            setExpandedPillKey((cur) => (cur === item.key ? null : item.key))
                          }
                          onOpenIDE={dp().onOpenIDE}
                          onRemoveDoc={(docId) => void props.repoActions.removeKnowledge(docId)}
                        />
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            );
          }}
        </For>
      </div>

      <Show when={expandedPill()}>
        {(pill) => (
          <div class="min-w-0 overflow-hidden rounded-lg border border-line-subtle bg-window/70">
            <div class="flex items-center justify-between gap-2 border-b border-line-subtle px-3 py-1.5 text-xs">
              <span class="truncate font-mono font-medium text-ink">
                {pill().label}
                <Show when={pill().path}>
                  <span class="ml-2 font-normal text-ink-faint">{pill().path}</span>
                </Show>
              </span>
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-ink-muted hover:text-ink"
                onClick={() => setExpandedPillKey(null)}
              >
                {t("desktop.agentsToolCodeHide")}
              </button>
            </div>
            <div class="p-3">
              <CodeSnippetBlock
                code={pill().sourceCode ?? ""}
                filePath={pill().path}
                language="typescript"
                onOpenIDE={
                  dp().onOpenIDE && pill().path
                    ? () => {
                        const target = pill().path;
                        if (target) dp().onOpenIDE?.({ path: target });
                      }
                    : undefined
                }
              />
            </div>
          </div>
        )}
      </Show>

      <Show when={isDeveloper() && selectedIds().length >= 2}>
        <div class="sticky bottom-2 z-10 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-accent bg-card/95 px-3.5 py-2 shadow-float backdrop-blur-md">
          <span class="text-xs font-medium text-ink">
            {t("desktop.agentsCapBatchSelected", { count: selectedIds().length })}
          </span>
          <div class="flex items-center gap-1.5">
            <Button
              type="button"
              class="primary-button h-7 px-3 text-xs"
              onClick={handleBatchConfigure}
            >
              {t("desktop.agentsCapBatchConfigure")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              class="h-7 px-2.5 text-xs text-ink-muted hover:text-ink"
              onClick={() => setSelectedIds([])}
            >
              {t("desktop.agentsCapBatchClear")}
            </Button>
          </div>
        </div>
      </Show>
    </section>
  );
}
