import { createMemo, createSignal, Match, Show, Switch } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import {
  type ProjectAgentsStudioSnapshot,
  type RepoWorkflowSummary,
  type StudioAgentSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery, observeKabiroRead } from "../../app/realtime/reads";
import type { StudioWindowChrome } from "../../app/ui/workspace-chrome";
import {
  getProjectAgentsStudio,
  scaffoldProjectAgent,
} from "../../platform/server-functions/agents";
import { errorText } from "./agent-detail-helpers";
import { AgentStudioDetail, type UnifiedAgentOption } from "./agent-studio-detail";
import {
  AgentsCatalogHome,
  AgentsStudioSkeleton,
  AgentsStudioTopNav,
  ScaffoldAgentDialog,
  type StudioSection,
} from "./agents-workspace-catalog";
import { ActivityCatalogView } from "./studio-activity-view";
import { ToolsAndFlowsCatalogView } from "./studio-catalog-views";

type AgentsStudioTarget = {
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
  codingChatOpen?: boolean | undefined;
  personalWorkspaceID?: string | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onCreateTicketDraft?: ((input: { title: string; body: string }) => void) | undefined;
  onBuildWithOrchestrator: (input: { title: string; prompt: string }) => void;
  onOpenStudioOrchestrator?:
    | ((input: {
        focus: StudioFocus;
        message?: string;
        mode?: "build" | "plan";
        autoSend?: boolean;
        background?: boolean;
      }) => void)
    | undefined;
  onOpenSettings?: ((category?: "environment") => void) | undefined;
  onOpenSystem?: (() => void) | undefined;
  onOpenSystemSignals?: (() => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  windowChrome?: StudioWindowChrome | undefined;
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

export function AgentsWorkspace(props: AgentsWorkspaceProps) {
  const [section, setSection] = createSignal<StudioSection>((): StudioSection => {
    void props.projectID;
    return "agents";
  });
  const [actionError, setActionError] = createSignal(() => {
    void props.projectID;
    return "";
  });
  const [selectedAgentSlug, setSelectedAgentSlug] = createSignal<string | null>(() => {
    void props.projectID;
    return null;
  });
  const [selectedWorkflowId, setSelectedWorkflowId] = createSignal<string | undefined>(() => {
    void props.projectID;
    return undefined;
  });
  const [replayPrompt, setReplayPrompt] = createSignal<{ id: string; text: string } | undefined>(
    () => {
      void props.projectID;
      return undefined;
    },
  );
  const [scaffoldOpen, setScaffoldOpen] = createSignal<boolean>((): boolean => {
    void props.projectID;
    return false;
  });
  const [scaffoldPrOutcome, setScaffoldPrOutcome] = createSignal<{
    branch?: string | undefined;
    prUrl?: string | undefined;
  } | null>(() => {
    void props.projectID;
    return null;
  });
  const [creating, setCreating] = createSignal(false);
  let personalCodingObservedKey = "";

  const studioQuery = createLiveQuery<ProjectAgentsStudioSnapshot>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "agents", resourceId: projectId }),
    staleCacheKey: (projectId) => `agents-studio:${projectId}`,
    fetch: (projectID, signal) =>
      getProjectAgentsStudio({
        data: [projectID, { includeRepo: true, includeRuns: true }],
        ...(signal ? { signal } : {}),
      }),
    fallbackError: "",
    formatError: errorText,
    onSuccess: () => setActionError(""),
    onError: () => setActionError(""),
  });

  observeKabiroRead(
    () => {
      if (!props.projectID || !props.personalWorkspaceID || props.active === false) {
        personalCodingObservedKey = "";
        return null;
      }
      return {
        projectId: props.projectID,
        scope: "personal-coding" as const,
        resourceId: props.personalWorkspaceID,
      };
    },
    async () => {
      const key = `${props.projectID}:${props.personalWorkspaceID ?? ""}`;
      if (personalCodingObservedKey !== key) {
        personalCodingObservedKey = key;
        return;
      }
      await studioQuery.reload();
    },
  );

  const snapshot = createMemo(() => {
    const live = studioQuery.data();
    return live && live.projectId === props.projectID ? live : undefined;
  });
  const error = () => actionError() || studioQuery.error();
  const refresh = () => {
    setActionError("");
    return studioQuery.reload();
  };

  const agents = createMemo(() => snapshot()?.agents ?? []);
  const switcherOptions = createMemo<UnifiedAgentOption[]>(() =>
    agents().map(({ slug, name, hasWorkspaceChanges }) => ({ slug, name, hasWorkspaceChanges })),
  );
  const selectedAgent = createMemo<StudioAgentSummary | undefined>(() => {
    const slug = selectedAgentSlug();
    if (!slug) return undefined;
    return agents().find((a) => a.slug === slug);
  });
  const showTopNav = createMemo(() => !(section() === "agents" && Boolean(selectedAgent())));

  function openOrchestrator(
    focus: StudioFocus,
    input: {
      title?: string | undefined;
      prompt?: string | undefined;
      mode?: "build" | "plan" | undefined;
      autoSend?: boolean | undefined;
      background?: boolean | undefined;
    },
  ) {
    if (props.onOpenStudioOrchestrator) {
      props.onOpenStudioOrchestrator({
        focus,
        ...(input.prompt ? { message: input.prompt } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
        autoSend: input.autoSend ?? false,
        ...(input.background ? { background: true } : {}),
      });
    } else if (input.prompt) {
      props.onBuildWithOrchestrator({ title: input.title ?? focus.label, prompt: input.prompt });
    }
  }

  async function scaffoldAndOpenAgent(input: {
    name: string;
    description: string;
    instructions: string;
    targetFolder?: string | undefined;
    model?: string | undefined;
  }): Promise<boolean> {
    if (!input.name.trim() || creating()) return false;
    setCreating(true);
    setActionError("");
    setScaffoldPrOutcome(null);
    try {
      const outcome = await scaffoldProjectAgent({ data: [props.projectID, input] });
      setScaffoldOpen(false);
      await refresh();
      setSection("agents");
      if (outcome.mode === "pull-request") {
        setScaffoldPrOutcome({ branch: outcome.branch, prUrl: outcome.prUrl });
      } else {
        setSelectedAgentSlug(outcome.slug);
      }
      return true;
    } catch (cause) {
      setActionError(errorText(cause));
      return false;
    } finally {
      setCreating(false);
    }
  }

  function handleOpenCreate() {
    if (snapshot()?.canDevelop) {
      setScaffoldOpen(true);
      return;
    }
    openOrchestrator(
      { studio: "agents", kind: "agent", id: "new-agent", label: t("desktop.agentsNewAgent") },
      { mode: "plan", autoSend: false },
    );
  }

  function openAgentBySlugOrId(identifier: string): boolean {
    const slug = slugifyAgentName(identifier);
    const match = agents().find(
      (entry) => entry.slug === slug || entry.id === identifier || entry.name === identifier,
    );
    if (match) {
      setSection("agents");
      setSelectedAgentSlug(match.slug);
      return true;
    }
    return false;
  }

  function openWorkflowById(identifier: string) {
    const match = findWorkflowMatch(snapshot()?.repoWorkflows ?? [], identifier);
    setSelectedAgentSlug(null);
    setSelectedWorkflowId(match?.id ?? identifier);
    setSection("tools");
  }

  let lastAppliedTargetKey = "";
  createChangeEffect(
    () => [props.initialTarget, snapshot()] as const,
    ([target, snap]) => {
      if (!target || !snap) return;
      const targetKey = `${target.kind}:${target.id}:${target.nonce ?? 0}`;
      if (targetKey === lastAppliedTargetKey) return;
      lastAppliedTargetKey = targetKey;
      if (target.kind === "workflow") openWorkflowById(target.id);
      else openAgentBySlugOrId(target.id);
    },
  );

  const agentMcpServers = createMemo(() =>
    agents().flatMap((agent) =>
      agent.capabilities.mcpServers.map((srv) => ({
        ...srv,
        agentName: agent.name,
        agentSlug: agent.slug,
      })),
    ),
  );
  const toolsAndFlowsCount = () =>
    (snapshot()?.repoWorkflows.length ?? 0) +
    (snapshot()?.repoTools.length ?? 0) +
    agentMcpServers().length;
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
      class="agents-workspace flex h-full min-h-0 flex-col overflow-hidden bg-transparent text-ink"
      aria-label={t("desktop.agents")}
    >
      <Show when={showTopNav() && snapshot()}>
        {(snap) => (
          <AgentsStudioTopNav
            section={section()}
            agentCount={agents().length}
            toolsAndFlowsCount={toolsAndFlowsCount()}
            failedActivityCount={failedActivityCount()}
            canDevelop={snap().canDevelop}
            onSelectSection={(next) => {
              setSection(next);
              setSelectedAgentSlug(null);
            }}
            onOpenCreateAgent={handleOpenCreate}
            windowChrome={props.windowChrome}
          />
        )}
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
        <Show when={scaffoldPrOutcome()}>
          {(pr) => (
            <div
              class="flex flex-wrap items-center justify-between gap-2 border-b border-[color-mix(in_srgb,var(--color-success)_35%,transparent)] bg-[color-mix(in_srgb,var(--color-success)_10%,transparent)] px-5 py-2 text-xs text-ink"
              role="status"
            >
              <span>{t("desktop.agentsPublishedSuccess", { branch: pr().branch ?? "PR" })}</span>
              <div class="flex items-center gap-3">
                <Show when={pr().prUrl}>
                  {(url) => (
                    <a
                      href={url()}
                      target="_blank"
                      rel="noreferrer"
                      class="font-semibold text-river-deep underline-offset-2 hover:underline"
                    >
                      {t("desktop.agentsOpenPr")} ↗
                    </a>
                  )}
                </Show>
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent text-xs text-ink-muted hover:text-ink"
                  onClick={() => setScaffoldPrOutcome(null)}
                >
                  ×
                </button>
              </div>
            </div>
          )}
        </Show>

        <Show
          when={snapshot()}
          fallback={<AgentsStudioSkeleton windowChrome={props.windowChrome} />}
        >
          {(snap) => (
            <>
              <Switch>
                <Match when={section() === "agents"}>
                  <Show
                    when={selectedAgent() ? selectedAgentSlug() : null}
                    keyed
                    fallback={
                      <AgentsCatalogHome
                        agents={agents()}
                        defaultModelId={snap().defaultModelId}
                        canDevelop={snap().canDevelop}
                        creating={creating()}
                        onOpenCreate={handleOpenCreate}
                        onSelectAgent={setSelectedAgentSlug}
                        onCreatePreset={(input) => void scaffoldAndOpenAgent(input)}
                      />
                    }
                  >
                    {(_slug) => (
                      <Show when={selectedAgent()}>
                        {(agent) => (
                          <AgentStudioDetail
                            projectID={props.projectID}
                            active={props.active}
                            agent={agent()}
                            allAgents={agents()}
                            switcherOptions={switcherOptions()}
                            onSelectOption={setSelectedAgentSlug}
                            evals={snap().evals}
                            runs={snap().runs}
                            hasMonitoringHook={snap().hasMonitoringHook}
                            repoTools={snap().repoTools}
                            repoWorkflows={snap().repoWorkflows}
                            repoProcessors={snap().repoProcessors}
                            repoScorers={snap().repoScorers}
                            installedMastraPackages={snap().installedMastraPackages}
                            workspaceAwake={snap().workspaceAwake}
                            activeAppChannels={snap().activeAppChannels}
                            defaultModelId={snap().defaultModelId}
                            availableModels={snap().availableModels}
                            canDevelop={snap().canDevelop}
                            canContribute={snap().canContribute}
                            replayPrompt={replayPrompt()}
                            orchestratorOpen={props.orchestratorOpen}
                            codingChatOpen={props.codingChatOpen}
                            personalWorkspaceID={props.personalWorkspaceID}
                            onOpenTicket={props.onOpenTicket}
                            onCreateTicketDraft={props.onCreateTicketDraft}
                            windowChrome={props.windowChrome}
                            onBack={() => {
                              setSelectedAgentSlug(null);
                              setReplayPrompt(undefined);
                            }}
                            onChanged={refresh}
                            onAskOrchestrator={(input) =>
                              openOrchestrator(input.focus, {
                                title: input.focus.label,
                                prompt: input.message,
                                autoSend: input.autoSend ?? false,
                                mode: input.mode,
                              })
                            }
                            onViewOrchestrator={() =>
                              openOrchestrator(
                                {
                                  studio: "agents",
                                  kind: "agent",
                                  id: agent().slug,
                                  label: agent().name,
                                },
                                { title: agent().name, autoSend: false },
                              )
                            }
                            onOpenWorkflow={openWorkflowById}
                            onOpenSystem={props.onOpenSystem}
                            onOpenSystemSignals={props.onOpenSystemSignals}
                            onOpenSettings={props.onOpenSettings}
                            onOpenIDE={props.onOpenIDE}
                          />
                        )}
                      </Show>
                    )}
                  </Show>
                </Match>

                <Match when={section() === "tools"}>
                  <ToolsAndFlowsCatalogView
                    workflows={snap().repoWorkflows}
                    tools={snap().repoTools}
                    agentMcpServers={agentMcpServers()}
                    initialWorkflowId={selectedWorkflowId()}
                    canDevelop={snap().canDevelop}
                    onSelectAgent={openAgentBySlugOrId}
                    onFocusWorkflowWithAI={(wf) =>
                      openOrchestrator(
                        {
                          studio: "agents",
                          kind: "workflow",
                          id: wf?.id ?? "new-workflow",
                          label: wf?.name ?? t("desktop.agentsCapCardWorkflowsTitle"),
                        },
                        { mode: snap().canDevelop ? "build" : "plan", autoSend: false },
                      )
                    }
                    onFocusToolWithAI={(tool) =>
                      openOrchestrator(
                        {
                          studio: "agents",
                          kind: "tool",
                          id: tool?.id ?? "new-tool",
                          label: tool?.name ?? t("desktop.agentsBuildCodeTool"),
                        },
                        { mode: snap().canDevelop ? "build" : "plan", autoSend: false },
                      )
                    }
                    onFocusMcpWithAI={() =>
                      openOrchestrator(
                        {
                          studio: "agents",
                          kind: "tool",
                          id: "mcp",
                          label: t("desktop.agentsMcpsTitle"),
                        },
                        { mode: snap().canDevelop ? "build" : "plan", autoSend: false },
                      )
                    }
                    onOpenSettings={props.onOpenSettings}
                    onOpenIDE={props.onOpenIDE}
                  />
                </Match>

                <Match when={section() === "activity"}>
                  <ActivityCatalogView
                    projectID={props.projectID}
                    agents={agents()}
                    evals={snap().evals}
                    runs={snap().runs}
                    hasMonitoringHook={snap().hasMonitoringHook}
                    canContribute={snap().canContribute}
                    onSelectAgent={openAgentBySlugOrId}
                    onReplayInChat={(agentSlug, prompt) => {
                      setReplayPrompt({ id: crypto.randomUUID(), text: prompt });
                      openAgentBySlugOrId(agentSlug);
                    }}
                    onReplayWorkflow={(wfId) => openWorkflowById(wfId)}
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

              <ScaffoldAgentDialog
                open={scaffoldOpen()}
                onOpenChange={setScaffoldOpen}
                creating={creating()}
                repoTargetFolders={snap().repoTargetFolders}
                defaultModelId={snap().defaultModelId}
                availableModels={snap().availableModels}
                configuredEnvKeys={snap().configuredEnvKeys}
                onOpenSettings={props.onOpenSettings}
                onSubmit={(input) => void scaffoldAndOpenAgent(input)}
              />
            </>
          )}
        </Show>
      </div>
    </section>
  );
}
