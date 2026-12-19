import type { JSX } from "@solidjs/web";
import { Match, Show, Switch } from "solid-js";
import { readPersonalTicketDraft, type Ticket } from "../../coding/change/contracts";
import { openLocalConnect } from "../../coding/workspace/client";
import { TicketAttentionControls } from "../../planning/inbox/ticket-people";
import { ticketReference } from "../../planning/projects/contracts";
import { getKnowledgeSources } from "../../platform/server-functions/planning";
import { t } from "../i18n/client";
import {
  optimisticMoveKnowledgePage,
  updateKnowledgePageIcon as updateKnowledgePageIconOptimistic,
} from "../realtime/planning-queries";
import { definePanel, PaneBoundary } from "../ui/feedback";
import { KeepMounted, type StudioWindowChrome } from "../ui/workspace-chrome";
import { LazyRuntimeWorkspaceTabs as RuntimeWorkspaceTabs } from "./desktop-runtime-panes";
import {
  type DesktopContext,
  resolveLocalConnectContext,
  useDesktopWorkspace,
} from "./desktop-space-state";
import { latestAgentToolActivity } from "./kabiro-agent-state";

const PANELS = {
  epicProposal: definePanel(
    async () =>
      (await import("../../planning/tickets/epic-proposal-workspace")).EpicProposalWorkspace,
  ),
  ticketDraft: definePanel(
    async () =>
      (await import("../../planning/tickets/ticket-draft-workspace")).TicketDraftWorkspace,
  ),
  ticket: definePanel(
    async () => (await import("../../planning/tickets/ticket-workspace")).TicketWorkspace,
  ),
  trash: definePanel(
    async () => (await import("../../planning/tickets/trash-workspace")).TrashWorkspace,
  ),
  inbox: definePanel(async () => (await import("../../planning/inbox/workspace")).InboxWorkspace),
  knowledge: definePanel(
    async () => (await import("../../planning/knowledge/knowledge-workspace")).KnowledgeWorkspace,
  ),
  agents: definePanel(
    async () => (await import("../../agents/studio/agents-workspace")).AgentsWorkspace,
  ),
  system: definePanel(
    async () =>
      (await import("../../coding/system-topology/system-studio-workspace")).SystemStudioWorkspace,
  ),
};

const loadingFallback = () => (
  <p class="muted" role="status">
    {t("desktop.openingWorkspace")}
  </p>
);

const KeptPanel = (props: {
  active: boolean;
  resetKey?: string | undefined;
  class: string;
  children: JSX.Element;
}) => (
  <KeepMounted
    active={props.active}
    resetKey={props.resetKey}
    class={`${props.class} col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden`}
  >
    <PaneBoundary loading={loadingFallback()}>{props.children}</PaneBoundary>
  </KeepMounted>
);

