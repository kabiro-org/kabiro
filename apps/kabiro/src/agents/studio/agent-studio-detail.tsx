import { createMemo, For, Match, Show, Switch } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type {
  AgentEvalView,
  ProjectAgentRunView,
  RepoProcessorSummary,
  RepoScorerSummary,
  RepoToolSummary,
  RepoWorkflowSummary,
  StudioAgentSummary,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import {
  HEADER_SWITCHER_TRIGGER_CLASS,
  HEADER_TRIGGER_CHEVRON_CLASS,
  MENU_ACTIVE_ITEM_CLASS,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "../../app/ui/menu";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsScopeTabs } from "../../app/ui/settings-controls";
import {
  type StudioWindowChrome,
  WINDOW_HEADER_TAB_CLASS,
  WINDOW_HEADER_TAB_INDICATOR_CLASS,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { AgentCoreSection, AgentRepoInventorySection } from "./agent-detail-capabilities";
import {
  AgentDetailContext,
  type AgentDetailContextValue,
  type DetailTab,
  useAgentContentActions,
  useAgentDetailContext,
  useAgentInstructionsState,
  useAgentWorkbenchState,
} from "./agent-detail-workbench-state";
import { AgentOrb } from "./agent-orb";
import { AgentSessionAction } from "./agent-session-action";
import { AgentStudioChatPane } from "./agent-studio-chat-pane";
import { AgentStudioEvalsPane } from "./agent-studio-evals-pane";
import { TracesList } from "./studio-activity-view";

export interface UnifiedAgentOption {
  slug: string;
  name: string;
  hasWorkspaceChanges: boolean;
}

export interface AgentStudioDetailProps {
  projectID: string;
  active?: boolean | undefined;
  agent: StudioAgentSummary;
  allAgents: readonly StudioAgentSummary[];
  switcherOptions: readonly UnifiedAgentOption[];
  onSelectOption: (slug: string) => void;
  evals: readonly AgentEvalView[];
  runs: readonly ProjectAgentRunView[];
  hasMonitoringHook: boolean;
  repoTools: readonly RepoToolSummary[];
  repoWorkflows: readonly RepoWorkflowSummary[];
  repoProcessors: readonly RepoProcessorSummary[];
  repoScorers: readonly RepoScorerSummary[];
  installedMastraPackages: readonly string[];
  workspaceAwake: boolean;
  activeAppChannels?: readonly string[] | undefined;
  defaultModelId: string | null;
  availableModels: readonly string[];
  canDevelop: boolean;
  canContribute: boolean;
  replayPrompt?: { id: string; text: string } | undefined;
  orchestratorOpen?: boolean | undefined;
  codingChatOpen?: boolean | undefined;
  personalWorkspaceID?: string | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onCreateTicketDraft?: ((input: { title: string; body: string }) => void) | undefined;
  windowChrome?: StudioWindowChrome | undefined;
  onBack: () => void;
  onChanged: () => Promise<void>;
  onAskOrchestrator?:
    | ((input: {
        focus: StudioFocus;
        message?: string | undefined;
        autoSend?: boolean | undefined;
        mode?: "build" | "plan" | undefined;
      }) => void)
    | undefined;
  onViewOrchestrator?: (() => void) | undefined;
  onOpenWorkflow?: ((workflowId: string) => void) | undefined;
  onOpenSystem?: (() => void) | undefined;
  onOpenSystemSignals?: (() => void) | undefined;
  onOpenSettings?: ((category?: "environment") => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
}

function AgentDetailHeader() {
  const ctx = useAgentDetailContext();
  const dp = () => ctx.detail;
  const agent = () => dp().agent;
  const evalCount = () => ctx.agentEvals().length;
  const evalPassedCount = () => ctx.agentEvals().filter((e) => e.lastStatus === "pass").length;

  // Always 3 homogeneous tabs in the 42px WindowChromeBar (Q14A)
  const tabs = (): ReadonlyArray<{
    id: DetailTab;
    label: () => string;
    count?: () => number;
  }> => [
    { id: "configure", label: () => t("desktop.agentsTabConfigure") },
    { id: "chat", label: () => t("desktop.agentsTabChat") },
    { id: "quality", label: () => t("desktop.agentsNavActivity"), count: evalCount },
  ];

  return (
    <>
      <WindowChromeBar
        class={
          dp().orchestratorOpen
            ? undefined
            : "lg:grid lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]"
        }
        draggable={dp().windowChrome?.draggable}
        onDragStart={dp().windowChrome?.onDragStart}
        onContextMenu={dp().windowChrome?.onContextMenu}
        start={
          <>
            <Button
              variant="icon"
              size="sm"
              class="rounded-pill"
              aria-label={t("desktop.agentsBackToStudio")}
              data-tip={t("desktop.agentsBackToStudio")}
              data-tip-speed="quick"
              onClick={() => dp().onBack()}
            >
              <Icon name="arrow-left" />
            </Button>
            <Show
              when={dp().switcherOptions.length > 1}
              fallback={
                <div class="inline-flex min-w-0 items-center gap-1.5">
                  <span class="flex-none">
                    <AgentOrb seed={agent().slug} size={18} />
                  </span>
                  <h1 class="m-0 truncate font-sans text-sm font-semibold text-ink">
                    {agent().name}
                  </h1>
                </div>
              }
            >
              <h1 class="sr-only">{agent().name}</h1>
              <Menu>
                <MenuTrigger
                  type="button"
                  aria-label={t("desktop.agents")}
                  class={`${HEADER_SWITCHER_TRIGGER_CLASS} max-w-[200px] font-semibold`}
                >
                  <span class="flex-none">
                    <AgentOrb seed={agent().slug} size={16} />
                  </span>
                  <span class="min-w-0 truncate">{agent().name}</span>
                  <span class={HEADER_TRIGGER_CHEVRON_CLASS} aria-hidden="true">
                    <Icon name="chevron" />
                  </span>
                </MenuTrigger>
                <MenuContent align="start" class="min-w-[220px]" aria-label={t("desktop.agents")}>
                  <For each={dp().switcherOptions}>
                    {(opt) => {
                      const selected = () => opt.slug === agent().slug;
                      return (
                        <MenuItem
                          value={opt.slug}
                          class={MENU_ACTIVE_ITEM_CLASS}
                          data-selected={selected() ? "true" : undefined}
                          onSelect={() => dp().onSelectOption(opt.slug)}
                        >
                          <span class="inline-grid size-4 flex-none place-items-center">
                            <AgentOrb seed={opt.slug} size={14} />
                          </span>
                          <span class="min-w-0 flex-1 truncate">{opt.name}</span>
                          <Show when={selected()}>
                            <span
                              class="ms-auto inline-grid size-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px]"
                              aria-hidden="true"
                            >
                              <Icon name="check" />
                            </span>
                          </Show>
                        </MenuItem>
                      );
                    }}
                  </For>
                </MenuContent>
              </Menu>
            </Show>
            <span
              class={`inline-flex flex-none items-center gap-1.5 rounded-pill px-2 py-0.5 text-[11px] font-medium ${
                agent().hasWorkspaceChanges
                  ? "bg-accent/70 text-river-deep"
                  : "bg-[color-mix(in_srgb,var(--color-success)_14%,transparent)] text-ink"
              }`}
            >
              <span
                class={`size-1.5 rounded-full ${
                  agent().hasWorkspaceChanges ? "bg-river-deep" : "bg-[var(--color-success)]"
                }`}
              />
              <span>
                {agent().hasWorkspaceChanges
                  ? t("desktop.agentsStatusModified")
                  : t("desktop.agentsStatusLive")}
              </span>
            </span>
          </>
        }
        center={
          <nav
            aria-label={t("desktop.agentsTabConfigure")}
            class={`flex h-[42px] min-w-0 flex-none items-stretch ${
              dp().orchestratorOpen ? "gap-3.5" : "gap-5"
            }`}
          >
            <For each={tabs()}>
              {(tab) => {
                const active = () => ctx.wb.workbenchTab() === tab.id;
                return (
                  <button
                    type="button"
                    aria-current={active() ? "page" : undefined}
                    class={WINDOW_HEADER_TAB_CLASS}
                    onClick={() => ctx.wb.setWorkbenchTab(tab.id)}
                  >
                    <span>{tab.label()}</span>
                    <Show when={tab.count !== undefined && tab.count() > 0}>
                      <span class="font-mono text-[10.5px] tabular-nums text-ink-faint">
                        {tab.count?.()}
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
        }
        actions={
          <>
            <AgentSessionAction
              projectID={dp().projectID}
              active={dp().active}
              chatOpen={dp().codingChatOpen}
              personalWorkspaceID={dp().personalWorkspaceID}
              agentName={agent().name}
              evalSummary={
                evalCount() > 0 ? { passed: evalPassedCount(), total: evalCount() } : undefined
              }
              onViewOrchestrator={dp().onViewOrchestrator}
              onOpenTicket={dp().onOpenTicket}
            />
            <Menu>
              <MenuTrigger
                type="button"
                aria-label={t("desktop.agentsMoreActionsAria")}
                class="inline-grid size-7 cursor-pointer place-items-center rounded-pill border border-transparent bg-transparent text-ink-muted transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] [&_svg]:size-3.5"
              >
                <Icon name="more" />
              </MenuTrigger>
              <MenuContent align="end" class="w-60" aria-label={t("desktop.agentsMoreActionsAria")}>
                <Show when={dp().onOpenIDE}>
                  <MenuItem
                    value="open-ide"
                    onSelect={() => dp().onOpenIDE?.({ path: agent().path })}
                  >
                    <Icon name="ide" />
                    <span>{t("desktop.agentsOpenAgentInIde")}</span>
                  </MenuItem>
                </Show>
                <MenuItem
                  value="continue-orchestrator"
                  onSelect={() =>
                    dp().onAskOrchestrator?.({
                      focus: {
                        studio: "agents",
                        kind: "agent",
                        id: agent().slug,
                        label: agent().name,
                      },
                      mode: dp().canDevelop ? "build" : "plan",
                      autoSend: false,
                    })
                  }
                >
                  <Icon name="agent" />
                  <span>{t("desktop.agentsContinueWithOrchestrator")}</span>
                </MenuItem>
                <Show when={dp().onOpenSystem}>
                  <MenuItem value="open-system" onSelect={() => dp().onOpenSystem?.()}>
                    <Icon name="system" />
                    <span>{t("desktop.agentsOpenInSystem")}</span>
                  </MenuItem>
                </Show>
              </MenuContent>
            </Menu>
          </>
        }
        windowControls={
          <WindowControlCluster
            hasActions
            onSwap={dp().windowChrome?.onSwap}
            onClose={dp().windowChrome?.onClose}
            closeLabel={dp().windowChrome?.closeLabel}
          />
        }
      />

      <Show when={ctx.instr.error()}>
        {(msg) => (
          <div
            class="border-b border-[color-mix(in_srgb,var(--color-danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] px-5 py-2 text-xs text-ink"
            role="alert"
          >
            {msg()}
          </div>
        )}
      </Show>
      <Show when={!ctx.instr.error() ? ctx.instr.lastOutcome() : null}>
        {(outcome) => (
          <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--color-success)_10%,transparent)] px-5 py-1.5 text-xs text-ink">
            <span>
              {outcome().mode === "workspace"
                ? t("desktop.agentsSavedToWorkspaceBanner", {
                    path: outcome().filesWritten[0] ?? "",
                  })
                : t("desktop.agentsPublishedSuccess", { branch: outcome().branch ?? "" })}
            </span>
            <div class="flex items-center gap-3">
              <Show when={outcome().prUrl}>
                {(url) => (
                  <a
                    href={url()}
                    target="_blank"
                    rel="noreferrer"
                    class="font-medium text-river-deep underline"
                  >
                    {t("desktop.agentsOpenPr")} →
                  </a>
                )}
              </Show>
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent p-0 text-xs text-ink-muted hover:text-ink"
                aria-label={t("common.close")}
                onClick={() => ctx.instr.setLastOutcome(null)}
              >
                ×
              </button>
            </div>
          </div>
        )}
      </Show>
    </>
  );
}

const WORKBENCH_PILL_BTN =
  "inline-flex cursor-pointer items-center gap-1 rounded-pill border border-line-subtle bg-transparent px-2.5 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3";

function PlaygroundSandboxBar() {
  const ctx = useAgentDetailContext();
  const wb = () => ctx.wb;
  const agent = () => ctx.detail.agent;

  const runtimeBadge = () => {
    const rt = agent().runtime;
    if (ctx.detail.workspaceAwake && rt?.kind === "http") {
      const channels = ctx.detail.activeAppChannels ?? [];
      const appReady =
        rt.app === "app"
          ? channels.includes("app") || channels.includes("app-app")
          : channels.includes(`app-${rt.app}`);
      if (appReady) {
        return {
          pill: "border-[color-mix(in_srgb,var(--color-success)_45%,transparent)] bg-[color-mix(in_srgb,var(--color-success)_14%,transparent)] text-ink",
          dot: "bg-[var(--color-success)]",
          label: t("desktop.agentsPlaygroundHttpBadge", { app: rt.app }),
        };
      }
      return {
        pill: "border-line-subtle bg-card text-ink-muted",
        dot: "bg-[var(--color-warning)]",
        label: t("desktop.agentsPlaygroundAppStoppedBadge", { app: rt.app }),
      };
    }
    if (ctx.detail.workspaceAwake && rt?.kind === "command") {
      return {
        pill: "border-[color-mix(in_srgb,var(--color-success)_45%,transparent)] bg-[color-mix(in_srgb,var(--color-success)_14%,transparent)] text-ink",
        dot: "bg-[var(--color-success)]",
        label: t("desktop.agentsPlaygroundCliBadge"),
      };
    }
    if (ctx.detail.workspaceAwake && agent().mastraRoot) {
      return {
        pill: "border-[color-mix(in_srgb,var(--color-success)_45%,transparent)] bg-[color-mix(in_srgb,var(--color-success)_14%,transparent)] text-ink",
        dot: "bg-[var(--color-success)]",
        label: t("desktop.agentsPlaygroundLiveBadge"),
      };
    }
    if (!ctx.detail.workspaceAwake && (rt || agent().mastraRoot)) {
      return {
        pill: "border-line-subtle bg-card text-ink-muted",
        dot: "bg-ink-faint",
        label: t("desktop.agentsPlaygroundPausedBadge"),
      };
    }
    return {
      pill: "border-line-accent/60 bg-accent/65 text-river-deep",
      dot: "bg-river-deep",
      label: t("desktop.agentsPlaygroundSandboxBadge"),
    };
  };

  return (
    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-window/45 px-4 py-2">
      <div class="flex min-w-0 flex-wrap items-center gap-2">
        <span class="flex-none">
          <AgentOrb seed={agent().slug} size={18} />
        </span>
        <span
          class={`inline-flex flex-none items-center gap-1.5 rounded-pill border px-2.5 py-0.5 text-[11px] font-medium ${runtimeBadge().pill}`}
        >
          <span class={`size-1.5 rounded-full ${runtimeBadge().dot}`} />
          <span>{runtimeBadge().label}</span>
        </span>
        <span class="truncate font-mono text-[11px] text-ink-muted">{ctx.activeModelLabel()}</span>
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <Show when={wb().hasVoiceAdapter() || Boolean(wb().liveVoiceSession())}>
          <span
            data-active={wb().liveVoiceSession() ? "true" : "false"}
            class="inline-flex flex-none items-center gap-1.5 rounded-pill border border-line-subtle bg-card px-2.5 py-0.5 text-[11px] font-medium text-ink-muted data-[active=true]:border-line-accent data-[active=true]:bg-accent/70 data-[active=true]:text-river-deep"
          >
            <span
              class={`size-1.5 rounded-full ${
                wb().liveVoiceSession() ? "animate-pulse bg-river-deep" : "bg-ink-faint"
              }`}
              aria-hidden="true"
            />
            <span>{t("desktop.agentsVoiceDirectRealtimeLabel")}</span>
          </span>
        </Show>
        <Show when={agent().hasWorkspaceChanges && agent().existsOnMain !== false}>
          <button
            type="button"
            data-active={wb().compareMode() ? "true" : "false"}
            class={WORKBENCH_PILL_BTN}
            onClick={() => wb().setCompareMode((v) => !v)}
          >
            {t("desktop.agentsChatCompareMain")}
          </button>
        </Show>
        <Show when={wb().chatThreads().length > 1}>
          <ChoiceSelect
            aria-label={t("desktop.agentsChatThreadLabel")}
            class="min-h-7 max-w-[180px] py-0.5 text-xs"
            value={wb().threadId()}
            options={wb()
              .chatThreads()
              .map((item) => ({ value: item.id, label: `${item.label} (${item.count})` }))}
            onChange={wb().loadThreadTurns}
          />
        </Show>
        <Show when={wb().turns.length > 0}>
          <Button variant="ghost" size="xs" class="text-[11px]" onClick={() => wb().resetChat()}>
            {t("desktop.agentsChatReset")}
          </Button>
        </Show>
      </div>
    </div>
  );
}

export function AgentStudioDetail(props: AgentStudioDetailProps) {
  const instr = useAgentInstructionsState(props);
  const contentActions = useAgentContentActions(props, instr);
  const wb = useAgentWorkbenchState(props, instr);

  const agentEvals = createMemo(() => props.evals.filter((e) => e.agentSlug === props.agent.slug));
  const agentRuns = createMemo(() => props.runs.filter((r) => r.agentSlug === props.agent.slug));
  const activeModelLabel = createMemo(
    () => props.agent.model || props.defaultModelId || t("common.projectDefault"),
  );

  const modelMismatch = createMemo(() => {
    const selected = (props.agent.model || "").trim();
    if (!selected || props.availableModels.length === 0) return undefined;
    const normalized = selected.includes("/")
      ? selected.slice(selected.indexOf("/") + 1)
      : selected;
    const matched = props.availableModels.some((candidate) => {
      const c = candidate.trim();
      const cBare = c.includes("/") ? c.slice(c.indexOf("/") + 1) : c;
      return c === selected || c === normalized || cBare === normalized;
    });
    return matched ? undefined : selected;
  });

  // Explicit 1-click AI action (Q18A exception: autoSend: true is intentional here)
  function handoffGenerateEvals() {
    const a = props.agent;
    const targetPath = a.evalsPath || `${a.mastraRoot || "src/mastra"}/agents/${a.slug}/evals.json`;
    props.onAskOrchestrator?.({
      focus: {
        studio: "agents",
        kind: "agent",
        id: a.slug,
        label: `${a.name} · ${t("common.tests")}`,
      },
      mode: props.canDevelop ? "build" : "plan",
      autoSend: true,
      message: `Generate regression eval test cases for **${a.name}** (\`${targetPath}\`). Preserve existing cases and custom fields, add clear categories and deterministic checks where appropriate, and match the language of the agent instructions.`,
    });
  }

  const detailContext: AgentDetailContextValue = {
    detail: props,
    instr,
    contentActions,
    wb,
    agentEvals,
    activeModelLabel,
    modelMismatch,
    onGenerateEvals: handoffGenerateEvals,
  };

  return (
    <AgentDetailContext value={detailContext}>
      <div class="flex h-full min-h-0 flex-col bg-transparent">
        <AgentDetailHeader />

        <section class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <Switch>
            <Match when={wb.workbenchTab() === "configure"}>
              <div class="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] px-5 py-6">
                <div class="mx-auto grid w-full max-w-[780px] min-w-0 grid-cols-1 gap-6 [&>*]:min-w-0">
                  <Show when={modelMismatch()}>
                    {(model) => (
                      <div class="flex items-center justify-between gap-3 rounded-lg border border-line-accent/60 bg-accent/55 px-3.5 py-2.5 text-xs text-ink">
                        <span>{t("desktop.agentsModelMismatchBanner", { model: model() })}</span>
                        <Show when={props.onOpenSettings}>
                          <button
                            type="button"
                            class="flex-none cursor-pointer border-0 bg-transparent font-medium text-river-deep underline"
                            onClick={() => props.onOpenSettings?.()}
                          >
                            {t("desktop.shortcutOpenSettings")}
                          </button>
                        </Show>
                      </div>
                    )}
                  </Show>
                  <AgentCoreSection />
                  <AgentRepoInventorySection />
                </div>
              </div>
            </Match>

            <Match when={wb.workbenchTab() === "chat"}>
              <div class="flex min-h-0 flex-1 flex-col">
                <PlaygroundSandboxBar />
                <AgentStudioChatPane />
              </div>
            </Match>

            <Match when={wb.workbenchTab() === "quality"}>
              <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
                <header class="flex h-10 flex-none items-center justify-between gap-3 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_25%,transparent)] px-5">
                  <SettingsScopeTabs
                    label={t("desktop.agentsNavActivity")}
                    value={wb.qualitySubTab()}
                    options={[
                      { id: "evals", label: `${t("common.tests")} (${agentEvals().length})` },
                      {
                        id: "traces",
                        label: `${t("desktop.agentsTracesCatalogTitle")} (${agentRuns().length})`,
                      },
                    ]}
                    onChange={wb.setQualitySubTab}
                  />
                </header>
                <Show
                  when={wb.qualitySubTab() === "evals"}
                  fallback={
                    <div class="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                      <TracesList
                        projectID={props.projectID}
                        agents={props.allAgents}
                        runs={agentRuns()}
                        hasMonitoringHook={props.hasMonitoringHook}
                        canContribute={props.canContribute}
                        onCreatedEval={props.onChanged}
                        onReplayInChat={(_slug, prompt) => {
                          wb.setWorkbenchTab("chat");
                          wb.resetChat();
                          wb.setChatInput(prompt);
                          wb.setReplayHintVisible(true);
                        }}
                        onReplayWorkflow={(wfId) => props.onOpenWorkflow?.(wfId)}
                        onInvestigateWithAI={(input) =>
                          props.onAskOrchestrator?.({
                            focus: {
                              studio: "agents",
                              kind: "trace",
                              id: props.agent.slug,
                              label: input.title,
                            },
                            message: input.prompt,
                            autoSend: true,
                          })
                        }
                        onOpenSettings={props.onOpenSystemSignals ?? props.onOpenSettings}
                      />
                    </div>
                  }
                >
                  <AgentStudioEvalsPane />
                </Show>
              </div>
            </Match>
          </Switch>
        </section>
      </div>
    </AgentDetailContext>
  );
}
