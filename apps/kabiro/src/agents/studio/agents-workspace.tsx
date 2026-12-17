import { createMemo, createStore, Match, Show, Switch } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import {
  type ProjectAgentsStudioSnapshot,
  type RepoWorkflowSummary,
  type StudioAgentSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { createLiveQuery, observeKabiroRead } from "../../app/realtime/reads";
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

function findWorkflowMatch(workflows: readonly RepoWorkflowSummary[], identifier: string) {
  const normalized = slugifyAgentName(identifier);
  return workflows.find(
    (wf) =>
      wf.id === identifier ||
      wf.name === identifier ||
      slugifyAgentName(wf.id) === normalized ||
      slugifyAgentName(wf.name) === normalized,
  );
}

const findAgentMatch = (agents: readonly StudioAgentSummary[], identifier: string) => {
  const slug = slugifyAgentName(identifier);
  return agents.find((a) => a.slug === slug || a.id === identifier || a.name === identifier);
};

const emptyWorkspaceState = () => ({
  section: "agents" as StudioSection,
  actionError: "",
  selectedAgentSlug: null as string | null,
  selectedWorkflowId: undefined as string | undefined,
  overriddenTargetKey: "",
  replayPrompt: undefined as { id: string; text: string } | undefined,
  scaffoldOpen: false,
  scaffoldPrOutcome: null as { branch?: string | undefined; prUrl?: string | undefined } | null,
  creating: false,
});

export function AgentsWorkspace(props: AgentsWorkspaceProps) {
  const [ui, setUi] = createStore(() => {
    void props.projectID;
    return emptyWorkspaceState();
  }, emptyWorkspaceState());
  const patchUi = (partial: Partial<typeof ui>) =>
    setUi((s) => {
      Object.assign(s, partial);
    });
  let personalCodingObservedKey = "";

  const clearActionError = () => patchUi({ actionError: "" });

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
    onSuccess: clearActionError,
    onError: clearActionError,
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
  const error = () => ui.actionError || studioQuery.error();
  const refresh = () => {
    clearActionError();
    return studioQuery.reload();
  };

  const agents = createMemo(() => snapshot()?.agents ?? []);
  const targetKey = createMemo(() => {
    const target = props.initialTarget;
    return target ? `${target.kind}:${target.id}:${target.nonce ?? 0}` : "";
  });
  const nav = createMemo(() => {
    const target = props.initialTarget;
    const snap = snapshot();
    const key = targetKey();
    if (target && snap && key && ui.overriddenTargetKey !== key) {
      if (target.kind === "workflow") {
        const match = findWorkflowMatch(snap.repoWorkflows, target.id);
        return {
          section: "tools" as StudioSection,
          selectedAgentSlug: null as string | null,
          selectedWorkflowId: match?.id ?? target.id,
        };
      }
      const match = findAgentMatch(snap.agents, target.id);
      if (match)
        return {
          section: "agents" as StudioSection,
          selectedAgentSlug: match.slug,
          selectedWorkflowId: ui.selectedWorkflowId,
        };
    }
    return {
      section: ui.section,
      selectedAgentSlug: ui.selectedAgentSlug,
      selectedWorkflowId: ui.selectedWorkflowId,
    };
  });
  const setNav = (
    partial: Partial<
      Pick<typeof ui, "section" | "selectedAgentSlug" | "selectedWorkflowId" | "replayPrompt">
    >,
  ) => patchUi({ ...partial, overriddenTargetKey: targetKey() });

  const switcherOptions = createMemo<UnifiedAgentOption[]>(() =>
    agents().map(({ slug, name, hasWorkspaceChanges }) => ({ slug, name, hasWorkspaceChanges })),
  );
  const selectedAgent = createMemo<StudioAgentSummary | undefined>(() =>
    nav().selectedAgentSlug ? agents().find((a) => a.slug === nav().selectedAgentSlug) : undefined,
  );
  const showTopNav = createMemo(() => !(nav().section === "agents" && Boolean(selectedAgent())));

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
    if (!input.name.trim() || ui.creating) return false;
    patchUi({ creating: true, actionError: "", scaffoldPrOutcome: null });
    try {
      const outcome = await scaffoldProjectAgent({ data: [props.projectID, input] });
      patchUi({ scaffoldOpen: false });
      await refresh();
      patchUi({
        section: "agents",
        overriddenTargetKey: targetKey(),
        ...(outcome.mode === "pull-request"
          ? { scaffoldPrOutcome: { branch: outcome.branch, prUrl: outcome.prUrl } }
          : { selectedAgentSlug: outcome.slug }),
      });
      return true;
    } catch (cause) {
      patchUi({ actionError: errorText(cause) });
      return false;
    } finally {
      patchUi({ creating: false });
    }
  }

  function handleOpenCreate() {
    if (snapshot()?.canDevelop) return patchUi({ scaffoldOpen: true });
    openOrchestrator(
      { studio: "agents", kind: "agent", id: "new-agent", label: t("desktop.agentsNewAgent") },
      { mode: "plan", autoSend: false },
    );
  }

  function openAgentBySlugOrId(identifier: string): boolean {
    const match = findAgentMatch(agents(), identifier);
    if (!match) return false;
    setNav({ section: "agents", selectedAgentSlug: match.slug });
    return true;
  }

  function openWorkflowById(identifier: string) {
    const match = findWorkflowMatch(snapshot()?.repoWorkflows ?? [], identifier);
    setNav({
      selectedAgentSlug: null,
      selectedWorkflowId: match?.id ?? identifier,
      section: "tools",
    });
  }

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
    (snapshot()?.repoWorkflows.length ?? 0) + agentMcpServers().length;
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
            section={nav().section}
            agentCount={agents().length}
            toolsAndFlowsCount={toolsAndFlowsCount()}
            failedActivityCount={failedActivityCount()}
            canDevelop={snap().canDevelop}
            onSelectSection={(section) => setNav({ section, selectedAgentSlug: null })}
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
        <Show when={ui.scaffoldPrOutcome}>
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
                  onClick={() => patchUi({ scaffoldPrOutcome: null })}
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
                <Match when={nav().section === "agents"}>
                  <Show
                    when={selectedAgent() ? nav().selectedAgentSlug : null}
                    keyed
                    fallback={
                      <AgentsCatalogHome
                        agents={agents()}
                        defaultModelId={snap().defaultModelId}
                        canDevelop={snap().canDevelop}
                        creating={ui.creating}
                        onOpenCreate={handleOpenCreate}
                        onSelectAgent={(slug) => setNav({ selectedAgentSlug: slug })}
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
                            onSelectOption={(slug) => setNav({ selectedAgentSlug: slug })}
                            evals={snap().evals}
                            runs={snap().runs}
                            hasMonitoringHook={snap().hasMonitoringHook}
                            repoWorkflows={snap().repoWorkflows}
                            workspaceAwake={snap().workspaceAwake}
                            activeAppChannels={snap().activeAppChannels}
                            defaultModelId={snap().defaultModelId}
                            availableModels={snap().availableModels}
                            canDevelop={snap().canDevelop}
                            canContribute={snap().canContribute}
                            replayPrompt={ui.replayPrompt}
                            orchestratorOpen={props.orchestratorOpen}
                            codingChatOpen={props.codingChatOpen}
                            personalWorkspaceID={props.personalWorkspaceID}
                            onOpenTicket={props.onOpenTicket}
                            onCreateTicketDraft={props.onCreateTicketDraft}
                            windowChrome={props.windowChrome}
                            onBack={() =>
                              setNav({ selectedAgentSlug: null, replayPrompt: undefined })
                            }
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

                <Match when={nav().section === "tools"}>
                  <ToolsAndFlowsCatalogView
                    workflows={snap().repoWorkflows}
                    agentMcpServers={agentMcpServers()}
                    initialWorkflowId={nav().selectedWorkflowId}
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

                <Match when={nav().section === "activity"}>
                  <ActivityCatalogView
                    projectID={props.projectID}
                    agents={agents()}
                    evals={snap().evals}
                    runs={snap().runs}
                    hasMonitoringHook={snap().hasMonitoringHook}
                    canContribute={snap().canContribute}
                    onSelectAgent={openAgentBySlugOrId}
                    onReplayInChat={(agentSlug, prompt) => {
                      patchUi({ replayPrompt: { id: crypto.randomUUID(), text: prompt } });
                      openAgentBySlugOrId(agentSlug);
                    }}
                    onReplayWorkflow={openWorkflowById}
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
                open={ui.scaffoldOpen}
                onOpenChange={(scaffoldOpen) => patchUi({ scaffoldOpen })}
                creating={ui.creating}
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
