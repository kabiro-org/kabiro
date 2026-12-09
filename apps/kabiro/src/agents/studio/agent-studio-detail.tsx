import { createMemo, createSignal, Show } from "solid-js";
import {
  isAgentSyncedWithRepo,
  normalizeProjectAgentCapabilities,
  type ProjectAgentEvalView,
  type ProjectAgentRunView,
  type ProjectAgentView,
  type ProjectMcpOption,
  type RepoAgentSummary,
  type RepoProcessorSummary,
  type RepoScorerSummary,
  type RepoToolSummary,
  type RepoWorkflowSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Button } from "../../app/ui/button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "../../app/ui/dialog";
import { ChoiceSelect } from "../../app/ui/select";
import { SettingsScopeTabs } from "../../app/ui/settings-controls";
import {
  AgentIdentityPromptSection,
  AgentKnowledgeSection,
  AgentModelSettingsSection,
  AgentToolsAndSkillsSection,
} from "./agent-detail-capabilities";
import { buildIntegratePrompt, newChatThreadId } from "./agent-detail-helpers";
import {
  type AgentDraftState,
  useAgentDraftState,
  useAgentRepoActions,
} from "./agent-detail-state";
import { useAgentWorkbenchState } from "./agent-detail-workbench-state";
import { AgentExtensionsStrip } from "./agent-extensions-strip";
import { AgentOrb } from "./agent-orb";
import { AgentStudioChatPane } from "./agent-studio-chat-pane";
import { AgentStudioEvalsPane } from "./agent-studio-evals-pane";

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
  onBack: () => void;
  onToggleSidebar: () => void;
  onChanged: () => Promise<void>;
  onDeleted: () => Promise<void>;
  onIntegrateWithAI: (input: { title: string; prompt: string }) => void;
  onBuildCodeTool: () => void;
  onOpenSection: (section: "tools" | "workflows") => void;
  onOpenSystem?: (() => void) | undefined;
  onOpenPreview?: (() => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
}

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
  onOpenIntegrate: () => void;
}) {
  const dp = () => props.detail;
  const draft = () => props.draft;
  const hasMastraInRepo = () => dp().mastraRoots.length > 0;
  return (
    <>
      <header class="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle bg-transparent px-5 py-2.5">
        <div class="flex min-w-0 items-center gap-2">
          <button
            type="button"
            class="inline-grid size-7 cursor-pointer place-items-center rounded-sm border border-line-subtle bg-window text-ink-muted hover:border-line-accent hover:text-ink"
            title={t("desktop.agentsToggleSidebar")}
            aria-label={t("desktop.agentsToggleSidebar")}
            onClick={() => dp().onToggleSidebar()}
          >
            <Icon name="agent-panel" />
          </button>
          <button
            type="button"
            class="cursor-pointer rounded-sm border-0 bg-transparent px-1.5 py-1 text-xs font-medium text-ink-muted hover:bg-window hover:text-ink"
            onClick={() => dp().onBack()}
          >
            ← {t("desktop.agentsStudioHome")}
          </button>
          <span class="text-xs text-ink-faint">/</span>

          <AgentOrb seed={slugifyAgentName(draft().name())} size={18} />
          <Show
            when={dp().switcherOptions.length > 1}
            fallback={
              <h1 class="m-0 truncate font-sans text-sm font-semibold text-ink">
                {draft().name()}
              </h1>
            }
          >
            <h1 class="sr-only">{draft().name()}</h1>
            <ChoiceSelect
              aria-label={t("desktop.agentsNavAgents")}
              class="min-h-7 max-w-[220px] py-0.5 text-xs font-semibold"
              value={dp().activeOptionKey}
              options={dp().switcherOptions.map((opt) => ({ value: opt.key, label: opt.name }))}
              onChange={(next) => dp().onSelectOption(next)}
            />
          </Show>

          <span
            class={`rounded-pill px-2 py-0.5 text-[11px] font-medium ${
              props.isPublished
                ? "bg-[color-mix(in_srgb,var(--color-success)_16%,transparent)] text-ink"
                : "bg-card-subtle text-ink-muted"
            }`}
          >
            {props.isPublished
              ? t("desktop.agentsStatusPublished")
              : t("desktop.agentsStatusDraft")}
          </span>

          <Show when={draft().saveState() !== "idle"}>
            <span class="text-[11px] text-ink-faint">
              {draft().saveState() === "saving"
                ? t("desktop.agentsSaving")
                : t("desktop.agentsSaved")}
            </span>
          </Show>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <Show when={dp().onOpenSystem}>
            <button
              type="button"
              class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-sm border border-line-subtle bg-window px-2.5 text-xs font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink [&_svg]:size-3.5"
              onClick={() => dp().onOpenSystem?.()}
            >
              <Icon name="system" />
              <span>{t("desktop.agentsOpenInSystem")}</span>
            </button>
          </Show>
          <Show when={draft().lastPrUrl()}>
            {(url) => (
              <a
                href={url()}
                target="_blank"
                rel="noreferrer"
                class="inline-flex h-7.5 items-center gap-1 rounded-sm border border-line-subtle bg-window px-2.5 text-xs font-medium text-river-deep no-underline hover:border-line-accent"
              >
                <span>{t("desktop.agentsOpenPr")}</span>
                <Icon name="external" />
              </a>
            )}
          </Show>

          <Show when={hasMastraInRepo() && dp().mastraRoots.length > 1}>
            <ChoiceSelect
              aria-label={t("desktop.agentsPublishTargetRoot")}
              class="min-h-7.5 py-0.5 font-mono text-[11px]"
              value={draft().selectedMastraRoot()}
              options={dp().mastraRoots.map((root) => ({ value: root, label: root }))}
              onChange={(next) => draft().setSelectedMastraRoot(next)}
            />
          </Show>

          <Show
            when={hasMastraInRepo()}
            fallback={
              <Button
                type="button"
                class="primary-button h-7.5 px-3 text-xs"
                onClick={props.onOpenIntegrate}
              >
                <Icon name="agent" />
                <span>{t("desktop.agentsIntegrateButton")}</span>
              </Button>
            }
          >
            <Show when={dp().canPublishToRepo}>
              <Button
                type="button"
                class="primary-button h-7.5 px-3 text-xs"
                disabled={props.repoActions.publishing()}
                onClick={() => void props.repoActions.publishFastPath()}
              >
                <Icon name="external" />
                <span>
                  {props.repoActions.publishing()
                    ? t("desktop.agentsPublishing")
                    : t("desktop.agentsPublishToRepo")}
                </span>
              </Button>
            </Show>
          </Show>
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
            type="button"
            class="quiet-button h-6.5 px-2.5 text-[11px]"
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

function AgentDetailWorkbench(props: {
  detail: AgentStudioDetailProps;
  draft: AgentDraftState;
  wb: ReturnType<typeof useAgentWorkbenchState>;
  evals: readonly ProjectAgentEvalView[];
  isPublished: boolean;
}) {
  const dp = () => props.detail;
  const wb = () => props.wb;
  return (
    <div class="flex min-h-0 flex-col bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)]">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-5 py-2">
        <div class="flex items-center gap-2.5">
          <SettingsScopeTabs
            label={t("desktop.agentsTabChat")}
            value={wb().workbenchTab()}
            options={[
              { id: "chat", label: t("desktop.agentsTabChat") },
              { id: "evals", label: `${t("desktop.agentsTabEvals")} (${props.evals.length})` },
            ]}
            onChange={wb().setWorkbenchTab}
          />
          <Show when={dp().repoAgent}>
            <span class="inline-flex items-center gap-1.5 rounded-pill border border-line-subtle bg-window px-2 py-0.5 text-[10.5px] font-medium text-ink-muted">
              <span
                class={`size-1.5 rounded-full ${dp().workspaceAwake ? "bg-[var(--color-success)]" : "bg-ink-faint"}`}
              />
              <span>
                {dp().workspaceAwake
                  ? t("desktop.agentsRuntimeWorkspace")
                  : t("desktop.agentsRuntimePreview")}
              </span>
            </span>
          </Show>
        </div>

        <Show when={wb().workbenchTab() === "chat"}>
          <div class="flex items-center gap-1.5">
            <Show when={wb().voiceActive()}>
              <button
                type="button"
                data-active={wb().speakReplies() ? "true" : "false"}
                class={WORKBENCH_PILL_BTN}
                onClick={() => {
                  const next = !wb().speakReplies();
                  wb().setSpeakReplies(next);
                  if (!next && typeof window !== "undefined") window.speechSynthesis?.cancel();
                }}
              >
                <Icon name="mic" />
                <span>
                  {wb().speakReplies()
                    ? t("desktop.agentsVoiceSpeakStop")
                    : t("desktop.agentsVoiceSpeakReplies")}
                </span>
              </button>
            </Show>
            <Show when={dp().repoAgent && !props.isPublished}>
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
              <button
                type="button"
                class="cursor-pointer rounded-sm border border-line-subtle bg-window px-2 py-1 text-xs text-ink-muted hover:text-ink"
                onClick={() => {
                  wb().setThreadId(newChatThreadId());
                  wb().setTurns([]);
                }}
              >
                {t("desktop.agentsChatReset")}
              </button>
            </Show>
          </div>
        </Show>
      </div>

      <Show
        when={wb().workbenchTab() === "chat"}
        fallback={
          <AgentStudioEvalsPane evals={props.evals} canManage={Boolean(dp().agent)} wb={wb()} />
        }
      >
        <AgentStudioChatPane
          agentName={props.draft.name()}
          hasModel={Boolean(dp().defaultModelId || props.draft.modelId())}
          starterEvals={props.evals}
          wb={wb()}
          onOpenSettings={dp().onOpenSettings}
        />
      </Show>
    </div>
  );
}

function AgentIntegrateDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  integrateMode: "auto" | "folder";
  onModeChange: (mode: "auto" | "folder") => void;
  integrateFolder: string;
  onFolderChange: (folder: string) => void;
  repoTargetFolders: readonly string[];
  onSubmit: () => void;
}) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogBackdrop />
      <DialogContent class="max-w-md">
        <div class="flex items-center justify-between gap-3">
          <DialogTitle>{t("desktop.agentsIntegrateTitle")}</DialogTitle>
          <DialogClose class="quiet-button size-7 p-0">
            <Icon name="close" />
          </DialogClose>
        </div>
        <p class="m-0 mt-2 text-xs leading-relaxed text-ink-muted">
          {t("desktop.agentsIntegrateBody")}
        </p>
        <div class="mt-4 grid gap-2.5">
          <button
            type="button"
            class={`grid cursor-pointer gap-0.5 rounded-lg border p-3 text-left transition-colors ${
              props.integrateMode === "auto"
                ? "border-line-accent bg-accent/50"
                : "border-line-subtle bg-card hover:border-line-accent"
            }`}
            onClick={() => props.onModeChange("auto")}
          >
            <span class="text-xs font-semibold text-ink">
              {t("desktop.agentsIntegrateAutoLabel")}
            </span>
            <span class="text-xs text-ink-muted">{t("desktop.agentsIntegrateAutoDesc")}</span>
          </button>
          <div
            class={`grid gap-2 rounded-lg border p-3 transition-colors ${
              props.integrateMode === "folder"
                ? "border-line-accent bg-accent/50"
                : "border-line-subtle bg-card"
            }`}
          >
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 text-left text-xs font-semibold text-ink"
              onClick={() => props.onModeChange("folder")}
            >
              {t("desktop.agentsIntegrateFolderLabel")}
            </button>
            <Show when={props.integrateMode === "folder"}>
              <ChoiceSelect
                aria-label={t("desktop.agentsIntegrateFolderLabel")}
                class="w-full font-mono text-xs"
                value={props.integrateFolder}
                options={[
                  { value: "", label: t("desktop.agentsIntegrateFolderRoot") },
                  ...props.repoTargetFolders.map((folder) => ({ value: folder, label: folder })),
                ]}
                onChange={props.onFolderChange}
              />
            </Show>
          </div>
        </div>
        <div class="mt-5 flex justify-end gap-2">
          <DialogClose class="quiet-button h-8 px-3 text-xs">{t("common.cancel")}</DialogClose>
          <Button type="button" class="primary-button h-8 px-3.5 text-xs" onClick={props.onSubmit}>
            <Icon name="agent" />
            <span>{t("desktop.agentsIntegrateSubmit")}</span>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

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

  return (
    <div class="flex h-full min-h-0 flex-col bg-transparent">
      <AgentDetailHeader
        detail={props}
        draft={draft}
        repoActions={repoActions}
        isPublished={isPublished()}
        hasRepoDrift={hasRepoDrift()}
        onOpenIntegrate={() => setIntegrateOpen(true)}
      />

      <div class="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)]">
        <div class="min-h-0 overflow-y-auto border-b border-line-subtle bg-transparent px-7 py-6 lg:border-r lg:border-b-0">
          <div class="mx-auto grid max-w-2xl gap-6">
            <AgentIdentityPromptSection
              draft={draft}
              isPublished={isPublished()}
              revisions={props.agent?.revisions ?? []}
            />
            <AgentKnowledgeSection
              docs={knowledgeDocs()}
              canRemove={Boolean(props.agent)}
              repoActions={repoActions}
            />
            <AgentToolsAndSkillsSection detail={props} draft={draft} otherAgents={otherAgents()} />
            <AgentModelSettingsSection detail={props} draft={draft} repoActions={repoActions} />
            <AgentExtensionsStrip
              agentName={draft.name()}
              agentSlug={props.agent?.slug ?? slugifyAgentName(draft.name())}
              mastraRoot={props.repoAgent?.mastraRoot || props.mastraRoots[0] || "src/mastra"}
              capabilities={draft.capabilities()}
              installedPackages={props.installedMastraPackages}
              configuredEnvKeys={props.configuredEnvKeys}
              repoProcessors={props.repoProcessors}
              repoScorers={props.repoScorers}
              onChangeCapabilities={(next) => {
                const normalized = normalizeProjectAgentCapabilities(next);
                draft.setCapabilities(normalized);
                void draft.persistNow(false, { capabilities: normalized });
              }}
              onWireExtension={props.onIntegrateWithAI}
              onOpenSettings={props.onOpenSettings}
            />
          </div>
        </div>

        <AgentDetailWorkbench
          detail={props}
          draft={draft}
          wb={wb}
          evals={agentEvals()}
          isPublished={isPublished()}
        />
      </div>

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
