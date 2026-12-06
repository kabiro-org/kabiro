import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import {
  isAgentSyncedWithRepo,
  type ProjectAgentsStudioSnapshot,
  type ProjectAgentView,
  type RepoAgentSummary,
  slugifyAgentName,
} from "#domain/project/agents";
import { plainErrorMessage } from "../command-error";
import { formatPlural, t } from "../i18n/client";
import { Icon } from "../icon";
import {
  createProjectAgent,
  getProjectAgentsStudio,
  importProjectRepoAgent,
} from "../server-functions/project-agents";
import { serverCall } from "../server-functions/result";
import { Button } from "../ui/button";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { observeKabiroRead } from "../zero/reads";
import { AgentOrb } from "./agent-orb";
import { AgentStudioDetail, type UnifiedAgentOption } from "./agent-studio-detail";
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

type StudioSection = "agents" | "workflows" | "tools" | "activity";

type UnifiedAgentEntry = {
  key: string;
  slug: string;
  name: string;
  description: string;
  model: string | null;
  mastraRoot?: string | undefined;
  published: boolean;
  knowledgeCount: number;
  evalCount: number;
  agent?: ProjectAgentView | undefined;
  repoAgent?: RepoAgentSummary | undefined;
};

function errorText(cause: unknown): string {
  return plainErrorMessage(cause instanceof Error ? cause.message : String(cause));
}