function createTicketFromWikiSelection(
  desktop: DesktopContext,
  selectedText: string,
  pageTitle?: string,
) {
  const firstLine = (
    selectedText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? selectedText.trim()
  )
    .replace(/^[-*•#>\d.\s[\]xX]+/, "")
    .trim()
    .slice(0, 140);
  const body = pageTitle
    ? `${selectedText.trim()}\n\n${t("desktop.createdFromWiki", { pageTitle })}`
    : selectedText.trim();
  desktop.commands.projectCommands.openTicketDraft({
    id: crypto.randomUUID(),
    title: firstLine || t("desktop.followUpFromWiki"),
    description: body.slice(0, 10_000),
  });
}

function agentMatchesSelectedChange(desktop: DesktopContext, ticketID: string): boolean {
  const selectedChangeID = desktop.presentation.selectedChange()?.id;
  if (!selectedChangeID) return false;
  const assistantTicketID = desktop.core.signals.assistantTicketID();
  return (
    !assistantTicketID ||
    assistantTicketID === ticketID ||
    !desktop.core.signals
      .changes()
      .some((e) => e.ticketId === assistantTicketID && e.id !== selectedChangeID)
  );
}

export function DocumentWindowPanels(props: {
  studioWindowChrome?: StudioWindowChrome | undefined;
}) {
  const desktop = useDesktopWorkspace();
  const {
    bootstrap,
    trashTickets,
    modelRelayConfigured,
    browserRepository,
    core: {
      signals,
      permissions,
      planning,
      workspaces,
      board,
      windowState,
      conversationState,
      studio,
      pending,
      mutate,
      assistantPending,
    },
    agentState,
    presentation,
    controllers: { workspaceActions, knowledge, inboxState, urlSync },
    commands: {
      projectCommands,
      ticketCommands,
      codingCommands,
      conversationCommands,
      runtimeNavigation,
      spaceActions,
    },
    derived,
  } = desktop;

  const optimisticTicket = () => {
    if (windowState.workspaceView() !== "ticket" || signals.detail()) return undefined;
    const id = windowState.activeWorkspaceTab()?.ticketID;
    return id ? board.scopedTickets().find((c) => c.id === id) : undefined;
  };
  const openPersonalIDE = () => {
    const target = agentState.ideTargets().find((e) => !e.changeId);
    if (target) void runtimeNavigation.openIDETarget(target);
  };
  const sharedStudioProps = (kind: "system" | "agents") => ({
    projectID: signals.selectedProjectID() ?? "",
    active: windowState.workspaceVisible() && windowState.workspaceView() === kind,
    orchestratorOpen: windowState.agentOpen(),
    windowChrome: props.studioWindowChrome,
    onOpenStudioOrchestrator: (input: Parameters<typeof derived.openStudioOrchestrator>[0]) =>
      void derived.openStudioOrchestrator(input),
  });

  return (
    <>
      <PaneBoundary loadingOn={windowState.activeWorkspaceTab()?.id} loading={loadingFallback()}>
        <Switch>
          <Match
            when={
              windowState.workspaceView() === "epic-proposal" &&
              windowState.activeWorkspaceTab()?.proposalID
            }
          >
            {(proposalID) => (
              <Show when={proposalID()} keyed>
                {(id) => (
                  <Show when={signals.epicProposals()[id]}>
                    {(proposal) => (
                      <PANELS.epicProposal
                        initial={proposal()}
                        storageKey={`epic-proposal:${bootstrap.session.user.id}:${id}`}
                        pending={pending()}
                        onConfirm={(value) => ticketCommands.confirmEpicWork(id, value)}
                      />
                    )}
                  </Show>
                )}
              </Show>
            )}
          </Match>
          <Match when={windowState.workspaceView() === "ticket-draft"}>
            <Show
              when={(() => {
                const pid = signals.selectedProjectID();
                if (!pid) return undefined;
                const active = windowState.activeWorkspaceTab();
                return active?.view === "ticket-draft" ? active.id : `ticket-draft:${pid}`;
              })()}
              keyed
            >
              {(tabID) => {
                const projectID = signals.selectedProjectID() ?? "";
                const storageKey = tabID.replace(
                  /^ticket-draft:/,
                  `ticket-draft:${bootstrap.session.user.id}:`,
                );
                return (
                  <PANELS.ticketDraft
                    storageKey={storageKey}
                    initial={
                      signals.personalDrafts.get(tabID) ?? readPersonalTicketDraft(storageKey)
                    }
                    pending={pending()}
                    onCreate={(draft, state) =>
                      projectCommands.publishTicketDraft(draft, state, projectID, tabID)
                    }
                    onChange={(draft) => {
                      signals.personalDrafts.set(tabID, draft);
                      workspaces.update(
                        {
                          id: tabID,
                          view: "ticket-draft",
                          label: draft.title || t("common.newTicket"),
                        },
                        projectID,
                      );
                    }}
                  />
                );
              }}
            </Show>
          </Match>
          <Match when={windowState.workspaceView() === "ticket" ? signals.detail() : undefined}>
            {(current) => {
              const ticket = () => current().ticket;
              const matchesAgent = () => agentMatchesSelectedChange(desktop, ticket().id);
              const sameTicketChat = () => signals.assistantTicketID() === ticket().id;
              const chatOpen = () => windowState.hasPane("chat");
              const interviewDecisions = () => {
                if (!sameTicketChat()) return undefined;
                const entries = conversationState.current()?.entries ?? [];
                const decisions: Array<{ id: string; question: string; answer: string }> = [];
                for (const entry of entries) {
                  if (entry.kind !== "question") continue;
                  const answer = presentation.answerSummary(entry.id)?.trim();
                  if (answer) decisions.push({ id: entry.id, question: entry.body.trim(), answer });
                }
                return decisions.length > 0 ? decisions : undefined;
              };
              const interviewActive = () => {
                if (!sameTicketChat() || !chatOpen()) return false;
                if (presentation.ticketClarificationAction().question) return true;
                if (!assistantPending()) return false;
                const entries = conversationState.current()?.entries ?? [];
                return entries.some(
                  (e) =>
                    e.kind === "question" ||
                    (e.kind === "user-message" &&
                      (e.payload?.["intent"] === "requirements-interview" ||
                        e.payload?.["intent"] === "full-planning")),
                );
              };
              const previewTarget = () =>
                presentation.selectedChange()
                  ? runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id)
                  : undefined;
              return (
                <PANELS.ticket
                  projectID={ticket().projectId}
                  people={
                    <Show when={!ticket().trashedAt && !ticket().convertedToEpicId}>
                      <TicketAttentionControls
                        ticketID={ticket().id}
                        projectID={ticket().projectId}
                      />
                    </Show>
                  }
                  feedbackID={inboxState.inboxFeedbackID()}
                  drafts={signals.ticketDrafts}
                  current={current()}
                  onConfirmRequirements={ticketCommands.confirmRequirements}
                  clarificationAction={presentation.ticketClarificationAction()}
                  awaitingAnswer={
                    presentation.ticketClarificationAction().question && sameTicketChat()
                  }
                  interviewActive={interviewActive()}
                  interviewDecisions={interviewDecisions()}
                  chatSplitOpen={windowState.layout().split && windowState.hasPane("chat")}
                  ticketReference={ticketReference(ticket().id)}
                  change={presentation.selectedChange()}
                  delivery={signals.delivery()}
                  deliveryBlock={agentState.deliveryBlockFor(presentation.selectedChange())}
                  latestRevision={presentation.latestRevision()}
                  latestRequirement={presentation.latestRequirement()}
                  pending={pending()}
                  buildInProgress={presentation.agentTurnBusy()}
                  buildTodos={matchesAgent() ? agentState.agent().todos : undefined}
                  buildActivity={
                    matchesAgent() && presentation.agentTurnBusy()
                      ? latestAgentToolActivity(agentState.agent().messages)
                      : undefined
                  }
                  buildMessages={matchesAgent() ? agentState.agent().messages : undefined}
                  epics={board.epicList()}
                  dependencies={{
                    prerequisites: board.prerequisitesFor(ticket().id),
                    candidates: board.dependencyCandidates(ticket().id),
                    admitted: Boolean(presentation.selectedChange()),
                    onOpen: workspaceActions.selectTicket,
                    onAdd: (id) => projectCommands.editDependency("add", id),
                    onRemove: (id) => void projectCommands.editDependency("remove", id),
                  }}
                  onAssignEpic={(epicId) => void projectCommands.assignTicketEpic(epicId)}
                  onInterview={() => void conversationCommands.beginRequirementsInterview()}
                  onFullPlanning={() =>
                    void conversationCommands.beginRequirementsInterview("full-planning")
                  }
                  onTechnicalPlanning={() =>
                    void conversationCommands.beginRequirementsInterview("technical-planning")
                  }
                  onSaveTechnicalDesign={ticketCommands.saveTechnicalDesign}
                  planningBusy={assistantPending() && signals.assistantTicketID() === ticket().id}
                  onSaveDocument={ticketCommands.saveTicketDocument}
                  onFollowUp={() => void ticketCommands.createFollowUp()}
                  onOpenTicket={workspaceActions.selectTicket}
                  onOpenEpic={(id) => {
                    planning.setSelectedEpicID(id);
                    spaceActions.openHome();
                  }}
                  onTrash={() => void ticketCommands.ticketTrashCommand(ticket().id, "trash")}
                  onRestore={() => void ticketCommands.ticketTrashCommand(ticket().id, "restore")}
                  onImplement={(revisionID) => void ticketCommands.implementTicket(revisionID)}
                  implementationAvailable={modelRelayConfigured()}
                  computeWait={agentState.agent().computeWait}
                  onStopImplementation={() => void codingCommands.stopAgent()}
                  onOpenIDE={() => void spaceActions.openTicketIDE()}
                  onOpenLocalConnect={
                    permissions.canDevelopProject()
                      ? () =>
                          void resolveLocalConnectContext({
                            projectID: signals.selectedProjectID(),
                            userID: bootstrap.session.user.id,
                            canDevelop: true,
                            ticket: ticket(),
                            change: presentation.selectedChange(),
                            attempts: signals.attempts(),
                          }).then(openLocalConnect)
                      : undefined
                  }
                  onOpenPreview={
                    presentation.selectedChange() &&
                    (previewTarget() ||
                      (permissions.canDevelopProject() &&
                        presentation.selectedChange()?.state === "active"))
                      ? () => void spaceActions.openTicketPreview()
                      : undefined
                  }
                  livePreview={
                    previewTarget()?.attemptId
                      ? () => {
                          const target = previewTarget();
                          if (!target?.attemptId) return null;
                          const syntheticTab = {
                            id: `qa-stage-preview:${target.id}`,
                            view: "preview" as const,
                            label: target.label,
                            attemptID: target.attemptId,
                            appChannel: target.appChannel ?? ("app" as const),
                            ...(target.changeId ? { changeID: target.changeId } : {}),
                          };
                          return (
                            <RuntimeWorkspaceTabs
                              projectID={signals.selectedProjectID() ?? ""}
                              tabs={[syntheticTab]}
                              activeTabID={syntheticTab.id}
                              attempts={signals.attempts()}
                              previews={signals.appPreviews()}
                              pending={pending()}
                              userID={bootstrap.session.user.id}
                              canDevelop={permissions.canDevelopProject()}
                              onRetryMainPreview={runtimeNavigation.retryMainPreview}
                            />
                          );
                        }
                      : undefined
                  }
                  active={
                    windowState.workspaceVisible() &&
                    windowState.workspaceView() === "ticket" &&
                    windowState.hasPane("document")
                  }
                  onApproveDelivery={(id) => void ticketCommands.approveDelivery(id)}
                  onRetryReview={(id) => void ticketCommands.retryReview(id)}
                  onRetryPromotion={(id) => void ticketCommands.retryPromotion(id)}
                  onResumeChecks={(id) => void ticketCommands.resumeChecks(id)}
                  canDevelop={permissions.canDevelopProject()}
                  userID={bootstrap.session.user.id}
                />
              );
            }}
          </Match>
          <Match when={optimisticTicket()}>
            {(cached) => (
              <section
                class="ticket-workspace ticket-optimistic-shell"
                aria-label={t("desktop.ticketPreviewAria")}
                aria-busy="true"
              >
                <div class="ticket-editor-frame">
                  <article class="ticket-document" aria-label={t("common.ticketDocument")}>
                    <header class="ticket-document-heading workspace-heading">
                      <div class="ticket-eyebrow">
                        <span class="ticket-reference-pill">{ticketReference(cached().id)}</span>
                      </div>
                      <h1 class="ticket-title workspace-heading-title font-sans text-xl font-medium leading-[1.3] tracking-[var(--tracking-tight)] text-ink">
                        {cached().title}
                      </h1>
                    </header>
                    <Show when={cached().description.trim()}>
                      <p class="ticket-description m-0 mt-3 text-sm leading-[var(--leading-body)] text-ink-muted">
                        {cached().description}
                      </p>
                    </Show>
                  </article>
                </div>
              </section>
            )}
          </Match>
          <Match when={windowState.workspaceView() === "trash"}>
            <PANELS.trash
              tickets={
                (trashTickets.data() as Ticket[] | undefined)?.slice(0, planning.trashLimit()) ?? []
              }
              pending={pending()}
              onOpen={workspaceActions.selectTicket}
              onRestore={(id) => void ticketCommands.ticketTrashCommand(id, "restore")}
              onRetry={(id) => void ticketCommands.ticketTrashCommand(id, "trash")}
              hasMore={(trashTickets.data()?.length ?? 0) > planning.trashLimit()}
              onShowMore={() => planning.setTrashLimit((limit) => limit + 50)}
            />
          </Match>
        </Switch>
      </PaneBoundary>
      <KeptPanel
        active={Boolean(signals.selectedProjectID()) && windowState.workspaceView() === "system"}
        resetKey={signals.selectedProjectID()}
        class="system-tab-panel"
      >
        <PANELS.system
          {...sharedStudioProps("system")}
          projectName={board.selectedProject()?.name ?? t("common.project")}
          projectSlug={board.selectedProject()?.slug}
          initialTab={derived.systemInitialTab()}
          onFocusForOrchestrator={(focus) => studio.setActiveStudioFocus(focus)}
          onOpenAgents={(target) => derived.openAgentsSpace(false, undefined, target)}
          onOpenTicket={(ticketID) => derived.openTicketBeside(ticketID)}
          onOpenSettings={(category) =>
            workspaceActions.openSettings(
              category === "environment" || category === "monitoring"
                ? { scope: "project", category }
                : undefined,
            )
          }
        />
      </KeptPanel>
      <KeptPanel
        active={windowState.workspaceView() === "knowledge"}
        resetKey={signals.selectedProjectID()}
        class="knowledge-tab-panel"
      >
        <PANELS.knowledge
          projectID={signals.selectedProjectID() ?? ""}
          userID={bootstrap.session.user.id}
          repositoryURL={browserRepository() ?? ""}
          canDevelop={permissions.canDevelopProject()}
          onOpenIDE={openPersonalIDE}
          drafts={knowledge.drafts}
          pages={knowledge.pages.data() ?? []}
          loading={knowledge.loading()}
          selectedPage={knowledge.page.data()}
          documents={knowledge.documents()}
          openDocument={knowledge.document()}
          generation={knowledge.generation()}
          searchResults={knowledge.results()}
          searchQuery={knowledge.query()}
          pending={pending()}
          onSelectPage={urlSync.selectKnowledgePage}
          onOpenDocument={(path) => void urlSync.openDocument(path)}
          onLoadDocuments={knowledge.loadDocuments}
          onGenerate={() => void mutate(knowledge.generate)}
          onSearch={(q) => knowledge.search(q)}
          onSavePage={knowledge.save}
          onSources={async (pageID) => (await getKnowledgeSources({ data: [pageID] })).citations}
          onArchive={() => void urlSync.archiveKnowledgePage()}
          onMove={async (input) => {
            const page = (knowledge.pages.data() ?? []).find((e) => e.id === input.pageId);
            const projectId = signals.selectedProjectID();
            if (!page || !projectId) throw new Error(t("desktop.wikiPageNotFound"));
            await optimisticMoveKnowledgePage(knowledge.outlineQuery, knowledge.pageQuery, {
              ...input,
              projectId,
              expectedVersion: page.version,
            });
          }}
          onIcon={async (icon) => {
            const page = knowledge.page.data();
            if (!page) throw new Error(t("desktop.wikiPageNotFound"));
            await updateKnowledgePageIconOptimistic(knowledge.outlineQuery, knowledge.pageQuery, {
              projectId: page.projectId,
              pageId: page.id,
              expectedVersion: page.version,
              icon,
            });
          }}
          onCreateTicketFromSelection={(text, title) =>
            createTicketFromWikiSelection(desktop, text, title)
          }
        />
      </KeptPanel>
      <KeptPanel active={windowState.workspaceView() === "inbox"} class="inbox-tab-panel">
        <PANELS.inbox
          position={inboxState.inboxPosition()}
          restoreKey={inboxState.inboxRestoreKey()}
          onPosition={(patch) => inboxState.setInboxPosition((p) => ({ ...p, ...patch }))}
          view={inboxState.inbox.view()}
          loading={inboxState.inbox.loading()}
          error={inboxState.inbox.error()}
          pendingActions={inboxState.inbox.pendingActions()}
          onRefresh={() => void inboxState.inbox.refresh()}
          onOpen={(item, queue) => void inboxState.startInboxItem(item, queue)}
          onMark={(item, action) => inboxState.inbox.mark(item, action)}
        />
      </KeptPanel>
      <KeptPanel
        active={Boolean(signals.selectedProjectID()) && windowState.workspaceView() === "agents"}
        resetKey={signals.selectedProjectID()}
        class="agents-tab-panel"
      >
        <PANELS.agents
          {...sharedStudioProps("agents")}
          personalWorkspaceID={derived.personalWorkspaceID()}
          onBuildWithOrchestrator={(input) =>
            void derived.openStudioOrchestrator({
              focus: { studio: "agents", kind: "agent", id: input.title, label: input.title },
              message: input.prompt,
              autoSend: false,
            })
          }
          initialTarget={derived.agentsInitialTarget()}
          onCreateTicketDraft={(input) =>
            createTicketFromWikiSelection(desktop, input.body, input.title)
          }
          onOpenSettings={(cat) =>
            workspaceActions.openSettings(
              cat === "environment" ? { scope: "project", category: "environment" } : undefined,
            )
          }
          onOpenSystem={() => derived.openSystemSpace(false, undefined, "topology")}
          onOpenSystemSignals={() => derived.openSystemSpace(false, undefined, "signals")}
          onOpenIDE={(file) =>
            file?.path
              ? void runtimeNavigation.openIDEFile(file.path, file.line)
              : openPersonalIDE()
          }
        />
      </KeptPanel>
    </>
  );
}
