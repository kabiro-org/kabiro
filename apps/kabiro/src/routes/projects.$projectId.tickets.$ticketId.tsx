import { createFileRoute } from "@tanstack/solid-router";
import { Match, Show, Switch } from "solid-js";
import { LazyRuntimePreviewPane as RuntimePreviewPane } from "../app/desktop/desktop-runtime-panes";
import {
  resolveLocalConnectContext,
  type TicketDetail,
  useDesktopShell,
  useStudioWindowChrome,
} from "../app/desktop/desktop-space-state";
import { latestAgentToolActivity } from "../app/desktop/kabiro-agent-state";
import { t } from "../app/i18n/client";
import { isUuid, routeHead } from "../app/navigation/params";
import { definePanel } from "../app/ui/feedback";
import { openLocalConnect } from "../coding/workspace/client";
import { TicketAttentionControls } from "../planning/inbox/ticket-people";
import { ticketReference } from "../planning/projects/contracts";
import { UnavailableRouteView } from "./$";

const TicketWorkspace = definePanel(
  async () => (await import("../planning/tickets/ticket-workspace")).TicketWorkspace,
);

function MountedTicketWorkspace(props: { current: () => TicketDetail }) {
  const s = useDesktopShell();
  const windowChrome = useStudioWindowChrome();
  const { project, ticket: ticketCmd, coding, conversation, runtime, space } = s.commands;
  const tk = () => props.current().ticket;
  const change = () => s.presentation.selectedChange();
  const sameChat = () => s.assistantTicketID() === tk().id;
  const matchesAgent = () => {
    const cid = change()?.id;
    const aid = s.assistantTicketID();
    return Boolean(
      cid && (!aid || aid === tk().id || !s.changes().some((e) => e.id === aid && e.id !== cid)),
    );
  };
  const previewTarget = () => (change() ? runtime.ticketPreviewTarget(change()?.id) : undefined);

  return (
    <TicketWorkspace
      windowChrome={windowChrome()}
      projectID={tk().projectId}
      people={
        <Show when={!tk().trashedAt && !tk().convertedToEpicId}>
          <TicketAttentionControls ticketID={tk().id} projectID={tk().projectId} />
        </Show>
      }
      feedbackID={s.inbox.feedbackID()}
      drafts={s.ticketDrafts}
      current={props.current()}
      onConfirmRequirements={ticketCmd.confirmRequirements}
      clarificationAction={s.presentation.ticketClarificationAction()}
      awaitingAnswer={s.presentation.ticketClarificationAction().question && sameChat()}
      interviewActive={s.presentation.isInterviewActive(tk().id)}
      chatSplitOpen={s.windowState.layout().split && s.windowState.hasPane("chat")}
      ticketReference={ticketReference(tk().id)}
      change={change()}
      delivery={s.delivery()}
      deliveryBlock={s.agentState.deliveryBlockFor(change())}
      latestRevision={s.presentation.latestRevision()}
      latestRequirement={s.presentation.latestRequirement()}
      pending={s.pending()}
      buildInProgress={s.presentation.agentTurnBusy()}
      buildTodos={matchesAgent() ? s.agentState.agent().todos : undefined}
      buildActivity={
        matchesAgent() && s.presentation.agentTurnBusy()
          ? latestAgentToolActivity(s.agentState.agent().messages)
          : undefined
      }
      buildMessages={matchesAgent() ? s.agentState.agent().messages : undefined}
      epics={s.board.epicList()}
      dependencies={{
        prerequisites: s.board.prerequisitesFor(tk().id),
        candidates: s.board.dependencyCandidates(tk().id),
        admitted: Boolean(change()),
        onOpen: s.nav.selectTicket,
        onAdd: (id) => project.editDependency("add", id),
        onRemove: (id) => void project.editDependency("remove", id),
      }}
      onAssignEpic={(epicId) => void project.assignTicketEpic(epicId)}
      onInterview={() => void conversation.beginRequirementsInterview()}
      onFullPlanning={() => void conversation.beginRequirementsInterview("full-planning")}
      onTechnicalPlanning={() => void conversation.beginRequirementsInterview("technical-planning")}
      onSaveTechnicalDesign={ticketCmd.saveTechnicalDesign}
      planningBusy={s.assistantPending() && sameChat()}
      onSaveDocument={ticketCmd.saveTicketDocument}
      onFollowUp={() => void ticketCmd.createFollowUp()}
      onOpenTicket={s.nav.selectTicket}
      onOpenEpic={(id) => {
        s.planning.setSelectedEpicID(id);
        s.nav.openBoard();
      }}
      onTrash={() => void ticketCmd.ticketTrashCommand(tk().id, "trash")}
      onRestore={() => void ticketCmd.ticketTrashCommand(tk().id, "restore")}
      onImplement={(revisionID) => void ticketCmd.implementTicket(revisionID)}
      implementationAvailable={s.modelRelayConfigured()}
      onStopImplementation={() => void coding.stopAgent()}
      onOpenIDE={() => void space.openTicketIDE()}
      onOpenLocalConnect={
        s.permissions.canDevelopProject()
          ? () =>
              void resolveLocalConnectContext({
                projectID: s.selectedProjectID(),
                userID: s.bootstrap.session.user.id,
                canDevelop: true,
                ticket: tk(),
                change: change(),
                attempts: s.attempts(),
              }).then(openLocalConnect)
          : undefined
      }
      onOpenPreview={
        change() &&
        (previewTarget() || (s.permissions.canDevelopProject() && change()?.state === "active"))
          ? () => void space.openTicketPreview()
          : undefined
      }
      livePreview={
        previewTarget()?.attemptId
          ? () => {
              const target = previewTarget();
              return target?.attemptId ? (
                <RuntimePreviewPane
                  projectID={s.selectedProjectID() ?? ""}
                  preview={{
                    id: `qa-stage-preview:${target.id}`,
                    attemptID: target.attemptId,
                    appChannel: target.appChannel ?? "app",
                  }}
                  active
                  attempts={s.attempts()}
                  previews={s.appPreviews()}
                  pending={s.pending()}
                  userID={s.bootstrap.session.user.id}
                  canDevelop={s.permissions.canDevelopProject()}
                  onRetryMainPreview={runtime.retryMainPreview}
                />
              ) : null;
            }
          : undefined
      }
      active={s.windowState.workspaceVisible() && s.windowState.hasPane("document")}
      onApproveDelivery={(id) => void ticketCmd.approveDelivery(id)}
      onRetryReview={(id) => void ticketCmd.retryReview(id)}
      onResumeChecks={(id) => void ticketCmd.resumeChecks(id)}
      canDevelop={s.permissions.canDevelopProject()}
      userID={s.bootstrap.session.user.id}
    />
  );
}

function TicketRouteView() {
  const params = Route.useParams();
  const { board, ticketDetailQuery } = useDesktopShell();
  const valid = () => isUuid(params().projectId) && isUuid(params().ticketId);
  const currentDetail = () => {
    const cur = ticketDetailQuery.data();
    return cur?.ticket.id === params().ticketId ? cur : undefined;
  };
  const optimistic = () =>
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
      <Match when={currentDetail()}>
        {(current) => <MountedTicketWorkspace current={current} />}
      </Match>
      <Match when={optimistic()}>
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
