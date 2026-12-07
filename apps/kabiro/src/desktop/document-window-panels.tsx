import { Loading, lazy, Match, Show, Switch } from "solid-js";
import { zeroMutators } from "#zero-schema";
import type { Ticket } from "../change/contracts";
import { readPersonalTicketDraft } from "../change/drafts";
import { t } from "../i18n/client";
import { TicketAttentionControls } from "../inbox/ticket-people";
import { InboxWorkspace } from "../inbox/workspace";
import { ticketReference } from "../projects/ticket-content";
import { getKnowledgeSources, restoreKnowledgePage } from "../server-functions/knowledge";
import { serverCall } from "../server-functions/result";
import { cancelTicketImplementation } from "../server-functions/tickets";
import { EpicProposalWorkspace } from "../tickets/epic-proposal-workspace";
import { TicketDraftWorkspace } from "../tickets/ticket-draft-workspace";
import { TicketWorkspace } from "../tickets/ticket-workspace";
import { TrashWorkspace } from "../tickets/trash-workspace";
import { PaneBoundary } from "../ui/feedback";
import { deriveWorkspaceID, openLocalConnect } from "../workspace/client";
import { loadRuntimeWorkspace } from "../workspace-chunks";
import { useDesktopWorkspace } from "./desktop-workspace-context";
import type { DocumentWindowModel } from "./kabiro-view-models";

const RuntimeWorkspaceTabs = lazy(async () => ({
  default: (await loadRuntimeWorkspace()).RuntimeWorkspaceTabs,
}));
const KnowledgeWorkspace = lazy(async () => ({
  default: (await import("../knowledge/knowledge-workspace")).KnowledgeWorkspace,
}));
const AgentsWorkspace = lazy(async () => ({
  default: (await import("../project-agents/agents-workspace")).AgentsWorkspace,
}));
const SystemStudioWorkspace = lazy(async () => ({
  default: (await import("../system-topology/system-studio-workspace")).SystemStudioWorkspace,
}));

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
  const client = model.zero();
  if (!page || !projectId || !client) throw new Error(t("desktop.wikiPageNotFound"));
  await model.commitZeroMutation(
    client.mutate(
      zeroMutators.knowledge.move({
        projectId,
        pageId: input.pageId,
        parentId: input.parentId,
        beforeId: input.beforeId,
        expectedMetadataVersion: page.metadataVersion,
      }),
    ).server,
  );
}

async function updateKnowledgePageIcon(
  model: DocumentWindowModel,
  icon: "ticket" | "knowledge" | "home" | "ide" | "preview" | "settings",
) {
  const page = model.selectedKnowledgePage();
  const client = model.zero();
  if (!page || !client) throw new Error(t("desktop.wikiPageNotFound"));
  await model.commitZeroMutation(
    client.mutate(
      zeroMutators.knowledge.setIcon({
        projectId: page.projectId,
        pageId: page.id,
        expectedMetadataVersion: page.metadataVersion,
        icon,
      }),
    ).server,
  );
}

