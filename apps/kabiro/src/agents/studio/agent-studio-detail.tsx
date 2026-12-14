import { createMemo, createStore, For, Match, Show, Switch, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import {
  isAgentSyncedWithRepo,
  type ProjectAgentEvalView,
  type ProjectAgentsStudioSnapshot,
  type ProjectAgentView,
  type RepoAgentSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "../../app/ui/dialog";
import { Icon } from "../../app/ui/icon";
import {
  HEADER_SWITCHER_TRIGGER_CLASS,
  HEADER_TRIGGER_CHEVRON_CLASS,
  MENU_ACTIVE_ITEM_CLASS,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "../../app/ui/menu";
import { ChoiceSelect } from "../../app/ui/select";
import type { StudioWindowChrome } from "../../app/ui/workspace-chrome";
import { AgentCoreSection, AgentRepoInventorySection } from "./agent-detail-capabilities";
import { buildIntegratePrompt } from "./agent-detail-helpers";
import {
  AgentDetailContext,
  type AgentDetailContextValue,
  useAgentDetailContext,
  useAgentDraftState,
  useAgentRepoActions,
  useAgentWorkbenchState,
} from "./agent-detail-workbench-state";
import { AgentOrb } from "./agent-orb";
import { AgentSessionAction } from "./agent-session-action";
import { AgentStudioChatPane, AgentStudioEvalsPane } from "./agent-studio-evals-pane";
import { StudioChromeHeader, StudioErrorBanner, StudioTabNav } from "./agents-workspace-catalog";

export interface UnifiedAgentOption {
  key: string;
  name: string;
  slug: string;
  published: boolean;
}

export interface AgentStudioDetailProps {
  projectID: string;
  active?: boolean | undefined;
  agent: ProjectAgentView | undefined;
  repoAgent: RepoAgentSummary | undefined;
  snapshot: ProjectAgentsStudioSnapshot;
  switcherOptions: readonly UnifiedAgentOption[];
  activeOptionKey: string;
  onSelectOption: (key: string) => void;
  onEnsureMaterialized: () => Promise<ProjectAgentView>;
  replayPrompt?: { id: string; text: string } | undefined;
  orchestratorOpen?: boolean | undefined;
  codingChatOpen?: boolean | undefined;
  personalWorkspaceID?: string | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  windowChrome?: StudioWindowChrome | undefined;
  onBack: () => void;
  onChanged: () => Promise<void>;
  onAgentUpdated?: ((agent: ProjectAgentView) => void) | undefined;
  onDeleted: () => Promise<void>;
  onIntegrateWithAI: (input: { title: string; prompt: string }) => void;
  onAskOrchestrator?:
    | ((input: {
        focus: StudioFocus;
        message: string;
        autoSend?: boolean | undefined;
        mode?: "build" | "plan" | undefined;
      }) => void)
    | undefined;
  onViewOrchestrator?: (() => void) | undefined;
  onOpenSystem?: (() => void) | undefined;
  onOpenSettings?: ((category?: "environment") => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
}

const mapRepoPreviewEvals = (
  projectID: string,
  repoAgent: RepoAgentSummary | undefined,
): ProjectAgentEvalView[] =>
  (repoAgent?.evals ?? []).map((e, idx) => ({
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

const WORKBENCH_PILL_BTN =
  "inline-flex cursor-pointer items-center gap-1 rounded-pill border border-line-subtle bg-transparent px-2.5 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:border-line-accent hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3";

function AgentDetailHeader() {
  const ctx = useAgentDetailContext();
  const snap = () => ctx.detail.snapshot;
  const evalCount = () => ctx.agentEvals().length;
  const evalPassedCount = () => ctx.agentEvals().filter((e) => e.lastStatus === "pass").length;

  return (
    <>
      <StudioChromeHeader
        class={
          ctx.detail.orchestratorOpen
            ? undefined
            : "lg:grid lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]"
        }
        windowChrome={ctx.detail.windowChrome}
        hasActions
        start={
          <>
            <Button
              variant="icon"
              size="sm"
              class="rounded-pill"
              aria-label={t("desktop.agentsBackToStudio")}
              data-tip={t("desktop.agentsBackToStudio")}
              data-tip-speed="quick"
              onClick={() => ctx.detail.onBack()}
            >
              <Icon name="arrow-left" />
            </Button>
            <Show
              when={
                ctx.detail.switcherOptions.length > 1 && ctx.detail.activeOptionKey !== "__new__"
              }
              fallback={
                <div class="inline-flex min-w-0 items-center gap-1.5">
                  <span class="flex-none">
                    <AgentOrb
                      seed={slugifyAgentName(ctx.draft.state.name || "new-agent")}
                      size={18}
                    />
                  </span>
                  <h1 class="m-0 truncate font-sans text-sm font-semibold text-ink">
                    {ctx.draft.state.name || t("desktop.agentsUntitled")}
                  </h1>
                </div>
              }
            >
              <h1 class="sr-only">{ctx.draft.state.name || t("desktop.agentsUntitled")}</h1>
              <Menu>
                <MenuTrigger
                  type="button"
                  aria-label={t("desktop.agents")}
                  class={`${HEADER_SWITCHER_TRIGGER_CLASS} max-w-[200px] font-semibold`}
                >
                  <span class="flex-none">
                    <AgentOrb
                      seed={slugifyAgentName(ctx.draft.state.name || "new-agent")}
                      size={16}
                    />
                  </span>
                  <span class="min-w-0 truncate">
                    {ctx.draft.state.name || t("desktop.agentsUntitled")}
                  </span>
                  <span class={HEADER_TRIGGER_CHEVRON_CLASS} aria-hidden="true">
                    <Icon name="chevron" />
                  </span>
                </MenuTrigger>
                <MenuContent align="start" class="min-w-[220px]" aria-label={t("desktop.agents")}>
                  <For each={ctx.detail.switcherOptions}>
                    {(opt) => {
                      const selected = () => opt.key === ctx.detail.activeOptionKey;
                      return (
                        <MenuItem
                          value={opt.key}
                          class={MENU_ACTIVE_ITEM_CLASS}
                          data-selected={selected() ? "true" : undefined}
                          onSelect={() => ctx.detail.onSelectOption(opt.key)}
                        >
                          <span class="inline-grid size-4 flex-none place-items-center">
                            <AgentOrb seed={opt.slug} size={14} />
                          </span>
                          <span class="min-w-0 flex-1 truncate">{opt.name}</span>
                          <Show when={selected()}>
                            <span
                              class="ms-auto inline-grid size-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px]"
                              aria-hidden="true"
                            >
                              <Icon name="check" />
                            </span>
                          </Show>
                        </MenuItem>
                      );
                    }}
                  </For>
                </MenuContent>
              </Menu>
            </Show>
            <span
              class={`inline-flex flex-none items-center gap-1.5 rounded-pill px-2 py-0.5 text-[11px] font-medium ${
                ctx.isPublished()
                  ? "bg-[color-mix(in_srgb,var(--color-success)_14%,transparent)] text-ink"
                  : "bg-card-subtle text-ink-muted"
              }`}
            >
              <span
                class={`size-1.5 rounded-full ${ctx.isPublished() ? "bg-[var(--color-success)]" : "bg-ink-faint"}`}
              />
              <span>{ctx.isPublished() ? t("desktop.agentsStatusLive") : t("common.draft")}</span>
            </span>
            <Show when={ctx.draft.state.saveState !== "idle"}>
              <span class="hidden flex-none text-[11px] text-ink-faint sm:inline">
                {t(
                  ctx.draft.state.saveState === "saving"
                    ? "desktop.agentsSaving"
                    : "desktop.agentsSaved",
                )}
              </span>
            </Show>
          </>
        }
        center={
          <StudioTabNav
            ariaLabel={t("desktop.agentsTabConfigure")}
            class={`flex h-[42px] min-w-0 flex-none items-stretch ${ctx.detail.orchestratorOpen ? "gap-3.5" : "gap-5"}`}
            active={ctx.wb.state.tab}
            onSelect={ctx.wb.setTab}
            tabs={[
              { id: "configure", label: () => t("desktop.agentsTabConfigure") },
              { id: "chat", label: () => t("desktop.agentsTabChat") },
              { id: "evals", label: () => t("common.tests"), count: evalCount },
            ]}
          />
        }
        actions={
          <>
            <Show when={snap().canPublishToRepo && ctx.hasRepoDrift() && Boolean(ctx.detail.agent)}>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                class="h-7 px-2.5 text-xs text-ink-muted hover:text-ink"
                title={t("desktop.agentsRevertDraftTitle")}
                disabled={ctx.repoActions.busy.syncingRepo}
                onClick={() => void ctx.repoActions.syncFromRepo()}
              >
                <Icon name="history" />
                <span>{t("desktop.agentsRevertDraft")}</span>
              </Button>
            </Show>
            <AgentSessionAction
              projectID={ctx.detail.projectID}
              active={ctx.detail.active}
              chatOpen={ctx.detail.codingChatOpen}
              personalWorkspaceID={ctx.detail.personalWorkspaceID}
              agentName={ctx.draft.state.name}
              hasMastraInRepo={snap().mastraRoots.length > 0}
              canPublishToRepo={snap().canPublishToRepo}
              hasDraftChanges={!ctx.isPublished() || ctx.hasRepoDrift()}
              publishing={ctx.repoActions.busy.publishing}
              evalSummary={
                evalCount() > 0 ? { passed: evalPassedCount(), total: evalCount() } : undefined
              }
              onPublishFastPath={ctx.repoActions.publishFastPath}
              onOpenIntegrate={ctx.onOpenIntegrate}
              onViewOrchestrator={ctx.detail.onViewOrchestrator}
              onOpenTicket={ctx.detail.onOpenTicket}
            />
            <Menu>
              <MenuTrigger
                type="button"
                aria-label={t("desktop.agentsMoreActionsAria")}
                class="inline-grid size-7 cursor-pointer place-items-center rounded-pill border border-transparent bg-transparent text-ink-muted transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] [&_svg]:size-3.5"
              >
                <Icon name="more" />
              </MenuTrigger>
              <MenuContent align="end" class="w-60" aria-label={t("desktop.agentsMoreActionsAria")}>
                <Show when={ctx.draft.state.lastPrUrl}>
                  {(url) => (
                    <MenuItem
                      value="open-pr"
                      class="text-river-deep"
                      onSelect={() => window.open(url(), "_blank", "noopener,noreferrer")}
                    >
                      <Icon name="external" />
                      <span>{t("desktop.agentsOpenPr")}</span>
                    </MenuItem>
                  )}
                </Show>
                <Show when={ctx.detail.onOpenIDE && ctx.detail.repoAgent?.path}>
                  <MenuItem
                    value="open-ide"
                    onSelect={() => {
                      const filePath = ctx.detail.repoAgent?.path;
                      if (filePath) ctx.detail.onOpenIDE?.({ path: filePath });
                    }}
                  >
                    <Icon name="ide" />
                    <span>{t("desktop.agentsOpenAgentInIde")}</span>
                  </MenuItem>
                </Show>
                <MenuItem
                  value="continue-orchestrator"
                  onSelect={() =>
                    ctx.detail.onIntegrateWithAI({
                      title: `${ctx.draft.state.name || "Agent"}`,
                      prompt: `Help me evolve agent "${ctx.draft.state.name}" (slug: \`${ctx.detail.agent?.slug ?? slugifyAgentName(ctx.draft.state.name)}\`) in \`${ctx.detail.repoAgent?.mastraRoot || snap().mastraRoots[0] || "src/mastra"}\`. Ask what code, tools, or workflow behavior I want to add.`,
                    })
                  }
                >
                  <Icon name="agent" />
                  <span>{t("desktop.agentsContinueWithOrchestrator")}</span>
                </MenuItem>
                <Show when={ctx.detail.onOpenSystem}>
                  <MenuItem value="open-system" onSelect={() => ctx.detail.onOpenSystem?.()}>
                    <Icon name="system" />
                    <span>{t("desktop.agentsOpenInSystem")}</span>
                  </MenuItem>
                </Show>
                <Show when={snap().canPublishToRepo && Boolean(ctx.detail.agent)}>
                  <MenuSeparator />
                  <MenuItem
                    value="delete-agent"
                    data-danger="true"
                    destructive
                    disabled={ctx.repoActions.busy.deleting}
                    onSelect={() => void ctx.repoActions.handleDelete()}
                  >
                    <Icon name="trash" />
                    <span>{t("desktop.agentsDeleteAgent")}</span>
                  </MenuItem>
                </Show>
              </MenuContent>
            </Menu>
          </>
        }
      />

      <StudioErrorBanner message={ctx.draft.state.error} />
      <Show when={ctx.draft.state.lastBranch && !ctx.draft.state.error}>
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--color-success)_10%,transparent)] px-5 py-1.5 text-xs text-ink">
          <span>
            {t("desktop.agentsPublishedSuccess", { branch: ctx.draft.state.lastBranch ?? "" })}
          </span>
          <Show when={ctx.draft.state.lastPrUrl}>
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

function PlaygroundSandboxBar() {
  const ctx = useAgentDetailContext();
  const agentName = () => ctx.draft.state.name || t("desktop.agentsUntitled");
  const workspaceBadge = () =>
    ctx.detail.repoAgent
      ? ctx.detail.snapshot.workspaceAwake
        ? {
            pill: "border-[color-mix(in_srgb,var(--color-success)_45%,transparent)] bg-[color-mix(in_srgb,var(--color-success)_14%,transparent)] text-ink",
            dot: "bg-[var(--color-success)]",
            label: t("desktop.agentsPlaygroundLiveBadge"),
          }
        : {
            pill: "border-line-subtle bg-card text-ink-muted",
            dot: "bg-ink-faint",
            label: t("desktop.agentsPlaygroundPausedBadge"),
          }
      : {
          pill: "border-line-accent/60 bg-accent/65 text-river-deep",
          dot: "bg-river-deep",
          label: t("desktop.agentsPlaygroundSandboxBadge"),
        };

  return (
    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-window/45 px-4 py-2">
      <div class="flex min-w-0 flex-wrap items-center gap-2">
        <span class="flex-none">
          <AgentOrb seed={slugifyAgentName(agentName() || "agent")} size={18} />
        </span>
        <span
          class={`inline-flex flex-none items-center gap-1.5 rounded-pill border px-2.5 py-0.5 text-[11px] font-medium ${workspaceBadge().pill}`}
        >
          <span class={`size-1.5 rounded-full ${workspaceBadge().dot}`} />
          <span>{workspaceBadge().label}</span>
        </span>
        <span class="truncate font-mono text-[11px] text-ink-muted">{ctx.activeModelLabel()}</span>
        <span class="text-ink-faint" aria-hidden="true">
          ·
        </span>
        <span class="flex-none text-[11px] font-medium text-ink-muted">
          {ctx.isPublished() ? t("desktop.agentsStatusLive") : t("common.draft")}
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <Show when={ctx.wb.realtimeVoiceActive() || Boolean(ctx.wb.liveVoiceSession())}>
          <span
            data-active={ctx.wb.liveVoiceSession() ? "true" : "false"}
            class="inline-flex flex-none items-center gap-1.5 rounded-pill border border-line-subtle bg-card px-2.5 py-0.5 text-[11px] font-medium text-ink-muted data-[active=true]:border-line-accent data-[active=true]:bg-accent/70 data-[active=true]:text-river-deep"
          >
            <span
              class={`size-1.5 rounded-full ${ctx.wb.liveVoiceSession() ? "animate-pulse bg-river-deep" : "bg-ink-faint"}`}
              aria-hidden="true"
            />
            <span>{t("desktop.agentsVoiceDirectRealtimeLabel")}</span>
          </span>
        </Show>
        <Show when={ctx.wb.voiceActive() && !ctx.wb.realtimeVoiceActive()}>
          <button
            type="button"
            data-active={ctx.wb.state.voiceAutoSend ? "true" : "false"}
            class={WORKBENCH_PILL_BTN}
            onClick={() => ctx.wb.patch({ voiceAutoSend: !ctx.wb.state.voiceAutoSend })}
          >
            <Icon name="mic" />
            <span>{t("desktop.agentsVoiceAutoSend")}</span>
          </button>
          <button
            type="button"
            data-active={ctx.wb.state.speakReplies ? "true" : "false"}
            class={WORKBENCH_PILL_BTN}
            onClick={() => {
              const next = !ctx.wb.state.speakReplies;
              ctx.wb.patch({ speakReplies: next });
              if (!next) ctx.wb.stopVoicePlayback();
            }}
          >
            <Icon name="mic" />
            <span>
              {t(
                ctx.wb.state.speakReplies
                  ? "desktop.agentsVoiceSpeakStop"
                  : "desktop.agentsVoiceSpeakReplies",
              )}
            </span>
          </button>
          <Show when={ctx.wb.state.voicePlaybackSource !== "idle"}>
            <button
              type="button"
              data-active="true"
              class={WORKBENCH_PILL_BTN}
              onClick={() => ctx.wb.stopVoicePlayback()}
            >
              <span>{t("desktop.agentsVoiceSourceBrowser")}</span>
            </button>
          </Show>
        </Show>
        <Show when={ctx.detail.repoAgent && !ctx.isPublished()}>
          <button
            type="button"
            data-active={ctx.wb.state.compareMode ? "true" : "false"}
            class={WORKBENCH_PILL_BTN}
            onClick={() => ctx.wb.patch({ compareMode: !ctx.wb.state.compareMode })}
          >
            {t("desktop.agentsChatCompareMain")}
          </button>
        </Show>
        <Show when={ctx.wb.chatThreads().length > 1}>
          <ChoiceSelect
            aria-label={t("desktop.agentsChatThreadLabel")}
            class="min-h-7 max-w-[180px] py-0.5 text-xs"
            value={ctx.wb.state.threadId}
            options={ctx.wb
              .chatThreads()
              .map((item) => ({ value: item.id, label: `${item.label} (${item.count})` }))}
            onChange={ctx.wb.loadThreadTurns}
          />
        </Show>
        <Show when={ctx.wb.state.turns.length > 0}>
          <Button variant="ghost" size="xs" class="text-[11px]" onClick={() => ctx.wb.resetChat()}>
            {t("desktop.agentsChatReset")}
          </Button>
        </Show>
      </div>
    </div>
  );
}

export function AgentStudioDetail(props: AgentStudioDetailProps) {
  const draft = useAgentDraftState(props);
  const knowledgeDocs = () => props.agent?.knowledgeDocs ?? props.repoAgent?.knowledgeDocs ?? [];
  const agentEvals = createMemo(() =>
    props.agent?.id
      ? props.snapshot.evals.filter((e) => e.agentId === props.agent?.id)
      : mapRepoPreviewEvals(props.projectID, props.repoAgent),
  );
  const isPublished = createMemo(() =>
    props.repoAgent
      ? isAgentSyncedWithRepo(
          {
            description: draft.state.description,
            instructions: draft.state.instructions,
            skills: draft.skills(),
            knowledgeDocs: knowledgeDocs(),
            capabilities: draft.capabilities(),
          },
          props.repoAgent,
        )
      : false,
  );
  const hasRepoDrift = createMemo(() => Boolean(props.agent && props.repoAgent && !isPublished()));
  const repoActions = useAgentRepoActions(props, draft);
  const wb = useAgentWorkbenchState(props, draft, isPublished);
  const [integrate, setIntegrate] = createStore({
    open: false,
    mode: "auto" as "auto" | "folder",
    folder: untrack(() => props.snapshot.repoTargetFolders[0] ?? ""),
  });
  const patchIntegrate = (partial: Partial<typeof integrate>) =>
    setIntegrate((s) => void Object.assign(s, partial));

  const agentSlug = createMemo(() => props.agent?.slug ?? slugifyAgentName(draft.state.name));
  const activeModelLabel = createMemo(
    () => draft.state.modelId || props.snapshot.defaultModelId || t("common.projectDefault"),
  );
  const activeMastraRoot = () =>
    props.repoAgent?.mastraRoot ||
    draft.state.selectedMastraRoot ||
    props.snapshot.mastraRoots[0] ||
    "src/mastra";

  const modelMismatch = createMemo(() => {
    const selected = (draft.state.modelId || "").trim();
    const available = props.snapshot.availableModels;
    if (!selected || available.length === 0) return undefined;
    const bare = (id: string) => (id.includes("/") ? id.slice(id.indexOf("/") + 1) : id);
    const normalized = bare(selected);
    return available.some((c) => {
      const trimmed = c.trim();
      return trimmed === selected || trimmed === normalized || bare(trimmed) === normalized;
    })
      ? undefined
      : selected;
  });

  const detailContext: AgentDetailContextValue = {
    detail: props,
    draft,
    repoActions,
    wb,
    knowledgeDocs,
    agentEvals,
    isPublished,
    hasRepoDrift,
    activeModelLabel,
    modelMismatch,
    onOpenIntegrate: () => patchIntegrate({ open: true }),
    onGenerateEvals() {
      const name = draft.state.name || t("desktop.agentsUntitled");
      props.onIntegrateWithAI({
        title: `Generate evals: ${name}`,
        prompt: `Generate regression eval test cases for **${name}** (\`${activeMastraRoot()}/agents/${agentSlug()}/evals.json\`). Cover core happy paths, grounding from attached knowledge/tools, boundary or escalation rules, and refusal cases. Match the language of \`instructions.md\` and avoid duplicating existing eval names.`,
      });
    },
  };

  return (
    <AgentDetailContext value={detailContext}>
      <div class="flex h-full min-h-0 flex-col bg-transparent">
        <AgentDetailHeader />
        <section class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <Switch>
            <Match when={wb.state.tab === "configure"}>
              <Show when={props.onOpenIDE && props.repoAgent?.path}>
                <div class="flex flex-none items-center justify-end border-b border-line-subtle bg-window/40 px-5 py-1.5">
                  <button
                    type="button"
                    class="inline-flex cursor-pointer items-center gap-1.5 rounded-sm border border-line-subtle bg-window px-2 py-0.5 font-mono text-[11px] text-ink-muted transition-colors hover:text-ink [&_svg]:size-3"
                    onClick={() => {
                      const p = props.repoAgent?.path;
                      if (p) props.onOpenIDE?.({ path: p });
                    }}
                  >
                    <Icon name="ide" />
                    <span class="max-w-[260px] truncate">{props.repoAgent?.path}</span>
                  </button>
                </div>
              </Show>
              <div class="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] px-5 py-6">
                <div class="mx-auto grid w-full max-w-[780px] min-w-0 grid-cols-1 gap-6 [&>*]:min-w-0">
                  <Show when={modelMismatch()}>
                    {(model) => (
                      <div class="flex items-center justify-between gap-3 rounded-lg border border-line-accent/60 bg-accent/55 px-3.5 py-2.5 text-xs text-ink">
                        <span>{t("desktop.agentsModelMismatchBanner", { model: model() })}</span>
                        <Show when={props.onOpenSettings}>
                          <button
                            type="button"
                            class="flex-none cursor-pointer border-0 bg-transparent font-medium text-river-deep underline"
                            onClick={() => props.onOpenSettings?.()}
                          >
                            {t("desktop.shortcutOpenSettings")}
                          </button>
                        </Show>
                      </div>
                    )}
                  </Show>
                  <AgentCoreSection />
                  <AgentRepoInventorySection />
                </div>
              </div>
            </Match>
            <Match when={wb.state.tab === "chat"}>
              <div class="flex min-h-0 flex-1 flex-col">
                <PlaygroundSandboxBar />
                <AgentStudioChatPane />
              </div>
            </Match>
            <Match when={wb.state.tab === "evals"}>
              <AgentStudioEvalsPane />
            </Match>
          </Switch>
        </section>

        <Dialog open={integrate.open} onOpenChange={(open) => patchIntegrate({ open })}>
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
                class={`grid cursor-pointer gap-0.5 rounded-lg border p-3 text-left transition-colors ${integrate.mode === "auto" ? "border-line-accent bg-accent/50" : "border-line-subtle bg-card hover:border-line-accent"}`}
                onClick={() => patchIntegrate({ mode: "auto" })}
              >
                <span class="text-xs font-semibold text-ink">
                  {t("desktop.agentsIntegrateAutoLabel")}
                </span>
                <span class="text-xs text-ink-muted">{t("desktop.agentsIntegrateAutoDesc")}</span>
              </button>
              <div
                class={`grid gap-2 rounded-lg border p-3 transition-colors ${integrate.mode === "folder" ? "border-line-accent bg-accent/50" : "border-line-subtle bg-card"}`}
              >
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent p-0 text-left text-xs font-semibold text-ink"
                  onClick={() => patchIntegrate({ mode: "folder" })}
                >
                  {t("desktop.agentsIntegrateFolderLabel")}
                </button>
                <Show when={integrate.mode === "folder"}>
                  <ChoiceSelect
                    aria-label={t("desktop.agentsIntegrateFolderLabel")}
                    class="w-full font-mono text-xs"
                    value={integrate.folder}
                    options={[
                      { value: "", label: t("desktop.agentsIntegrateFolderRoot") },
                      ...props.snapshot.repoTargetFolders.map((folder) => ({
                        value: folder,
                        label: folder,
                      })),
                    ]}
                    onChange={(folder) => patchIntegrate({ folder })}
                  />
                </Show>
              </div>
            </div>
            <div class="mt-5 flex justify-end gap-2">
              <DialogClose class="quiet-button h-8 px-3 text-xs">{t("common.cancel")}</DialogClose>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  patchIntegrate({ open: false });
                  props.onIntegrateWithAI(
                    buildIntegratePrompt({
                      name: draft.state.name,
                      description: draft.state.description,
                      instructions: draft.state.instructions,
                      modelId: draft.state.modelId,
                      defaultModelId: props.snapshot.defaultModelId,
                      integrateMode: integrate.mode,
                      integrateFolder: integrate.folder,
                      skills: draft.skills(),
                      knowledgeDocs: knowledgeDocs(),
                      evals: agentEvals(),
                    }),
                  );
                }}
              >
                <Icon name="agent" />
                <span>{t("desktop.agentsIntegrateSubmit")}</span>
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </AgentDetailContext>
  );
}
