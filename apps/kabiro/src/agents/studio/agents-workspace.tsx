import { createMemo, createSignal, Match, onCleanup, Show, Switch, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import {
  isAgentSyncedWithRepo,
  normalizeProjectAgentCapabilities,
  type ProjectAgentMcpServer,
  type ProjectAgentsStudioSnapshot,
  type ProjectAgentView,
  type RepoAgentSummary,
  type RepoWorkflowSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import {
  createProjectAgent,
  getProjectAgentsStudio,
  importProjectRepoAgent,
  updateProjectAgent,
} from "../../platform/server-functions/project-agents";
import { serverCall } from "../../platform/server-functions/result";
import { errorText } from "./agent-detail-helpers";
import { AgentStudioDetail, type UnifiedAgentOption } from "./agent-studio-detail";
import {
  AgentsCatalogHome,
  AgentsStudioSkeleton,
  AgentsStudioTopNav,
  type StudioSection,
  type UnifiedAgentEntry,
} from "./agents-workspace-catalog";
import { ActivityCatalogView } from "./studio-activity-view";
import { ToolsAndMcpsCatalogView } from "./studio-catalog-views";
import { WorkflowGraphView } from "./workflow-graph-view";

export type AgentsStudioTarget = {
  kind: "agent" | "workflow";
  id: string;
  nonce?: number | undefined;
};

export interface AgentsWorkspaceProps {
  projectID: string;
  projectName: string;
  active?: boolean | undefined;
  initialTarget?: AgentsStudioTarget | undefined;
  orchestratorOpen?: boolean | undefined;
  personalWorkspaceID?: string | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onBuildWithOrchestrator: (input: { title: string; prompt: string }) => void;
  onOpenStudioOrchestrator?:
    | ((input: {
        focus: StudioFocus;
        message?: string;
        autoSend?: boolean;
        background?: boolean;
      }) => void)
    | undefined;
  onOpenSettings?: ((category?: "environment") => void) | undefined;
  onOpenSystem?: (() => void) | undefined;
  onOpenSystemSignals?: (() => void) | undefined;
  onOpenPreview?: (() => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onRequestCapability?: ((input: { title: string; description: string }) => void) | undefined;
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

const NEW_AGENT_KEY = "__new__";

type EnrichedStudioSlice = Pick<
  ProjectAgentsStudioSnapshot,
  | "runs"
  | "mastraRoots"
  | "repoTargetFolders"
  | "installedMastraPackages"
  | "repoAgents"
  | "repoWorkflows"
  | "repoTools"
  | "repoProcessors"
  | "repoScorers"
>;

const HYDRATED_SLICE_CACHE = new Map<string, EnrichedStudioSlice>();
const HYDRATED_SLICE_CACHE_MAX = 24;
const LAST_ENRICHED_AT = new Map<string, number>();
const BACKGROUND_ENRICH_COOLDOWN_MS = 15_000;

function extractEnrichedSlice(snap: ProjectAgentsStudioSnapshot): EnrichedStudioSlice {
  return {
    runs: snap.runs,
    mastraRoots: snap.mastraRoots,
    repoTargetFolders: snap.repoTargetFolders,
    installedMastraPackages: snap.installedMastraPackages,
    repoAgents: snap.repoAgents,
    repoWorkflows: snap.repoWorkflows,
    repoTools: snap.repoTools,
    repoProcessors: snap.repoProcessors,
    repoScorers: snap.repoScorers,
  };
}

function rememberEnrichedSlice(projectID: string, snap: ProjectAgentsStudioSnapshot): void {
  if (HYDRATED_SLICE_CACHE.has(projectID)) HYDRATED_SLICE_CACHE.delete(projectID);
  HYDRATED_SLICE_CACHE.set(projectID, extractEnrichedSlice(snap));
  LAST_ENRICHED_AT.set(projectID, Date.now());
  if (HYDRATED_SLICE_CACHE.size > HYDRATED_SLICE_CACHE_MAX) {
    const oldest = HYDRATED_SLICE_CACHE.keys().next().value;
    if (oldest !== undefined) {
      HYDRATED_SLICE_CACHE.delete(oldest);
      LAST_ENRICHED_AT.delete(oldest);
    }
  }
}

function mergeEnrichedSlice(
  base: ProjectAgentsStudioSnapshot,
  enriched: EnrichedStudioSlice,
): ProjectAgentsStudioSnapshot {
  return {
    ...base,
    runs: enriched.runs,
    mastraRoots: enriched.mastraRoots,
    repoTargetFolders: enriched.repoTargetFolders,
    installedMastraPackages: enriched.installedMastraPackages,
    repoAgents: enriched.repoAgents,
    repoWorkflows: enriched.repoWorkflows,
    repoTools: enriched.repoTools,
    repoProcessors: enriched.repoProcessors,
    repoScorers: enriched.repoScorers,
  };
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
    const caps = normalizeProjectAgentCapabilities(agent.capabilities);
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
      toolCount: caps.tools.length,
      mcpCount: caps.mcpServers.filter((s) => s.enabled).length,
      agent,
      repoAgent: repoMatch,
    };
  });

  for (const ra of snap.repoAgents) {
    const slug = slugifyAgentName(ra.id || ra.name);
    if (matchedRepoSlugs.has(slug)) continue;
    const caps = normalizeProjectAgentCapabilities(ra.capabilities);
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
      toolCount: caps.tools.length,
      mcpCount: caps.mcpServers.filter((s) => s.enabled).length,
      repoAgent: ra,
    });
  }
  return entries;
}

