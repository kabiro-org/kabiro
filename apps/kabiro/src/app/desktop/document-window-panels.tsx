import { lazy, Match, Show, Switch } from "solid-js";
import { readPersonalTicketDraft, type Ticket } from "../../coding/change/contracts";
import { openLocalConnect } from "../../coding/workspace/client";
import { TicketAttentionControls } from "../../planning/inbox/ticket-people";
import { ticketReference } from "../../planning/projects/contracts";
import {
  getKnowledgeSources,
  restoreKnowledgePage,
} from "../../platform/server-functions/planning";
import { serverCall } from "../../platform/server-functions/result";
import { ensureI18nNamespaces, t } from "../i18n/client";
import { PaneBoundary } from "../ui/feedback";
import { KeepMounted } from "../ui/workspace-chrome";
import { resolveLocalConnectContext } from "./desktop-modals";
import { type DesktopContext, useDesktopWorkspace } from "./kabiro-view-models";
import { LazyRuntimeWorkspaceTabs as RuntimeWorkspaceTabs } from "./runtime-navigation";

const EpicProposalWorkspace = lazy(async () => {
  const [, mod] = await Promise.all([
    ensureI18nNamespaces("tickets"),
    import("../../planning/tickets/epic-proposal-workspace"),
  ]);
  return { default: mod.EpicProposalWorkspace };
});
const TicketDraftWorkspace = lazy(async () => {
  const [, mod] = await Promise.all([
    ensureI18nNamespaces("tickets"),
    import("../../planning/tickets/ticket-draft-workspace"),
  ]);
  return { default: mod.TicketDraftWorkspace };
});
const TicketWorkspace = lazy(async () => {
  const [, mod] = await Promise.all([
    ensureI18nNamespaces("tickets", "knowledge", "workspace"),
    import("../../planning/tickets/ticket-workspace"),
  ]);
  return { default: mod.TicketWorkspace };
});
const TrashWorkspace = lazy(async () => {
  const [, mod] = await Promise.all([
    ensureI18nNamespaces("tickets"),
    import("../../planning/tickets/trash-workspace"),
  ]);
  return { default: mod.TrashWorkspace };
});
const InboxWorkspace = lazy(async () => {
  const [, mod] = await Promise.all([
    ensureI18nNamespaces("knowledge", "tickets"),
    import("../../planning/inbox/workspace"),
  ]);
  return { default: mod.InboxWorkspace };
});
const KnowledgeWorkspace = lazy(async () => {
  const [, mod] = await Promise.all([
    ensureI18nNamespaces("knowledge", "tickets"),
    import("../../planning/knowledge/knowledge-workspace"),
  ]);
  return { default: mod.KnowledgeWorkspace };
});
const AgentsWorkspace = lazy(async () => ({
  default: (await import("../../agents/studio/agents-workspace")).AgentsWorkspace,
}));
const SystemStudioWorkspace = lazy(async () => {
  const [, mod] = await Promise.all([
    ensureI18nNamespaces("settingsOps"),
    import("../../coding/system-topology/system-studio-workspace"),
  ]);
  return { default: mod.SystemStudioWorkspace };
});

export function prefetchTicketWorkspace(): void {
  void TicketWorkspace.preload().catch(() => {});
}

