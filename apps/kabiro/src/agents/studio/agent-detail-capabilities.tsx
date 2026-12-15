import { createMemo, createSignal, For, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Textarea } from "../../app/ui/input";
import { formatBytes } from "./agent-detail-helpers";
import { useAgentDetailContext } from "./agent-detail-workbench-state";
import { AgentOrb } from "./agent-orb";
import { CodeSnippetBlock } from "./code-snippet-block";

export function AgentCoreSection() {
  const ctx = useAgentDetailContext();
  const dp = () => ctx.detail;
  const agent = () => dp().agent;
  const instr = () => ctx.instr;
  const canEditInstructions = () => Boolean(agent().instructionsPath && dp().canContribute);
  const savesToWorkspace = () => dp().canDevelop && dp().workspaceAwake;

  const runtimeLabel = () => {
    const rt = agent().runtime;
    if (rt?.kind === "http") return `HTTP · ${rt.app}${rt.chatPath}`;
    if (rt?.kind === "command") return `CLI · ${rt.command.slice(0, 2).join(" ")}`;
    return agent().source === "manifest" ? ".kabiro/agents.json" : "Mastra";
  };

  return (
    <div id="agent-section-core" class="grid gap-5">
      <div class="flex min-w-0 items-start justify-between gap-4">
        <div class="flex min-w-0 items-start gap-3.5">
          <AgentOrb seed={agent().slug} size={40} class="mt-0.5 flex-none" />
          <div class="grid min-w-0 gap-1">
            <h2 class="m-0 truncate font-sans text-2xl font-semibold tracking-tight text-ink">
              {agent().name}
            </h2>
            <Show when={agent().description}>
              <p class="m-0 text-sm leading-snug text-ink-muted">{agent().description}</p>
            </Show>
          </div>
        </div>
        <Show when={dp().onOpenIDE}>
          <button
            type="button"
            class="inline-flex flex-none cursor-pointer items-center gap-1.5 rounded-sm border border-line-subtle bg-window px-2.5 py-1 font-mono text-[11px] text-ink-muted transition-colors hover:border-line-accent hover:text-ink [&_svg]:size-3"
            onClick={() => dp().onOpenIDE?.({ path: agent().path })}
          >
            <Icon name="ide" />
            <span class="max-w-[240px] truncate">{agent().path}</span>
          </button>
        </Show>
      </div>

      {/* Read-only technical summary strip (no dead framework-editor form controls) */}
      <div class="flex flex-wrap items-center gap-x-5 gap-y-2 border-y border-line-subtle py-2.5 text-xs">
        <div class="flex items-center gap-2">
          <span class="text-[11px] font-medium text-ink-faint">{t("common.model")}</span>
          <span class="rounded-sm bg-card px-2 py-0.5 font-mono text-[11.5px] text-ink">
            {ctx.activeModelLabel()}
          </span>
        </div>
        <Show when={agent().reasoningEffort}>
          {(effort) => (
            <div class="flex items-center gap-2">
              <span class="text-[11px] font-medium text-ink-faint">
                {t("desktop.agentsFieldReasoningEffort")}
              </span>
              <span class="rounded-sm bg-card px-2 py-0.5 font-mono text-[11.5px] text-ink-soft">
                {effort()}
              </span>
            </div>
          )}
        </Show>
        <div class="flex items-center gap-2">
          <span class="text-[11px] font-medium text-ink-faint">
            {t("desktop.agentsCapCardMemoryTitle")}
          </span>
          <span class="text-[11.5px] text-ink-soft">
            {agent().capabilities.memory
              ? t("desktop.agentsCapCardMemoryThreadPill")
              : t("common.disabled")}
          </span>
        </div>
        <span class="rounded-pill border border-line-subtle bg-card px-2 py-0.5 font-mono text-[10.5px] text-ink-muted">
          {runtimeLabel()}
        </span>
        <Show when={agent().subAgents.length > 0}>
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-[11px] font-medium text-ink-faint">
              {t("desktop.agentsSubAgentsLabel")}
            </span>
            <For each={agent().subAgents}>
              {(subSlug) => {
                const target = () =>
                  dp().allAgents.find((a) => a.slug === subSlug || a.id === subSlug);
                return (
                  <Show
                    when={target()}
                    fallback={
                      <span class="inline-flex items-center gap-1.5 rounded-pill border border-line-subtle bg-card py-0.5 pr-2.5 pl-1.5 text-[11px] font-medium text-ink-muted">
                        <AgentOrb seed={subSlug} size={13} />
                        <span>{subSlug}</span>
                      </span>
                    }
                  >
                    {(resolved) => (
                      <button
                        type="button"
                        class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border border-line-accent/55 bg-accent/55 py-0.5 pr-2.5 pl-1.5 text-[11px] font-medium text-river-deep transition-colors hover:border-line-accent hover:bg-accent"
                        onClick={() => dp().onSelectOption(resolved().slug)}
                      >
                        <AgentOrb seed={resolved().slug} size={13} />
                        <span>{resolved().name} →</span>
                      </button>
                    )}
                  </Show>
                );
              }}
            </For>
          </div>
        </Show>
      </div>

      {/* Directly editable System Instructions (real repo file) */}
      <section class="grid gap-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <label
              for="agent-instructions-input"
              class="text-xs font-semibold tracking-wide text-ink-soft uppercase"
            >
              {t("desktop.agentsFieldInstructions")}
            </label>
            <Show when={agent().instructionsPath}>
              {(path) => <span class="font-mono text-[10.5px] text-ink-faint">{path()}</span>}
            </Show>
          </div>

          <Show
            when={canEditInstructions()}
            fallback={
              <button
                type="button"
                class="quiet-button inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-pill px-2.5 text-xs font-medium [&_svg]:size-3"
                onClick={() =>
                  dp().onAskOrchestrator?.({
                    focus: {
                      studio: "agents",
                      kind: "agent",
                      id: agent().slug,
                      label: `${agent().name} · ${t("desktop.agentsFieldInstructions")}`,
                    },
                    mode: dp().canDevelop ? "build" : "plan",
                    autoSend: false,
                  })
                }
              >
                <Icon name="agent" />
                <span>
                  {dp().canDevelop
                    ? t("desktop.agentsCapActionEditAi")
                    : t("desktop.agentsCapActionRequest")}
                </span>
              </button>
            }
          >
            <Show when={instr().dirty()}>
              <div class="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  class="h-7 px-2.5 text-xs text-ink-muted hover:text-ink"
                  disabled={instr().saving()}
                  onClick={() => instr().reset()}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  type="button"
                  class="primary-button h-7 px-3 text-xs"
                  disabled={instr().saving()}
                  onClick={() => void instr().save()}
                >
                  <span>
                    {instr().saving()
                      ? t("desktop.agentsSaving")
                      : savesToWorkspace()
                        ? t("desktop.agentsSaveToWorkspace")
                        : t("desktop.agentsProposePr")}
                  </span>
                </Button>
              </div>
            </Show>
          </Show>
        </div>

        <Textarea
          id="agent-instructions-input"
          rows={canEditInstructions() ? 11 : 8}
          readonly={!canEditInstructions()}
          class={`w-full rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_42%,transparent)] p-3.5 font-sans text-sm leading-relaxed text-ink focus:border-line-accent focus:outline-none ${canEditInstructions() ? "min-h-[220px] resize-y" : "min-h-[120px] resize-none opacity-85"}`}
          placeholder={t("desktop.agentsCreateInstructionsPlaceholder")}
          value={instr().instructions()}
          onValueChange={(value) => {
            if (!canEditInstructions()) return;
            instr().setInstructions(value);
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s" && canEditInstructions()) {
              e.preventDefault();
              void instr().save();
            }
          }}
        />
      </section>
    </div>
  );
}