export function AgentsWorkspace(props: AgentsWorkspaceProps) {
  const [section, setSection] = createSignal<StudioSection>("agents");
  const [snapshot, setSnapshot] = createSignal<ProjectAgentsStudioSnapshot | undefined>(undefined);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");

  // Active item selection
  const [selectedAgentKey, setSelectedAgentKey] = createSignal<string | null>(null);
  const [selectedWorkflowId, setSelectedWorkflowId] = createSignal<string | undefined>(undefined);
  const [replayPrompt, setReplayPrompt] = createSignal<{ id: string; text: string } | undefined>(
    undefined,
  );
  const [replayWorkflowInput, setReplayWorkflowInput] = createSignal<
    { id: string; inputJson: string } | undefined
  >(undefined);
  // Optional user override to show the project tree alongside an open Agent or Workflow
  const [sidebarPinnedOpen, setSidebarPinnedOpen] = createSignal(false);

  // Create Agent dialog state
  const [createOpen, setCreateOpen] = createSignal(false);
  const [newName, setNewName] = createSignal("");
  const [newDesc, setNewDesc] = createSignal("");
  const [newInstructions, setNewInstructions] = createSignal("");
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

  // Zero reactivity: instant updates whenever agents, evals, prod runs, or workspace turns change!
  observeKabiroRead(
    () =>
      props.projectID
        ? { projectId: props.projectID, scope: "agents", resourceId: props.projectID }
        : null,
    async () => {
      await refresh();
    },
  );

  // Merge DB agents and Repo agents into one unified list (zero duplicate cards!)
  const unifiedAgents = createMemo<UnifiedAgentEntry[]>(() => {
    const snap = snapshot();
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
      const published = repoMatch ? isAgentSyncedWithRepo(agent, repoMatch) : false;
      const evalCount = snap.evals.filter((e) => e.agentId === agent.id).length;
      entries.push({
        key: `db:${agent.id}`,
        slug: agent.slug,
        name: agent.name,
        description: agent.description,
        model: agent.modelId ?? snap.defaultModelId,
        mastraRoot: repoMatch?.mastraRoot,
        published,
        knowledgeCount: agent.knowledgeDocs.length,
        evalCount,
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
  });

  const switcherOptions = createMemo<UnifiedAgentOption[]>(() =>
    unifiedAgents().map((entry) => ({
      key: entry.key,
      name: entry.name,
      slug: entry.slug,
      published: entry.published,
    })),
  );

  const selectedEntry = createMemo<UnifiedAgentEntry | undefined>(() => {
    const key = selectedAgentKey();
    if (!key) return undefined;
    return unifiedAgents().find((entry) => entry.key === key);
  });

  // Focus mode hides the left tree by default when editing an Agent or inspecting a Workflow
  const isFocusMode = createMemo(
    () =>
      (section() === "agents" && Boolean(selectedEntry())) ||
      (section() === "workflows" && (snapshot()?.repoWorkflows.length ?? 0) > 0),
  );
  const showSidebar = createMemo(() => !isFocusMode() || sidebarPinnedOpen());

  async function createAndOpenAgent(input: {
    name: string;
    description: string;
    instructions: string;
  }) {
    if (!input.name.trim() || creating()) return;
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
      setNewName("");
      setNewDesc("");
      setNewInstructions("");
      await refresh();
      setSection("agents");
      setSelectedAgentKey(`db:${created.id}`);
    } catch (cause) {
      setError(errorText(cause));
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

  // Honor deep-link navigation from System Studio (e.g. clicking "Open in Agents Studio" on an agent/workflow node)
  let lastAppliedTargetKey = "";
  createEffect(
    () => [props.initialTarget, snapshot()] as const,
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
        setSelectedAgentKey(null);
        setSelectedWorkflowId(match?.id ?? snap.repoWorkflows[0]?.id);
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
    const failedEvals = snap.evals.filter((e) => e.lastStatus === "fail").length;
    const failedProdRuns = snap.runs.filter(
      (r) => r.source === "production" && r.status === "error",
    ).length;
    return failedEvals + failedProdRuns;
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
      {/* Homogenous Sidebar matching Kabiro Settings navigation (compact strip on mobile <md) */}
      <Show when={showSidebar()}>
        <aside class="flex min-h-0 min-w-0 flex-col overflow-hidden border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_52%,transparent)] md:border-r md:border-b-0">
          <nav
            class="flex min-h-0 min-w-0 flex-1 flex-row flex-wrap items-center gap-x-4 gap-y-2 overflow-x-hidden overflow-y-auto px-3 py-2.5 md:flex-col md:flex-nowrap md:items-stretch md:gap-0 md:py-4 [&_svg]:size-4 [&_svg]:shrink-0"
            aria-label="Agents Studio"
          >
            {/* AGENTS TREE */}
            <section class="grid min-w-0 gap-0.5 max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-1 md:mb-5">
              <div class="flex min-w-0 items-center justify-between gap-2 px-2 max-md:hidden md:mb-1.5">
                <button
                  type="button"
                  class="min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-xs font-semibold tracking-[0.06em] text-ink-faint uppercase hover:text-ink"
                  onClick={() => {
                    setSection("agents");
                    setSelectedAgentKey(null);
                  }}
                >
                  {t("desktop.agentsNavAgents")}
                  <Show when={unifiedAgents().length > 0}>{` (${unifiedAgents().length})`}</Show>
                </button>
                <button
                  type="button"
                  class="inline-grid size-5 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-faint hover:bg-code hover:text-ink"
                  title={t("desktop.agentsNewAgent")}
                  aria-label={t("desktop.agentsNewAgent")}
                  onClick={() => setCreateOpen(true)}
                >
                  <Icon name="plus" />
                </button>
              </div>

              <Show
                when={unifiedAgents().length > 0}
                fallback={
                  <button
                    type="button"
                    aria-current={section() === "agents" ? "page" : undefined}
                    class="flex min-h-[var(--control-height)] w-full min-w-0 cursor-pointer items-center gap-2 rounded-xs border-0 bg-transparent px-2 py-1.5 text-left font-sans text-sm font-medium leading-[var(--leading-label)] text-ink-muted transition-[background-color,color] duration-[var(--duration-fast)] ease-standard aria-[current=page]:bg-accent aria-[current=page]:font-semibold aria-[current=page]:text-river-deep [&:hover:not([aria-current='page'])]:bg-code [&:hover:not([aria-current='page'])]:text-ink"
                    onClick={() => {
                      setSection("agents");
                      setSelectedAgentKey(null);
                    }}
                  >
                    <Icon name="agent" />
                    <span class="min-w-0 flex-1 truncate">{t("desktop.agentsNewAgent")}</span>
                  </button>
                }
              >
                <For each={unifiedAgents()}>
                  {(entry) => {
                    const active = () => section() === "agents" && selectedAgentKey() === entry.key;
                    return (
                      <button
                        type="button"
                        aria-current={active() ? "page" : undefined}
                        class="flex min-h-[var(--control-height)] w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-xs border-0 bg-transparent px-2 py-1.5 text-left font-sans text-sm font-medium leading-[var(--leading-label)] text-ink-muted transition-[background-color,color] duration-[var(--duration-fast)] ease-standard aria-[current=page]:bg-accent aria-[current=page]:font-semibold aria-[current=page]:text-river-deep [&:hover:not([aria-current='page'])]:bg-code [&:hover:not([aria-current='page'])]:text-ink"
                        onClick={() => {
                          setSection("agents");
                          setSelectedAgentKey(entry.key);
                        }}
                      >
                        <span class="flex min-w-0 flex-1 items-center gap-2">
                          <AgentOrb seed={entry.slug} size={18} />
                          <span class="min-w-0 flex-1 truncate">{entry.name}</span>
                        </span>
                        <span
                          class={`size-1.5 flex-none rounded-full ${
                            entry.published ? "bg-[var(--color-success)]" : "bg-ink-faint"
                          }`}
                          title={
                            entry.published
                              ? t("desktop.agentsStatusPublished")
                              : t("desktop.agentsStatusDraft")
                          }
                        />
                      </button>
                    );
                  }}
                </For>
              </Show>
            </section>

            {/* WORKFLOWS TREE */}
            <section class="grid min-w-0 gap-0.5 max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-1 md:mb-5">
              <div class="flex min-w-0 items-center justify-between gap-2 px-2 max-md:hidden md:mb-1.5">
                <Show
                  when={(snapshot()?.repoWorkflows.length ?? 0) > 0}
                  fallback={
                    <h3 class="m-0 min-w-0 truncate text-xs font-semibold tracking-[0.06em] text-ink-faint uppercase">
                      {t("desktop.agentsNavWorkflows")}
                    </h3>
                  }
                >
                  <button
                    type="button"
                    class="min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-xs font-semibold tracking-[0.06em] text-ink-faint uppercase hover:text-ink"
                    onClick={() => {
                      setSection("workflows");
                      setSelectedAgentKey(null);
                    }}
                  >
                    {t("desktop.agentsNavWorkflows")} ({snapshot()?.repoWorkflows.length ?? 0})
                  </button>
                </Show>
                <button
                  type="button"
                  class="inline-grid size-5 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-faint hover:bg-code hover:text-ink"
                  title={t("desktop.agentsWorkflowsBuildNew")}
                  aria-label={t("desktop.agentsWorkflowsBuildNew")}
                  onClick={() =>
                    props.onBuildWithOrchestrator({
                      title: t("desktop.agentsWorkflowsBuildNew"),
                      prompt: t("desktop.agentsWorkflowsBuildPrompt"),
                    })
                  }
                >
                  <Icon name="plus" />
                </button>
              </div>

              <Show
                when={(snapshot()?.repoWorkflows.length ?? 0) > 0}
                fallback={
                  <button
                    type="button"
                    aria-current={section() === "workflows" ? "page" : undefined}
                    class="flex min-h-[var(--control-height)] w-full min-w-0 cursor-pointer items-center gap-2 rounded-xs border-0 bg-transparent px-2 py-1.5 text-left font-sans text-sm font-medium leading-[var(--leading-label)] text-ink-muted transition-[background-color,color] duration-[var(--duration-fast)] ease-standard aria-[current=page]:bg-accent aria-[current=page]:font-semibold aria-[current=page]:text-river-deep [&:hover:not([aria-current='page'])]:bg-code [&:hover:not([aria-current='page'])]:text-ink"
                    onClick={() => {
                      setSection("workflows");
                      setSelectedAgentKey(null);
                    }}
                  >
                    <Icon name="epic" />
                    <span class="min-w-0 flex-1 truncate">{t("desktop.agentsNavWorkflows")}</span>
                  </button>
                }
              >
                <For each={snapshot()?.repoWorkflows ?? []}>
                  {(wf) => {
                    const active = () =>
                      section() === "workflows" &&
                      (selectedWorkflowId() === wf.id ||
                        (!selectedWorkflowId() && snapshot()?.repoWorkflows[0]?.id === wf.id));
                    return (
                      <button
                        type="button"
                        aria-current={active() ? "page" : undefined}
                        class="flex min-h-[var(--control-height)] w-full min-w-0 cursor-pointer items-center gap-2 rounded-xs border-0 bg-transparent px-2 py-1.5 text-left font-sans text-sm font-medium leading-[var(--leading-label)] text-ink-muted transition-[background-color,color] duration-[var(--duration-fast)] ease-standard aria-[current=page]:bg-accent aria-[current=page]:font-semibold aria-[current=page]:text-river-deep [&:hover:not([aria-current='page'])]:bg-code [&:hover:not([aria-current='page'])]:text-ink"
                        onClick={() => {
                          setSection("workflows");
                          setSelectedAgentKey(null);
                          setSelectedWorkflowId(wf.id);
                        }}
                      >
                        <Icon name="epic" />
                        <span class="min-w-0 flex-1 truncate">{wf.name}</span>
                      </button>
                    );
                  }}
                </For>
              </Show>
            </section>

            {/* RESOURCES */}
            <section class="grid min-w-0 gap-0.5 max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-1 md:border-t md:border-line-subtle md:pt-4">
              <h3 class="m-0 mb-1.5 px-2 text-xs font-semibold tracking-[0.06em] text-ink-faint uppercase max-md:hidden">
                {t("desktop.agentsNavResources")}
              </h3>
              <button
                type="button"
                aria-current={section() === "tools" ? "page" : undefined}
                class="flex min-h-[var(--control-height)] w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-xs border-0 bg-transparent px-2 py-1.5 text-left font-sans text-sm font-medium leading-[var(--leading-label)] text-ink-muted transition-[background-color,color] duration-[var(--duration-fast)] ease-standard aria-[current=page]:bg-accent aria-[current=page]:font-semibold aria-[current=page]:text-river-deep [&:hover:not([aria-current='page'])]:bg-code [&:hover:not([aria-current='page'])]:text-ink"
                onClick={() => {
                  setSection("tools");
                  setSelectedAgentKey(null);
                }}
              >
                <span class="flex min-w-0 flex-1 items-center gap-2">
                  <Icon name="ide" />
                  <span class="min-w-0 flex-1 truncate">{t("desktop.agentsNavToolsAndMcps")}</span>
                </span>
                <Show when={toolsAndMcpsCount() > 0}>
                  <span class="flex-none font-mono text-[11px] tabular-nums text-ink-faint">
                    {toolsAndMcpsCount()}
                  </span>
                </Show>
              </button>

              <button
                type="button"
                aria-current={section() === "activity" ? "page" : undefined}
                class="flex min-h-[var(--control-height)] w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-xs border-0 bg-transparent px-2 py-1.5 text-left font-sans text-sm font-medium leading-[var(--leading-label)] text-ink-muted transition-[background-color,color] duration-[var(--duration-fast)] ease-standard aria-[current=page]:bg-accent aria-[current=page]:font-semibold aria-[current=page]:text-river-deep [&:hover:not([aria-current='page'])]:bg-code [&:hover:not([aria-current='page'])]:text-ink"
                onClick={() => {
                  setSection("activity");
                  setSelectedAgentKey(null);
                }}
              >
                <span class="flex min-w-0 flex-1 items-center gap-2">
                  <Icon name="check" />
                  <span class="min-w-0 flex-1 truncate">{t("desktop.agentsNavActivity")}</span>
                </span>
                <Show when={failedActivityCount() > 0}>
                  <span class="flex-none font-mono text-[11px] font-semibold tabular-nums text-danger">
                    {failedActivityCount()}
                  </span>
                </Show>
              </button>
            </section>
          </nav>
        </aside>
      </Show>

      {/* Main Content Area */}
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
              {/* Agents Section */}
              <Match when={section() === "agents"}>
                <Show
                  when={selectedEntry()}
                  fallback={
                    <div class="min-h-0 flex-1 overflow-y-auto px-7 pt-6 pb-8">
                      <div class="mx-auto w-full max-w-[52rem]">
                        <Show when={unifiedAgents().length > 0}>
                          <header class="mb-5 flex flex-wrap items-start justify-between gap-3 border-b border-line-subtle pb-3">
                            <div class="min-w-0">
                              <h1 class="m-0 font-sans text-xl font-semibold tracking-[var(--tracking-tight)] text-ink">
                                {t("desktop.agentsNavAgents")}
                              </h1>
                              <p class="m-0 mt-1 text-xs text-ink-muted">
                                {t("desktop.agentsSpaceSubtitle")}
                              </p>
                            </div>
                            <div class="flex items-center gap-1.5">
                              <button
                                type="button"
                                class="inline-grid size-8 cursor-pointer place-items-center rounded-xs border-0 bg-transparent text-ink-muted hover:bg-code hover:text-ink disabled:opacity-50"
                                title={t("desktop.agentsRefresh")}
                                aria-label={t("desktop.agentsRefresh")}
                                disabled={loading()}
                                onClick={() => void refresh()}
                              >
                                <Icon name="refresh" />
                              </button>
                              <Button
                                type="button"
                                class="primary-button h-8 px-3.5 text-xs"
                                onClick={() => setCreateOpen(true)}
                              >
                                <Icon name="plus" />
                                <span>{t("desktop.agentsNewAgent")}</span>
                              </Button>
                            </div>
                          </header>
                        </Show>

                        <Show
                          when={unifiedAgents().length > 0}
                          fallback={
                            <div class="mx-auto flex max-w-2xl flex-col items-center gap-6 py-10 text-center">
                              <div class="grid gap-2">
                                <h2 class="m-0 font-display text-3xl font-normal leading-tight text-ink">
                                  {t("desktop.agentsEmptyTitle")}
                                </h2>
                                <p class="m-0 mx-auto max-w-xl text-sm leading-relaxed text-ink-muted">
                                  {t("desktop.agentsEmptyDescription")}
                                </p>
                              </div>

                              <Button
                                type="button"
                                class="primary-button h-10 px-5 text-sm"
                                onClick={() => setCreateOpen(true)}
                              >
                                <Icon name="plus" />
                                <span>{t("desktop.agentsNewAgent")}</span>
                              </Button>

                              <div class="grid w-full divide-y divide-line-subtle border-y border-line-subtle text-left">
                                <For
                                  each={[
                                    {
                                      seed: "customer-support-agent",
                                      name: () => t("desktop.agentsStarterSupportName"),
                                      description: () => t("desktop.agentsStarterSupportDesc"),
                                      instructions: () =>
                                        t("desktop.agentsStarterSupportInstructions"),
                                    },
                                    {
                                      seed: "document-reviewer-jade",
                                      name: () => t("desktop.agentsStarterDocsName"),
                                      description: () => t("desktop.agentsStarterDocsDesc"),
                                      instructions: () =>
                                        t("desktop.agentsStarterDocsInstructions"),
                                    },
                                    {
                                      seed: "daily-briefing-iris",
                                      name: () => t("desktop.agentsStarterBriefingName"),
                                      description: () => t("desktop.agentsStarterBriefingDesc"),
                                      instructions: () =>
                                        t("desktop.agentsStarterBriefingInstructions"),
                                    },
                                  ]}
                                >
                                  {(preset) => (
                                    <button
                                      type="button"
                                      disabled={creating()}
                                      class="flex w-full cursor-pointer items-center justify-between gap-4 border-0 bg-transparent px-2 py-3.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]"
                                      onClick={() =>
                                        void createAndOpenAgent({
                                          name: preset.name(),
                                          description: preset.description(),
                                          instructions: preset.instructions(),
                                        })
                                      }
                                    >
                                      <div class="flex min-w-0 items-center gap-3">
                                        <AgentOrb seed={preset.seed} size={28} />
                                        <div class="grid min-w-0 gap-0.5">
                                          <strong class="text-sm font-semibold text-ink">
                                            {preset.name()}
                                          </strong>
                                          <span class="text-xs leading-relaxed text-ink-muted">
                                            {preset.description()}
                                          </span>
                                        </div>
                                      </div>
                                      <span class="flex-none text-xs text-ink-faint">→</span>
                                    </button>
                                  )}
                                </For>
                              </div>
                            </div>
                          }
                        >
                          {/* Flat Linear hairline list — zero card-in-card nesting */}
                          <div class="divide-y divide-line-subtle border-b border-line-subtle">
                            <For each={unifiedAgents()}>
                              {(entry) => (
                                <button
                                  type="button"
                                  class="group flex w-full cursor-pointer items-center justify-between gap-4 border-0 bg-transparent px-2 py-3.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]"
                                  onClick={() => setSelectedAgentKey(entry.key)}
                                >
                                  <div class="flex min-w-0 flex-1 items-center gap-3">
                                    <AgentOrb
                                      seed={entry.slug}
                                      size={32}
                                      status={entry.published ? "published" : "draft"}
                                    />
                                    <div class="grid min-w-0 flex-1 gap-0.5">
                                      <div class="flex flex-wrap items-center gap-2">
                                        <h3 class="m-0 truncate font-sans text-sm font-semibold text-ink">
                                          {entry.name}
                                        </h3>
                                        <span class="text-xs text-ink-faint">
                                          {entry.published
                                            ? t("desktop.agentsStatusPublished")
                                            : t("desktop.agentsStatusDraft")}
                                        </span>
                                        <Show
                                          when={
                                            entry.mastraRoot && entry.mastraRoot !== "src/mastra"
                                          }
                                        >
                                          <span class="truncate font-mono text-[11px] text-ink-faint">
                                            · {entry.mastraRoot}
                                          </span>
                                        </Show>
                                      </div>
                                      <p class="m-0 line-clamp-1 text-xs text-ink-muted">
                                        {entry.description ||
                                          entry.agent?.instructions.slice(0, 120) ||
                                          entry.repoAgent?.instructionsPreview.slice(0, 120)}
                                      </p>
                                    </div>
                                  </div>
                                  <div class="flex flex-none items-center gap-2.5 text-xs text-ink-faint">
                                    <Show when={entry.model}>
                                      {(m) => <span class="font-mono text-[11px]">{m()}</span>}
                                    </Show>
                                    <Show when={entry.knowledgeCount > 0}>
                                      <span>
                                        ·{" "}
                                        {formatPlural(entry.knowledgeCount, {
                                          one: "desktop.agentsMetaDocsOne",
                                          other: "desktop.agentsMetaDocsOther",
                                        })}
                                      </span>
                                    </Show>
                                    <Show when={entry.evalCount > 0}>
                                      <span>
                                        ·{" "}
                                        {formatPlural(entry.evalCount, {
                                          one: "desktop.agentsMetaTestsOne",
                                          other: "desktop.agentsMetaTestsOther",
                                        })}
                                      </span>
                                    </Show>
                                    <span class="text-ink-faint transition-transform group-hover:translate-x-0.5 group-hover:text-ink">
                                      →
                                    </span>
                                  </div>
                                </button>
                              )}
                            </For>
                          </div>
                        </Show>
                      </div>
                    </div>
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
                      onSelectOption={(key) => setSelectedAgentKey(key)}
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
                        props.onOpenStudioOrchestrator
                          ? props.onOpenStudioOrchestrator({
                              focus: {
                                studio: "agents",
                                kind: "agent",
                                id: entry().slug,
                                label: entry().name,
                              },
                              message: input.prompt,
                              autoSend: false,
                            })
                          : props.onBuildWithOrchestrator(input)
                      }
                      onBuildCodeTool={() =>
                        props.onOpenStudioOrchestrator
                          ? props.onOpenStudioOrchestrator({
                              focus: {
                                studio: "agents",
                                kind: "agent",
                                id: entry().slug,
                                label: entry().name,
                              },
                              message: t("desktop.agentsBuildCodeToolPrompt"),
                              autoSend: false,
                            })
                          : props.onBuildWithOrchestrator({
                              title: `${t("desktop.agentsBuildCodeTool")} (${entry().name})`,
                              prompt: t("desktop.agentsBuildCodeToolPrompt"),
                            })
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

              {/* Workflows Section */}
              <Match when={section() === "workflows"}>
                <WorkflowGraphView
                  projectID={props.projectID}
                  workflows={snap().repoWorkflows}
                  selectedWorkflowId={selectedWorkflowId()}
                  replayInput={replayWorkflowInput()}
                  onSelectWorkflow={(id) => setSelectedWorkflowId(id)}
                  onWorkflowRunCompleted={refresh}
                  onBackToStudio={() => {
                    setSection("agents");
                    setSelectedAgentKey(null);
                    setReplayWorkflowInput(undefined);
                    setSidebarPinnedOpen(false);
                  }}
                  onToggleSidebar={() => setSidebarPinnedOpen((v) => !v)}
                  onBuildWorkflow={() =>
                    props.onOpenStudioOrchestrator
                      ? props.onOpenStudioOrchestrator({
                          focus: {
                            studio: "agents",
                            kind: "workflow",
                            id: "new-workflow",
                            label: t("desktop.agentsWorkflowsBuildNew"),
                          },
                          message: t("desktop.agentsWorkflowsBuildPrompt"),
                          autoSend: false,
                        })
                      : props.onBuildWithOrchestrator({
                          title: t("desktop.agentsWorkflowsBuildNew"),
                          prompt: t("desktop.agentsWorkflowsBuildPrompt"),
                        })
                  }
                  onEditStepWithAI={(input) =>
                    props.onOpenStudioOrchestrator
                      ? props.onOpenStudioOrchestrator({
                          focus: {
                            studio: "agents",
                            kind: "step",
                            id: input.title,
                            label: input.title,
                          },
                          message: input.prompt,
                          autoSend: false,
                        })
                      : props.onBuildWithOrchestrator(input)
                  }
                  onOpenReferencedAgent={(agentId) => openAgentBySlugOrId(agentId)}
                  onOpenPreview={props.onOpenPreview}
                  onOpenIDE={props.onOpenIDE}
                />
              </Match>

              {/* Tools & MCPs Section */}
              <Match when={section() === "tools"}>
                <ToolsAndMcpsCatalogView
                  tools={snap().repoTools}
                  mcps={snap().mcpConnections}
                  onBuildTool={() =>
                    props.onOpenStudioOrchestrator
                      ? props.onOpenStudioOrchestrator({
                          focus: {
                            studio: "agents",
                            kind: "tool",
                            id: "new-tool",
                            label: t("desktop.agentsBuildCodeTool"),
                          },
                          message: t("desktop.agentsBuildCodeToolPrompt"),
                          autoSend: false,
                        })
                      : props.onBuildWithOrchestrator({
                          title: t("desktop.agentsBuildCodeTool"),
                          prompt: t("desktop.agentsBuildCodeToolPrompt"),
                        })
                  }
                  onEditToolWithAI={(input) =>
                    props.onOpenStudioOrchestrator
                      ? props.onOpenStudioOrchestrator({
                          focus: {
                            studio: "agents",
                            kind: "tool",
                            id: input.title,
                            label: input.title,
                          },
                          message: input.prompt,
                          autoSend: false,
                        })
                      : props.onBuildWithOrchestrator(input)
                  }
                  onOpenSettings={props.onOpenSettings}
                  onOpenIDE={props.onOpenIDE}
                />
              </Match>

              {/* Tests & Traces Activity Section */}
              <Match when={section() === "activity"}>
                <ActivityCatalogView
                  projectID={props.projectID}
                  agents={snap().agents}
                  evals={snap().evals}
                  runs={snap().runs}
                  hasMonitoringHook={snap().hasMonitoringHook}
                  onSelectAgent={(id) => openAgentBySlugOrId(id)}
                  onReplayInChat={(agentID, prompt) => {
                    setReplayPrompt({ id: crypto.randomUUID(), text: prompt });
                    openAgentBySlugOrId(agentID);
                  }}
                  onReplayWorkflow={(workflowIdentifier, inputJson) => {
                    const workflows = snap().repoWorkflows;
                    const normalized = slugifyAgentName(workflowIdentifier);
                    const match = workflows.find(
                      (wf) =>
                        wf.id === workflowIdentifier ||
                        wf.name === workflowIdentifier ||
                        slugifyAgentName(wf.id) === normalized ||
                        slugifyAgentName(wf.name) === normalized,
                    );
                    setSelectedWorkflowId(match?.id ?? workflows[0]?.id);
                    setReplayWorkflowInput({
                      id: crypto.randomUUID(),
                      inputJson: inputJson || "{}",
                    });
                    setSelectedAgentKey(null);
                    setSection("workflows");
                  }}
                  onRefresh={refresh}
                  onInvestigateWithAI={(input) =>
                    props.onOpenStudioOrchestrator
                      ? props.onOpenStudioOrchestrator({
                          focus: {
                            studio: "agents",
                            kind: "trace",
                            id: input.title,
                            label: input.title,
                          },
                          message: input.prompt,
                          autoSend: true,
                        })
                      : props.onBuildWithOrchestrator(input)
                  }
                  onOpenSettings={props.onOpenSystemSignals ?? props.onOpenSettings}
                />
              </Match>
            </Switch>
          )}
        </Show>
      </div>

      {/* Create Agent Dialog */}
      <Dialog open={createOpen()} onOpenChange={setCreateOpen}>
        <DialogBackdrop />
        <DialogContent class="max-w-lg">
          <div class="flex items-center justify-between gap-3">
            <DialogTitle>{t("desktop.agentsCreateDialogTitle")}</DialogTitle>
            <DialogClose class="quiet-button size-7 p-0">
              <Icon name="close" />
            </DialogClose>
          </div>
          <form
            class="mt-4 grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void createAndOpenAgent({
                name: newName(),
                description: newDesc(),
                instructions: newInstructions(),
              });
            }}
          >
            <label class="grid gap-1">
              <span class="text-xs font-medium text-ink-soft">
                {t("desktop.agentsCreateNameLabel")}
              </span>
              <Input
                required
                placeholder={t("desktop.agentsCreateNamePlaceholder")}
                value={newName()}
                onValueChange={(value) => setNewName(value)}
              />
            </label>
            <label class="grid gap-1">
              <span class="text-xs font-medium text-ink-soft">
                {t("desktop.agentsCreateDescriptionLabel")}
              </span>
              <Input
                placeholder={t("desktop.agentsCreateDescriptionPlaceholder")}
                value={newDesc()}
                onValueChange={(value) => setNewDesc(value)}
              />
            </label>
            <label class="grid gap-1">
              <span class="text-xs font-medium text-ink-soft">
                {t("desktop.agentsCreateInstructionsLabel")}
              </span>
              <textarea
                rows={5}
                class="w-full resize-y rounded-sm border border-line-subtle bg-window p-2.5 text-xs leading-relaxed text-ink focus:border-line-accent focus:outline-none"
                placeholder={t("desktop.agentsCreateInstructionsPlaceholder")}
                value={newInstructions()}
                onInput={(e) => setNewInstructions(e.currentTarget.value)}
              />
            </label>
            <div class="flex justify-end gap-2 pt-2">
              <DialogClose class="quiet-button h-8 px-3 text-xs">{t("common.cancel")}</DialogClose>
              <Button
                type="submit"
                class="primary-button h-8 px-4 text-xs"
                disabled={creating() || !newName().trim()}
              >
                {creating() ? t("desktop.agentsCreating") : t("desktop.agentsCreateSubmit")}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