function createTicketFromWikiSelection(
  desktop: DesktopContext,
  selectedText: string,
  pageTitle?: string,
) {
  const lines = selectedText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const firstLine = (lines[0] ?? selectedText.trim())
    .replace(/^[-*•#>\d.\s[\]xX]+/, "")
    .trim()
    .slice(0, 140);
  const title = firstLine || t("desktop.followUpFromWiki");
  const body = pageTitle
    ? `${selectedText.trim()}\n\n${t("desktop.createdFromWiki", { pageTitle })}`
    : selectedText.trim();
  desktop.commands.projectCommands.openTicketDraft({
    id: crypto.randomUUID(),
    title,
    description: body.slice(0, 10_000),
  });
}

async function moveKnowledgePage(
  desktop: DesktopContext,
  input: { pageId: string; parentId: string | null; beforeId: string | null },
) {
  const page = (desktop.controllers.knowledge.pages.data() ?? []).find(
    (entry) => entry.id === input.pageId,
  );
  const projectId = desktop.core.signals.selectedProjectID();
  if (!page || !projectId) throw new Error(t("desktop.wikiPageNotFound"));
  await desktop.core.planningStore.mutate.knowledge.move({
    projectId,
    pageId: input.pageId,
    parentId: input.parentId,
    beforeId: input.beforeId,
    expectedVersion: page.version,
  });
}

async function updateKnowledgePageIcon(
  desktop: DesktopContext,
  icon: "ticket" | "knowledge" | "home" | "ide" | "preview" | "settings",
) {
  const page = desktop.controllers.knowledge.page.data();
  if (!page) throw new Error(t("desktop.wikiPageNotFound"));
  await desktop.core.planningStore.mutate.knowledge.setIcon({
    projectId: page.projectId,
    pageId: page.id,
    expectedVersion: page.version,
    icon,
  });
}

const TODO_TOOL_NAMES = new Set(["todowrite", "todo_write", "update_plan"]);

function isTodoActivityName(name: string | undefined): boolean {
  if (!name) return false;
  const normalized = name.trim().toLowerCase();
  return (
    TODO_TOOL_NAMES.has(normalized) ||
    normalized.endsWith("_todowrite") ||
    normalized.endsWith("_todo_write") ||
    normalized.endsWith("_update_plan")
  );
}

function agentMatchesSelectedChange(desktop: DesktopContext, ticketID: string): boolean {
  const selectedChangeID = desktop.presentation.selectedChange()?.id;
  if (!selectedChangeID) return false;
  const assistantTicketID = desktop.core.signals.assistantTicketID();
  if (!assistantTicketID || assistantTicketID === ticketID) return true;
  const threadHasOtherChange = desktop.core.signals
    .changes()
    .some((entry) => entry.ticketId === assistantTicketID && entry.id !== selectedChangeID);
  return !threadHasOtherChange;
}

function latestBuildActivity(desktop: DesktopContext, ticketID: string): string | undefined {
  if (!agentMatchesSelectedChange(desktop, ticketID) || !desktop.presentation.agentTurnBusy())
    return undefined;
  const messages = desktop.agentState.agent().messages;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "tool") continue;
    if (isTodoActivityName(message.activity?.name)) continue;
    const text = message.text.trim();
    if (text) return text;
  }
  return undefined;
}

