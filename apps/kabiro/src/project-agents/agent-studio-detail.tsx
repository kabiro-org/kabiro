import { createMemo, createSignal } from "solid-js";
import {
  isAgentSyncedWithRepo,
  normalizeProjectAgentCapabilities,
  type ProjectAgentEvalView,
  type ProjectAgentKnowledgeDoc,
  type ProjectAgentRunView,
  type ProjectAgentView,
  type ProjectMcpOption,
  type RepoAgentSummary,
  type RepoProcessorSummary,
  type RepoScorerSummary,
  type RepoToolSummary,
  type RepoWorkflowSummary,
  slugifyAgentName,
} from "#domain/project/agents";
import {
  AgentKnowledgeSection,
  AgentModelSettingsSection,
  AgentToolsAndSkillsSection,
} from "./agent-detail-capabilities";
import { AgentDetailHeader } from "./agent-detail-header";
import { buildIntegratePrompt } from "./agent-detail-helpers";
import { AgentIdentityPromptSection } from "./agent-detail-revisions";
import {
  type AgentDraftState,
  useAgentDraftState,
  useAgentRepoActions,
} from "./agent-detail-state";
import { AgentDetailWorkbench, AgentIntegrateDialog } from "./agent-detail-workbench";
import { useAgentWorkbenchState } from "./agent-detail-workbench-state";
import { AgentExtensionsStrip } from "./agent-extensions-strip";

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

