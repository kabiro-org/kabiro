import { createFileRoute } from "@tanstack/solid-router";
import { Match, Show, Switch } from "solid-js";
import { LazyRuntimeWorkspaceTabs as RuntimeWorkspaceTabs } from "../app/desktop/desktop-runtime-panes";
import {
  type DesktopAssistantContextValue,
  type DesktopShellContextValue,
  resolveLocalConnectContext,
  useDesktopAssistant,
  useDesktopShell,
  useStudioWindowChrome,
} from "../app/desktop/desktop-space-state";
import { latestAgentToolActivity } from "../app/desktop/kabiro-agent-state";
import { t } from "../app/i18n/client";
import { isUuid } from "../app/navigation/params";
import { prefetchIntoCache } from "../app/realtime/cache";
import { queryKeys } from "../app/realtime/query-keys";
import { Button } from "../app/ui/button";
import { definePanel } from "../app/ui/feedback";
import { openLocalConnect } from "../coding/workspace/client";
import { TicketAttentionControls } from "../planning/inbox/ticket-people";
import { ticketReference } from "../planning/projects/contracts";
import { getTicketDetail } from "../platform/server-functions/planning";

const TicketWorkspace = definePanel(
  async () => (await import("../planning/tickets/ticket-workspace")).TicketWorkspace,
);

function agentMatchesSelectedChange(
  shell: Pick<DesktopShellContextValue, "assistantTicketID" | "changes">,
  presentation: DesktopAssistantContextValue["presentation"],
  ticketID: string,
): boolean {
  const selectedChangeID = presentation.selectedChange()?.id;
  if (!selectedChangeID) return false;
  const assistantTicketID = shell.assistantTicketID();
  return (
    !assistantTicketID ||
    assistantTicketID === ticketID ||
    !shell.changes().some((e) => e.ticketId === assistantTicketID && e.id !== selectedChangeID)
  );
}

function collectInterviewDecisions(
  entries: ReadonlyArray<{ id: string; kind: string; body: string }>,
  answerSummary: (entryID: string) => string | undefined,
) {
  const decisions: Array<{ id: string; question: string; answer: string }> = [];
  for (const entry of entries) {
    if (entry.kind !== "question") continue;
    const answer = answerSummary(entry.id)?.trim();
    if (answer) decisions.push({ id: entry.id, question: entry.body.trim(), answer });
  }
  return decisions.length > 0 ? decisions : undefined;
}

