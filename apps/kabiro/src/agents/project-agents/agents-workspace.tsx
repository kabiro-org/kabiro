import { createEffect, createMemo, createSignal, Match, Show, Switch } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import {
  isAgentSyncedWithRepo,
  type ProjectAgentsStudioSnapshot,
  type ProjectAgentView,
  type RepoAgentSummary,
  type RepoWorkflowSummary,
  slugifyAgentName,
} from "#domain/project/agents";
import { zeroQueries } from "#zero-schema";
import { useZeroQuery } from "#zero-solid";
import { t } from "../../app/i18n/client";
import {
  createProjectAgent,
  getProjectAgentsStudio,
  importProjectRepoAgent,
} from "../../platform/server-functions/project-agents";
import { serverCall } from "../../platform/server-functions/result";
import { errorText } from "./agent-detail-helpers";
import { AgentStudioDetail, type UnifiedAgentOption } from "./agent-studio-detail";
import { AgentsCatalogHome, CreateAgentDialog } from "./agents-workspace-catalog";
import {
  AgentsWorkspaceSidebar,
  type StudioSection,
  type UnifiedAgentEntry,
} from "./agents-workspace-sidebar";
import { ActivityCatalogView, ToolsAndMcpsCatalogView } from "./studio-catalog-views";
import { WorkflowGraphView } from "./workflow-graph-view";

export type AgentsStudioTarget = {
  kind: "agent" | "workflow";
  id: string;
  nonce?: number | undefined;
};

export interface AgentsWorkspaceProps {
  projectID: string;
  projectName: string;
  initialTarget?: AgentsStudioTarget | undefined;
  onBuildWithOrchestrator: (input: { title: string; prompt: string }) => void;
  onOpenStudioOrchestrator?:
    | ((input: { focus: StudioFocus; message?: string; autoSend?: boolean }) => void)
    | undefined;
  onOpenSettings?: (() => void) | undefined;
  onOpenSystem?: (() => void) | undefined;
  onOpenSystemSignals?: (() => void) | undefined;
  onOpenPreview?: (() => void) | undefined;
  onOpenIDE?: (() => void) | undefined;
}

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

function buildUnifiedAgents(snap: ProjectAgentsStudioSnapshot | undefined): UnifiedAgentEntry[] {
  if (!snap) return [];
  const repoBySlug = new Map<string, RepoAgentSummary>(
    snap.repoAgents.map((ra) => [slugifyAgentName(ra.id || ra.name), ra]),
  );
  const matchedRepoSlugs = new Set<string>();
  const entries: UnifiedAgentEntry[] = snap.agents.map((agent) => {
    const repoMatch = repoBySlug.get(agent.slug);
    if (repoMatch) matchedRepoSlugs.add(agent.slug);
    return {
      key: `db:${agent.id}`,
      slug: agent.slug,
      name: agent.name,
      description: agent.description,
      model: agent.modelId ?? snap.defaultModelId,
      mastraRoot: repoMatch?.mastraRoot,
      published: repoMatch ? isAgentSyncedWithRepo(agent, repoMatch) : false,
      knowledgeCount: agent.knowledgeDocs.length,
      evalCount: snap.evals.filter((e) => e.agentId === agent.id).length,
      agent,
      repoAgent: repoMatch,
    };
  });

  for (const ra of snap.repoAgents) {
    const slug = slugifyAgentName(ra.id || ra.name);
    if (matchedRepoSlugs.has(slug)) continue;
    entries.push({
      key: `repo:${ra.id}`,
      slug,
      name: ra.name,
      description: ra.description,
      model: ra.model ?? snap.defaultModelId,
      mastraRoot: ra.mastraRoot,
      published: true,
      knowledgeCount: ra.knowledgeDocs.length,
      evalCount: ra.evals.length,
      repoAgent: ra,
    });
  }
  return entries;
}