export function AgentsWorkspace(props: AgentsWorkspaceProps) {
  const [section, setSection] = createSignal<StudioSection>("agents");
  const [actionError, setActionError] = createSignal("");
  const [selectedAgentKey, setSelectedAgentKey] = createSignal<string | null>(null);
  const [selectedWorkflowId, setSelectedWorkflowId] = createSignal<string | undefined>(undefined);
  const [replayPrompt, setReplayPrompt] = createSignal<{ id: string; text: string } | undefined>(
    undefined,
  );
  const [replayWorkflowInput, setReplayWorkflowInput] = createSignal<
    { id: string; inputJson: string } | undefined
  >(undefined);
  const [creating, setCreating] = createSignal(false);
  const [retainedSnapshot, setRetainedSnapshot] = createSignal<
    ProjectAgentsStudioSnapshot | undefined
  >(undefined);

  let forceFullNextFetch = false;
  let lastFetchWasFull = false;
  let studioFetchInFlight = 0;
  let enrichmentController: AbortController | undefined;
  let enrichmentProjectID: string | undefined;
  let disposed = false;

  const abortEnrichment = () => {
    enrichmentController?.abort();
    enrichmentController = undefined;
    enrichmentProjectID = undefined;
  };

  onCleanup(() => {
    disposed = true;
    abortEnrichment();
  });

  function scheduleBackgroundEnrichment(projectID: string) {
    if (disposed || !projectID) return;
    if (enrichmentController && enrichmentProjectID === projectID) return;
    const lastAt = LAST_ENRICHED_AT.get(projectID);
    if (lastAt !== undefined && Date.now() - lastAt < BACKGROUND_ENRICH_COOLDOWN_MS) return;

    abortEnrichment();
    const controller = new AbortController();
    enrichmentController = controller;
    enrichmentProjectID = projectID;

    void serverCall(
      getProjectAgentsStudio({
        data: [projectID, { includeRepo: true, includeRuns: true }],
        signal: controller.signal,
      }),
    )
      .then((full) => {
        if (
          disposed ||
          controller.signal.aborted ||
          enrichmentController !== controller ||
          untrack(() => props.projectID) !== projectID
        ) {
          return;
        }
        rememberEnrichedSlice(projectID, full);
        const current = untrack(snapshot);
        const merged =
          current && current.projectId === projectID
            ? mergeEnrichedSlice(current, extractEnrichedSlice(full))
            : full;
        setRetainedSnapshot(merged);
        if (studioFetchInFlight === 0 && untrack(() => props.active !== false)) {
          studioQuery.mutate(merged);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (enrichmentController === controller) {
          enrichmentController = undefined;
          enrichmentProjectID = undefined;
        }
      });
  }

  const studioQuery = createLiveQuery<ProjectAgentsStudioSnapshot>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "agents", resourceId: projectId }),
    staleCacheKey: (projectId) => `agents-studio:${projectId}`,
    fetch: async (projectID, signal) => {
      const full = forceFullNextFetch;
      forceFullNextFetch = false;
      lastFetchWasFull = full;
      if (full) abortEnrichment();
      studioFetchInFlight += 1;
      try {
        const snap = await serverCall(
          getProjectAgentsStudio({
            data: [
              projectID,
              full
                ? { includeRepo: true, includeRuns: true }
                : { includeRepo: false, includeRuns: false },
            ],
            ...(signal ? { signal } : {}),
          }),
        );
        if (full) {
          rememberEnrichedSlice(projectID, snap);
          return snap;
        }
        const cached = HYDRATED_SLICE_CACHE.get(projectID);
        if (cached) return mergeEnrichedSlice(snap, cached);
        const current = untrack(retainedSnapshot);
        if (current && current.projectId === projectID) {
          return mergeEnrichedSlice(snap, extractEnrichedSlice(current));
        }
        return snap;
      } finally {
        studioFetchInFlight = Math.max(0, studioFetchInFlight - 1);
      }
    },
    fallbackError: "",
    formatError: errorText,
    onSuccess: (_value, projectID) => {
      setActionError("");
      if (!lastFetchWasFull) scheduleBackgroundEnrichment(projectID);
    },
    onError: () => setActionError(""),
  });

  createChangeEffect(
    () => studioQuery.data(),
    (next) => {
      if (next) setRetainedSnapshot(next);
    },
  );

  const snapshot = createMemo(() => {
    const live = studioQuery.data();
    if (live && live.projectId === props.projectID) return live;
    const retained = retainedSnapshot();
    return retained && retained.projectId === props.projectID ? retained : undefined;
  });
  const error = () => actionError() || studioQuery.error();
  const refresh = () => {
    setActionError("");
    abortEnrichment();
    forceFullNextFetch = true;
    return studioQuery.reload();
  };

  function mutateSnapshot(next: ProjectAgentsStudioSnapshot) {
    setRetainedSnapshot(next);
    studioQuery.mutate(next);
  }

  function upsertAgentInSnapshot(next: ProjectAgentView) {
    const current = snapshot();
    if (!current) {
      void refresh();
      return;
    }
    const exists = current.agents.some((a) => a.id === next.id);
    const agents = exists
      ? current.agents.map((a) => (a.id === next.id ? next : a))
      : [next, ...current.agents];
    mutateSnapshot({ ...current, agents });
  }

  createChangeEffect(
    () => props.projectID,
    () => {
      abortEnrichment();
      setActionError("");
      setSelectedAgentKey(null);
      setSelectedWorkflowId(undefined);
      setReplayPrompt(undefined);
      setReplayWorkflowInput(undefined);
      setSection("agents");
    },
    { defer: true },
  );

  const unifiedAgents = createMemo(() => buildUnifiedAgents(snapshot()));
  const switcherOptions = createMemo<UnifiedAgentOption[]>(() =>
    unifiedAgents().map(({ key, name, slug, published }) => ({ key, name, slug, published })),
  );
  const selectedEntry = createMemo<UnifiedAgentEntry | undefined>(() => {
    const key = selectedAgentKey();
    if (!key) return undefined;
    if (key === NEW_AGENT_KEY) {
      return {
        key: NEW_AGENT_KEY,
        slug: "new-agent",
        name: "",
        description: "",
        model: snapshot()?.defaultModelId ?? null,
        published: false,
        knowledgeCount: 0,
        evalCount: 0,
      };
    }
    return unifiedAgents().find((entry) => entry.key === key);
  });
  const showTopNav = createMemo(() => !(section() === "agents" && Boolean(selectedEntry())));

  function openOrchestrator(
    focus: StudioFocus,
    input: { title: string; prompt?: string; autoSend?: boolean; background?: boolean },
  ) {
    if (props.onOpenStudioOrchestrator) {
      props.onOpenStudioOrchestrator({
        focus,
        ...(input.prompt ? { message: input.prompt } : {}),
        autoSend: input.autoSend ?? false,
        ...(input.background ? { background: true } : {}),
      });
    } else if (input.prompt) {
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
    setActionError("");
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
      upsertAgentInSnapshot(created);
      setSection("agents");
      setSelectedAgentKey(`db:${created.id}`);
      return true;
    } catch (cause) {
      setActionError(errorText(cause));
      return false;
    } finally {
      setCreating(false);
    }
  }

  function openAgentBySlugOrId(identifier: string): boolean {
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
      return true;
    }
    return false;
  }

  let lastAppliedTargetKey = "";
  createChangeEffect(
    () => [props.initialTarget, snapshot()] as const,
    ([target, snap]) => {
      if (!target || !snap) return;
      const targetKey = `${target.kind}:${target.id}:${target.nonce ?? 0}`;
      if (targetKey === lastAppliedTargetKey) return;
      if (target.kind === "workflow") {
        setSelectedAgentKey(null);
        setSection("workflows");
        const match = findWorkflowMatch(snap.repoWorkflows, target.id);
        if (match || snap.repoWorkflows.length > 0 || HYDRATED_SLICE_CACHE.has(snap.projectId)) {
          lastAppliedTargetKey = targetKey;
          setSelectedWorkflowId(match?.id ?? snap.repoWorkflows[0]?.id);
        }
      } else if (openAgentBySlugOrId(target.id) || HYDRATED_SLICE_CACHE.has(snap.projectId)) {
        lastAppliedTargetKey = targetKey;
      }
    },
  );

  async function ensureMaterialized(entry: UnifiedAgentEntry): Promise<ProjectAgentView> {
    if (entry.agent) return entry.agent;
    if (entry.key === NEW_AGENT_KEY) {
      const created = await serverCall(
        createProjectAgent({
          data: [props.projectID, { name: "Untitled agent", description: "", instructions: "" }],
        }),
      );
      upsertAgentInSnapshot(created);
      setSelectedAgentKey(`db:${created.id}`);
      return created;
    }
    if (!entry.repoAgent) throw new Error("Agent not found.");
    const imported = await serverCall(
      importProjectRepoAgent({ data: [props.projectID, entry.repoAgent.id] }),
    );
    upsertAgentInSnapshot(imported);
    setSelectedAgentKey(`db:${imported.id}`);
    if (entry.repoAgent.evals.length > 0) void refresh();
    return imported;
  }

  const agentMcpServers = createMemo(() => {
    const entries: Array<{
      id: string;
      name: string;
      url: string;
      authEnvVar?: string | undefined;
      enabled: boolean;
      agentName: string;
      agentSlug: string;
    }> = [];
    for (const entry of unifiedAgents()) {
      const caps = entry.agent?.capabilities ?? entry.repoAgent?.capabilities;
      for (const srv of caps?.mcpServers ?? []) {
        entries.push({ ...srv, agentName: entry.name, agentSlug: entry.slug });
      }
    }
    return entries;
  });
  const toolsAndMcpsCount = () => (snapshot()?.repoTools.length ?? 0) + agentMcpServers().length;
  const failedActivityCount = () => {
    const snap = snapshot();
    if (!snap) return 0;
    return (
      snap.evals.filter((e) => e.lastStatus === "fail").length +
      snap.runs.filter((r) => r.source === "production" && r.status === "error").length
    );
  };

  function requestNewCapability(kind: "workflow" | "tool") {
    if (props.onRequestCapability) {
      props.onRequestCapability(
        kind === "workflow"
          ? {
              title: "New Mastra workflow",
              description: [
                "Design and implement a new Mastra workflow in this repository.",
                "",
                "### Requirements",
                "- Describe the trigger, steps, branching logic, and referenced agents/tools",
                "- Typed input/output Zod schemas with error handling",
                "- Unit tests and `typecheck` passing before PR review",
              ].join("\n"),
            }
          : {
              title: "New Mastra tool",
              description: [
                "Implement a new typed Mastra tool in this repository.",
                "",
                "### Requirements",
                "- Describe the API / data source, required environment variables, and parameters",
                "- Strict Zod input/output schemas & error handling",
                "- Unit tests and `typecheck` passing before PR review",
              ].join("\n"),
            },
      );
      return;
    }
    props.onBuildWithOrchestrator({
      title:
        kind === "workflow"
          ? t("desktop.agentsWorkflowsBuildNew")
          : t("desktop.agentsBuildCodeTool"),
      prompt:
        kind === "workflow"
          ? t("desktop.agentsWorkflowsBuildPrompt")
          : t("desktop.agentsBuildCodeToolPrompt"),
    });
  }

  async function updateAgentMcpFromCatalog(input: {
    agentSlug: string;
    serverId: string;
    next: ProjectAgentMcpServer | null;
  }) {
    const entry = unifiedAgents().find((item) => item.slug === input.agentSlug);
    if (!entry) return;
    const target = await ensureMaterialized(entry);
    const curCaps = normalizeProjectAgentCapabilities(target.capabilities);
    const updatedServer = input.next;
    const nextServers =
      updatedServer === null
        ? curCaps.mcpServers.filter((s) => s.id !== input.serverId)
        : curCaps.mcpServers.map((s) => (s.id === input.serverId ? updatedServer : s));
    const updated = await serverCall(
      updateProjectAgent({
        data: [
          props.projectID,
          target.id,
          {
            capabilities: normalizeProjectAgentCapabilities({
              ...curCaps,
              mcpServers: nextServers,
            }),
          },
        ],
      }),
    );
    upsertAgentInSnapshot(updated);
  }

  return (
    <section
      class="agents-workspace flex h-full min-h-0 flex-col overflow-hidden bg-transparent text-ink"
      aria-label={t("desktop.agentsSpaceTitle")}
    >
      <Show when={showTopNav() && snapshot()}>
        <AgentsStudioTopNav
          section={section()}
          agentCount={unifiedAgents().length}
          workflowCount={snapshot()?.repoWorkflows.length ?? 0}
          toolsAndMcpsCount={toolsAndMcpsCount()}
          failedActivityCount={failedActivityCount()}
          onSelectSection={(next) => {
            setSection(next);
            setSelectedAgentKey(null);
          }}
          onOpenCreateAgent={() => {
            setSection("agents");
            setSelectedAgentKey(NEW_AGENT_KEY);
          }}
        />
      </Show>

      <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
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

        <Show when={snapshot()} fallback={<AgentsStudioSkeleton />}>
          {(snap) => (
            <Switch>
              <Match when={section() === "agents"}>
                <Show
                  when={selectedEntry()}
                  fallback={
                    <AgentsCatalogHome
                      entries={unifiedAgents()}
                      creating={creating()}
                      repoToolsCount={snap().repoTools.length}
                      mcpCount={agentMcpServers().length}
                      totalEvalsCount={snap().evals.length}
                      onOpenCreate={() => {
                        setSection("agents");
                        setSelectedAgentKey(NEW_AGENT_KEY);
                      }}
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
                      activeOptionKey={selectedAgentKey() ?? entry().key}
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
                      orchestratorOpen={props.orchestratorOpen}
                      personalWorkspaceID={props.personalWorkspaceID}
                      onOpenTicket={props.onOpenTicket}
                      onBack={() => {
                        setSelectedAgentKey(null);
                        setReplayPrompt(undefined);
                      }}
                      onChanged={refresh}
                      onAgentUpdated={upsertAgentInSnapshot}
                      onDeleted={async () => {
                        const deletedId = entry().agent?.id;
                        setSelectedAgentKey(null);
                        const current = snapshot();
                        if (current && deletedId) {
                          mutateSnapshot({
                            ...current,
                            agents: current.agents.filter((a) => a.id !== deletedId),
                            evals: current.evals.filter((e) => e.agentId !== deletedId),
                          });
                          return;
                        }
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
                      onBuildStepInBackground={(input) =>
                        openOrchestrator(
                          {
                            studio: "agents",
                            kind: "agent",
                            id: entry().slug,
                            label: entry().name,
                          },
                          { ...input, autoSend: true, background: true },
                        )
                      }
                      onViewOrchestrator={() =>
                        openOrchestrator(
                          {
                            studio: "agents",
                            kind: "agent",
                            id: entry().slug,
                            label: entry().name,
                          },
                          { title: entry().name },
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
                      onOpenIDE={props.onOpenIDE}
                      onRequestCapability={props.onRequestCapability}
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
                  }}
                  onBuildWorkflow={() => requestNewCapability("workflow")}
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
                  agentMcpServers={agentMcpServers()}
                  installedMastraPackages={snap().installedMastraPackages}
                  configuredEnvKeys={snap().configuredEnvKeys}
                  onSelectAgent={openAgentBySlugOrId}
                  onUpdateAgentMcp={updateAgentMcpFromCatalog}
                  onBuildTool={(toolInput) => {
                    const toolName = toolInput?.name?.trim() || "new-tool";
                    const desc = toolInput?.description?.trim();
                    const root = snap().mastraRoots[0] || "src/mastra";
                    openOrchestrator(
                      {
                        studio: "agents",
                        kind: "tool",
                        id: toolName,
                        label: toolName,
                      },
                      {
                        title: `Add custom tool: ${toolName}`,
                        prompt: `Create a new typed Mastra tool "${toolName}" in ${root}/tools/${slugifyAgentName(toolName)}.ts.${desc ? ` Purpose: ${desc}.` : ""} Export it cleanly with Zod input/output schemas, error handling, and unit tests, then run typecheck.`,
                        autoSend: true,
                        background: true,
                      },
                    );
                  }}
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
    </section>
  );
}
