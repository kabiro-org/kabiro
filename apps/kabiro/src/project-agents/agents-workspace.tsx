import { createEffect, createMemo, createSignal, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import {
  isAgentSyncedWithRepo,
  type ProjectAgentsStudioSnapshot,
  type ProjectAgentView,
  type RepoAgentSummary,
  slugifyAgentName,
} from "#domain/project/agents";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import {
  createProjectAgent,
  getProjectAgentsStudio,
  importProjectRepoAgent,
} from "../server-functions/project-agents";
import { serverCall } from "../server-functions/result";
import { observeKabiroRead } from "../zero/reads";
import type { UnifiedAgentOption } from "./agent-studio-detail";
import { CreateAgentDialog } from "./agents-workspace-catalog";
import { AgentsWorkspaceSections } from "./agents-workspace-sections";
import {
  AgentsWorkspaceSidebar,
  type StudioSection,
  type UnifiedAgentEntry,
} from "./agents-workspace-sidebar";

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

function errorText(cause: unknown): string {
  return plainErrorMessage(cause instanceof Error ? cause.message : String(cause));
}

function buildUnifiedAgents(snap: ProjectAgentsStudioSnapshot | undefined): UnifiedAgentEntry[] {
  if (!snap) return [];
  const repoBySlug = new Map<string, RepoAgentSummary>();
  for (const ra of snap.repoAgents) {
    repoBySlug.set(slugifyAgentName(ra.id || ra.name), ra);
  }

  const entries: UnifiedAgentEntry[] = [];
  const matchedRepoSlugs = new Set<string>();

  for (const agent of snap.agents) {
    const repoMatch = repoBySlug.get(agent.slug);
    if (repoMatch) matchedRepoSlugs.add(agent.slug);
    entries.push({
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
    });
  }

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

function findUnifiedAgentMatch(
  entries: readonly UnifiedAgentEntry[],
  identifier: string,
): UnifiedAgentEntry | undefined {
  const slug = slugifyAgentName(identifier);
  return entries.find(
    (entry) =>
      entry.slug === slug ||
      entry.agent?.id === identifier ||
      entry.repoAgent?.id === identifier ||
      entry.name === identifier,
  );
}

function useWorkspaceController(props: AgentsWorkspaceProps) {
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
      if (props.projectID !== projectID) return;
      setSnapshot(next);
    } catch (cause) {
      if (props.projectID !== projectID) return;
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }

  createEffect(
    () => props.projectID,
    () => {
      setSelectedAgentKey(null);
      setSelectedWorkflowId(undefined);
      setReplayPrompt(undefined);
      setReplayWorkflowInput(undefined);
      setSection("agents");
      setSidebarPinnedOpen(false);
      void refresh();
    },
  );

  observeKabiroRead(
    () =>
      props.projectID
        ? { projectId: props.projectID, scope: "agents", resourceId: props.projectID }
        : null,
    async () => {
      await refresh();
    },
  );

  return {
    section,
    setSection,
    snapshot,
    loading,
    error,
    setError,
    selectedAgentKey,
    setSelectedAgentKey,
    selectedWorkflowId,
    setSelectedWorkflowId,
    replayPrompt,
    setReplayPrompt,
    replayWorkflowInput,
    setReplayWorkflowInput,
    sidebarPinnedOpen,
    setSidebarPinnedOpen,
    createOpen,
    setCreateOpen,
    creating,
    setCreating,
    refresh,
  };
}

export function AgentsWorkspace(props: AgentsWorkspaceProps) {
  const ws = useWorkspaceController(props);

  const unifiedAgents = createMemo(() => buildUnifiedAgents(ws.snapshot()));
  const switcherOptions = createMemo<UnifiedAgentOption[]>(() =>
    unifiedAgents().map((entry) => ({
      key: entry.key,
      name: entry.name,
      slug: entry.slug,
      published: entry.published,
    })),
  );
  const selectedEntry = createMemo(() => {
    const key = ws.selectedAgentKey();
    return key ? unifiedAgents().find((entry) => entry.key === key) : undefined;
  });
  const isFocusMode = createMemo(
    () =>
      (ws.section() === "agents" && Boolean(selectedEntry())) ||
      (ws.section() === "workflows" && (ws.snapshot()?.repoWorkflows.length ?? 0) > 0),
  );
  const showSidebar = createMemo(() => !isFocusMode() || ws.sidebarPinnedOpen());

  function openOrchestratorOrFallback(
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
    if (!input.name.trim() || ws.creating()) return false;
    ws.setCreating(true);
    ws.setError("");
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
      ws.setCreateOpen(false);
      await ws.refresh();
      ws.setSection("agents");
      ws.setSelectedAgentKey(`db:${created.id}`);
      return true;
    } catch (cause) {
      ws.setError(errorText(cause));
      return false;
    } finally {
      ws.setCreating(false);
    }
  }

  function openAgentBySlugOrId(identifier: string) {
    const match = findUnifiedAgentMatch(unifiedAgents(), identifier);
    if (match) {
      ws.setSection("agents");
      ws.setSelectedAgentKey(match.key);
    }
  }

  let lastAppliedTargetKey = "";
  createEffect(
    () => [props.initialTarget, ws.snapshot()] as const,
    ([target, snap]) => {
      if (!target || !snap) return;
      const targetKey = `${target.kind}:${target.id}:${target.nonce ?? 0}`;
      if (targetKey === lastAppliedTargetKey) return;
      lastAppliedTargetKey = targetKey;
      if (target.kind === "workflow") {
        const normalized = slugifyAgentName(target.id);
        const match = snap.repoWorkflows.find(
          (wf) =>
            wf.id === target.id ||
            wf.name === target.id ||
            slugifyAgentName(wf.id) === normalized ||
            slugifyAgentName(wf.name) === normalized,
        );
        ws.setSelectedAgentKey(null);
        ws.setSelectedWorkflowId(match?.id ?? snap.repoWorkflows[0]?.id);
        ws.setSection("workflows");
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
    await ws.refresh();
    ws.setSelectedAgentKey(`db:${imported.id}`);
    return imported;
  }

  const toolsAndMcpsCount = () =>
    (ws.snapshot()?.repoTools.length ?? 0) + (ws.snapshot()?.mcpConnections.length ?? 0);
  const failedActivityCount = () => {
    const snap = ws.snapshot();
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
          section={ws.section()}
          unifiedAgents={unifiedAgents()}
          workflows={ws.snapshot()?.repoWorkflows ?? []}
          selectedAgentKey={ws.selectedAgentKey()}
          selectedWorkflowId={ws.selectedWorkflowId()}
          toolsAndMcpsCount={toolsAndMcpsCount()}
          failedActivityCount={failedActivityCount()}
          onSelectSection={(next) => {
            ws.setSection(next);
            ws.setSelectedAgentKey(null);
          }}
          onSelectAgent={(key) => {
            ws.setSection("agents");
            ws.setSelectedAgentKey(key);
          }}
          onSelectWorkflow={(id) => {
            ws.setSection("workflows");
            ws.setSelectedAgentKey(null);
            ws.setSelectedWorkflowId(id);
          }}
          onOpenCreateAgent={() => ws.setCreateOpen(true)}
          onBuildNewWorkflow={() =>
            props.onBuildWithOrchestrator({
              title: t("desktop.agentsWorkflowsBuildNew"),
              prompt: t("desktop.agentsWorkflowsBuildPrompt"),
            })
          }
        />
      </Show>

      <div class="flex min-h-0 flex-col overflow-hidden">
        <Show when={ws.error()}>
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
          when={ws.snapshot()}
          fallback={
            <div class="flex flex-1 items-center justify-center text-sm text-ink-muted">
              {t("desktop.agentsLoading")}
            </div>
          }
        >
          {(snap) => (
            <AgentsWorkspaceSections
              projectID={props.projectID}
              snap={snap()}
              section={ws.section()}
              unifiedAgents={unifiedAgents()}
              switcherOptions={switcherOptions()}
              selectedEntry={selectedEntry()}
              selectedWorkflowId={ws.selectedWorkflowId()}
              replayPrompt={ws.replayPrompt()}
              replayWorkflowInput={ws.replayWorkflowInput()}
              loading={ws.loading()}
              creating={ws.creating()}
              onRefresh={ws.refresh}
              onOpenCreate={() => ws.setCreateOpen(true)}
              onSelectAgentKey={ws.setSelectedAgentKey}
              onSelectWorkflowId={ws.setSelectedWorkflowId}
              onSelectSection={ws.setSection}
              onClearReplayPrompt={() => ws.setReplayPrompt(undefined)}
              onClearReplayWorkflow={() => ws.setReplayWorkflowInput(undefined)}
              onSetReplayPrompt={ws.setReplayPrompt}
              onSetReplayWorkflow={ws.setReplayWorkflowInput}
              onToggleSidebar={() => ws.setSidebarPinnedOpen((v) => !v)}
              onCollapseSidebar={() => ws.setSidebarPinnedOpen(false)}
              onCreatePreset={(input) => void createAndOpenAgent(input)}
              onEnsureMaterialized={ensureMaterialized}
              onOpenAgentBySlugOrId={openAgentBySlugOrId}
              onOpenOrchestrator={openOrchestratorOrFallback}
              onOpenSystem={props.onOpenSystem}
              onOpenSystemSignals={props.onOpenSystemSignals}
              onOpenPreview={props.onOpenPreview}
              onOpenSettings={props.onOpenSettings}
              onOpenIDE={props.onOpenIDE}
            />
          )}
        </Show>
      </div>

      <CreateAgentDialog
        open={ws.createOpen()}
        creating={ws.creating()}
        onOpenChange={ws.setCreateOpen}
        onSubmit={createAndOpenAgent}
      />
    </section>
  );
}
