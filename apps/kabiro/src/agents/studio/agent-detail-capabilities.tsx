import { createMemo, createSignal, For, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import { slugifyAgentName } from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { formatBytes } from "./agent-detail-helpers";
import { useAgentDetailContext } from "./agent-detail-workbench-state";
import { AgentOrb } from "./agent-orb";
import { AGENT_STARTER_PRESETS } from "./agents-workspace-catalog";
import { CodeSnippetBlock } from "./code-snippet-block";
import { ModelCombobox } from "./model-combobox";

const REASONING_OPTIONS = [
  { value: "", key: "desktop.agentsReasoningAuto" },
  { value: "low", key: "common.low" },
  { value: "medium", key: "common.medium" },
  { value: "high", key: "common.high" },
] as const;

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

const INLINE_EDIT_BASE =
  "w-full rounded-sm border-0! bg-transparent! px-0! py-0.5! shadow-none! focus:bg-card! focus:px-2! focus:outline-none focus:ring-1 focus:ring-line-accent read-only:focus:bg-transparent! read-only:focus:px-0! read-only:focus:ring-0";
const CAP_CARD_CLASS =
  "grid min-w-0 content-start gap-2.5 rounded-lg border border-line-subtle bg-card/55 p-3.5 transition-colors data-[selected=true]:border-line-accent data-[selected=true]:bg-accent/25";
const CAP_ACTION_BTN_CLASS =
  "inline-flex h-6.5 flex-none cursor-pointer items-center gap-1 rounded-pill border border-line-subtle bg-window px-2.5 text-[11px] font-medium text-ink-soft transition-colors hover:border-line-accent hover:bg-accent/65 hover:text-river-deep [&_svg]:size-3";
const CAP_PILL_BTN_CLASS =
  "inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-window px-2 py-0.5 text-[11px] font-mono text-ink transition-colors hover:border-line-accent hover:text-river-deep data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-2.5";
const CAP_PILL_STATIC_CLASS =
  "inline-flex max-w-full items-center gap-1.5 rounded-pill border border-line-subtle/80 bg-window/75 px-2 py-0.5 text-[11px] font-mono text-ink-soft";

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

export function AgentCoreSection() {
  const ctx = useAgentDetailContext();
  const snap = () => ctx.detail.snapshot;
  const isBrandNew = () => !ctx.detail.agent && !ctx.detail.repoAgent;
  const isReadOnly = () => !snap().canPublishToRepo;
  const updateField = (field: "name" | "description" | "instructions") => (value: string) => {
    if (isReadOnly()) return;
    ctx.draft.setField(field, value);
    ctx.draft.scheduleAutosave();
  };

  return (
    <div id="agent-section-core" class="grid gap-5">
      <div class="flex min-w-0 items-start gap-3.5">
        <AgentOrb
          seed={slugifyAgentName(ctx.draft.state.name || "new-agent")}
          size={40}
          class="mt-1"
        />
        <div class="grid min-w-0 flex-1 gap-1">
          <Input
            type="text"
            readonly={isReadOnly()}
            autofocus={!isReadOnly() && isBrandNew()}
            class={`${INLINE_EDIT_BASE} font-sans text-2xl font-semibold tracking-tight text-ink`}
            aria-label={t("common.name")}
            placeholder={t("desktop.agentsUntitled")}
            value={ctx.draft.state.name}
            onValueChange={updateField("name")}
          />
          <Show when={!isReadOnly() || ctx.draft.state.description.trim()}>
            <Textarea
              rows={2}
              readonly={isReadOnly()}
              class={`${INLINE_EDIT_BASE} resize-none text-sm leading-snug text-ink-muted focus:text-ink`}
              aria-label={t("desktop.agentsFieldDescription")}
              placeholder={t("desktop.agentsCreateDescriptionPlaceholder")}
              value={ctx.draft.state.description}
              onValueChange={updateField("description")}
            />
          </Show>
        </div>
      </div>

      <Show when={!isReadOnly() && isBrandNew() && !ctx.draft.state.instructions.trim()}>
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
                  ctx.draft.patch({ name, description, instructions });
                  void ctx.draft.persistNow({ name, description, instructions });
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
          <span class="flex-none text-[11px] font-medium text-ink-faint">{t("common.model")}</span>
          <div class="min-w-0 flex-1">
            <ModelCombobox
              disabled={isReadOnly()}
              ariaLabel={t("common.model")}
              value={ctx.draft.state.modelId}
              defaultModelId={snap().defaultModelId}
              availableModels={snap().availableModels}
              configuredEnvKeys={snap().configuredEnvKeys}
              defaultLabel={
                snap().defaultModelId
                  ? t("desktop.agentsFieldModelDefault", { model: snap().defaultModelId ?? "" })
                  : t("common.projectDefault")
              }
              onOpenSettings={ctx.detail.onOpenSettings}
              onChange={(next) => {
                ctx.draft.setField("modelId", next);
                void ctx.draft.persistNow({ modelId: next.trim() || null });
              }}
            />
          </div>
        </div>

        <label class="flex items-center gap-2">
          <span class="flex-none text-[11px] font-medium text-ink-faint">
            {t("desktop.agentsFieldReasoningEffort")}
          </span>
          <ChoiceSelect
            disabled={isReadOnly()}
            aria-label={t("desktop.agentsFieldReasoningEffort")}
            class="min-h-7 py-0.5 text-xs"
            value={ctx.draft.state.reasoningEffort}
            options={REASONING_OPTIONS.map((opt) => ({ value: opt.value, label: t(opt.key) }))}
            onChange={(next) => {
              const effort = next === "low" || next === "medium" || next === "high" ? next : "";
              ctx.draft.setField("reasoningEffort", effort);
              void ctx.draft.persistNow({ reasoningEffort: effort || null });
            }}
          />
        </label>

        <label
          class={`inline-flex items-center gap-2 text-xs text-ink-soft ${isReadOnly() ? "cursor-default" : "cursor-pointer"}`}
        >
          <Checkbox
            disabled={isReadOnly()}
            checked={ctx.draft.state.memoryEnabled}
            onCheckedChange={(checked) => {
              const next = Boolean(checked);
              ctx.draft.setField("memoryEnabled", next);
              void ctx.draft.persistNow({ memoryEnabled: next });
            }}
          />
          <span>{t("desktop.agentsFieldMemory")}</span>
        </label>

        <Show when={snap().mastraRoots.length > 1}>
          <label class="flex items-center gap-2">
            <span class="flex-none text-[11px] font-medium text-ink-faint">
              {t("desktop.agentsPublishTargetRoot")}
            </span>
            <ChoiceSelect
              disabled={isReadOnly()}
              aria-label={t("desktop.agentsPublishTargetRoot")}
              class="min-h-7 max-w-[170px] py-0.5 font-mono text-[11px]"
              value={ctx.draft.state.selectedMastraRoot}
              options={snap().mastraRoots.map((root) => ({ value: root, label: root }))}
              onChange={(next) => ctx.draft.setField("selectedMastraRoot", next)}
            />
          </label>
        </Show>
      </div>

      <section class="grid gap-2">
        <label
          for="agent-instructions-input"
          class="text-xs font-semibold tracking-wide text-ink-soft uppercase"
        >
          {t("desktop.agentsFieldInstructions")}
        </label>
        <Textarea
          id="agent-instructions-input"
          rows={isReadOnly() ? 8 : 11}
          readonly={isReadOnly()}
          class={`w-full rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-3.5 font-sans text-sm leading-relaxed text-ink focus:border-line-accent focus:outline-none ${isReadOnly() ? "min-h-[120px] resize-none" : "min-h-[240px] resize-y"}`}
          placeholder={t("desktop.agentsCreateInstructionsPlaceholder")}
          value={ctx.draft.state.instructions}
          onValueChange={updateField("instructions")}
        />
      </section>
    </div>
  );
}

function CapabilityItemPill(props: {
  pill: CapabilityPill;
  active: boolean;
  canRemoveDoc: boolean;
  onToggleCode: (pill: CapabilityPill) => void;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onRemoveDoc: (docId: string) => void;
}) {
  return (
    <Show
      when={Boolean(props.pill.sourceCode || (props.pill.path && props.onOpenIDE))}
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
              aria-label={t("common.removeNamed", { name: props.pill.label })}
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

export function AgentRepoInventorySection() {
  const ctx = useAgentDetailContext();
  const snap = () => ctx.detail.snapshot;
  const caps = () => ctx.draft.capabilities();
  const isDeveloper = () => snap().canPublishToRepo;
  const activeOptionKey = createMemo(() => ctx.detail.activeOptionKey);
  const [expandedPillKey, setExpandedPillKey] = createSignal<string | null>(() => {
    activeOptionKey();
    return null;
  });
  const [selectedIds, setSelectedIds] = createSignal<CapabilityCardId[]>(() => {
    activeOptionKey();
    return [];
  });
  let docInputRef: HTMLInputElement | undefined;

  const mastraRoot = () =>
    ctx.detail.repoAgent?.mastraRoot ||
    ctx.draft.state.selectedMastraRoot ||
    snap().mastraRoots[0] ||
    "src/mastra";
  const agentName = () => ctx.draft.state.name || t("desktop.agentsUntitled");
  const agentSlug = () => ctx.detail.agent?.slug ?? slugifyAgentName(agentName());
  const agentPath = () => ctx.detail.repoAgent?.path || `${mastraRoot()}/agents/${agentSlug()}`;
  const filterRoot = <T extends { mastraRoot: string }>(items: readonly T[]): readonly T[] => {
    if (snap().mastraRoots.length <= 1) return items;
    const scoped = items.filter((item) => item.mastraRoot === mastraRoot());
    return scoped.length > 0 ? scoped : items;
  };

  const repoTools = createMemo(() => filterRoot(snap().repoTools));
  const repoProcessors = createMemo(() => filterRoot(snap().repoProcessors));
  const repoScorers = createMemo(() => filterRoot(snap().repoScorers));
  const repoWorkflows = createMemo(() => filterRoot(snap().repoWorkflows));

  const capabilityCards = createMemo<CapabilityCardModel[]>(() => {
    const root = mastraRoot();
    const pkgs = snap().installedMastraPackages;
    const toolNames = new Set(repoTools().flatMap((i) => [i.id, i.name]));
    const procNames = new Set(repoProcessors().flatMap((i) => [i.id, i.name]));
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
        title: t("desktop.agentsNavToolsAndMcps"),
        description: t("desktop.agentsCapCardToolsDesc"),
        items: [
          ...repoTools().map((i) => mapRepoPill("tool", i)),
          ...caps().mcpServers.map((s) => ({
            key: `mcp:${s.id}`,
            label: s.name,
            detail: s.authEnvVar ? `${s.url} · ${s.authEnvVar}` : s.url,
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
            .filter((p) => /^@mastra\/(?:memory(?:$|[-])|pg$|libsql$)/.test(p))
            .map((p) => ({ key: `mem-pkg:${p}`, label: p })),
          ...(ctx.draft.state.memoryEnabled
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
          ...repoProcessors().map((i) => mapRepoPill("proc", i)),
          ...repoScorers().map((i) => mapRepoPill("scorer", i)),
          ...caps().guardrails.pii.map((rule) => ({ key: `pii:${rule}`, label: `PII: ${rule}` })),
          ...(caps().guardrails.promptInjection
            ? [{ key: "guard:pi", label: t("desktop.agentsCapCardGuardrailsPromptInjection") }]
            : []),
          ...caps()
            .guardrails.customProcessors.filter((n) => !procNames.has(n))
            .map((n) => ({ key: `proc-cap:${n}`, label: n })),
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
            .filter((p) => p.startsWith("@mastra/voice-"))
            .map((p) => ({ key: `voice-pkg:${p}`, label: p })),
        ],
        buildGuidance:
          "Configure Voice Mode using `@mastra/core/voice` (Gemini Live or OpenAI Realtime) and update `capabilities.json` so Live Voice connects cleanly using credentials from Project Environment.",
        requestSummary: "live voice or speech capabilities",
      },
      {
        id: "knowledge",
        title: t("desktop.agentsCapCardKnowledgeTitle"),
        description: t("desktop.agentsCapCardKnowledgeDesc"),
        items: ctx.knowledgeDocs().map((doc) => ({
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
            .channels.filter((c) => c.enabled)
            .map((c) => ({ key: `ch:${c.kind}`, label: c.kind })),
          ...caps()
            .schedules.filter((s) => s.enabled)
            .map((s) => ({ key: `cron:${s.id}`, label: s.cron, detail: s.prompt })),
          ...(caps().a2a.enabled ? [{ key: "ch:a2a", label: "A2A" }] : []),
        ],
        buildGuidance:
          "Connect a messaging channel or trigger (Slack, Microsoft Teams, Webhook, or Cron schedule), read credentials strictly from Project Environment variables, and emit OTLP traces to `KABIRO_OTEL_ENDPOINT`.",
        requestSummary: "messaging channels or scheduled triggers (Slack, Teams, webhook, cron)",
      },
      {
        id: "workflows",
        title: t("desktop.agentsCapCardWorkflowsTitle"),
        description: t("desktop.agentsCapCardWorkflowsDesc"),
        items: repoWorkflows().map((wf) => ({
          key: `wf:${wf.id}`,
          label: wf.name,
          detail: `${t("desktop.codingToolStepsOther", { count: wf.nodes.filter((n) => n.kind !== "start" && n.kind !== "end").length })} · ${wf.path}`,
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
          .flatMap((c) => c.items)
          .find((i) => i.key === key && i.sourceCode)
      : undefined;
  });
  const activeCapabilityCount = createMemo(
    () => capabilityCards().filter((c) => c.items.length > 0).length,
  );

  function buildRepoContext(): string {
    const existingFiles = [
      ...repoTools(),
      ...repoProcessors(),
      ...repoScorers(),
      ...repoWorkflows(),
    ]
      .map((i) => i.path)
      .filter(Boolean);
    return [
      `- Agent: **${agentName()}** (slug: \`${agentSlug()}\`, path: \`${agentPath()}\`)`,
      `- Mastra root: \`${mastraRoot()}\``,
      `- Installed Mastra packages: ${snap().installedMastraPackages.join(", ") || "none detected"}`,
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
    label: string;
    title: string;
    message: string;
    mode: "build" | "plan";
  }) {
    const focus: StudioFocus = {
      studio: "agents",
      kind: "agent",
      id: agentSlug(),
      label: input.label,
    };
    if (ctx.detail.onAskOrchestrator)
      ctx.detail.onAskOrchestrator({
        focus,
        message: input.message,
        mode: input.mode,
        autoSend: true,
      });
    else ctx.detail.onIntegrateWithAI({ title: input.title, prompt: input.message });
  }

  function handleCardAction(card: CapabilityCardModel) {
    if (!isDeveloper()) {
      return dispatchPrompt({
        label: `${agentName()} · ${card.title}`,
        title: `Request ${card.title}: ${agentName()}`,
        mode: "plan",
        message: `Help me create a clear product feature request Ticket to add ${card.requestSummary} for the **${agentName()}** agent. Ask me 2–3 concise product questions about the desired user experience, acceptance criteria, and any accounts or policies involved, then draft the Ticket for our engineering team.`,
      });
    }
    const verb = card.items.length > 0 ? "Configure" : "Add";
    dispatchPrompt({
      label: `${agentName()} · ${card.title}`,
      title: `${verb} ${card.title}: ${agentName()}`,
      mode: "build",
      message: [
        `${verb} **${card.title}** for **${agentName()}**.`,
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
    dispatchPrompt({
      label: `${agentName()} · ${selected.length} capabilities`,
      title: `Configure ${selected.length} capabilities: ${agentName()}`,
      mode: "build",
      message: [
        `Configure these ${selected.length} capabilities together for **${agentName()}**: ${selected.map((c) => c.title).join(", ")}.`,
        "",
        "Repository context:",
        buildRepoContext(),
        "",
        "Selected capabilities:",
        ...selected.map((card, i) => `${i + 1}. **${card.title}**: ${card.buildGuidance}`),
        "",
        ...(selected.some((c) => c.id === "memory")
          ? [
              "Note: Since Memory is selected, include PostgreSQL in `.kabiro/actor-template.json` if persistent DB storage is needed.",
            ]
          : []),
        "Inspect the repository and Mastra docs once, present **one consolidated question form** for the selected capabilities (only for real product choices), wire everything cleanly with env-based secrets and OTLP tracing, and verify typecheck and tests pass.",
      ].join("\n"),
    });
    setSelectedIds([]);
  }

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
          void ctx.repoActions.handleFileUpload(e.currentTarget.files?.[0]);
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
            disabled={ctx.repoActions.busy.uploading}
            class="quiet-button inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-pill px-2.5 py-1 text-xs font-medium disabled:opacity-50 [&_svg]:size-3.5"
            onClick={() => docInputRef?.click()}
          >
            <Icon name="attachment" />
            <span>
              {t(
                ctx.repoActions.busy.uploading
                  ? "desktop.agentsKnowledgeUploading"
                  : "desktop.agentsKnowledgeUpload",
              )}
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
                        onCheckedChange={() =>
                          setSelectedIds((prev) =>
                            prev.includes(card.id)
                              ? prev.filter((i) => i !== card.id)
                              : [...prev, card.id],
                          )
                        }
                      />
                    </Show>
                    <div class="grid min-w-0 gap-0.5">
                      <span class="truncate text-xs font-semibold text-ink">{card.title}</span>
                      <span class="inline-flex items-center gap-1.5 text-[11px] text-ink-muted">
                        <span
                          class={`size-1.5 flex-none rounded-full ${active() ? "bg-[var(--color-success)]" : "bg-ink-faint/60"}`}
                        />
                        <span>
                          {active()
                            ? t("desktop.agentsCapStatusActive", { count: card.items.length })
                            : t("common.notConfigured")}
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
                      {t(
                        isDeveloper()
                          ? active()
                            ? "desktop.agentsTabConfigure"
                            : "common.add"
                          : "desktop.agentsCapActionRequest",
                      )}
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
                          canRemoveDoc={Boolean(ctx.detail.agent && isDeveloper())}
                          onToggleCode={(item) =>
                            setExpandedPillKey((cur) => (cur === item.key ? null : item.key))
                          }
                          onOpenIDE={ctx.detail.onOpenIDE}
                          onRemoveDoc={(docId) => void ctx.repoActions.removeKnowledge(docId)}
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
                  ctx.detail.onOpenIDE && pill().path
                    ? () => {
                        const target = pill().path;
                        if (target) ctx.detail.onOpenIDE?.({ path: target });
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
