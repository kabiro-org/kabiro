import { lazy, Match, Show, Switch } from "solid-js";
import { readPersonalTicketDraft, type Ticket } from "../../coding/change/contracts";
import { openLocalConnect } from "../../coding/workspace/client";
import { TicketAttentionControls } from "../../planning/inbox/ticket-people";
import { ticketReference } from "../../planning/projects/contracts";
import {
  getKnowledgeSources,
  restoreKnowledgePage,
} from "../../platform/server-functions/knowledge";
import { serverCall } from "../../platform/server-functions/result";
import { ensureI18nNamespaces, t } from "../i18n/client";
import { PaneBoundary } from "../ui/feedback";
import { KeepMounted } from "../ui/workspace-chrome";
import { resolveLocalConnectContext } from "./desktop-modals";
import { type DocumentWindowModel, useDesktopWorkspace } from "./kabiro-view-models";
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
  model: DocumentWindowModel,
  selectedText: string,
  pageTitle?: string,
) {
  if (!model.openTicketDraft) return;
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
  model.openTicketDraft({ id: crypto.randomUUID(), title, description: body.slice(0, 10_000) });
}

async function moveKnowledgePage(
  model: DocumentWindowModel,
  input: { pageId: string; parentId: string | null; beforeId: string | null },
) {
  const page = model.knowledgePageList().find((entry) => entry.id === input.pageId);
  const projectId = model.selectedProjectID();
  if (!page || !projectId) throw new Error(t("desktop.wikiPageNotFound"));
  await model.planningStore.mutate.knowledge.move({
    projectId,
    pageId: input.pageId,
    parentId: input.parentId,
    beforeId: input.beforeId,
    expectedMetadataVersion: page.metadataVersion,
  }).server;
}