function MountedTicketWorkspace(props: {
  current: () => NonNullable<ReturnType<DesktopShellContextValue["detail"]>>;
}) {
  const shell = useDesktopShell();
  const { conversationState, agentState, presentation, assistantPending } = useDesktopAssistant();
  const windowChrome = useStudioWindowChrome();
  const {
    bootstrap,
    modelRelayConfigured,
    permissions,
    store,
    assistantTicketID,
    attempts,
    appPreviews,
    delivery,
    ticketDrafts,
    planning,
    board,
    windowState,
    pending,
    controllers: { workspaceActions, inboxState },
    commands: {
      projectCommands,
      ticketCommands,
      codingCommands,
      conversationCommands,
      runtimeNavigation,
      spaceActions,
    },
  } = shell;
  const ticket = () => props.current().ticket;
  const matchesAgent = () => agentMatchesSelectedChange(shell, presentation, ticket().id);
  const sameTicketChat = () => assistantTicketID() === ticket().id;
  const interviewDecisions = () =>
    sameTicketChat()
      ? collectInterviewDecisions(
          conversationState.current()?.entries ?? [],
          presentation.answerSummary,
        )
      : undefined;
  const previewTarget = () =>
    presentation.selectedChange()
      ? runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id)
      : undefined;

  return (
    <TicketWorkspace
      windowChrome={windowChrome()}
      projectID={ticket().projectId}
      people={
        <Show when={!ticket().trashedAt && !ticket().convertedToEpicId}>
          <TicketAttentionControls ticketID={ticket().id} projectID={ticket().projectId} />
        </Show>
      }
      feedbackID={inboxState.inboxFeedbackID()}
      drafts={ticketDrafts}
      current={props.current()}
      onConfirmRequirements={ticketCommands.confirmRequirements}
      clarificationAction={presentation.ticketClarificationAction()}
      awaitingAnswer={presentation.ticketClarificationAction().question && sameTicketChat()}
      interviewActive={presentation.isInterviewActive(ticket().id)}
      interviewDecisions={interviewDecisions()}
      chatSplitOpen={windowState.layout().split && windowState.hasPane("chat")}
      ticketReference={ticketReference(ticket().id)}
      change={presentation.selectedChange()}
      delivery={delivery()}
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
      onFullPlanning={() => void conversationCommands.beginRequirementsInterview("full-planning")}
      onTechnicalPlanning={() =>
        void conversationCommands.beginRequirementsInterview("technical-planning")
      }
      onSaveTechnicalDesign={ticketCommands.saveTechnicalDesign}
      planningBusy={assistantPending() && assistantTicketID() === ticket().id}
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
                projectID: store.selectedProjectID,
                userID: bootstrap.session.user.id,
                canDevelop: true,
                ticket: ticket(),
                change: presentation.selectedChange(),
                attempts: attempts(),
              }).then(openLocalConnect)
          : undefined
      }
      onOpenPreview={
        presentation.selectedChange() &&
        (previewTarget() ||
          (permissions.canDevelopProject() && presentation.selectedChange()?.state === "active"))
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
                  projectID={store.selectedProjectID ?? ""}
                  tabs={[syntheticTab]}
                  activeTabID={syntheticTab.id}
                  attempts={attempts()}
                  previews={appPreviews()}
                  pending={pending()}
                  userID={bootstrap.session.user.id}
                  canDevelop={permissions.canDevelopProject()}
                  onRetryMainPreview={runtimeNavigation.retryMainPreview}
                />
              );
            }
          : undefined
      }
      active={windowState.workspaceVisible() && windowState.hasPane("document")}
      onApproveDelivery={(id) => void ticketCommands.approveDelivery(id)}
      onRetryReview={(id) => void ticketCommands.retryReview(id)}
      onRetryPromotion={(id) => void ticketCommands.retryPromotion(id)}
      onResumeChecks={(id) => void ticketCommands.resumeChecks(id)}
      canDevelop={permissions.canDevelopProject()}
      userID={bootstrap.session.user.id}
    />
  );
}

function TicketRouteView() {
  const params = Route.useParams();
  const {
    detail,
    board,
    ticketDetailQuery,
    commands: { spaceActions },
  } = useDesktopShell();

  const valid = () => isUuid(params().projectId) && isUuid(params().ticketId);
  const currentDetail = () => {
    const cur = detail();
    return cur?.ticket.id === params().ticketId ? cur : undefined;
  };
  const optimisticTicket = () =>
    !currentDetail() ? board.scopedTickets().find((c) => c.id === params().ticketId) : undefined;

  return (
    <Switch
      fallback={
        <Show
          when={!valid() || (!ticketDetailQuery.loading() && Boolean(ticketDetailQuery.error()))}
        >
          <div
            class="col-span-full flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-ink-muted"
            role="alert"
          >
            <p class="m-0 max-w-[38ch]">{t("desktop.unavailableLink")}</p>
            <Button variant="quiet" size="md" onClick={() => spaceActions.openHome()}>
              {t("desktop.home")}
            </Button>
          </div>
        </Show>
      }
    >
      <Match when={currentDetail()?.ticket.id}>
        {(matchedID) => (
          <Show when={matchedID()} keyed>
            {(_key) => (
              <Show when={currentDetail()}>
                {(current) => <MountedTicketWorkspace current={current} />}
              </Show>
            )}
          </Show>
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
    </Switch>
  );
}

export const Route = createFileRoute("/projects/$projectId/tickets/$ticketId")({
  staticData: { view: "ticket" },
  head: ({ params }) => ({
    meta: [
      {
        title: `${isUuid(params.ticketId) ? ticketReference(params.ticketId) : "Ticket"} · Kabiro`,
      },
    ],
  }),
  loader: ({ context, params }) => {
    if (!context.sessionUserId || !isUuid(params.projectId) || !isUuid(params.ticketId)) return;
    void prefetchIntoCache(
      context.queryCache,
      queryKeys.ticketDetail(params.projectId, params.ticketId),
      (signal) => getTicketDetail({ signal, data: params.ticketId }),
    );
  },
  component: TicketRouteView,
});
