import type { JSX } from "@solidjs/web";
import { diffWords } from "diff";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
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

const ORCHESTRATOR_CHIP_CLASS =
  "inline-flex cursor-pointer items-center gap-1 rounded-pill border border-line-subtle bg-card px-2.5 py-1 text-[11.5px] font-medium text-ink-soft transition-colors hover:border-line-accent hover:bg-accent/60 hover:text-river-deep [&_svg]:size-3";

function InventoryRow(props: { kind: string; content: JSX.Element; action?: JSX.Element }) {
  return (
    <div class="flex min-w-0 items-center justify-between gap-2.5 px-3 py-2 text-xs">
      <div class="flex min-w-0 flex-1 items-center gap-2">
        <span class="w-16 flex-none font-mono text-[10px] font-semibold tracking-wider text-ink-faint uppercase">
          {props.kind}
        </span>
        <div class="flex min-w-0 flex-1 items-center gap-1.5">{props.content}</div>
      </div>
      <Show when={props.action}>
        <div class="flex flex-none items-center gap-1">{props.action}</div>
      </Show>
    </div>
  );
}

function CodeArtifactRows(props: {
  kind: string;
  prefix: string;
  items: ReadonlyArray<{
    id: string;
    name: string;
    description: string;
    path: string;
    sourceCode: string;
  }>;
  expandedKey: string | null;
  onToggleKey: (key: string) => void;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
}) {
  return (
    <For each={props.items}>
      {(item) => {
        const key = `${props.prefix}:${item.id}`;
        const codeOpen = () => props.expandedKey === key;
        return (
          <div class="grid min-w-0">
            <InventoryRow
              kind={props.kind}
              content={
                <>
                  <span class="flex-none font-mono text-xs font-medium text-ink">{item.name}</span>
                  <Show when={item.description || item.path}>
                    <span class="truncate text-xs text-ink-faint">
                      · {item.description || item.path}
                    </span>
                  </Show>
                </>
              }
              action={
                <>
                  <Show when={item.sourceCode}>
                    <button
                      type="button"
                      data-active={codeOpen() ? "true" : "false"}
                      class="cursor-pointer rounded-sm border border-line-subtle bg-window px-2 py-0.5 text-[11px] font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep"
                      onClick={() => props.onToggleKey(key)}
                    >
                      {codeOpen()
                        ? t("desktop.agentsToolCodeHide")
                        : t("desktop.agentsToolCodeShow")}
                    </button>
                  </Show>
                  <Show when={props.onOpenIDE && item.path}>
                    <button
                      type="button"
                      class="inline-flex cursor-pointer items-center gap-1 rounded-sm border border-line-subtle bg-window px-2 py-0.5 text-[11px] font-medium text-ink-muted transition-colors hover:text-ink [&_svg]:size-3"
                      onClick={() => props.onOpenIDE?.({ path: item.path })}
                    >
                      <Icon name="ide" />
                      <span>IDE</span>
                    </button>
                  </Show>
                </>
              }
            />
            <Show when={codeOpen() && item.sourceCode}>
              <div class="min-w-0 max-w-full overflow-hidden border-t border-line-subtle/70 bg-window/50 px-3.5 py-2.5">
                <CodeSnippetBlock
                  code={item.sourceCode}
                  filePath={item.path}
                  language="typescript"
                  onOpenIDE={
                    props.onOpenIDE ? () => props.onOpenIDE?.({ path: item.path }) : undefined
                  }
                />
              </div>
            </Show>
          </div>
        );
      }}
    </For>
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
  const [expandedCodeKey, setExpandedCodeKey] = createSignal<string | null>(null);
  let docInputRef: HTMLInputElement | undefined;

  const activeOptionKey = createMemo(() => dp().activeOptionKey);
  createEffect(activeOptionKey, () => {
    setExpandedCodeKey(null);
  });

  const mastraRoot = () =>
    dp().repoAgent?.mastraRoot ||
    draft().selectedMastraRoot() ||
    dp().mastraRoots[0] ||
    "src/mastra";
  const agentName = () => draft().name() || t("desktop.agentsUntitled");
  const agentSlug = () => dp().agent?.slug ?? slugifyAgentName(agentName());

  const filterRoot = <T extends { mastraRoot: string }>(items: readonly T[]): readonly T[] => {
    if (dp().mastraRoots.length <= 1) return items;
    const root = mastraRoot();
    const scoped = items.filter((item) => item.mastraRoot === root);
    return scoped.length > 0 ? scoped : items;
  };

  const repoTools = createMemo(() => filterRoot(dp().repoTools));
  const repoProcessors = createMemo(() => filterRoot(dp().repoProcessors));
  const repoScorers = createMemo(() => filterRoot(dp().repoScorers));
  const repoWorkflows = createMemo(() => filterRoot(dp().repoWorkflows));
  const voicePackages = createMemo(() =>
    dp().installedMastraPackages.filter((pkg) => pkg.startsWith("@mastra/voice-")),
  );
  const hasVoice = () =>
    Boolean(caps().voice && caps().voice?.mode !== "off") || voicePackages().length > 0;
  const mcpServers = createMemo(() => caps().mcpServers);
  const hasMcpPackage = () => dp().installedMastraPackages.includes("@mastra/mcp");

  const inventoryCount = createMemo(
    () =>
      repoTools().length +
      repoProcessors().length +
      repoScorers().length +
      repoWorkflows().length +
      props.knowledgeDocs.length +
      (hasVoice() ? 1 : 0) +
      (mcpServers().length > 0 ? mcpServers().length : hasMcpPackage() ? 1 : 0),
  );

  function handoff(title: string, prompt: string) {
    dp().onIntegrateWithAI({ title, prompt });
  }

  const orchestratorShortcuts = () => [
    {
      label: t("desktop.agentsShortcutAddToolMcp"),
      title: `Add Tool / MCP: ${agentName()}`,
      prompt: `Add a typed Mastra tool or @mastra/mcp client for **${agentName()}** (\`${mastraRoot()}/agents/${agentSlug()}\`). Ask me which API, data source, or MCP server to connect, implement it in \`${mastraRoot()}/tools/\` or \`${mastraRoot()}/mcp.ts\` with env vars for any secrets, wire it in \`${mastraRoot()}/index.ts\`, and verify tests pass.`,
    },
    {
      label: t("desktop.agentsShortcutAddGuardrail"),
      title: `Add Guardrail: ${agentName()}`,
      prompt: `Add a Mastra input/output processor guardrail in \`${mastraRoot()}/processors/\` for **${agentName()}** (\`${agentSlug()}\`) — e.g., PII redaction, prompt-injection protection, or domain policy checks. Wire it into \`${mastraRoot()}/index.ts\` with unit tests and verify checks pass.`,
    },
    {
      label: t("desktop.agentsShortcutAddChannel"),
      title: `Add Channel: ${agentName()}`,
      prompt: `Connect a messaging channel (Slack, Microsoft Teams, or Discord) to **${agentName()}** (\`${mastraRoot()}/agents/${agentSlug()}\`). Read credentials strictly from Project Environment variables, emit OTLP traces to \`KABIRO_OTEL_ENDPOINT\`, and verify tests pass.`,
    },
    {
      label: t("desktop.agentsShortcutAddVoice"),
      title: `Add Voice: ${agentName()}`,
      prompt: `Wire Voice Mode for **${agentName()}** (\`${mastraRoot()}/agents/${agentSlug()}\`) using \`@mastra/core/voice\` (Gemini Live or OpenAI Realtime) and update \`capabilities.json\` so Agents Studio Live Voice connects using credentials from Project Environment. Verify tests pass.`,
    },
    {
      label: t("desktop.agentsShortcutAddWorkflow"),
      title: `Add Workflow / Cron: ${agentName()}`,
      prompt: `Create a Mastra workflow or scheduled job in \`${mastraRoot()}/workflows/\` for **${agentName()}** (\`${agentSlug()}\`) with typed steps, OTLP tracing to \`KABIRO_OTEL_ENDPOINT\`, and unit tests. Verify checks pass.`,
    },
  ];

  const voiceSummary = () => {
    const v = caps().voice;
    if (v && v.mode !== "off") {
      return [v.mode, v.provider || v.inputProvider, v.speaker, v.language]
        .filter(Boolean)
        .join(" · ");
    }
    return voicePackages().join(", ");
  };

  const toggleCode = (key: string) => setExpandedCodeKey((cur) => (cur === key ? null : key));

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
            {t("desktop.agentsInventoryTitle")}
          </h2>
          <Show when={inventoryCount() > 0}>
            <span class="font-mono text-[11px] tabular-nums text-ink-faint">
              {inventoryCount()}
            </span>
          </Show>
        </div>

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
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <span class="mr-0.5 text-[11px] text-ink-faint">
          {t("desktop.agentsAddViaOrchestrator")}:
        </span>
        <For each={orchestratorShortcuts()}>
          {(shortcut) => (
            <button
              type="button"
              class={ORCHESTRATOR_CHIP_CLASS}
              onClick={() => handoff(shortcut.title, shortcut.prompt)}
            >
              <Icon name="plus" />
              <span>{shortcut.label}</span>
            </button>
          )}
        </For>
      </div>

      <Show
        when={inventoryCount() > 0}
        fallback={
          <p class="m-0 py-1 text-xs leading-relaxed text-ink-muted">
            {t("desktop.agentsInventoryEmpty")}
          </p>
        }
      >
        <div class="min-w-0 divide-y divide-line-subtle overflow-hidden rounded-lg border border-line-subtle bg-card/45">
          <CodeArtifactRows
            kind={t("desktop.agentsCapKindTool")}
            prefix="tool"
            items={repoTools()}
            expandedKey={expandedCodeKey()}
            onToggleKey={toggleCode}
            onOpenIDE={dp().onOpenIDE}
          />
          <CodeArtifactRows
            kind={t("desktop.agentsCapKindProcessor")}
            prefix="proc"
            items={repoProcessors()}
            expandedKey={expandedCodeKey()}
            onToggleKey={toggleCode}
            onOpenIDE={dp().onOpenIDE}
          />
          <CodeArtifactRows
            kind={t("desktop.agentsCapKindScorer")}
            prefix="scorer"
            items={repoScorers()}
            expandedKey={expandedCodeKey()}
            onToggleKey={toggleCode}
            onOpenIDE={dp().onOpenIDE}
          />

          <For each={repoWorkflows()}>
            {(wf) => (
              <InventoryRow
                kind={t("desktop.agentsCapKindWorkflow")}
                content={
                  <>
                    <span class="flex-none font-mono text-xs font-medium text-ink">{wf.name}</span>
                    <span class="truncate text-xs text-ink-faint">
                      · {wf.nodes.filter((n) => n.kind !== "start" && n.kind !== "end").length}{" "}
                      steps · {wf.path}
                    </span>
                  </>
                }
                action={
                  <Show when={dp().onOpenIDE && wf.path}>
                    <button
                      type="button"
                      class="inline-flex cursor-pointer items-center gap-1 rounded-sm border border-line-subtle bg-window px-2 py-0.5 text-[11px] font-medium text-ink-muted transition-colors hover:text-ink [&_svg]:size-3"
                      onClick={() => dp().onOpenIDE?.({ path: wf.path })}
                    >
                      <Icon name="ide" />
                      <span>IDE</span>
                    </button>
                  </Show>
                }
              />
            )}
          </For>

          <For each={props.knowledgeDocs}>
            {(doc) => (
              <InventoryRow
                kind={t("desktop.agentsCapKindDoc")}
                content={
                  <>
                    <span class="truncate text-xs font-medium text-ink">{doc.name}</span>
                    <span class="flex-none font-mono text-[11px] text-ink-faint">
                      {formatBytes(doc.bytes)}
                    </span>
                  </>
                }
                action={
                  <Show when={dp().agent}>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                      aria-label={`Remove ${doc.name}`}
                      onClick={() => void props.repoActions.removeKnowledge(doc.id)}
                    >
                      ×
                    </button>
                  </Show>
                }
              />
            )}
          </For>

          <Show when={hasVoice()}>
            <InventoryRow
              kind={t("desktop.agentsCapKindVoice")}
              content={<span class="truncate font-mono text-xs text-ink">{voiceSummary()}</span>}
            />
          </Show>

          <For each={mcpServers()}>
            {(srv) => (
              <InventoryRow
                kind={t("desktop.agentsCapKindMcp")}
                content={
                  <>
                    <span class="flex-none text-xs font-medium text-ink">{srv.name}</span>
                    <span class="truncate font-mono text-[11px] text-ink-faint">
                      {srv.url}
                      {srv.authEnvVar ? ` · ${srv.authEnvVar}` : ""}
                    </span>
                  </>
                }
              />
            )}
          </For>
          <Show when={mcpServers().length === 0 && hasMcpPackage()}>
            <InventoryRow
              kind={t("desktop.agentsCapKindMcp")}
              content={<span class="truncate font-mono text-xs text-ink">@mastra/mcp</span>}
            />
          </Show>
        </div>
      </Show>
    </section>
  );
}
