import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import {
  isAgentSyncedWithRepo,
  type ProjectAgentEvalView,
  type ProjectAgentRunView,
  type ProjectAgentView,
  type RepoAgentSummary,
  type RepoProcessorSummary,
  type RepoScorerSummary,
  type RepoToolSummary,
  type RepoWorkflowSummary,
  slugifyAgentName,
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
  MenuSeparator,
  MenuTrigger,
} from "../../app/ui/menu";
import { ChoiceSelect } from "../../app/ui/select";
import {
  type StudioWindowChrome,
  WINDOW_HEADER_TAB_CLASS,
  WINDOW_HEADER_TAB_INDICATOR_CLASS,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { AgentCoreSection, AgentRepoInventorySection } from "./agent-detail-capabilities";
import { AgentIntegrateDialog } from "./agent-detail-dialogs";
import { buildIntegratePrompt, newChatThreadId } from "./agent-detail-helpers";
import {
  type AgentDraftState,
  useAgentDraftState,
  useAgentRepoActions,
  useAgentWorkbenchState,
} from "./agent-detail-workbench-state";
import { AgentOrb } from "./agent-orb";
import { AgentSessionAction } from "./agent-session-action";
import { AgentStudioChatPane, AgentStudioEvalsPane } from "./agent-studio-evals-pane";

export interface UnifiedAgentOption {
  key: string;
  name: string;
  slug: string;
  published: boolean;
}

export interface AgentStudioDetailProps {
  projectID: string;
  active?: boolean | undefined;
  agent: ProjectAgentView | undefined;
  repoAgent: RepoAgentSummary | undefined;
  allAgents: readonly ProjectAgentView[];
  switcherOptions: readonly UnifiedAgentOption[];
  activeOptionKey: string;
  onSelectOption: (key: string) => void;
  onEnsureMaterialized: () => Promise<ProjectAgentView>;
  evals: readonly ProjectAgentEvalView[];
  runs: readonly ProjectAgentRunView[];
  mastraRoots: readonly string[];
  repoTargetFolders: readonly string[];
  repoTools: readonly RepoToolSummary[];
  repoWorkflows: readonly RepoWorkflowSummary[];
  repoProcessors: readonly RepoProcessorSummary[];
  repoScorers: readonly RepoScorerSummary[];
  installedMastraPackages: readonly string[];
  configuredEnvKeys: readonly string[];
  workspaceAwake: boolean;
  defaultModelId: string | null;
  availableModels: readonly string[];
  canPublishToRepo: boolean;
  replayPrompt?: { id: string; text: string } | undefined;
  orchestratorOpen?: boolean | undefined;
  codingChatOpen?: boolean | undefined;
  personalWorkspaceID?: string | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  windowChrome?: StudioWindowChrome | undefined;
  onBack: () => void;
  onChanged: () => Promise<void>;
  onAgentUpdated?: ((agent: ProjectAgentView) => void) | undefined;
  onDeleted: () => Promise<void>;
  onIntegrateWithAI: (input: { title: string; prompt: string }) => void;
  onAskOrchestrator?:
    | ((input: {
        focus: StudioFocus;
        message: string;
        autoSend?: boolean | undefined;
        mode?: "build" | "plan" | undefined;
      }) => void)
    | undefined;
  onViewOrchestrator?: (() => void) | undefined;
  onOpenSystem?: (() => void) | undefined;
  onOpenPreview?: (() => void) | undefined;
  onOpenSettings?: ((category?: "environment") => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
}

type DetailTab = "configure" | "chat" | "evals";

function mapRepoPreviewEvals(
  projectID: string,
  repoAgent: RepoAgentSummary | undefined,
): ProjectAgentEvalView[] {
  return (repoAgent?.evals ?? []).map((e, idx) => ({
    id: `repo-eval-${idx}`,
    projectId: projectID,
    agentId: "",
    name: e.name,
    prompt: e.prompt,
    expected: e.expected,
    lastStatus: "pending" as const,
    lastScore: null,
    lastOutput: null,
    lastReason: null,
    lastDurationMs: null,
    lastRunAt: null,
    createdAt: "",
    updatedAt: "",
  }));
}

function AgentDetailHeader(props: {
  detail: AgentStudioDetailProps;
  draft: AgentDraftState;
  repoActions: ReturnType<typeof useAgentRepoActions>;
  isPublished: boolean;
  hasRepoDrift: boolean;
  activeTab: DetailTab;
  evalCount: number;
  evalPassedCount: number;
  onSelectTab: (tab: DetailTab) => void;
  onOpenIntegrate: () => void;
}) {
  const dp = () => props.detail;
  const draft = () => props.draft;
  const hasMastraInRepo = () => dp().mastraRoots.length > 0;

  const tabs = (): ReadonlyArray<{
    id: DetailTab;
    label: () => string;
    count?: () => number;
  }> => [
    { id: "configure", label: () => t("desktop.agentsTabConfigure") },
    { id: "chat", label: () => t("desktop.agentsTabChat") },
    { id: "evals", label: () => t("common.tests"), count: () => props.evalCount },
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
              when={dp().switcherOptions.length > 1 && dp().activeOptionKey !== "__new__"}
              fallback={
                <div class="inline-flex min-w-0 items-center gap-1.5">
                  <span class="flex-none">
                    <AgentOrb
                      seed={slugifyAgentName(draft().state.name || "new-agent")}
                      size={18}
                    />
                  </span>
                  <h1 class="m-0 truncate font-sans text-sm font-semibold text-ink">
                    {draft().state.name || t("desktop.agentsUntitled")}
                  </h1>
                </div>
              }
            >
              <h1 class="sr-only">{draft().state.name || t("desktop.agentsUntitled")}</h1>
              <Menu>
                <MenuTrigger
                  type="button"
                  aria-label={t("desktop.agents")}
                  class={`${HEADER_SWITCHER_TRIGGER_CLASS} max-w-[200px] font-semibold`}
                >
                  <span class="flex-none">
                    <AgentOrb
                      seed={slugifyAgentName(draft().state.name || "new-agent")}
                      size={16}
                    />
                  </span>
                  <span class="min-w-0 truncate">
                    {draft().state.name || t("desktop.agentsUntitled")}
                  </span>
                  <span class={HEADER_TRIGGER_CHEVRON_CLASS} aria-hidden="true">
                    <Icon name="chevron" />
                  </span>
                </MenuTrigger>
                <MenuContent align="start" class="min-w-[220px]" aria-label={t("desktop.agents")}>
                  <For each={dp().switcherOptions}>
                    {(opt) => {
                      const selected = () => opt.key === dp().activeOptionKey;
                      return (
                        <MenuItem
                          value={opt.key}
                          class={MENU_ACTIVE_ITEM_CLASS}
                          data-selected={selected() ? "true" : undefined}
                          onSelect={() => dp().onSelectOption(opt.key)}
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
                props.isPublished
                  ? "bg-[color-mix(in_srgb,var(--color-success)_14%,transparent)] text-ink"
                  : "bg-card-subtle text-ink-muted"
              }`}
            >
              <span
                class={`size-1.5 rounded-full ${
                  props.isPublished ? "bg-[var(--color-success)]" : "bg-ink-faint"
                }`}
              />
              <span>{props.isPublished ? t("desktop.agentsStatusLive") : t("common.draft")}</span>
            </span>
            <Show when={draft().state.saveState !== "idle"}>
              <span class="hidden flex-none text-[11px] text-ink-faint sm:inline">
                {draft().state.saveState === "saving"
                  ? t("desktop.agentsSaving")
                  : t("desktop.agentsSaved")}
              </span>
            </Show>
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
                const active = () => props.activeTab === tab.id;
                return (
                  <button
                    type="button"
                    aria-current={active() ? "page" : undefined}
                    class={WINDOW_HEADER_TAB_CLASS}
                    onClick={() => props.onSelectTab(tab.id)}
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
            <Show when={dp().canPublishToRepo && props.hasRepoDrift && Boolean(dp().agent)}>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                class="h-7 px-2.5 text-xs text-ink-muted hover:text-ink"
                title={t("desktop.agentsRevertDraftTitle")}
                disabled={props.repoActions.syncingRepo()}
                onClick={() => void props.repoActions.syncFromRepo()}
              >
                <Icon name="history" />
                <span>{t("desktop.agentsRevertDraft")}</span>
              </Button>
            </Show>
            <AgentSessionAction
              projectID={dp().projectID}
              active={dp().active}
              chatOpen={dp().codingChatOpen}
              personalWorkspaceID={dp().personalWorkspaceID}
              agentName={draft().state.name}
              hasMastraInRepo={hasMastraInRepo()}
              canPublishToRepo={dp().canPublishToRepo}
              hasDraftChanges={!props.isPublished || props.hasRepoDrift}
              publishing={props.repoActions.publishing()}
              evalSummary={
                props.evalCount > 0
                  ? { passed: props.evalPassedCount, total: props.evalCount }
                  : undefined
              }
              onPublishFastPath={props.repoActions.publishFastPath}
              onOpenIntegrate={props.onOpenIntegrate}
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
                <Show when={draft().state.lastPrUrl}>
                  {(url) => (
                    <MenuItem
                      value="open-pr"
                      class="text-river-deep"
                      onSelect={() => {
                        window.open(url(), "_blank", "noopener,noreferrer");
                      }}
                    >
                      <Icon name="external" />
                      <span>{t("desktop.agentsOpenPr")}</span>
                    </MenuItem>
                  )}
                </Show>
                <Show when={dp().onOpenIDE && dp().repoAgent?.path}>
                  <MenuItem
                    value="open-ide"
                    onSelect={() => {
                      const filePath = dp().repoAgent?.path;
                      if (filePath) dp().onOpenIDE?.({ path: filePath });
                    }}
                  >
                    <Icon name="ide" />
                    <span>{t("desktop.agentsOpenAgentInIde")}</span>
                  </MenuItem>
                </Show>
                <MenuItem
                  value="continue-orchestrator"
                  onSelect={() => {
                    dp().onIntegrateWithAI({
                      title: `${draft().state.name || "Agent"}`,
                      prompt: `Help me evolve agent "${draft().state.name}" (slug: \`${dp().agent?.slug ?? slugifyAgentName(draft().state.name)}\`) in \`${dp().repoAgent?.mastraRoot || dp().mastraRoots[0] || "src/mastra"}\`. Ask what code, tools, or workflow behavior I want to add.`,
                    });
                  }}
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
                <Show when={dp().canPublishToRepo && Boolean(dp().agent)}>
                  <MenuSeparator />
                  <MenuItem
                    value="delete-agent"
                    data-danger="true"
                    destructive
                    disabled={props.repoActions.deleting()}
                    onSelect={() => void props.repoActions.handleDelete()}
                  >
                    <Icon name="trash" />
                    <span>{t("desktop.agentsDeleteAgent")}</span>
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

      <Show when={draft().state.error}>
        {(msg) => (
          <div
            class="border-b border-[color-mix(in_srgb,var(--color-danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] px-5 py-2 text-xs text-ink"
            role="alert"
          >
            {msg()}
          </div>
        )}
      </Show>
      <Show when={draft().state.lastBranch && !draft().state.error}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--color-success)_10%,transparent)] px-5 py-1.5 text-xs text-ink">
          <span>
            {t("desktop.agentsPublishedSuccess", { branch: draft().state.lastBranch ?? "" })}
          </span>
          <Show when={draft().state.lastPrUrl}>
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
        </div>
      </Show>
    </>
  );
}