export function DocumentWindowPanels() {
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
    <Loading on={model.activeWorkspaceTab()?.id} fallback={loadingFallback()}>
      <PaneBoundary loading={loadingFallback()}>
        <Switch>
          <Match
            when={
              model.workspaceView() === "epic-proposal" && model.activeWorkspaceTab()?.proposalID
            }
          >
            <Show when={model.epicProposals()[model.activeWorkspaceTab()?.proposalID ?? ""]} keyed>
              {(proposal) => (
                <EpicProposalWorkspace
                  initial={proposal}
                  storageKey={`epic-proposal:${model.bootstrap.session.user.id}:${model.activeWorkspaceTab()?.proposalID}`}
                  pending={model.pending()}
                  onConfirm={(value) =>
                    model.confirmEpicWork(model.activeWorkspaceTab()?.proposalID ?? "", value)
                  }
                />
              )}
            </Show>
          </Match>
          <Match when={model.workspaceView() === "ticket-draft"}>
            <Show when={model.selectedProjectID()} keyed>
              {(projectID) => (
                <TicketDraftWorkspace
                  storageKey={`ticket-draft:${model.bootstrap.session.user.id}:${projectID}`}
                  initial={
                    model.personalDrafts.get(projectID) ??
                    readPersonalTicketDraft(
                      `ticket-draft:${model.bootstrap.session.user.id}:${projectID}`,
                    )
                  }
                  pending={model.pending()}
                  onCreate={(draft, state) => model.publishTicketDraft(draft, state, projectID)}
                  onChange={(draft) => {
                    model.personalDrafts.set(projectID, draft);
                    model.updateWorkspaceTab(
                      {
                        id: `ticket-draft:${projectID}`,
                        view: "ticket-draft",
                        label: draft.title || t("desktop.newTicket"),
                      },
                      projectID,
                    );
                  }}
                />
              )}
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
                storageKey={`ticket-edit:${model.bootstrap.session.user.id}:${current().ticket.id}`}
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
                codingPause={model.agent().codingPause}
                computeWait={model.agent().computeWait}
                onResumeCoding={() => void model.resumeCoding()}
                onStopImplementation={() => void model.stopAgent()}
                onCancelImplementation={() => {
                  const order = current().implementationOrder;
                  if (order)
                    void model.mutate(() =>
                      serverCall(
                        cancelTicketImplementation({
                          data: [current().ticket.id, order.commandId],
                        }),
                      ),
                    );
                }}
                onOpenIDE={() => void model.openTicketIDE()}
                onOpenLocalConnect={
                  model.canDevelopProject()
                    ? () => {
                        const activeTicket = current().ticket;
                        const activeChange = model.selectedChange();
                        const projectID = model.selectedProjectID();
                        const hasLiveChange = Boolean(
                          activeChange &&
                            !["cancelled", "cancelling", "delivering", "delivered"].includes(
                              activeChange.state,
                            ),
                        );
                        const resolveAndOpen = async () => {
                          const attemptWorkspaceID = activeChange
                            ? model
                                .attempts()
                                .find((attempt) => attempt.changeId === activeChange.id)
                                ?.workspaceId
                            : undefined;
                          const workspaceID =
                            hasLiveChange && activeChange
                              ? (attemptWorkspaceID ??
                                (await deriveWorkspaceID("ticket", activeChange.id)))
                              : projectID
                                ? await deriveWorkspaceID(
                                    "personal",
                                    `${projectID}:${model.bootstrap.session.user.id}`,
                                  )
                                : undefined;
                          openLocalConnect({
                            projectID,
                            ticketID: activeTicket.id,
                            ticketTitle: activeTicket.title,
                            changeID: hasLiveChange ? activeChange?.id : undefined,
                            workspaceID,
                          });
                        };
                        void resolveAndOpen();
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
          <Match when={model.workspaceView() === "agents"}>
            <Show when={model.selectedProjectID()} keyed>
              {(projectID) => (
                <AgentsWorkspace
                  projectID={projectID}
                  projectName={model.selectedProject()?.name ?? t("desktop.project")}
                  initialTarget={model.agentsInitialTarget()}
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
                  onOpenSettings={() => model.openSettings()}
                  onOpenSystem={() => model.openSystemSpace(false, undefined, "topology")}
                  onOpenSystemSignals={() => model.openSystemSpace(false, undefined, "signals")}
                  onOpenPreview={() => model.openPreviewSpace()}
                  onOpenIDE={() => {
                    const target = model.ideTargets().find((entry) => !entry.changeId);
                    if (target) void model.openIDETarget(target);
                  }}
                />
              )}
            </Show>
          </Match>
          <Match when={model.workspaceView() === "system"}>
            <Show when={model.selectedProjectID()} keyed>
              {(projectID) => (
                <SystemStudioWorkspace
                  projectID={projectID}
                  projectName={model.selectedProject()?.name ?? t("desktop.project")}
                  projectSlug={model.selectedProject()?.slug}
                  initialTab={model.systemInitialTab()}
                  orchestratorOpen={model.secondaryPane() === "chat"}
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
                  onOpenSettings={() => model.openSettings()}
                />
              )}
            </Show>
          </Match>
          <Match when={model.workspaceView() === "knowledge"}>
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
          </Match>
          <Match when={model.workspaceView() === "inbox"}>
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
    </Loading>
  );
}
