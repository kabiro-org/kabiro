import { Match, Show, Switch } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import {
  type ProjectAgentsStudioSnapshot,
  type ProjectAgentView,
  type RepoWorkflowSummary,
  slugifyAgentName,
} from "#domain/project/agents";
import { t } from "../i18n/client";
import { AgentStudioDetail, type UnifiedAgentOption } from "./agent-studio-detail";
import { AgentsCatalogHome } from "./agents-workspace-catalog";
import type { StudioSection, UnifiedAgentEntry } from "./agents-workspace-sidebar";
import { ActivityCatalogView, ToolsAndMcpsCatalogView } from "./studio-catalog-views";
import { WorkflowGraphView } from "./workflow-graph-view";

function findWorkflowMatch(
  workflows: readonly RepoWorkflowSummary[],
  identifier: string,
): RepoWorkflowSummary | undefined {
  const normalized = slugifyAgentName(identifier);
  return workflows.find(
    (wf) =>
      wf.id === identifier ||
      wf.name === identifier ||
      slugifyAgentName(wf.id) === normalized ||
      slugifyAgentName(wf.name) === normalized,
  );
}

export function AgentsWorkspaceSections(props: {
  projectID: string;
  snap: ProjectAgentsStudioSnapshot;
  section: StudioSection;
  unifiedAgents: readonly UnifiedAgentEntry[];
  switcherOptions: readonly UnifiedAgentOption[];
  selectedEntry: UnifiedAgentEntry | undefined;
  selectedWorkflowId: string | undefined;
  replayPrompt: { id: string; text: string } | undefined;
  replayWorkflowInput: { id: string; inputJson: string } | undefined;
  loading: boolean;
  creating: boolean;
  onRefresh: () => Promise<void>;
  onOpenCreate: () => void;
  onSelectAgentKey: (key: string | null) => void;
  onSelectWorkflowId: (id: string | undefined) => void;
  onSelectSection: (section: StudioSection) => void;
  onClearReplayPrompt: () => void;
  onClearReplayWorkflow: () => void;
  onSetReplayPrompt: (val: { id: string; text: string }) => void;
  onSetReplayWorkflow: (val: { id: string; inputJson: string }) => void;
  onToggleSidebar: () => void;
  onCollapseSidebar: () => void;
  onCreatePreset: (input: { name: string; description: string; instructions: string }) => void;
  onEnsureMaterialized: (entry: UnifiedAgentEntry) => Promise<ProjectAgentView>;
  onOpenAgentBySlugOrId: (id: string) => void;
  onOpenOrchestrator: (
    focus: StudioFocus,
    input: { title: string; prompt: string; autoSend?: boolean },
  ) => void;
  onOpenSystem?: (() => void) | undefined;
  onOpenSystemSignals?: (() => void) | undefined;
  onOpenPreview?: (() => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
  onOpenIDE?: (() => void) | undefined;
}) {
  return (
    <Switch>
      <Match when={props.section === "agents"}>
        <Show
          when={props.selectedEntry}
          fallback={
            <AgentsCatalogHome
              entries={props.unifiedAgents}
              loading={props.loading}
              creating={props.creating}
              onRefresh={() => void props.onRefresh()}
              onOpenCreate={props.onOpenCreate}
              onSelectAgent={(key) => props.onSelectAgentKey(key)}
              onCreatePreset={props.onCreatePreset}
            />
          }
        >
          {(entry) => (
            <AgentStudioDetail
              projectID={props.projectID}
              agent={entry().agent}
              repoAgent={entry().repoAgent}
              allAgents={props.snap.agents}
              switcherOptions={props.switcherOptions}
              activeOptionKey={entry().key}
              onSelectOption={(key) => props.onSelectAgentKey(key)}
              onEnsureMaterialized={() => props.onEnsureMaterialized(entry())}
              evals={props.snap.evals}
              runs={props.snap.runs}
              mcps={props.snap.mcpConnections}
              mastraRoots={props.snap.mastraRoots}
              repoTargetFolders={props.snap.repoTargetFolders}
              repoTools={props.snap.repoTools}
              repoWorkflows={props.snap.repoWorkflows}
              repoProcessors={props.snap.repoProcessors}
              repoScorers={props.snap.repoScorers}
              installedMastraPackages={props.snap.installedMastraPackages}
              configuredEnvKeys={props.snap.configuredEnvKeys}
              workspaceAwake={props.snap.workspaceAwake}
              defaultModelId={props.snap.defaultModelId}
              availableModels={props.snap.availableModels}
              canPublishToRepo={props.snap.canPublishToRepo}
              replayPrompt={props.replayPrompt}
              onBack={() => {
                props.onSelectAgentKey(null);
                props.onClearReplayPrompt();
                props.onCollapseSidebar();
              }}
              onToggleSidebar={props.onToggleSidebar}
              onChanged={props.onRefresh}
              onDeleted={async () => {
                props.onSelectAgentKey(null);
                await props.onRefresh();
              }}
              onIntegrateWithAI={(input) =>
                props.onOpenOrchestrator(
                  { studio: "agents", kind: "agent", id: entry().slug, label: entry().name },
                  input,
                )
              }
              onBuildCodeTool={() =>
                props.onOpenOrchestrator(
                  { studio: "agents", kind: "agent", id: entry().slug, label: entry().name },
                  {
                    title: `${t("desktop.agentsBuildCodeTool")} (${entry().name})`,
                    prompt: t("desktop.agentsBuildCodeToolPrompt"),
                  },
                )
              }
              onOpenSection={(targetSection) => {
                props.onSelectAgentKey(null);
                props.onSelectSection(targetSection);
              }}
              onOpenSystem={props.onOpenSystem}
              onOpenPreview={props.onOpenPreview}
              onOpenSettings={props.onOpenSettings}
            />
          )}
        </Show>
      </Match>

      <Match when={props.section === "workflows"}>
        <WorkflowGraphView
          projectID={props.projectID}
          workflows={props.snap.repoWorkflows}
          selectedWorkflowId={props.selectedWorkflowId}
          replayInput={props.replayWorkflowInput}
          onSelectWorkflow={props.onSelectWorkflowId}
          onWorkflowRunCompleted={props.onRefresh}
          onBackToStudio={() => {
            props.onSelectSection("agents");
            props.onSelectAgentKey(null);
            props.onClearReplayWorkflow();
            props.onCollapseSidebar();
          }}
          onToggleSidebar={props.onToggleSidebar}
          onBuildWorkflow={() =>
            props.onOpenOrchestrator(
              {
                studio: "agents",
                kind: "workflow",
                id: "new-workflow",
                label: t("desktop.agentsWorkflowsBuildNew"),
              },
              {
                title: t("desktop.agentsWorkflowsBuildNew"),
                prompt: t("desktop.agentsWorkflowsBuildPrompt"),
              },
            )
          }
          onEditStepWithAI={(input) =>
            props.onOpenOrchestrator(
              { studio: "agents", kind: "step", id: input.title, label: input.title },
              input,
            )
          }
          onOpenReferencedAgent={props.onOpenAgentBySlugOrId}
          onOpenPreview={props.onOpenPreview}
          onOpenIDE={props.onOpenIDE}
        />
      </Match>

      <Match when={props.section === "tools"}>
        <ToolsAndMcpsCatalogView
          tools={props.snap.repoTools}
          mcps={props.snap.mcpConnections}
          onBuildTool={() =>
            props.onOpenOrchestrator(
              {
                studio: "agents",
                kind: "tool",
                id: "new-tool",
                label: t("desktop.agentsBuildCodeTool"),
              },
              {
                title: t("desktop.agentsBuildCodeTool"),
                prompt: t("desktop.agentsBuildCodeToolPrompt"),
              },
            )
          }
          onEditToolWithAI={(input) =>
            props.onOpenOrchestrator(
              { studio: "agents", kind: "tool", id: input.title, label: input.title },
              input,
            )
          }
          onOpenSettings={props.onOpenSettings}
          onOpenIDE={props.onOpenIDE}
        />
      </Match>

      <Match when={props.section === "activity"}>
        <ActivityCatalogView
          projectID={props.projectID}
          agents={props.snap.agents}
          evals={props.snap.evals}
          runs={props.snap.runs}
          hasMonitoringHook={props.snap.hasMonitoringHook}
          onSelectAgent={props.onOpenAgentBySlugOrId}
          onReplayInChat={(agentID, prompt) => {
            props.onSetReplayPrompt({ id: crypto.randomUUID(), text: prompt });
            props.onOpenAgentBySlugOrId(agentID);
          }}
          onReplayWorkflow={(workflowIdentifier, inputJson) => {
            const match = findWorkflowMatch(props.snap.repoWorkflows, workflowIdentifier);
            props.onSelectWorkflowId(match?.id ?? props.snap.repoWorkflows[0]?.id);
            props.onSetReplayWorkflow({
              id: crypto.randomUUID(),
              inputJson: inputJson || "{}",
            });
            props.onSelectAgentKey(null);
            props.onSelectSection("workflows");
          }}
          onRefresh={props.onRefresh}
          onInvestigateWithAI={(input) =>
            props.onOpenOrchestrator(
              { studio: "agents", kind: "trace", id: input.title, label: input.title },
              { ...input, autoSend: true },
            )
          }
          onOpenSettings={props.onOpenSystemSignals ?? props.onOpenSettings}
        />
      </Match>
    </Switch>
  );
}