const WORKBENCH_PILL_BTN =
  "inline-flex cursor-pointer items-center gap-1 rounded-pill border border-line-subtle bg-transparent px-2.5 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3";

function PlaygroundSandboxBar(props: {
  detail: AgentStudioDetailProps;
  wb: ReturnType<typeof useAgentWorkbenchState>;
  agentName: string;
  activeModelLabel: string;
  isPublished: boolean;
}) {
  const wb = () => props.wb;
  const workspaceBadge = () =>
    props.detail.workspaceAwake && props.detail.repoAgent
      ? {
          pill: "border-[color-mix(in_srgb,var(--color-success)_45%,transparent)] bg-[color-mix(in_srgb,var(--color-success)_14%,transparent)] text-ink",
          dot: "bg-[var(--color-success)]",
          label: t("desktop.agentsPlaygroundLiveBadge"),
        }
      : !props.detail.workspaceAwake && props.detail.repoAgent
        ? {
            pill: "border-line-subtle bg-card text-ink-muted",
            dot: "bg-ink-faint",
            label: t("desktop.agentsPlaygroundPausedBadge"),
          }
        : {
            pill: "border-line-accent/60 bg-accent/65 text-river-deep",
            dot: "bg-river-deep",
            label: t("desktop.agentsPlaygroundSandboxBadge"),
          };
  return (
    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-window/45 px-4 py-2">
      <div class="flex min-w-0 flex-wrap items-center gap-2">
        <span class="flex-none">
          <AgentOrb seed={slugifyAgentName(props.agentName || "agent")} size={18} />
        </span>
        <span
          class={`inline-flex flex-none items-center gap-1.5 rounded-pill border px-2.5 py-0.5 text-[11px] font-medium ${workspaceBadge().pill}`}
        >
          <span class={`size-1.5 rounded-full ${workspaceBadge().dot}`} />
          <span>{workspaceBadge().label}</span>
        </span>
        <span class="truncate font-mono text-[11px] text-ink-muted">{props.activeModelLabel}</span>
        <span class="text-ink-faint" aria-hidden="true">
          ·
        </span>
        <span class="flex-none text-[11px] font-medium text-ink-muted">
          {props.isPublished ? t("desktop.agentsStatusLive") : t("common.draft")}
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <Show when={wb().realtimeVoiceActive() || Boolean(wb().liveVoiceSession())}>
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
        <Show when={wb().voiceActive() && !wb().realtimeVoiceActive()}>
          <button
            type="button"
            data-active={wb().voiceAutoSend() ? "true" : "false"}
            class={WORKBENCH_PILL_BTN}
            onClick={() => wb().setVoiceAutoSend((v) => !v)}
          >
            <Icon name="mic" />
            <span>{t("desktop.agentsVoiceAutoSend")}</span>
          </button>
          <button
            type="button"
            data-active={wb().speakReplies() ? "true" : "false"}
            class={WORKBENCH_PILL_BTN}
            onClick={() => {
              const next = !wb().speakReplies();
              wb().setSpeakReplies(next);
              if (!next) wb().stopVoicePlayback();
            }}
          >
            <Icon name="mic" />
            <span>
              {wb().speakReplies()
                ? t("desktop.agentsVoiceSpeakStop")
                : t("desktop.agentsVoiceSpeakReplies")}
            </span>
          </button>
          <Show when={wb().voicePlaybackSource() !== "idle"}>
            <button
              type="button"
              data-active="true"
              class={WORKBENCH_PILL_BTN}
              onClick={() => wb().stopVoicePlayback()}
            >
              <span>{t("desktop.agentsVoiceSourceBrowser")}</span>
            </button>
          </Show>
        </Show>
        <Show when={props.detail.repoAgent && !props.isPublished}>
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
        <Show when={wb().turns().length > 0}>
          <Button
            variant="ghost"
            size="xs"
            class="text-[11px]"
            onClick={() => {
              wb().setThreadId(newChatThreadId());
              wb().setTurns([]);
            }}
          >
            {t("desktop.agentsChatReset")}
          </Button>
        </Show>
      </div>
    </div>
  );
}