async function updateKnowledgePageIcon(
  model: DocumentWindowModel,
  icon: "ticket" | "knowledge" | "home" | "ide" | "preview" | "settings",
) {
  const page = model.selectedKnowledgePage();
  if (!page) throw new Error(t("desktop.wikiPageNotFound"));
  await model.planningStore.mutate.knowledge.setIcon({
    projectId: page.projectId,
    pageId: page.id,
    expectedMetadataVersion: page.metadataVersion,
    icon,
  }).server;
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

function agentMatchesSelectedChange(model: DocumentWindowModel, ticketID: string): boolean {
  const selectedChangeID = model.selectedChange()?.id;
  if (!selectedChangeID) return false;
  const assistantTicketID = model.assistantTicketID();
  if (!assistantTicketID || assistantTicketID === ticketID) return true;
  const threadHasOtherChange = model
    .changes()
    .some((entry) => entry.ticketId === assistantTicketID && entry.id !== selectedChangeID);
  return !threadHasOtherChange;
}

function latestBuildActivity(model: DocumentWindowModel, ticketID: string): string | undefined {
  if (!agentMatchesSelectedChange(model, ticketID) || !model.agentTurnBusy()) return undefined;
  const messages = model.agent().messages;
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
  const { documentWindowModel: model } = useDesktopWorkspace();

  const optimisticTicket = () => {
    if (model.workspaceView() !== "ticket" || model.detail()) return undefined;
    const id = model.activeWorkspaceTab()?.ticketID;
    return id ? model.scopedTickets?.().find((candidate) => candidate.id === id) : undefined;
  };
  const loadingFallback = () => (
    <p class="muted" role="status">
      {t("desktop.openingWorkspace")}
    </p>
  );

  return (
    <>
      <PaneBoundary loadingOn={model.activeWorkspaceTab()?.id} loading={loadingFallback()}>
        <Switch>
          <Match
            when={
              model.workspaceView() === "epic-proposal" && model.activeWorkspaceTab()?.proposalID
            }
          >
            {(proposalID) => (
              <Show when={proposalID()} keyed>
                {(id) => (
                  <Show when={model.epicProposals()[id]}>
                    {(proposal) => (
                      <EpicProposalWorkspace
                        initial={proposal()}
                        storageKey={`epic-proposal:${model.bootstrap.session.user.id}:${id}`}
                        pending={model.pending()}
                        onConfirm={(value) => model.confirmEpicWork(id, value)}
                      />
                    )}
                  </Show>
                )}
              </Show>
            )}
          </Match>
          <Match when={model.workspaceView() === "ticket-draft"}>
            <Show
              when={
                model.selectedProjectID()
                  ? `${model.selectedProjectID()}\0${
                      model.activeWorkspaceTab()?.view === "ticket-draft"
                        ? (model.activeWorkspaceTab()?.id ??
                          `ticket-draft:${model.selectedProjectID()}`)
                        : `ticket-draft:${model.selectedProjectID()}`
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
                  `ticket-draft:${model.bootstrap.session.user.id}:`,
                );
                return (
                  <TicketDraftWorkspace
                    storageKey={storageKey}
                    initial={
                      model.personalDrafts.get(tabID) ??
                      (tabID === primaryTabID ? model.personalDrafts.get(projectID) : undefined) ??
                      readPersonalTicketDraft(storageKey)
                    }
                    pending={model.pending()}
                    onCreate={(draft, state) =>
                      model.publishTicketDraft(draft, state, projectID, tabID)
                    }
                    onChange={(draft) => {
                      model.personalDrafts.set(tabID, draft);
                      if (tabID === primaryTabID) {
                        model.personalDrafts.set(projectID, draft);
                      }
                      model.updateWorkspaceTab(
                        {
                          id: tabID,
                          view: "ticket-draft",
                          label: draft.title || t("desktop.newTicket"),
                        },
                        projectID,
                      );
                    }}
                  />
                );
              }}
            </Show>
          </Match>
          <Match when={model.workspaceView() === "ticket" ? model.detail() : undefined}>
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
                feedbackID={model.inboxFeedbackID()}
                drafts={model.ticketDrafts}
                current={current()}
                onConfirmRequirements={model.confirmRequirements}
                clarificationAction={model.ticketClarificationAction()}
                awaitingAnswer={
                  model.ticketClarificationAction().question &&
                  model.assistantTicketID() === current().ticket.id
                }
                ticketReference={ticketReference(current().ticket.id)}
                change={model.selectedChange()}
                delivery={model.delivery()}
                deliveryBlock={model.deliveryBlockFor(model.selectedChange())}
                latestRevision={model.latestRevision()}
                latestRequirement={model.latestRequirement()}
                pending={model.pending()}
                buildInProgress={model.agentTurnBusy()}
                buildTodos={
                  agentMatchesSelectedChange(model, current().ticket.id)
                    ? model.agent().todos
                    : undefined
                }
                buildActivity={latestBuildActivity(model, current().ticket.id)}
                epics={model.epicList()}
                dependencies={{
                  prerequisites: model.prerequisitesFor(current().ticket.id),
                  candidates: model.dependencyCandidates(current().ticket.id),
                  admitted: Boolean(model.selectedChange()),
                  onOpen: model.selectTicket,
                  onAdd: (id) => model.editDependency("add", id),
                  onRemove: (id) => void model.editDependency("remove", id),
                }}
                onAssignEpic={(epicId) => void model.assignTicketEpic(epicId)}
                onInterview={() => void model.beginRequirementsInterview()}
                onFullPlanning={() => void model.beginRequirementsInterview("full-planning")}
                onTechnicalPlanning={() =>
                  void model.beginRequirementsInterview("technical-planning")
                }
                onSaveTechnicalDesign={model.saveTechnicalDesign}
                planningBusy={
                  model.assistantPending() && model.assistantTicketID() === current().ticket.id
                }
                onSaveDocument={model.saveTicketDocument}
                onFollowUp={() => void model.createFollowUp()}
                onOpenTicket={model.selectTicket}
                onOpenEpic={(id) => {
                  model.setSelectedEpicID(id);
                  model.openBoard();
                }}
                onTrash={() => void model.ticketTrashCommand(current().ticket.id, "trash")}
                onRestore={() => void model.ticketTrashCommand(current().ticket.id, "restore")}
                onImplement={(revisionID) =>
                  void model.implementTicket(revisionID, model.preparingImplementation()?.reasoning)
                }
                onCodingOptions={model.openCodingOptions}
                codingOptionsOpen={Boolean(model.preparingImplementation())}
                implementationAvailable={model.modelRelayConfigured()}
                computeWait={model.agent().computeWait}
                onStopImplementation={() => void model.stopAgent()}
                onOpenIDE={() => void model.openTicketIDE()}
                onOpenLocalConnect={
                  model.canDevelopProject()
                    ? () => {
                        void resolveLocalConnectContext({
                          projectID: model.selectedProjectID(),
                          userID: model.bootstrap.session.user.id,
                          canDevelop: true,
                          ticket: current().ticket,
                          change: model.selectedChange(),
                          attempts: model.attempts(),
                        }).then(openLocalConnect);
                      }
                    : undefined
                }
                onOpenPreview={
                  model.selectedChange() &&
                  (model.ticketPreviewTarget(model.selectedChange()?.id) ||
                    (model.canDevelopProject() && model.selectedChange()?.state === "active"))
                    ? () => void model.openTicketPreview()
                    : undefined
                }
                livePreview={
                  model.selectedChange() &&
                  model.ticketPreviewTarget(model.selectedChange()?.id)?.attemptId
                    ? () => {
                        const target = model.ticketPreviewTarget(model.selectedChange()?.id);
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
                            projectID={model.selectedProjectID() ?? ""}
                            tabs={[syntheticTab]}
                            activeTabID={syntheticTab.id}
                            attempts={model.attempts()}
                            previews={model.appPreviews()}
                            pending={model.pending()}
                            userID={model.bootstrap.session.user.id}
                            canDevelop={model.canDevelopProject()}
                            onRetryMainPreview={model.retryMainPreview}
                          />
                        );
                      }
                    : undefined
                }
                active={
                  model.workspaceVisible() &&
                  model.workspaceView() === "ticket" &&
                  model.ticketArtifactMode() === "document"
                }
                onApproveDelivery={(changeID) => void model.approveDelivery(changeID)}
                onRetryReview={(changeID) => void model.retryReview(changeID)}
                onRetryPromotion={(changeID) => void model.retryPromotion(changeID)}
                onResumeChecks={(changeID) => void model.resumeChecks(changeID)}
                canDevelop={model.canDevelopProject()}
                userID={model.bootstrap.session.user.id}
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
                  <article class="ticket-document" aria-label={t("desktop.ticketDocumentAria")}>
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
          <Match when={model.workspaceView() === "trash"}>
            <TrashWorkspace
              tickets={
                (model.trashTickets.data() as Ticket[] | undefined)?.slice(0, model.trashLimit()) ??
                []
              }
              pending={model.pending()}
              onOpen={model.selectTicket}
              onRestore={(id) => void model.ticketTrashCommand(id, "restore")}
              onRetry={(id) => void model.ticketTrashCommand(id, "trash")}
              hasMore={(model.trashTickets.data()?.length ?? 0) > model.trashLimit()}
              onShowMore={() => model.setTrashLimit((limit) => limit + 50)}
            />
          </Match>
        </Switch>
      </PaneBoundary>
      <KeepMounted
        active={Boolean(model.selectedProjectID()) && model.workspaceView() === "system"}
        resetKey={model.selectedProjectID()}
        class="system-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      >
        <PaneBoundary loading={loadingFallback()}>
          <SystemStudioWorkspace
            projectID={model.selectedProjectID() ?? ""}
            projectName={model.selectedProject()?.name ?? t("desktop.project")}
            projectSlug={model.selectedProject()?.slug}
            active={model.workspaceVisible() && model.workspaceView() === "system"}
            initialTab={model.systemInitialTab()}
            orchestratorOpen={model.chatDock() !== "closed"}
            onCloseWindow={props.onCloseWindow}
            onFocusForOrchestrator={(focus) => model.setActiveStudioFocus(focus)}
            onOpenStudioOrchestrator={(input) => void model.openStudioOrchestrator(input)}
            onBuildWithOrchestrator={(input) =>
              void model.openStudioOrchestrator({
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
            onOpenAgents={(target) => model.openAgentsSpace(false, undefined, target)}
            onOpenTicket={(ticketID) => model.openTicketBeside(ticketID)}
            onOpenSettings={(category) =>
              model.openSettings(
                category === "environment" || category === "monitoring"
                  ? { scope: "project", category }
                  : undefined,
              )
            }
            personalWorkspaceID={model.personalWorkspaceID()}
          />
        </PaneBoundary>
      </KeepMounted>
      <KeepMounted
        active={model.workspaceView() === "knowledge"}
        resetKey={model.selectedProjectID()}
        class="knowledge-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      >
        <PaneBoundary loading={loadingFallback()}>
          <KnowledgeWorkspace
            projectID={model.selectedProjectID() ?? ""}
            userID={model.bootstrap.session.user.id}
            repositoryURL={model.browserRepository() ?? ""}
            canDevelop={model.canDevelopProject()}
            onOpenIDE={() => {
              const target = model.ideTargets().find((entry) => !entry.changeId);
              if (target) void model.openIDETarget(target);
            }}
            onRestore={(pageID, revisionID, expectedVersion) =>
              serverCall(restoreKnowledgePage({ data: [pageID, revisionID, expectedVersion] }))
            }
            drafts={model.knowledgeDrafts}
            pages={model.knowledgePageList()}
            loading={model.knowledgeLoading()}
            selectedPage={model.selectedKnowledgePage()}
            documents={model.repositoryDocuments()}
            openDocument={model.openRepositoryDocument()}
            generation={model.knowledgeGeneration()}
            revisions={model.knowledgeHistory()}
            searchResults={model.knowledgeSearch()}
            searchQuery={model.knowledgeSearchQuery()}
            pending={model.pending()}
            onSelectPage={model.selectKnowledgePage}
            onOpenDocument={(path) => void model.openDocument(path)}
            onLoadDocuments={model.loadRepositoryDocuments}
            onGenerate={() => void model.mutate(model.generateKnowledge)}
            onSearch={(query) => model.searchProjectKnowledge(query)}
            onSavePage={model.editKnowledgePage}
            onHistory={model.loadKnowledgeHistory}
            onSources={async (pageID) =>
              (await serverCall(getKnowledgeSources({ data: [pageID] }))).citations
            }
            onArchive={() => void model.archiveKnowledgePage()}
            onMove={(input) => moveKnowledgePage(model, input)}
            onIcon={(icon) => updateKnowledgePageIcon(model, icon)}
            onCreateTicketFromSelection={(text, title) =>
              createTicketFromWikiSelection(model, text, title)
            }
          />
        </PaneBoundary>
      </KeepMounted>
      <KeepMounted
        active={model.workspaceView() === "inbox"}
        class="inbox-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      >
        <PaneBoundary loading={loadingFallback()}>
          <InboxWorkspace
            position={model.inboxPosition()}
            restoreKey={model.inboxRestoreKey()}
            onPosition={(patch) =>
              model.setInboxPosition((position) => ({ ...position, ...patch }))
            }
            view={model.inbox.view()}
            loading={model.inbox.loading()}
            error={model.inbox.error()}
            pendingActions={model.inbox.pendingActions()}
            onRefresh={() => void model.inbox.refresh()}
            onOpen={(item, queue) => void model.startInboxItem(item, queue)}
            onMark={(item, action) => model.inbox.mark(item, action)}
          />
        </PaneBoundary>
      </KeepMounted>
      <KeepMounted
        active={Boolean(model.selectedProjectID()) && model.workspaceView() === "agents"}
        resetKey={model.selectedProjectID()}
        class="agents-tab-panel col-span-full flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      >
        <PaneBoundary loading={loadingFallback()}>
          <AgentsWorkspace
            projectID={model.selectedProjectID() ?? ""}
            projectName={model.selectedProject()?.name ?? t("desktop.project")}
            active={model.workspaceVisible() && model.workspaceView() === "agents"}
            initialTarget={model.agentsInitialTarget()}
            orchestratorOpen={model.chatDock() !== "closed"}
            personalWorkspaceID={model.personalWorkspaceID()}
            onCloseWindow={props.onCloseWindow}
            onOpenTicket={(ticketID) => model.selectTicket(ticketID)}
            onBuildWithOrchestrator={(input) =>
              void model.openStudioOrchestrator({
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
            onOpenStudioOrchestrator={(input) => void model.openStudioOrchestrator(input)}
            onOpenSettings={(category) =>
              model.openSettings(
                category === "environment"
                  ? { scope: "project", category: "environment" }
                  : undefined,
              )
            }
            onOpenSystem={() => model.openSystemSpace(false, undefined, "topology")}
            onOpenSystemSignals={() => model.openSystemSpace(false, undefined, "signals")}
            onOpenPreview={() => model.openPreviewSpace()}
            onRequestCapability={(input) => {
              model.openTicketDraft?.({
                id: crypto.randomUUID(),
                title: input.title.slice(0, 140),
                description: input.description.slice(0, 10_000),
              });
            }}
            onOpenIDE={(file) => {
              if (file?.path) {
                void model.openIDEFile(file.path, file.line);
                return;
              }
              const target = model.ideTargets().find((entry) => !entry.changeId);
              if (target) void model.openIDETarget(target);
            }}
          />
        </PaneBoundary>
      </KeepMounted>
    </>
  );
}
