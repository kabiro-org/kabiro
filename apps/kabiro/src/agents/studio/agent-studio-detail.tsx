import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import {
  isAgentSyncedWithRepo,
  type ProjectAgentEvalView,
  type ProjectAgentRunView,
  type ProjectAgentView,
  type ProjectAgentWorkflowStepState,
  type ProjectMcpOption,
  type RepoAgentSummary,
  type RepoProcessorSummary,
  type RepoScorerSummary,
  type RepoToolSummary,
  type RepoWorkflowNode,
  type RepoWorkflowSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { ChoiceSelect } from "../../app/ui/select";
import { AgentCapabilitiesSection, AgentCoreSection } from "./agent-detail-capabilities";
import { AgentIntegrateDialog, StepCodeCallout } from "./agent-detail-dialogs";
import {
  buildIntegratePrompt,
  buildUnifiedAgentFlow,
  newChatThreadId,
} from "./agent-detail-helpers";
import {
  type AgentDraftState,
  useAgentDraftState,
  useAgentRepoActions,
  useAgentWorkbenchState,
} from "./agent-detail-workbench-state";
import { AgentFlowCanvas } from "./agent-flow-canvas";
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
  agent: ProjectAgentView | undefined;
  repoAgent: RepoAgentSummary | undefined;
  allAgents: readonly ProjectAgentView[];
  switcherOptions: readonly UnifiedAgentOption[];
  activeOptionKey: string;
  onSelectOption: (key: string) => void;
  onEnsureMaterialized: () => Promise<ProjectAgentView>;
  evals: readonly ProjectAgentEvalView[];
  runs: readonly ProjectAgentRunView[];
  mcps: readonly ProjectMcpOption[];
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
  personalWorkspaceID?: string | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onBack: () => void;
  onChanged: () => Promise<void>;
  onAgentUpdated?: ((agent: ProjectAgentView) => void) | undefined;
  onDeleted: () => Promise<void>;
  onIntegrateWithAI: (input: { title: string; prompt: string }) => void;
  onBuildStepInBackground?: ((input: { title: string; prompt: string }) => void) | undefined;
  onViewOrchestrator?: (() => void) | undefined;
  onBuildCodeTool: () => void;
  onOpenSection: (section: "tools" | "workflows") => void;
  onOpenSystem?: (() => void) | undefined;
  onOpenPreview?: (() => void) | undefined;
  onOpenSettings?: ((category?: "environment") => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onRequestCapability?: ((input: { title: string; description: string }) => void) | undefined;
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

function resolveSectionForNode(node: RepoWorkflowNode): string {
  if (node.kind === "agent" || node.id === "__agent__") return "agent-section-core";
  return "agent-section-capabilities";
}

function scrollInspectorTo(container: HTMLDivElement | undefined, sectionId: string) {
  if (!container) return;
  const target = document.getElementById(sectionId);
  if (!target) return;
  const top =
    target.getBoundingClientRect().top -
    container.getBoundingClientRect().top +
    container.scrollTop -
    18;
  container.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
}

const HEADER_MENU_ITEM =
  "flex w-full cursor-pointer items-center gap-2.5 rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-ink transition-colors hover:bg-code [&_svg]:size-3.5 [&_svg]:flex-none";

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
  const [menuOpen, setMenuOpen] = createSignal(false);

  const tabs = (): ReadonlyArray<{
    id: DetailTab;
    label: () => string;
    count?: () => number;
  }> => [
    { id: "configure", label: () => t("desktop.agentsTabConfigure") },
    { id: "chat", label: () => t("desktop.agentsTabChat") },
    { id: "evals", label: () => t("desktop.agentsTabEvals"), count: () => props.evalCount },
  ];

  const hasLinksGroup = () => Boolean(draft().lastPrUrl() || dp().onOpenSystem);

  return (
    <>
      <header
        class={`flex h-11 flex-none items-center justify-between gap-2 border-b border-line-subtle bg-transparent px-3.5 ${
          dp().orchestratorOpen ? "" : "lg:grid lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]"
        }`}
      >
        <div class="flex min-w-0 items-center gap-2">
          <button
            type="button"
            aria-label={t("desktop.agentsBackToStudio")}
            data-tip={t("desktop.agentsBackToStudio")}
            data-tip-speed="quick"
            class="inline-grid size-7 flex-none cursor-pointer place-items-center rounded-sm border border-transparent bg-transparent text-ink-muted transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink [&_svg]:size-4"
            onClick={() => dp().onBack()}
          >
            <Icon name="arrow-left" />
          </button>
          <span class="flex-none">
            <AgentOrb seed={slugifyAgentName(draft().name() || "new-agent")} size={18} />
          </span>
          <Show
            when={dp().switcherOptions.length > 1 && dp().activeOptionKey !== "__new__"}
            fallback={
              <h1 class="m-0 truncate font-sans text-[13px] font-semibold text-ink">
                {draft().name() || t("desktop.agentsUntitled")}
              </h1>
            }
          >
            <h1 class="sr-only">{draft().name() || t("desktop.agentsUntitled")}</h1>
            <ChoiceSelect
              aria-label={t("desktop.agentsNavAgents")}
              class="min-h-7 max-w-[180px] min-w-0 py-0.5 text-xs font-semibold"
              value={dp().activeOptionKey}
              options={dp().switcherOptions.map((opt) => ({ value: opt.key, label: opt.name }))}
              onChange={(next) => dp().onSelectOption(next)}
            />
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
            <span>
              {props.isPublished ? t("desktop.agentsStatusLive") : t("desktop.agentsStatusDraft")}
            </span>
          </span>
          <Show when={draft().saveState() !== "idle"}>
            <span class="hidden flex-none text-[11px] text-ink-faint sm:inline">
              {draft().saveState() === "saving"
                ? t("desktop.agentsSaving")
                : t("desktop.agentsSaved")}
            </span>
          </Show>
        </div>

        <nav
          aria-label={t("desktop.agentsTabConfigure")}
          class={`flex h-11 min-w-0 flex-none items-stretch ${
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
                  class="relative -mb-px inline-flex flex-none cursor-pointer items-center gap-1.5 rounded-none border-0 bg-transparent px-0 text-xs font-medium text-ink-muted shadow-none transition-colors hover:text-ink aria-[current=page]:text-ink"
                  onClick={() => props.onSelectTab(tab.id)}
                >
                  <span>{tab.label()}</span>
                  <Show when={tab.count !== undefined && tab.count() > 0}>
                    <span class="font-mono text-[10.5px] tabular-nums text-ink-faint">
                      {tab.count?.()}
                    </span>
                  </Show>
                  <Show when={active()}>
                    <span class="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink" />
                  </Show>
                </button>
              );
            }}
          </For>
        </nav>

        <div class="flex flex-none items-center justify-end gap-1.5">
          <AgentSessionAction
            projectID={dp().projectID}
            personalWorkspaceID={dp().personalWorkspaceID}
            agentName={draft().name()}
            agentSlug={dp().agent?.slug ?? slugifyAgentName(draft().name())}
            mastraRoot={
              dp().repoAgent?.mastraRoot ||
              draft().selectedMastraRoot() ||
              dp().mastraRoots[0] ||
              "src/mastra"
            }
            hasMastraInRepo={hasMastraInRepo()}
            canPublishToRepo={dp().canPublishToRepo}
            publishing={props.repoActions.publishing()}
            capabilities={draft().capabilities()}
            installedMastraPackages={dp().installedMastraPackages}
            configuredEnvKeys={dp().configuredEnvKeys}
            evalSummary={
              props.evalCount > 0
                ? { passed: props.evalPassedCount, total: props.evalCount }
                : undefined
            }
            onPublishFastPath={props.repoActions.publishFastPath}
            onOpenIntegrate={props.onOpenIntegrate}
            onBuildInSession={dp().onBuildStepInBackground}
            onRequestDevSync={dp().onRequestCapability}
            onViewOrchestrator={dp().onViewOrchestrator}
            onOpenTicket={dp().onOpenTicket}
          />
          <Popover open={menuOpen()} onOpenChange={setMenuOpen}>
            <PopoverTrigger
              type="button"
              aria-label="More agent actions"
              class="inline-grid size-7 cursor-pointer place-items-center rounded-sm border border-transparent bg-transparent text-ink-muted transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink [&_svg]:size-4"
            >
              <Icon name="more" />
            </PopoverTrigger>
            <PopoverContent
              align="end"
              class="z-50 grid w-64 gap-0.5 rounded-xl border border-line-subtle bg-card p-1.5 shadow-float"
            >
              <button
                type="button"
                class="flex w-full cursor-pointer items-start gap-2.5 rounded-lg border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-ink transition-colors hover:bg-code [&_svg]:mt-0.5 [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-ink-muted"
                onClick={() => {
                  setMenuOpen(false);
                  void draft().persistNow(true);
                }}
              >
                <Icon name="history" />
                <span class="grid min-w-0 gap-0.5">
                  <span class="font-medium leading-tight text-ink">
                    {t("desktop.agentsSaveMilestone")}
                  </span>
                  <span class="text-[11px] leading-snug text-ink-muted">
                    {t("desktop.agentsSaveMilestoneHint")}
                  </span>
                </span>
              </button>
              <Show when={(dp().agent?.revisions?.length ?? 0) > 0}>
                <button
                  type="button"
                  class={`${HEADER_MENU_ITEM} justify-between`}
                  onClick={() => {
                    setMenuOpen(false);
                    props.onSelectTab("configure");
                    draft().setHistoryOpen((v) => !v);
                  }}
                >
                  <span class="flex items-center gap-2.5">
                    <Icon name="file" />
                    <span>{t("desktop.agentsVersionHistory")}</span>
                  </span>
                  <span class="font-mono text-[10.5px] text-ink-faint">
                    v{dp().agent?.revisions?.at(-1)?.version ?? 1}
                  </span>
                </button>
              </Show>
              <Show when={hasLinksGroup()}>
                <hr class="my-1 border-0 border-t border-line-subtle" />
                <Show when={draft().lastPrUrl()}>
                  {(url) => (
                    <a
                      href={url()}
                      target="_blank"
                      rel="noreferrer"
                      class={`${HEADER_MENU_ITEM} text-river-deep no-underline`}
                      onClick={() => setMenuOpen(false)}
                    >
                      <Icon name="external" />
                      <span>{t("desktop.agentsOpenPr")}</span>
                    </a>
                  )}
                </Show>
                <Show when={dp().onOpenSystem}>
                  <button
                    type="button"
                    class={HEADER_MENU_ITEM}
                    onClick={() => {
                      setMenuOpen(false);
                      dp().onOpenSystem?.();
                    }}
                  >
                    <Icon name="system" />
                    <span>{t("desktop.agentsOpenInSystem")}</span>
                  </button>
                </Show>
              </Show>
              <Show when={Boolean(dp().agent)}>
                <hr class="my-1 border-0 border-t border-line-subtle" />
                <button
                  type="button"
                  disabled={props.repoActions.deleting()}
                  class={`${HEADER_MENU_ITEM} text-[var(--color-danger)] disabled:opacity-50`}
                  onClick={() => {
                    setMenuOpen(false);
                    void props.repoActions.handleDelete();
                  }}
                >
                  <Icon name="trash" />
                  <span>{t("desktop.agentsDeleteAgent")}</span>
                </button>
              </Show>
            </PopoverContent>
          </Popover>
        </div>
      </header>

      <Show when={draft().error()}>
        {(msg) => (
          <div
            class="border-b border-[color-mix(in_srgb,var(--color-danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] px-5 py-2 text-xs text-ink"
            role="alert"
          >
            {msg()}
          </div>
        )}
      </Show>
      <Show when={props.hasRepoDrift}>
        <div class="flex items-center justify-between gap-3 border-b border-line-subtle bg-accent/50 px-5 py-2 text-xs text-ink">
          <span>
            {t("desktop.agentsRepoDriftNotice")} ({dp().repoAgent?.path})
          </span>
          <Button
            variant="quiet"
            size="xs"
            disabled={props.repoActions.syncingRepo()}
            onClick={() => void props.repoActions.syncFromRepo()}
          >
            {t("desktop.agentsRepoDriftSync")}
          </Button>
        </div>
      </Show>
      <Show when={draft().lastBranch() && !draft().error()}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--color-success)_10%,transparent)] px-5 py-1.5 text-xs text-ink">
          <span>{t("desktop.agentsPublishedSuccess", { branch: draft().lastBranch() ?? "" })}</span>
          <Show when={draft().lastPrUrl()}>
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
  return (
    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-window/45 px-4 py-2">
      <div class="flex min-w-0 flex-wrap items-center gap-2">
        <span class="flex-none">
          <AgentOrb seed={slugifyAgentName(props.agentName || "agent")} size={18} />
        </span>
        <span class="inline-flex flex-none items-center gap-1.5 rounded-pill border border-line-accent/60 bg-accent/65 px-2.5 py-0.5 text-[11px] font-medium text-river-deep">
          <span class="size-1.5 rounded-full bg-river-deep" />
          <span>{t("desktop.agentsPlaygroundSandboxBadge")}</span>
        </span>
        <span class="truncate font-mono text-[11px] text-ink-muted">{props.activeModelLabel}</span>
        <span class="text-ink-faint" aria-hidden="true">
          ·
        </span>
        <span class="flex-none text-[11px] font-medium text-ink-muted">
          {props.isPublished ? t("desktop.agentsStatusLive") : t("desktop.agentsStatusDraft")}
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <Show when={wb().voiceActive()}>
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
              <span>
                {wb().voicePlaybackSource() === "mastra"
                  ? t("desktop.agentsVoiceSourceMastra")
                  : wb().voicePlaybackSource() === "synthesizing"
                    ? t("desktop.agentsVoiceSynthesizing")
                    : t("desktop.agentsVoiceSourceBrowser")}
              </span>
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

const EMPTY_STEP_STATES = new Map<string, ProjectAgentWorkflowStepState>();

export function AgentStudioDetail(props: AgentStudioDetailProps) {
  const draft = useAgentDraftState(props);
  const knowledgeDocs = () => props.agent?.knowledgeDocs ?? props.repoAgent?.knowledgeDocs ?? [];
  const otherAgents = createMemo(() => props.allAgents.filter((a) => a.id !== props.agent?.id));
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
        description: draft.description(),
        instructions: draft.instructions(),
        skills: draft.skills(),
        knowledgeDocs: knowledgeDocs(),
        capabilities: draft.capabilities(),
      },
      repo,
    );
  });
  const hasRepoDrift = createMemo(() =>
    Boolean(props.agent && props.repoAgent && !isPublished() && props.agent.publishedAt),
  );

  const repoActions = useAgentRepoActions(props, draft);
  const wb = useAgentWorkbenchState(props, draft, isPublished);
  const [integrateOpen, setIntegrateOpen] = createSignal(false);
  const [integrateMode, setIntegrateMode] = createSignal<"auto" | "folder">("auto");
  const [integrateFolder, setIntegrateFolder] = createSignal(props.repoTargetFolders[0] ?? "");
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | undefined>(undefined);
  const [stepCodeNodeId, setStepCodeNodeId] = createSignal<string | undefined>(undefined);
  const [configurePaneView, setConfigurePaneView] = createSignal<"details" | "flow">("details");
  let inspectorScrollRef: HTMLDivElement | undefined;

  const activeOptionKey = createMemo(() => props.activeOptionKey);
  createEffect(activeOptionKey, () => {
    setConfigurePaneView("details");
    setSelectedNodeId(undefined);
    setStepCodeNodeId(undefined);
  });

  const agentSlug = createMemo(() => props.agent?.slug ?? slugifyAgentName(draft.name()));
  const activeModelLabel = createMemo(
    () => draft.modelId() || props.defaultModelId || t("desktop.agentsFieldModelFallback"),
  );
  const unifiedFlow = createMemo(() =>
    buildUnifiedAgentFlow({
      agentName: draft.name(),
      agentSlug: agentSlug(),
      modelLabel: draft.modelId() || props.defaultModelId || "default",
      reasoningEffort: draft.reasoningEffort(),
      capabilities: draft.capabilities(),
      repoTools: props.repoTools,
      subAgentNames: otherAgents()
        .filter((a) => draft.subAgentIds().includes(a.id))
        .map((a) => a.name),
      knowledgeCount: knowledgeDocs().length,
      evalCount: agentEvals().length,
      repoWorkflows: props.repoWorkflows,
    }),
  );

  const selectedStepNode = createMemo(() => {
    const id = stepCodeNodeId();
    if (!id || !unifiedFlow().isRealWorkflow) return undefined;
    return unifiedFlow().nodes.find((n) => n.id === id);
  });

  function handleSelectCanvasNode(node: RepoWorkflowNode) {
    setSelectedNodeId(node.id);
    wb.setWorkbenchTab("configure");
    if (props.orchestratorOpen || (typeof window !== "undefined" && window.innerWidth < 1024)) {
      setConfigurePaneView("details");
    }
    const isWorkflowStep =
      unifiedFlow().isRealWorkflow &&
      node.kind !== "start" &&
      node.kind !== "agent" &&
      node.kind !== "end";
    setStepCodeNodeId(isWorkflowStep ? node.id : undefined);
    queueMicrotask(() => {
      if (isWorkflowStep) {
        inspectorScrollRef?.scrollTo({ top: 0, behavior: "smooth" });
      } else {
        scrollInspectorTo(inspectorScrollRef, resolveSectionForNode(node));
      }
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
            <div
              class={`flex flex-none items-center justify-between gap-2 border-b border-line-subtle bg-window/40 px-4 py-1.5 ${
                props.orchestratorOpen ? "" : "lg:hidden"
              }`}
            >
              <div
                class="inline-flex items-center gap-0.5 rounded-pill border border-line-subtle bg-card/80 p-0.5"
                role="tablist"
                aria-label={t("desktop.agentsTabConfigure")}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={configurePaneView() === "details" ? "true" : "false"}
                  data-active={configurePaneView() === "details" ? "true" : "false"}
                  class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border-0 bg-transparent px-2.5 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:bg-accent data-[active=true]:text-river-deep"
                  onClick={() => setConfigurePaneView("details")}
                >
                  <span>{t("desktop.agentsConfigureViewDetails")}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={configurePaneView() === "flow" ? "true" : "false"}
                  data-active={configurePaneView() === "flow" ? "true" : "false"}
                  class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border-0 bg-transparent px-2.5 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:bg-accent data-[active=true]:text-river-deep"
                  onClick={() => setConfigurePaneView("flow")}
                >
                  <Show when={unifiedFlow().isRealWorkflow}>
                    <span class="size-1.5 rounded-full bg-river-deep" />
                  </Show>
                  <span>{t("desktop.agentsFlowToggle")}</span>
                </button>
              </div>
              <Show when={unifiedFlow().workflow}>
                {(wf) => (
                  <span class="truncate font-mono text-[11px] text-ink-faint">{wf().name}</span>
                )}
              </Show>
            </div>

            <div
              class={`grid min-h-0 flex-1 grid-cols-1 ${
                props.orchestratorOpen
                  ? ""
                  : "lg:grid-cols-[minmax(0,1fr)_480px] xl:grid-cols-[minmax(0,1fr)_520px]"
              }`}
            >
              <div
                class={`min-h-0 min-w-0 flex-col ${
                  props.orchestratorOpen
                    ? configurePaneView() === "flow"
                      ? "flex"
                      : "hidden"
                    : configurePaneView() === "flow"
                      ? "flex lg:border-r lg:border-line-subtle"
                      : "hidden lg:flex lg:border-r lg:border-line-subtle"
                }`}
              >
                <AgentFlowCanvas
                  flow={unifiedFlow()}
                  agentSlug={agentSlug()}
                  selectedNodeId={selectedNodeId()}
                  runStepByNodeId={EMPTY_STEP_STATES}
                  onSelectNode={handleSelectCanvasNode}
                  onInsertStepWithAI={(input) => {
                    setConfigurePaneView("flow");
                    props.onIntegrateWithAI(input);
                  }}
                  onBuildStepInBackground={props.onBuildStepInBackground}
                  onRequestCapability={props.onRequestCapability}
                  onViewOrchestrator={props.onViewOrchestrator}
                  onOpenWorkflowRun={
                    unifiedFlow().isRealWorkflow
                      ? () => props.onOpenSection("workflows")
                      : undefined
                  }
                />
              </div>

              <div
                ref={(el) => {
                  inspectorScrollRef = el;
                }}
                class={`min-h-0 min-w-0 overflow-x-hidden overflow-y-auto bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] px-5 py-5 ${
                  props.orchestratorOpen
                    ? configurePaneView() === "details"
                      ? "block"
                      : "hidden"
                    : configurePaneView() === "details"
                      ? "block"
                      : "hidden lg:block"
                }`}
              >
                <div
                  class={`grid min-w-0 grid-cols-1 gap-6 [&>*]:min-w-0 ${
                    props.orchestratorOpen ? "mx-auto w-full max-w-[740px]" : ""
                  }`}
                >
                  <Show when={selectedStepNode() && unifiedFlow().workflow}>
                    <StepCodeCallout
                      node={selectedStepNode() as RepoWorkflowNode}
                      workflow={unifiedFlow().workflow as RepoWorkflowSummary}
                      repoTools={props.repoTools}
                      onDismiss={() => setStepCodeNodeId(undefined)}
                      onEditWithAI={props.onIntegrateWithAI}
                      onOpenIDE={props.onOpenIDE}
                    />
                  </Show>
                  <AgentCoreSection
                    detail={props}
                    draft={draft}
                    isBrandNew={!props.agent && !props.repoAgent}
                    revisions={props.agent?.revisions ?? []}
                  />
                  <AgentCapabilitiesSection
                    detail={props}
                    draft={draft}
                    otherAgents={otherAgents()}
                    knowledgeDocs={knowledgeDocs()}
                    repoActions={repoActions}
                  />
                </div>
              </div>
            </div>
          </Match>

          <Match when={wb.workbenchTab() === "chat"}>
            <div class="flex min-h-0 flex-1 flex-col">
              <PlaygroundSandboxBar
                detail={props}
                wb={wb}
                agentName={draft.name() || t("desktop.agentsUntitled")}
                activeModelLabel={activeModelLabel()}
                isPublished={isPublished()}
              />
              <AgentStudioChatPane
                agentName={draft.name() || t("desktop.agentsUntitled")}
                hasModel={Boolean(props.defaultModelId || draft.modelId())}
                starterEvals={agentEvals()}
                wb={wb}
                onOpenSettings={props.onOpenSettings}
              />
            </div>
          </Match>

          <Match when={wb.workbenchTab() === "evals"}>
            <AgentStudioEvalsPane evals={agentEvals()} canManage={Boolean(props.agent)} wb={wb} />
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
              name: draft.name(),
              description: draft.description(),
              instructions: draft.instructions(),
              modelId: draft.modelId(),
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