function AgentDocumentColumn(props: {
  detailProps: AgentStudioDetailProps;
  draft: AgentDraftState;
  repoActions: ReturnType<typeof useAgentRepoActions>;
  knowledgeDocs: readonly ProjectAgentKnowledgeDoc[];
  otherAgents: readonly ProjectAgentView[];
  isPublished: boolean;
}) {
  const dp = () => props.detailProps;
  const draft = () => props.draft;

  return (
    <div class="min-h-0 overflow-y-auto border-b border-line-subtle bg-transparent px-7 py-6 lg:border-r lg:border-b-0">
      <div class="mx-auto grid max-w-2xl gap-6">
        <AgentIdentityPromptSection
          name={draft().name()}
          description={draft().description()}
          instructions={draft().instructions()}
          isPublished={props.isPublished}
          revisions={dp().agent?.revisions ?? []}
          historyOpen={draft().historyOpen()}
          diffVersion={draft().diffVersion()}
          onNameChange={(value) => {
            draft().setName(value);
            draft().scheduleAutosave();
          }}
          onDescriptionChange={(value) => {
            draft().setDescription(value);
            draft().scheduleAutosave();
          }}
          onInstructionsChange={(value) => {
            draft().setInstructions(value);
            draft().scheduleAutosave();
          }}
          onSaveMilestone={() => void draft().persistNow(true)}
          onToggleHistory={() => draft().setHistoryOpen((v) => !v)}
          onCloseHistory={() => draft().setHistoryOpen(false)}
          onDiffVersionChange={draft().setDiffVersion}
          onRestoreRevision={(rev) => {
            draft().setInstructions(rev.instructions);
            if (rev.modelId !== undefined) draft().setModelId(rev.modelId ?? "");
            void draft().persistNow(false, {
              instructions: rev.instructions,
              ...(rev.modelId !== undefined ? { modelId: rev.modelId ?? null } : {}),
            });
          }}
        />

        <AgentKnowledgeSection
          docs={props.knowledgeDocs}
          canRemove={Boolean(dp().agent)}
          uploading={props.repoActions.uploading()}
          onUploadFile={(file) => void props.repoActions.handleFileUpload(file)}
          onRemoveDoc={(id) => void props.repoActions.removeKnowledge(id)}
        />

        <AgentToolsAndSkillsSection
          mcps={dp().mcps}
          otherAgents={props.otherAgents}
          repoTools={dp().repoTools}
          repoWorkflows={dp().repoWorkflows}
          skills={draft().skills()}
          mcpIds={draft().mcpIds()}
          subAgentIds={draft().subAgentIds()}
          activeToolIds={draft().capabilities().tools}
          onToggleMcp={(id) => {
            const next = draft().mcpIds().includes(id)
              ? draft()
                  .mcpIds()
                  .filter((x) => x !== id)
              : [...draft().mcpIds(), id];
            draft().setMcpIds(next);
            void draft().persistNow(false, { mcpConnectionIds: next });
          }}
          onToggleSubAgent={(id) => {
            const next = draft().subAgentIds().includes(id)
              ? draft()
                  .subAgentIds()
                  .filter((x) => x !== id)
              : [...draft().subAgentIds(), id];
            draft().setSubAgentIds(next);
            void draft().persistNow(false, { subAgentIds: next });
          }}
          onToggleRepoTool={(toolId) => {
            const cur = draft().capabilities();
            const nextTools = cur.tools.includes(toolId)
              ? cur.tools.filter((id) => id !== toolId)
              : [...cur.tools, toolId];
            const nextCaps = normalizeProjectAgentCapabilities({ ...cur, tools: nextTools });
            draft().setCapabilities(nextCaps);
            void draft().persistNow(false, { capabilities: nextCaps });
          }}
          onAddSkill={(title, content) => {
            const next = [...draft().skills(), { id: crypto.randomUUID(), name: title, content }];
            draft().setSkills(next);
            void draft().persistNow(false, { skills: next });
          }}
          onRemoveSkill={(id) => {
            const next = draft()
              .skills()
              .filter((s) => s.id !== id);
            draft().setSkills(next);
            void draft().persistNow(false, { skills: next });
          }}
          onBuildCodeTool={dp().onBuildCodeTool}
          onOpenSection={dp().onOpenSection}
        />

        <AgentModelSettingsSection
          modelId={draft().modelId()}
          defaultModelId={dp().defaultModelId}
          availableModels={dp().availableModels}
          temperature={draft().temperature()}
          memoryEnabled={draft().memoryEnabled()}
          canDelete={Boolean(dp().agent)}
          deleting={props.repoActions.deleting()}
          onModelChange={(next) => {
            draft().setModelId(next);
            void draft().persistNow(false, { modelId: next.trim() || null });
          }}
          onTemperatureChange={(value) => {
            draft().setTemperature(value);
            draft().scheduleAutosave();
          }}
          onMemoryChange={(next) => {
            draft().setMemoryEnabled(next);
            void draft().persistNow(false, { memoryEnabled: next });
          }}
          onDelete={() => void props.repoActions.handleDelete()}
        />

        <AgentExtensionsStrip
          agentName={draft().name()}
          agentSlug={dp().agent?.slug ?? slugifyAgentName(draft().name())}
          mastraRoot={dp().repoAgent?.mastraRoot || dp().mastraRoots[0] || "src/mastra"}
          capabilities={draft().capabilities()}
          installedPackages={dp().installedMastraPackages}
          configuredEnvKeys={dp().configuredEnvKeys}
          repoProcessors={dp().repoProcessors}
          repoScorers={dp().repoScorers}
          onChangeCapabilities={(next) => {
            const normalized = normalizeProjectAgentCapabilities(next);
            draft().setCapabilities(normalized);
            void draft().persistNow(false, { capabilities: normalized });
          }}
          onWireExtension={dp().onIntegrateWithAI}
          onOpenSettings={dp().onOpenSettings}
        />
      </div>
    </div>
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
        name={draft.name()}
        switcherOptions={props.switcherOptions}
        activeOptionKey={props.activeOptionKey}
        isPublished={isPublished()}
        saveState={draft.saveState()}
        hasMastraInRepo={props.mastraRoots.length > 0}
        mastraRoots={props.mastraRoots}
        selectedMastraRoot={draft.selectedMastraRoot()}
        canPublishToRepo={props.canPublishToRepo}
        publishing={repoActions.publishing()}
        lastPrUrl={draft.lastPrUrl()}
        lastBranch={draft.lastBranch()}
        error={draft.error()}
        hasRepoDrift={hasRepoDrift()}
        repoAgentPath={props.repoAgent?.path}
        syncingRepo={repoActions.syncingRepo()}
        onToggleSidebar={props.onToggleSidebar}
        onBack={props.onBack}
        onSelectOption={props.onSelectOption}
        onSelectMastraRoot={draft.setSelectedMastraRoot}
        onOpenIntegrate={() => setIntegrateOpen(true)}
        onPublish={() => void repoActions.publishFastPath()}
        onSyncFromRepo={() => void repoActions.syncFromRepo()}
        onOpenSystem={props.onOpenSystem}
      />

      <div class="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)]">
        <AgentDocumentColumn
          detailProps={props}
          draft={draft}
          repoActions={repoActions}
          knowledgeDocs={knowledgeDocs()}
          otherAgents={otherAgents()}
          isPublished={isPublished()}
        />

        <AgentDetailWorkbench
          workbenchTab={wb.workbenchTab()}
          onWorkbenchTabChange={wb.setWorkbenchTab}
          agentName={draft.name()}
          hasModel={Boolean(props.defaultModelId || draft.modelId())}
          hasRepoAgent={Boolean(props.repoAgent)}
          isPublished={isPublished()}
          workspaceAwake={props.workspaceAwake}
          voiceActive={wb.voiceActive()}
          speakReplies={wb.speakReplies()}
          onToggleSpeakReplies={() => {
            const next = !wb.speakReplies();
            wb.setSpeakReplies(next);
            if (!next && typeof window !== "undefined") window.speechSynthesis?.cancel();
          }}
          compareMode={wb.compareMode()}
          onToggleCompareMode={() => wb.setCompareMode((v) => !v)}
          chatThreads={wb.chatThreads()}
          threadId={wb.threadId()}
          onSelectThread={wb.loadThreadTurns}
          onResetChat={() => {
            wb.setThreadId(`thread-${crypto.randomUUID().slice(0, 8)}`);
            wb.setTurns([]);
          }}
          replayHintVisible={wb.replayHintVisible()}
          onDismissReplayHint={() => wb.setReplayHintVisible(false)}
          turns={wb.turns()}
          chatInput={wb.chatInput()}
          onChatInputChange={wb.setChatInput}
          sending={wb.sending()}
          onSendChat={(event) => void wb.sendChat(event)}
          onTryStarter={(prompt) => {
            wb.setChatInput(prompt);
            void wb.sendChat();
          }}
          scrollRef={wb.setChatScrollRef}
          evals={agentEvals()}
          canManageEvals={Boolean(props.agent)}
          runningEvals={wb.runningEvals()}
          generatingEvals={wb.generatingEvals()}
          evalFormOpen={wb.evalFormOpen()}
          onEvalFormOpenChange={wb.setEvalFormOpen}
          evalName={wb.evalName()}
          onEvalNameChange={wb.setEvalName}
          evalPrompt={wb.evalPrompt()}
          onEvalPromptChange={wb.setEvalPrompt}
          evalExpected={wb.evalExpected()}
          onEvalExpectedChange={wb.setEvalExpected}
          onGenerateEvals={() => void wb.generateEvals()}
          onRunEvals={(evalID) => void wb.runEvals(evalID)}
          onDeleteEval={(evalID) => void wb.removeEval(evalID)}
          onSubmitAddEval={(event) => void wb.addEval(event)}
          onImportEvalBatch={wb.importEvalBatch}
          onOpenSettings={props.onOpenSettings}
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