export function AgentsWorkspace(props: AgentsWorkspaceProps) {
  const [section, setSection] = createSignal<StudioSection>("agents");
  const [snapshot, setSnapshot] = createSignal<ProjectAgentsStudioSnapshot | undefined>(undefined);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  const [selectedAgentKey, setSelectedAgentKey] = createSignal<string | null>(null);
  const [selectedWorkflowId, setSelectedWorkflowId] = createSignal<string | undefined>(undefined);
  const [replayPrompt, setReplayPrompt] = createSignal<{ id: string; text: string } | undefined>(
    undefined,
  );
  const [replayWorkflowInput, setReplayWorkflowInput] = createSignal<
    { id: string; inputJson: string } | undefined
  >(undefined);
  const [sidebarPinnedOpen, setSidebarPinnedOpen] = createSignal(false);
  const [createOpen, setCreateOpen] = createSignal(false);
  const [creating, setCreating] = createSignal(false);

  async function refresh() {
    const projectID = props.projectID;
    if (!projectID) return;
    setLoading(true);
    setError("");
    try {
      const next = await serverCall(getProjectAgentsStudio({ data: [projectID] }));
      if (props.projectID === projectID) setSnapshot(next);
    } catch (cause) {
      if (props.projectID === projectID) setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }

  const zeroAgents = useZeroQuery(() =>
    props.projectID ? zeroQueries.projectAgents.byProject({ projectId: props.projectID }) : null,
  );
  const zeroEvals = useZeroQuery(() =>
    props.projectID
      ? zeroQueries.projectAgents.evalsByProject({ projectId: props.projectID })
      : null,
  );
  const zeroRuns = useZeroQuery(() =>
    props.projectID
      ? zeroQueries.projectAgents.runsByProject({ projectId: props.projectID })
      : null,
  );
  const zeroMemberships = useZeroQuery(() =>
    props.projectID ? zeroQueries.memberships.list() : null,
  );
  const zeroAgentsSignature = createMemo(() => {
    const projectID = props.projectID;
    if (!projectID) return "";
    const agents = (zeroAgents.data() ?? [])
      .map((item) => `${item.id}:${item.updatedAt}:${item.publishedAt ?? ""}`)
      .join("|");
    const evals = (zeroEvals.data() ?? [])
      .map((item) => `${item.id}:${item.updatedAt}:${item.lastStatus}:${item.lastRunAt ?? ""}`)
      .join("|");
    const runs = (zeroRuns.data() ?? [])
      .map((item) => `${item.id}:${item.status}:${item.createdAt}`)
      .join("|");
    const membership = (zeroMemberships.data() ?? [])
      .filter((item) => item.projectId === projectID)
      .map((item) => `${item.role}:${item.manageProject}`)
      .join("|");
    return `${projectID}::${agents}#${evals}#${runs}#${membership}`;
  });
  let lastZeroAgentsSignature = "";
  createEffect(
    () => props.projectID,
    () => {
      lastZeroAgentsSignature = "";
      setSelectedAgentKey(null);
      setSelectedWorkflowId(undefined);
      setReplayPrompt(undefined);
      setReplayWorkflowInput(undefined);
      setSection("agents");
      setSidebarPinnedOpen(false);
      void refresh();
    },
  );
  createEffect(zeroAgentsSignature, (signature) => {
    if (!signature) return;
    if (!lastZeroAgentsSignature) {
      lastZeroAgentsSignature = signature;
      return;
    }
    if (signature !== lastZeroAgentsSignature) {
      lastZeroAgentsSignature = signature;
      void refresh();
    }
  });

  const unifiedAgents = createMemo(() => buildUnifiedAgents(snapshot()));
  const switcherOptions = createMemo<UnifiedAgentOption[]>(() =>
    unifiedAgents().map(({ key, name, slug, published }) => ({ key, name, slug, published })),
  );
  const selectedEntry = createMemo(() => {
    const key = selectedAgentKey();
    return key ? unifiedAgents().find((entry) => entry.key === key) : undefined;
  });
  const isFocusMode = createMemo(
    () =>
      (section() === "agents" && Boolean(selectedEntry())) ||
      (section() === "workflows" && (snapshot()?.repoWorkflows.length ?? 0) > 0),
  );
  const showSidebar = createMemo(() => !isFocusMode() || sidebarPinnedOpen());

  function openOrchestrator(
    focus: StudioFocus,
    input: { title: string; prompt: string; autoSend?: boolean },
  ) {
    if (props.onOpenStudioOrchestrator) {
      props.onOpenStudioOrchestrator({
        focus,
        message: input.prompt,
        autoSend: input.autoSend ?? false,
      });
    } else {
      props.onBuildWithOrchestrator({ title: input.title, prompt: input.prompt });
    }
  }

  async function createAndOpenAgent(input: {
    name: string;
    description: string;
    instructions: string;
  }): Promise<boolean> {
    if (!input.name.trim() || creating()) return false;
    setCreating(true);
    setError("");
    try {
      const created = await serverCall(
        createProjectAgent({
          data: [
            props.projectID,
            {
              name: input.name.trim(),
              description: input.description.trim(),
              instructions: input.instructions.trim(),
            },
          ],
        }),
      );
      setCreateOpen(false);
      await refresh();
      setSection("agents");
      setSelectedAgentKey(`db:${created.id}`);
      return true;
    } catch (cause) {
      setError(errorText(cause));
      return false;
    } finally {
      setCreating(false);
    }
  }

  function openAgentBySlugOrId(identifier: string) {
    const slug = slugifyAgentName(identifier);
    const match = unifiedAgents().find(
      (entry) =>
        entry.slug === slug ||
        entry.agent?.id === identifier ||
        entry.repoAgent?.id === identifier ||
        entry.name === identifier,
    );
    if (match) {
      setSection("agents");
      setSelectedAgentKey(match.key);
    }
  }

  let lastAppliedTargetKey = "";
  createEffect(
    () => [props.initialTarget, snapshot()] as const,
    ([target, snap]) => {
      if (!target || !snap) return;
      const targetKey = `${target.kind}:${target.id}:${target.nonce ?? 0}`;
      if (targetKey === lastAppliedTargetKey) return;
      lastAppliedTargetKey = targetKey;
      if (target.kind === "workflow") {
        setSelectedAgentKey(null);
        setSelectedWorkflowId(
          findWorkflowMatch(snap.repoWorkflows, target.id)?.id ?? snap.repoWorkflows[0]?.id,
        );
        setSection("workflows");
      } else {
        openAgentBySlugOrId(target.id);
      }
    },
  );

  async function ensureMaterialized(entry: UnifiedAgentEntry): Promise<ProjectAgentView> {
    if (entry.agent) return entry.agent;
    if (!entry.repoAgent) throw new Error("Agent not found.");
    const imported = await serverCall(
      importProjectRepoAgent({ data: [props.projectID, entry.repoAgent.id] }),
    );
    await refresh();
    setSelectedAgentKey(`db:${imported.id}`);
    return imported;
  }

  const toolsAndMcpsCount = () =>
    (snapshot()?.repoTools.length ?? 0) + (snapshot()?.mcpConnections.length ?? 0);
  const failedActivityCount = () => {
    const snap = snapshot();
    if (!snap) return 0;
    return (
      snap.evals.filter((e) => e.lastStatus === "fail").length +
      snap.runs.filter((r) => r.source === "production" && r.status === "error").length
    );
  };

  return (
    <section
      class={`agents-workspace grid h-full min-h-0 bg-transparent text-ink ${
        showSidebar()
          ? "grid-cols-1 md:grid-cols-[var(--history-panel-width)_minmax(0,1fr)]"
          : "grid-cols-1"
      }`}
      aria-label={t("desktop.agentsSpaceTitle")}
    >
      <Show when={showSidebar()}>
        <AgentsWorkspaceSidebar
          section={section()}
          unifiedAgents={unifiedAgents()}
          workflows={snapshot()?.repoWorkflows ?? []}
          selectedAgentKey={selectedAgentKey()}
          selectedWorkflowId={selectedWorkflowId()}
          toolsAndMcpsCount={toolsAndMcpsCount()}
          failedActivityCount={failedActivityCount()}
          onSelectSection={(next) => {
            setSection(next);
            setSelectedAgentKey(null);
          }}
          onSelectAgent={(key) => {
            setSection("agents");
            setSelectedAgentKey(key);
          }}
          onSelectWorkflow={(id) => {
            setSection("workflows");
            setSelectedAgentKey(null);
            setSelectedWorkflowId(id);
          }}
          onOpenCreateAgent={() => setCreateOpen(true)}
          onBuildNewWorkflow={() =>
            props.onBuildWithOrchestrator({
              title: t("desktop.agentsWorkflowsBuildNew"),
              prompt: t("desktop.agentsWorkflowsBuildPrompt"),
            })
          }
        />
      </Show>

      <div class="flex min-h-0 flex-col overflow-hidden">
        <Show when={error()}>
          {(msg) => (
            <div
              class="border-b border-[color-mix(in_srgb,var(--color-danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] px-5 py-2 text-xs text-ink"
              role="alert"
            >
              {msg()}
            </div>
          )}
        </Show>

        <Show
          when={snapshot()}
          fallback={
            <div class="flex flex-1 items-center justify-center text-sm text-ink-muted">
              {t("desktop.agentsLoading")}
            </div>
          }
        >
          {(snap) => (
            <Switch>
              <Match when={section() === "agents"}>
                <Show
                  when={selectedEntry()}
                  fallback={
                    <AgentsCatalogHome
                      entries={unifiedAgents()}
                      loading={loading()}
                      creating={creating()}
                      onRefresh={() => void refresh()}
                      onOpenCreate={() => setCreateOpen(true)}
                      onSelectAgent={setSelectedAgentKey}
                      onCreatePreset={(input) => void createAndOpenAgent(input)}
                    />
                  }
                >
                  {(entry) => (
                    <AgentStudioDetail
                      projectID={props.projectID}
                      agent={entry().agent}
                      repoAgent={entry().repoAgent}
                      allAgents={snap().agents}
                      switcherOptions={switcherOptions()}
                      activeOptionKey={entry().key}
                      onSelectOption={setSelectedAgentKey}
                      onEnsureMaterialized={() => ensureMaterialized(entry())}
                      evals={snap().evals}
                      runs={snap().runs}
                      mcps={snap().mcpConnections}
                      mastraRoots={snap().mastraRoots}
                      repoTargetFolders={snap().repoTargetFolders}
                      repoTools={snap().repoTools}
                      repoWorkflows={snap().repoWorkflows}
                      repoProcessors={snap().repoProcessors}
                      repoScorers={snap().repoScorers}
                      installedMastraPackages={snap().installedMastraPackages}
                      configuredEnvKeys={snap().configuredEnvKeys}
                      workspaceAwake={snap().workspaceAwake}
                      defaultModelId={snap().defaultModelId}
                      availableModels={snap().availableModels}
                      canPublishToRepo={snap().canPublishToRepo}
                      replayPrompt={replayPrompt()}
                      onBack={() => {
                        setSelectedAgentKey(null);
                        setReplayPrompt(undefined);
                        setSidebarPinnedOpen(false);
                      }}
                      onToggleSidebar={() => setSidebarPinnedOpen((v) => !v)}
                      onChanged={refresh}
                      onDeleted={async () => {
                        setSelectedAgentKey(null);
                        await refresh();
                      }}
                      onIntegrateWithAI={(input) =>
                        openOrchestrator(
                          {
                            studio: "agents",
                            kind: "agent",
                            id: entry().slug,
                            label: entry().name,
                          },
                          input,
                        )
                      }
                      onBuildCodeTool={() =>
                        openOrchestrator(
                          {
                            studio: "agents",
                            kind: "agent",
                            id: entry().slug,
                            label: entry().name,
                          },
                          {
                            title: `${t("desktop.agentsBuildCodeTool")} (${entry().name})`,
                            prompt: t("desktop.agentsBuildCodeToolPrompt"),
                          },
                        )
                      }
                      onOpenSection={(targetSection) => {
                        setSelectedAgentKey(null);
                        setSection(targetSection);
                      }}
                      onOpenSystem={props.onOpenSystem}
                      onOpenPreview={props.onOpenPreview}
                      onOpenSettings={props.onOpenSettings}
                    />
                  )}
                </Show>
              </Match>

              <Match when={section() === "workflows"}>
                <WorkflowGraphView
                  projectID={props.projectID}
                  workflows={snap().repoWorkflows}
                  selectedWorkflowId={selectedWorkflowId()}
                  replayInput={replayWorkflowInput()}
                  onSelectWorkflow={setSelectedWorkflowId}
                  onWorkflowRunCompleted={refresh}
                  onBackToStudio={() => {
                    setSection("agents");
                    setSelectedAgentKey(null);
                    setReplayWorkflowInput(undefined);
                    setSidebarPinnedOpen(false);
                  }}
                  onToggleSidebar={() => setSidebarPinnedOpen((v) => !v)}
                  onBuildWorkflow={() =>
                    openOrchestrator(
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
                    openOrchestrator(
                      { studio: "agents", kind: "step", id: input.title, label: input.title },
                      input,
                    )
                  }
                  onOpenReferencedAgent={openAgentBySlugOrId}
                  onOpenPreview={props.onOpenPreview}
                  onOpenIDE={props.onOpenIDE}
                />
              </Match>

              <Match when={section() === "tools"}>
                <ToolsAndMcpsCatalogView
                  tools={snap().repoTools}
                  mcps={snap().mcpConnections}
                  onBuildTool={() =>
                    openOrchestrator(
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
                    openOrchestrator(
                      { studio: "agents", kind: "tool", id: input.title, label: input.title },
                      input,
                    )
                  }
                  onOpenSettings={props.onOpenSettings}
                  onOpenIDE={props.onOpenIDE}
                />
              </Match>

              <Match when={section() === "activity"}>
                <ActivityCatalogView
                  projectID={props.projectID}
                  agents={snap().agents}
                  evals={snap().evals}
                  runs={snap().runs}
                  hasMonitoringHook={snap().hasMonitoringHook}
                  onSelectAgent={openAgentBySlugOrId}
                  onReplayInChat={(agentID, prompt) => {
                    setReplayPrompt({ id: crypto.randomUUID(), text: prompt });
                    openAgentBySlugOrId(agentID);
                  }}
                  onReplayWorkflow={(workflowIdentifier, inputJson) => {
                    const match = findWorkflowMatch(snap().repoWorkflows, workflowIdentifier);
                    setSelectedWorkflowId(match?.id ?? snap().repoWorkflows[0]?.id);
                    setReplayWorkflowInput({
                      id: crypto.randomUUID(),
                      inputJson: inputJson || "{}",
                    });
                    setSelectedAgentKey(null);
                    setSection("workflows");
                  }}
                  onRefresh={refresh}
                  onInvestigateWithAI={(input) =>
                    openOrchestrator(
                      { studio: "agents", kind: "trace", id: input.title, label: input.title },
                      { ...input, autoSend: true },
                    )
                  }
                  onOpenSettings={props.onOpenSystemSignals ?? props.onOpenSettings}
                />
              </Match>
            </Switch>
          )}
        </Show>
      </div>

      <CreateAgentDialog
        open={createOpen()}
        creating={creating()}
        onOpenChange={setCreateOpen}
        onSubmit={createAndOpenAgent}
      />
    </section>
  );
}