export function DocumentWindowPanels(props: { onCloseWindow?: (() => void) | undefined }) {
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
    return id ? board.scopedTickets().find((candidate) => candidate.id === id) : undefined;
  };
  const loadingFallback = () => (
    <p class="muted" role="status">
      {t("desktop.openingWorkspace")}
    </p>
  );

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
                      <EpicProposalWorkspace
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
              when={
                signals.selectedProjectID()
                  ? `${signals.selectedProjectID()}\0${
                      windowState.activeWorkspaceTab()?.view === "ticket-draft"
                        ? (windowState.activeWorkspaceTab()?.id ??
                          `ticket-draft:${signals.selectedProjectID()}`)
                        : `ticket-draft:${signals.selectedProjectID()}`
                    }`
                  : undefined
              }
              keyed
            >
              {(slotKey) => {
                const [projectID = "", tabID = `ticket-draft:${projectID}`] = slotKey.split("\0");
                const primaryTabID = `ticket-draft:${projectID}`;
                const storageKey = tabID.replace(
                  /^ticket-draft:/,
                  `ticket-draft:${bootstrap.session.user.id}:`,
                );
                return (
                  <TicketDraftWorkspace
                    storageKey={storageKey}
                    initial={
                      signals.personalDrafts.get(tabID) ??
                      (tabID === primaryTabID
                        ? signals.personalDrafts.get(projectID)
                        : undefined) ??
                      readPersonalTicketDraft(storageKey)
                    }
                    pending={pending()}
                    onCreate={(draft, state) =>
                      projectCommands.publishTicketDraft(draft, state, projectID, tabID)
                    }
                    onChange={(draft) => {
                      signals.personalDrafts.set(tabID, draft);
                      if (tabID === primaryTabID) {
                        signals.personalDrafts.set(projectID, draft);
                      }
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
            {(current) => (
              <TicketWorkspace
                projectID={current().ticket.projectId}
                people={
                  <Show when={!current().ticket.trashedAt && !current().ticket.convertedToEpicId}>
                    <TicketAttentionControls
                      ticketID={current().ticket.id}
                      projectID={current().ticket.projectId}
                    />
                  </Show>
                }
                feedbackID={inboxState.inboxFeedbackID()}
                drafts={signals.ticketDrafts}
                current={current()}
                onConfirmRequirements={ticketCommands.confirmRequirements}
                clarificationAction={presentation.ticketClarificationAction()}
                awaitingAnswer={
                  presentation.ticketClarificationAction().question &&
                  signals.assistantTicketID() === current().ticket.id
                }
                ticketReference={ticketReference(current().ticket.id)}
                change={presentation.selectedChange()}
                delivery={signals.delivery()}
                deliveryBlock={agentState.deliveryBlockFor(presentation.selectedChange())}
                latestRevision={presentation.latestRevision()}
                latestRequirement={presentation.latestRequirement()}
                pending={pending()}
                buildInProgress={presentation.agentTurnBusy()}
                buildTodos={
                  agentMatchesSelectedChange(desktop, current().ticket.id)
                    ? agentState.agent().todos
                    : undefined
                }
                buildActivity={latestBuildActivity(desktop, current().ticket.id)}
                epics={board.epicList()}
                dependencies={{
                  prerequisites: board.prerequisitesFor(current().ticket.id),
                  candidates: board.dependencyCandidates(current().ticket.id),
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
                planningBusy={
                  assistantPending() && signals.assistantTicketID() === current().ticket.id
                }
                onSaveDocument={ticketCommands.saveTicketDocument}
                onFollowUp={() => void ticketCommands.createFollowUp()}
                onOpenTicket={workspaceActions.selectTicket}
                onOpenEpic={(id) => {
                  planning.setSelectedEpicID(id);
                  spaceActions.openHome();
                }}
                onTrash={() => void ticketCommands.ticketTrashCommand(current().ticket.id, "trash")}
                onRestore={() =>
                  void ticketCommands.ticketTrashCommand(current().ticket.id, "restore")
                }
                onImplement={(revisionID) =>
                  void ticketCommands.implementTicket(
                    revisionID,
                    presentation.preparingImplementation()?.reasoning,
                  )
                }
                onCodingOptions={ticketCommands.openCodingOptions}
                codingOptionsOpen={Boolean(presentation.preparingImplementation())}
                implementationAvailable={modelRelayConfigured()}
                computeWait={agentState.agent().computeWait}
                onStopImplementation={() => void codingCommands.stopAgent()}
                onOpenIDE={() => void spaceActions.openTicketIDE()}
                onOpenLocalConnect={
                  permissions.canDevelopProject()
                    ? () => {
                        void resolveLocalConnectContext({
                          projectID: signals.selectedProjectID(),
                          userID: bootstrap.session.user.id,
                          canDevelop: true,
                          ticket: current().ticket,
                          change: presentation.selectedChange(),
                          attempts: signals.attempts(),
                        }).then(openLocalConnect);
                      }
                    : undefined
                }
                onOpenPreview={
                  presentation.selectedChange() &&
                  (runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id) ||
                    (permissions.canDevelopProject() &&
                      presentation.selectedChange()?.state === "active"))
                    ? () => void spaceActions.openTicketPreview()
                    : undefined
                }
                livePreview={
                  presentation.selectedChange() &&
                  runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id)
                    ?.attemptId
                    ? () => {
                        const target = runtimeNavigation.ticketPreviewTarget(
                          presentation.selectedChange()?.id,
                        );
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
                onApproveDelivery={(changeID) => void ticketCommands.approveDelivery(changeID)}
                onRetryReview={(changeID) => void ticketCommands.retryReview(changeID)}
                onRetryPromotion={(changeID) => void ticketCommands.retryPromotion(changeID)}
                onResumeChecks={(changeID) => void ticketCommands.resumeChecks(changeID)}
                canDevelop={permissions.canDevelopProject()}
                userID={bootstrap.session.user.id}
              />
            )}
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
            <TrashWorkspace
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
      <KeepMounted
        active={Boolean(signals.selectedProjectID()) && windowState.workspaceView() === "system"}
        resetKey={signals.selectedProjectID()}
        class="system-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      >
        <PaneBoundary loading={loadingFallback()}>
          <SystemStudioWorkspace
            projectID={signals.selectedProjectID() ?? ""}
            projectName={board.selectedProject()?.name ?? t("common.project")}
            projectSlug={board.selectedProject()?.slug}
            active={windowState.workspaceVisible() && windowState.workspaceView() === "system"}
            initialTab={derived.systemInitialTab()}
            orchestratorOpen={windowState.agentOpen()}
            codingChatOpen={
              windowState.agentOpen() &&
              signals.chatTarget().kind === "coding" &&
              (signals.chatTarget() as { space?: string }).space === "system"
            }
            onCloseWindow={props.onCloseWindow}
            onFocusForOrchestrator={(focus) => studio.setActiveStudioFocus(focus)}
            onOpenStudioOrchestrator={(input) => void derived.openStudioOrchestrator(input)}
            onBuildWithOrchestrator={(input) =>
              void derived.openStudioOrchestrator({
                focus: {
                  studio: "system",
                  kind: "topology",
                  id: "system-topology",
                  label: input.title,
                },
                message: input.prompt,
                autoSend: false,
              })
            }
            onOpenAgents={(target) => derived.openAgentsSpace(false, undefined, target)}
            onOpenTicket={(ticketID) => derived.openTicketBeside(ticketID)}
            onOpenSettings={(category) =>
              workspaceActions.openSettings(
                category === "environment" || category === "monitoring"
                  ? { scope: "project", category }
                  : undefined,
              )
            }
            personalWorkspaceID={derived.personalWorkspaceID()}
          />
        </PaneBoundary>
      </KeepMounted>
      <KeepMounted
        active={windowState.workspaceView() === "knowledge"}
        resetKey={signals.selectedProjectID()}
        class="knowledge-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      >
        <PaneBoundary loading={loadingFallback()}>
          <KnowledgeWorkspace
            projectID={signals.selectedProjectID() ?? ""}
            userID={bootstrap.session.user.id}
            repositoryURL={browserRepository() ?? ""}
            canDevelop={permissions.canDevelopProject()}
            onOpenIDE={() => {
              const target = agentState.ideTargets().find((entry) => !entry.changeId);
              if (target) void runtimeNavigation.openIDETarget(target);
            }}
            onRestore={(pageID, revisionID, expectedVersion) =>
              serverCall(restoreKnowledgePage({ data: [pageID, revisionID, expectedVersion] }))
            }
            drafts={knowledge.drafts}
            pages={knowledge.pages.data() ?? []}
            loading={knowledge.loading()}
            selectedPage={knowledge.page.data()}
            documents={knowledge.documents()}
            openDocument={knowledge.document()}
            generation={knowledge.generation()}
            revisions={knowledge.history()}
            searchResults={knowledge.results()}
            searchQuery={knowledge.query()}
            pending={pending()}
            onSelectPage={urlSync.selectKnowledgePage}
            onOpenDocument={(path) => void urlSync.openDocument(path)}
            onLoadDocuments={knowledge.loadDocuments}
            onGenerate={() => void mutate(knowledge.generate)}
            onSearch={(query) => knowledge.search(query)}
            onSavePage={knowledge.save}
            onHistory={knowledge.loadHistory}
            onSources={async (pageID) =>
              (await serverCall(getKnowledgeSources({ data: [pageID] }))).citations
            }
            onArchive={() => void urlSync.archiveKnowledgePage()}
            onMove={(input) => moveKnowledgePage(desktop, input)}
            onIcon={(icon) => updateKnowledgePageIcon(desktop, icon)}
            onCreateTicketFromSelection={(text, title) =>
              createTicketFromWikiSelection(desktop, text, title)
            }
          />
        </PaneBoundary>
      </KeepMounted>
      <KeepMounted
        active={windowState.workspaceView() === "inbox"}
        class="inbox-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      >
        <PaneBoundary loading={loadingFallback()}>
          <InboxWorkspace
            position={inboxState.inboxPosition()}
            restoreKey={inboxState.inboxRestoreKey()}
            onPosition={(patch) =>
              inboxState.setInboxPosition((position) => ({ ...position, ...patch }))
            }
            view={inboxState.inbox.view()}
            loading={inboxState.inbox.loading()}
            error={inboxState.inbox.error()}
            pendingActions={inboxState.inbox.pendingActions()}
            onRefresh={() => void inboxState.inbox.refresh()}
            onOpen={(item, queue) => void inboxState.startInboxItem(item, queue)}
            onMark={(item, action) => inboxState.inbox.mark(item, action)}
          />
        </PaneBoundary>
      </KeepMounted>
      <KeepMounted
        active={Boolean(signals.selectedProjectID()) && windowState.workspaceView() === "agents"}
        resetKey={signals.selectedProjectID()}
        class="agents-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      >
        <PaneBoundary loading={loadingFallback()}>
          <AgentsWorkspace
            projectID={signals.selectedProjectID() ?? ""}
            projectName={board.selectedProject()?.name ?? t("common.project")}
            active={windowState.workspaceVisible() && windowState.workspaceView() === "agents"}
            initialTarget={derived.agentsInitialTarget()}
            orchestratorOpen={windowState.agentOpen()}
            codingChatOpen={
              windowState.agentOpen() &&
              signals.chatTarget().kind === "coding" &&
              (signals.chatTarget() as { space?: string }).space === "agents"
            }
            personalWorkspaceID={derived.personalWorkspaceID()}
            onCloseWindow={props.onCloseWindow}
            onOpenTicket={(ticketID) => workspaceActions.selectTicket(ticketID)}
            onBuildWithOrchestrator={(input) =>
              void derived.openStudioOrchestrator({
                focus: {
                  studio: "agents",
                  kind: "agent",
                  id: input.title,
                  label: input.title,
                },
                message: input.prompt,
                autoSend: false,
              })
            }
            onOpenStudioOrchestrator={(input) => void derived.openStudioOrchestrator(input)}
            onOpenSettings={(category) =>
              workspaceActions.openSettings(
                category === "environment"
                  ? { scope: "project", category: "environment" }
                  : undefined,
              )
            }
            onOpenSystem={() => derived.openSystemSpace(false, undefined, "topology")}
            onOpenSystemSignals={() => derived.openSystemSpace(false, undefined, "signals")}
            onOpenPreview={() => void spaceActions.openLiveApp()}
            onOpenIDE={(file) => {
              if (file?.path) {
                void runtimeNavigation.openIDEFile(file.path, file.line);
                return;
              }
              const target = agentState.ideTargets().find((entry) => !entry.changeId);
              if (target) void runtimeNavigation.openIDETarget(target);
            }}
          />
        </PaneBoundary>
      </KeepMounted>
    </>
  );
}
