import { createFileRoute } from "@tanstack/solid-router";
import { Match, onCleanup, Show, Switch } from "solid-js";
import { LazyRuntimeWorkspaceTabs as RuntimeWorkspaceTabs } from "../app/desktop/desktop-runtime-panes";
import {
  type DesktopShellContextValue,
  resolveLocalConnectContext,
  useDesktopShell,
  useStudioWindowChrome,
} from "../app/desktop/desktop-space-state";
import { latestAgentToolActivity } from "../app/desktop/kabiro-agent-state";
import type { TicketDetail } from "../app/desktop/kabiro-workspace-state";
import { t } from "../app/i18n/client";
import { isUuid, unavailableLink } from "../app/navigation/params";
import { routeHead } from "../app/navigation/route-helpers";
import { createAsyncRead } from "../app/realtime/reads";
import { definePanel } from "../app/ui/feedback";
import { openLocalConnect } from "../coding/workspace/client";
import { TicketAttentionControls } from "../planning/inbox/ticket-people";
import { ticketReference } from "../planning/projects/contracts";
import { getTicketDetail } from "../platform/server-functions/planning";
import { plainErrorMessage } from "../shared/command-error";
import { UnavailableRouteView } from "./$";

const TicketWorkspace = definePanel(
  async () => (await import("../planning/tickets/ticket-workspace")).TicketWorkspace,
);

function MountedTicketWorkspace(props: {
  current: () => NonNullable<ReturnType<DesktopShellContextValue["detail"]>>;
}) {
  const shell = useDesktopShell();
  const windowChrome = useStudioWindowChrome();
  const {
    bootstrap,
    modelRelayConfigured,
    permissions,
    selectedProjectID,
    assistantTicketID,
    changes,
    attempts,
    appPreviews,
    delivery,
    ticketDrafts,
    planning,
    board,
    windowState,
    pending,
    workspaceActions,
    inboxState,
    conversationState,
    agentState,
    presentation,
    assistantPending,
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
  const matchesAgent = () => {
    const selectedChangeID = presentation.selectedChange()?.id;
    const assistID = assistantTicketID();
    return Boolean(
      selectedChangeID &&
        (!assistID ||
          assistID === ticket().id ||
          !changes().some((e) => e.id === assistID && e.id !== selectedChangeID)),
    );
  };
  const sameTicketChat = () => assistantTicketID() === ticket().id;
  const interviewDecisions = () => {
    if (!sameTicketChat()) return undefined;
    const list = (conversationState.current()?.entries ?? []).flatMap((e) => {
      if (e.kind !== "question") return [];
      const answer = presentation.answerSummary(e.id)?.trim();
      return answer ? [{ id: e.id, question: e.body.trim(), answer }] : [];
    });
    return list.length ? list : undefined;
  };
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
      planningBusy={assistantPending() && sameTicketChat()}
      onSaveDocument={ticketCommands.saveTicketDocument}
      onFollowUp={() => void ticketCommands.createFollowUp()}
      onOpenTicket={workspaceActions.selectTicket}
      onOpenEpic={(id) => {
        planning.setSelectedEpicID(id);
        workspaceActions.openBoard();
      }}
      onTrash={() => void ticketCommands.ticketTrashCommand(ticket().id, "trash")}
      onRestore={() => void ticketCommands.ticketTrashCommand(ticket().id, "restore")}
      onImplement={(revisionID) => void ticketCommands.implementTicket(revisionID)}
      implementationAvailable={modelRelayConfigured()}
      onStopImplementation={() => void codingCommands.stopAgent()}
      onOpenIDE={() => void spaceActions.openTicketIDE()}
      onOpenLocalConnect={
        permissions.canDevelopProject()
          ? () =>
              void resolveLocalConnectContext({
                projectID: selectedProjectID(),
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
                  projectID={selectedProjectID() ?? ""}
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
      onResumeChecks={(id) => void ticketCommands.resumeChecks(id)}
      canDevelop={permissions.canDevelopProject()}
      userID={bootstrap.session.user.id}
    />
  );
}

function TicketRouteView() {
  const params = Route.useParams();
  const { board, setSyncError, registerTicketDetail, recordRecentTicket } = useDesktopShell();
  const valid = () => isUuid(params().projectId) && isUuid(params().ticketId);
  const ticketDetailQuery: ReturnType<
    typeof createAsyncRead<TicketDetail, { projectId: string; ticketId: string }>
  > = createAsyncRead<TicketDetail, { projectId: string; ticketId: string }>({
    scope: () => {
      const { projectId, ticketId } = params();
      return isUuid(projectId) && isUuid(ticketId) ? { projectId, ticketId } : undefined;
    },
    readSource: ({ projectId, ticketId }) => ({
      projectId,
      scope: "ticket",
      resourceId: ticketId,
    }),
    fallbackError: t("desktop.errTicketUpdatesUnavailable"),
    fetch: async ({ projectId, ticketId }, signal) => {
      const body = await getTicketDetail({ ...(signal ? { signal } : {}), data: ticketId });
      if (body.ticket.id !== ticketId || body.ticket.projectId !== projectId)
        throw new Error(unavailableLink);
      setSyncError("");
      const existing = ticketDetailQuery.data();
      return existing?.ticket.id === ticketId && body.ticket.version < existing.ticket.version
        ? existing
        : body;
    },
    onSuccess: (body, { projectId, ticketId }) => {
      recordRecentTicket(projectId, ticketId, body.ticket.title);
    },
    onError: (cause) =>
      setSyncError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errTicketUpdatesUnavailable"),
      ),
  });
  const unregister = registerTicketDetail(ticketDetailQuery);
  onCleanup(unregister);

  const currentDetail = () => {
    const cur = ticketDetailQuery.data();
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
          <UnavailableRouteView />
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
  head: ({ params }) =>
    routeHead(isUuid(params.ticketId) ? ticketReference(params.ticketId) : "Ticket"),
  component: TicketRouteView,
});