export function AgentStudioDetail(props: AgentStudioDetailProps) {
  const draft = useAgentDraftState(props);
  const knowledgeDocs = () => props.agent?.knowledgeDocs ?? props.repoAgent?.knowledgeDocs ?? [];
  const agentEvals = createMemo(() =>
    props.agent?.id
      ? props.evals.filter((e) => e.agentId === props.agent?.id)
      : mapRepoPreviewEvals(props.projectID, props.repoAgent),
  );
  const isPublished = createMemo(() => {
    const repo = props.repoAgent;
    if (!repo) return false;
    return isAgentSyncedWithRepo(
      {
        description: draft.state.description,
        instructions: draft.state.instructions,
        skills: draft.skills(),
        knowledgeDocs: knowledgeDocs(),
        capabilities: draft.capabilities(),
      },
      repo,
    );
  });
  const hasRepoDrift = createMemo(() => Boolean(props.agent && props.repoAgent && !isPublished()));

  const repoActions = useAgentRepoActions(props, draft);
  const wb = useAgentWorkbenchState(props, draft, isPublished);
  const [integrateOpen, setIntegrateOpen] = createSignal(false);
  const [integrateMode, setIntegrateMode] = createSignal<"auto" | "folder">("auto");
  const [integrateFolder, setIntegrateFolder] = createSignal(props.repoTargetFolders[0] ?? "");

  const agentSlug = createMemo(() => props.agent?.slug ?? slugifyAgentName(draft.state.name));
  const activeModelLabel = createMemo(
    () => draft.state.modelId || props.defaultModelId || t("common.projectDefault"),
  );
  const activeMastraRoot = () =>
    props.repoAgent?.mastraRoot ||
    draft.state.selectedMastraRoot ||
    props.mastraRoots[0] ||
    "src/mastra";

  const modelMismatch = createMemo(() => {
    const selected = (draft.state.modelId || "").trim();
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

  function handoffGenerateEvals() {
    const name = draft.state.name || t("desktop.agentsUntitled");
    const slug = agentSlug();
    const root = activeMastraRoot();
    props.onIntegrateWithAI({
      title: `Generate evals: ${name}`,
      prompt: `Generate regression eval test cases for **${name}** (\`${root}/agents/${slug}/evals.json\`). Cover core happy paths, grounding from attached knowledge/tools, boundary or escalation rules, and refusal cases. Match the language of \`instructions.md\` and avoid duplicating existing eval names.`,
    });
  }

  return (
    <div class="flex h-full min-h-0 flex-col bg-transparent">
      <AgentDetailHeader
        detail={props}
        draft={draft}
        repoActions={repoActions}
        isPublished={isPublished()}
        hasRepoDrift={hasRepoDrift()}
        activeTab={wb.workbenchTab()}
        evalCount={agentEvals().length}
        evalPassedCount={agentEvals().filter((e) => e.lastStatus === "pass").length}
        onSelectTab={wb.setWorkbenchTab}
        onOpenIntegrate={() => setIntegrateOpen(true)}
      />

      <section class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <Switch>
          <Match when={wb.workbenchTab() === "configure"}>
            <Show when={props.onOpenIDE && props.repoAgent?.path}>
              <div class="flex flex-none items-center justify-end border-b border-line-subtle bg-window/40 px-5 py-1.5">
                <button
                  type="button"
                  class="inline-flex cursor-pointer items-center gap-1.5 rounded-sm border border-line-subtle bg-window px-2 py-0.5 font-mono text-[11px] text-ink-muted transition-colors hover:text-ink [&_svg]:size-3"
                  onClick={() => {
                    const p = props.repoAgent?.path;
                    if (p) props.onOpenIDE?.({ path: p });
                  }}
                >
                  <Icon name="ide" />
                  <span class="max-w-[260px] truncate">{props.repoAgent?.path}</span>
                </button>
              </div>
            </Show>

            <div class="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] px-5 py-6">
              <div class="mx-auto grid w-full max-w-[780px] min-w-0 grid-cols-1 gap-6 [&>*]:min-w-0">
                <Show when={Boolean(modelMismatch())}>
                  <div class="flex items-center justify-between gap-3 rounded-lg border border-line-accent/60 bg-accent/55 px-3.5 py-2.5 text-xs text-ink">
                    <span>
                      {t("desktop.agentsModelMismatchBanner", {
                        model: modelMismatch() ?? "",
                      })}
                    </span>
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
                </Show>
                <AgentCoreSection
                  detail={props}
                  draft={draft}
                  isBrandNew={!props.agent && !props.repoAgent}
                  readOnly={!props.canPublishToRepo}
                />
                <AgentRepoInventorySection
                  detail={props}
                  draft={draft}
                  knowledgeDocs={knowledgeDocs()}
                  repoActions={repoActions}
                />
              </div>
            </div>
          </Match>

          <Match when={wb.workbenchTab() === "chat"}>
            <div class="flex min-h-0 flex-1 flex-col">
              <PlaygroundSandboxBar
                detail={props}
                wb={wb}
                agentName={draft.state.name || t("desktop.agentsUntitled")}
                activeModelLabel={activeModelLabel()}
                isPublished={isPublished()}
              />
              <AgentStudioChatPane
                agentName={draft.state.name || t("desktop.agentsUntitled")}
                hasModel={Boolean(props.defaultModelId || draft.state.modelId)}
                modelMismatch={modelMismatch()}
                starterEvals={agentEvals()}
                wb={wb}
                onOpenSettings={props.onOpenSettings}
              />
            </div>
          </Match>

          <Match when={wb.workbenchTab() === "evals"}>
            <AgentStudioEvalsPane
              evals={agentEvals()}
              canManage={Boolean(props.agent)}
              wb={wb}
              onGenerateWithOrchestrator={handoffGenerateEvals}
            />
          </Match>
        </Switch>
      </section>

      <AgentIntegrateDialog
        open={integrateOpen()}
        onOpenChange={setIntegrateOpen}
        integrateMode={integrateMode()}
        onModeChange={setIntegrateMode}
        integrateFolder={integrateFolder()}
        onFolderChange={setIntegrateFolder}
        repoTargetFolders={props.repoTargetFolders}
        onSubmit={() => {
          setIntegrateOpen(false);
          props.onIntegrateWithAI(
            buildIntegratePrompt({
              name: draft.state.name,
              description: draft.state.description,
              instructions: draft.state.instructions,
              modelId: draft.state.modelId,
              defaultModelId: props.defaultModelId,
              integrateMode: integrateMode(),
              integrateFolder: integrateFolder(),
              skills: draft.skills(),
              knowledgeDocs: knowledgeDocs(),
              evals: agentEvals(),
            }),
          );
        }}
      />
    </div>
  );
}