type CapabilityCardId =
  | "knowledge"
  | "tools"
  | "guardrails"
  | "voice"
  | "memory"
  | "channels"
  | "workflows";

type CapabilityPill = {
  key: string;
  label: string;
  detail?: string | undefined;
  path?: string | undefined;
  sourceCode?: string | undefined;
  docPath?: string | undefined;
  workflowId?: string | undefined;
};

type CapabilityCardModel = {
  id: CapabilityCardId;
  title: string;
  description: string;
  items: readonly CapabilityPill[];
  isKnowledge?: boolean;
};

const CAP_CARD_CLASS =
  "grid min-w-0 content-start gap-2.5 rounded-lg border border-line-subtle bg-card/55 p-3.5 transition-colors";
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
  onOpenWorkflow?: ((workflowId: string) => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onRemoveDoc: (docPath: string) => void;
}) {
  const interactive = () =>
    Boolean(
      props.pill.sourceCode ||
        (props.pill.workflowId && props.onOpenWorkflow) ||
        (props.pill.path && props.onOpenIDE && !props.pill.docPath),
    );
  return (
    <Show
      when={interactive()}
      fallback={
        <span class={CAP_PILL_STATIC_CLASS} title={props.pill.detail || props.pill.label}>
          <span class="truncate">{props.pill.label}</span>
          <Show when={props.pill.detail && props.pill.docPath}>
            <span class="flex-none text-[10px] text-ink-faint">{props.pill.detail}</span>
          </Show>
          <Show when={props.pill.docPath && props.canRemoveDoc}>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 text-xs leading-none text-ink-faint hover:text-ink"
              aria-label={t("common.removeNamed", { name: props.pill.label })}
              onClick={() => props.pill.docPath && props.onRemoveDoc(props.pill.docPath)}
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
          if (props.pill.workflowId && props.onOpenWorkflow) {
            props.onOpenWorkflow(props.pill.workflowId);
          } else if (props.pill.sourceCode) {
            props.onToggleCode(props.pill);
          } else if (props.pill.path) {
            props.onOpenIDE?.({ path: props.pill.path });
          }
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
  const dp = () => ctx.detail;
  const agent = () => dp().agent;
  const caps = () => agent().capabilities;
  const isDeveloper = () => dp().canDevelop;
  const [expandedPillKey, setExpandedPillKey] = createSignal<string | null>(() => {
    void agent().slug;
    return null;
  });
  let docInputRef: HTMLInputElement | undefined;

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

  // Strictly per-agent scoped capabilities (no leaking unrelated tools/processors to sub-agents!)
  const capabilityCards = createMemo<CapabilityCardModel[]>(() => {
    const a = agent();
    const c = caps();
    const pkgs = dp().installedMastraPackages;

    const toolByKey = new Map(
      dp().repoTools.flatMap(
        (t) =>
          [
            [t.id, t],
            [t.name, t],
          ] as const,
      ),
    );
    const scopedTools: CapabilityPill[] =
      c.tools.length > 0
        ? c.tools.map((toolId) => {
            const repoMatch = toolByKey.get(toolId);
            return repoMatch
              ? mapRepoPill("tool", repoMatch)
              : { key: `cap-tool:${toolId}`, label: toolId };
          })
        : !c.toolsDeclared && a.source === "mastra" && a.mastraRoot
          ? dp()
              .repoTools.filter((t) => t.mastraRoot === a.mastraRoot)
              .map((t) => mapRepoPill("tool", t))
          : [];

    const procByKey = new Map(
      dp().repoProcessors.flatMap(
        (p) =>
          [
            [p.id, p],
            [p.name, p],
          ] as const,
      ),
    );
    const scorerByKey = new Map(
      dp().repoScorers.flatMap(
        (s) =>
          [
            [s.id, s],
            [s.name, s],
          ] as const,
      ),
    );
    const scopedGuardrails: CapabilityPill[] = [
      ...c.guardrails.map((g) => {
        const match = procByKey.get(g);
        return match ? mapRepoPill("proc", match) : { key: `guard:${g}`, label: g };
      }),
      ...c.scorers.map((s) => {
        const match = scorerByKey.get(s);
        return match ? mapRepoPill("scorer", match) : { key: `scorer:${s}`, label: s };
      }),
    ];

    const declaredWfSet = new Set(c.workflows);
    const scopedWorkflows = dp().repoWorkflows.filter(
      (wf) =>
        declaredWfSet.has(wf.id) ||
        declaredWfSet.has(wf.name) ||
        wf.nodes.some((n) => n.referencedAgentId?.toLowerCase() === a.slug),
    );

    const voiceItems: CapabilityPill[] = [];
    if (a.runtime?.kind === "http" && a.runtime.voiceWsPath) {
      voiceItems.push({
        key: "voice:ws",
        label: `${a.runtime.app}${a.runtime.voiceWsPath}`,
        detail: t("desktop.agentsVoiceDirectRealtimeLabel"),
      });
    } else if (c.voice?.enabled) {
      const summary = [c.voice.mode, c.voice.provider, c.voice.speaker, c.voice.language]
        .filter(Boolean)
        .join(" · ");
      voiceItems.push({
        key: "voice:cap",
        label: summary || t("desktop.agentsVoiceLiveBadge"),
      });
    }

    return [
      {
        id: "knowledge",
        title: t("desktop.agentsCapCardKnowledgeTitle"),
        description: t("desktop.agentsCapCardKnowledgeDesc"),
        isKnowledge: true,
        items: a.knowledgeDocs.map((doc) => ({
          key: `doc:${doc.path}`,
          label: doc.name,
          detail: formatBytes(doc.bytes),
          path: doc.path,
          docPath: doc.path,
        })),
      },
      {
        id: "tools",
        title: t("desktop.agentsNavToolsAndMcps"),
        description: t("desktop.agentsCapCardToolsDesc"),
        items: [
          ...scopedTools,
          ...c.mcpServers.map((srv) => ({
            key: `mcp:${srv.id}`,
            label: srv.name,
            detail: srv.authEnvVar ? `${srv.url} · ${srv.authEnvVar}` : srv.url,
          })),
        ],
      },
      {
        id: "guardrails",
        title: t("desktop.agentsCapCardGuardrailsTitle"),
        description: t("desktop.agentsCapCardGuardrailsDesc"),
        items: scopedGuardrails,
      },
      {
        id: "voice",
        title: t("desktop.agentsCapCardVoiceTitle"),
        description: t("desktop.agentsCapCardVoiceDesc"),
        items: voiceItems,
      },
      {
        id: "memory",
        title: t("desktop.agentsCapCardMemoryTitle"),
        description: t("desktop.agentsCapCardMemoryDesc"),
        items: [
          ...pkgs
            .filter((pkg) => /^@mastra\/(?:memory(?:$|[-])|pg$|libsql$)/.test(pkg))
            .map((pkg) => ({ key: `mem-pkg:${pkg}`, label: pkg })),
          ...(c.memory
            ? [{ key: "mem:thread", label: t("desktop.agentsCapCardMemoryThreadPill") }]
            : []),
        ],
      },
      {
        id: "channels",
        title: t("desktop.agentsCapCardChannelsTitle"),
        description: t("desktop.agentsCapCardChannelsDesc"),
        items: c.channels.map((ch) => ({ key: `ch:${ch}`, label: ch })),
      },
      {
        id: "workflows",
        title: t("desktop.agentsCapCardWorkflowsTitle"),
        description: t("desktop.agentsCapCardWorkflowsDesc"),
        items: scopedWorkflows.map((wf) => ({
          key: `wf:${wf.id}`,
          label: wf.name,
          detail: `${t("desktop.codingToolStepsOther", { count: wf.nodes.filter((n) => n.kind !== "start" && n.kind !== "end").length })} · ${wf.path}`,
          path: wf.path,
          workflowId: wf.id,
        })),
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

  // Cursor-style Handoff (Q18A): pin StudioFocusChip + open composer with autoSend: false (no boilerplate wall!)
  function handleFocusInChat(card: CapabilityCardModel) {
    const focus: StudioFocus = {
      studio: "agents",
      kind: "agent",
      id: agent().slug,
      label: `${agent().name} · ${card.title}`,
    };
    dp().onAskOrchestrator?.({
      focus,
      mode: isDeveloper() ? "build" : "plan",
      autoSend: false,
    });
  }

  function handleCreateTicket(card: CapabilityCardModel) {
    dp().onCreateTicketDraft?.({
      title: `${agent().name}: ${card.title}`,
      body: `Agent: **${agent().name}** (\`${agent().slug}\`)\nCapability: **${card.title}**\n\nDescribe the desired change and acceptance criteria:\n- `,
    });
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
          void ctx.contentActions.handleFileUpload(e.currentTarget.files?.[0]);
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
      </div>

      <div class="grid min-w-0 grid-cols-1 gap-2.5 sm:grid-cols-2">
        <For each={capabilityCards()}>
          {(card) => {
            const active = () => card.items.length > 0;
            const canUploadKnowledge = () =>
              Boolean(card.isKnowledge && agent().knowledgeDir && dp().canContribute);
            return (
              <div data-capability={card.id} class={CAP_CARD_CLASS}>
                <div class="flex min-w-0 items-start justify-between gap-2">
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

                  <div class="flex flex-none items-center gap-1">
                    <Show when={canUploadKnowledge()}>
                      <button
                        type="button"
                        title={t("desktop.agentsKnowledgeHint")}
                        disabled={ctx.contentActions.uploading()}
                        class={CAP_ACTION_BTN_CLASS}
                        onClick={() => docInputRef?.click()}
                      >
                        <Icon name="attachment" />
                        <span>
                          {ctx.contentActions.uploading()
                            ? t("desktop.agentsKnowledgeUploading")
                            : t("desktop.agentsKnowledgeUpload")}
                        </span>
                      </button>
                    </Show>
                    <Show when={!card.isKnowledge || !agent().knowledgeDir}>
                      <button
                        type="button"
                        class={CAP_ACTION_BTN_CLASS}
                        onClick={() => handleFocusInChat(card)}
                      >
                        <Icon name="agent" />
                        <span>
                          {isDeveloper()
                            ? active()
                              ? t("desktop.agentsCapActionEditAi")
                              : t("desktop.agentsCapActionAddAi")
                            : t("desktop.agentsCapActionRequest")}
                        </span>
                      </button>
                      <Show when={!isDeveloper() && dp().onCreateTicketDraft}>
                        <button
                          type="button"
                          class={CAP_ACTION_BTN_CLASS}
                          title={t("desktop.agentsCapActionTicket")}
                          onClick={() => handleCreateTicket(card)}
                        >
                          <Icon name="plus" />
                          <span>{t("desktop.agentsCapActionTicket")}</span>
                        </button>
                      </Show>
                    </Show>
                  </div>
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
                          canRemoveDoc={Boolean(dp().canContribute)}
                          onToggleCode={(item) =>
                            setExpandedPillKey((cur) => (cur === item.key ? null : item.key))
                          }
                          onOpenWorkflow={dp().onOpenWorkflow}
                          onOpenIDE={dp().onOpenIDE}
                          onRemoveDoc={(docPath) =>
                            void ctx.contentActions.removeKnowledge(docPath)
                          }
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
    </section>
  );
}
