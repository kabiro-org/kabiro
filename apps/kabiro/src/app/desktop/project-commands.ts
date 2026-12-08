import type { Accessor, Setter, SourceAccessor } from "solid-js";
import type { PersonalTicketDraft, Ticket, TicketDraft } from "../../coding/change/contracts";
import { readPersonalTicketDraft } from "../../coding/change/drafts";
import type { createWorkspaceState } from "../../coding/workspace/state";
import type { Epic } from "../../planning/projects/contracts";
import type { EpicEdit } from "../../planning/tickets/epic-controls";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import type { PlanningClient, PlanningMutationHandle } from "../realtime/planning-state";
import type { DesktopMutation, ReadTicketDetail, TicketDetail } from "./contracts";

interface ProjectCommandsDependencies {
  mutate: DesktopMutation;
  planningStore: PlanningClient;
  selectedProjectID: SourceAccessor<string | undefined>;
  setSelectedEpicID: Setter<string>;
  error: SourceAccessor<string>;
  detail: Accessor<TicketDetail | undefined>;
  refreshTicketDetail: ReadTicketDetail;
  personalDrafts: Map<
    string,
    {
      id: string;
      title: string;
      description: string;
      stage?: "inbox" | "ready" | undefined;
      attachmentSequence?: number | undefined;
    }
  >;
  personalDraftKey: () => string;
  ticketDrafts: Map<string, TicketDraft>;
  setSelectedTicketID: Setter<string | undefined>;
  setDetail: Setter<TicketDetail | undefined>;
  openWorkspaceTab: (tab: WorkspaceTab, publish?: boolean) => void;
  userID: string;
  workspaces: Pick<ReturnType<typeof createWorkspaceState>, "current" | "update" | "close">;
  workspaceVisible: SourceAccessor<boolean>;
  selectTicket: (ticketID: string, fromInbox?: boolean, read?: boolean, publish?: boolean) => void;
}

export function createProjectCommands(dependencies: ProjectCommandsDependencies) {
  async function runOptimisticPlanningMutation(
    projectId: string,
    key: string,
    mutation: PlanningMutationHandle,
    onClientApplied?: () => void,
    onServerConfirmed?: () => Promise<unknown>,
  ) {
    const clientResult = await dependencies.mutate(
      async () => {
        await mutation.client;
        onClientApplied?.();
      },
      () => dependencies.selectedProjectID() === projectId,
      `planning-client:${key}`,
    );
    if (!clientResult.ok) return false;
    void dependencies.mutate(
      async () => {
        await mutation.server;
        await onServerConfirmed?.();
      },
      () => dependencies.selectedProjectID() === projectId,
      `planning-server:${key}`,
    );
    return true;
  }

  async function saveEpic(input: EpicEdit, current?: Epic) {
    const projectId = dependencies.selectedProjectID();
    if (!projectId) return false;
    const id = current?.id ?? crypto.randomUUID();
    const mutation = current
      ? dependencies.planningStore.mutate.epics.update({
          projectId,
          epicId: id,
          expectedVersion: current.version,
          ...input,
        })
      : dependencies.planningStore.mutate.epics.create({ projectId, id, ...input });
    const ok = await runOptimisticPlanningMutation(projectId, `epic:${id}`, mutation, () => {
      if (dependencies.selectedProjectID() === projectId) dependencies.setSelectedEpicID(id);
    });
    if (!ok) throw new Error(dependencies.error() || t("desktop.errEpicSaveFailed"));
    return true;
  }

  async function assignTicketEpic(epicId: string | null) {
    const current = dependencies.detail()?.ticket;
    if (!current) return;
    const mutation = dependencies.planningStore.mutate.tickets.assignEpic({
      projectId: current.projectId,
      ticketId: current.id,
      expectedVersion: current.version,
      epicId,
    });
    await runOptimisticPlanningMutation(
      current.projectId,
      `assign-epic:${current.id}`,
      mutation,
      undefined,
      () => dependencies.refreshTicketDetail(current.id),
    );
  }

  async function editDependency(kind: "add" | "remove", prerequisiteId: string) {
    const current = dependencies.detail()?.ticket;
    if (!current) return false;
    const mutation = dependencies.planningStore.mutate.dependencies[kind]({
      projectId: current.projectId,
      ticketId: current.id,
      prerequisiteId,
      expectedVersion: current.version,
    });
    return runOptimisticPlanningMutation(
      current.projectId,
      `dependency:${current.id}:${prerequisiteId}`,
      mutation,
      undefined,
      () => dependencies.refreshTicketDetail(current.id),
    );
  }

  function openTicketDraft(proposed?: PersonalTicketDraft, stage?: "inbox" | "ready") {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    const retained =
      dependencies.personalDrafts.get(projectID) ??
      readPersonalTicketDraft(dependencies.personalDraftKey());
    const previous = proposed ?? retained;
    const draft = stage ? { ...previous, stage } : previous;
    dependencies.personalDrafts.set(projectID, draft);
    if (proposed || stage) {
      try {
        localStorage.setItem(dependencies.personalDraftKey(), JSON.stringify(draft));
      } catch {
        /* Memory retains the proposed draft. */
      }
    }
    dependencies.setSelectedTicketID(undefined);
    dependencies.setDetail(undefined);
    dependencies.openWorkspaceTab({
      id: `ticket-draft:${projectID}`,
      view: "ticket-draft",
      label: draft.title || t("desktop.newTicket"),
    });
  }

  async function publishTicketDraft(
    draft: PersonalTicketDraft,
    state: "inbox" | "ready",
    projectID: string,
  ) {
    if (!projectID) return false;
    const ownedDraft = dependencies.personalDrafts.get(projectID);
    if (!ownedDraft || ownedDraft.id !== draft.id) return false;
    const draftTabID = `ticket-draft:${projectID}`;
    const result = await dependencies.mutate(async () => {
      await dependencies.planningStore.mutate.tickets.create({
        id: draft.id,
        projectId: projectID,
        title: draft.title,
        description: draft.description,
        state,
      }).server;
      // Completion belongs to the submitting Project, even after navigation.
      // A replacement stays personal. Later edits to this same Ticket become
      // an ordinary saved-Ticket draft, never a second create with its ID.
      const retained = dependencies.personalDrafts.get(projectID);
      if (!retained || retained.id !== draft.id) return;
      if (
        (retained.title.trim() !== draft.title || retained.description !== draft.description) &&
        !dependencies.ticketDrafts.has(draft.id)
      ) {
        const editing: TicketDraft = {
          title: retained.title,
          description: retained.description,
          requirement: {
            summary: retained.description,
            acceptanceCriteria: [],
            nonGoals: [],
          },
          expectedVersion: 1,
          expectedDocumentId: null,
          requirementRevisionId: null,
        };
        dependencies.ticketDrafts.set(draft.id, editing);
        try {
          localStorage.setItem(
            `ticket-edit:${dependencies.userID}:${draft.id}`,
            JSON.stringify(editing),
          );
        } catch {
          /* Memory retains later edits for the created Ticket. */
        }
      }
      const activate =
        dependencies.selectedProjectID() === projectID &&
        dependencies.workspaceVisible() &&
        dependencies.workspaces.current()?.activeTabID === draftTabID;
      dependencies.personalDrafts.delete(projectID);
      try {
        localStorage.removeItem(`ticket-draft:${dependencies.userID}:${projectID}`);
      } catch {
        /* Created work is authoritative even without browser storage. */
      }
      // Keep the original tab identity while converting the retained result.
      dependencies.workspaces.update(
        { id: draftTabID, view: "ticket", ticketID: draft.id, label: draft.title },
        projectID,
      );
      if (!activate) return;
      dependencies.workspaces.close(draftTabID);
      dependencies.selectTicket(draft.id);
      await dependencies.refreshTicketDetail(draft.id);
    });
    return result.ok;
  }

  async function createAgentPlanningTicket(input: {
    title?: string | undefined;
    prompt: string;
  }): Promise<string | undefined> {
    const projectID = dependencies.selectedProjectID();
    const trimmed = input.prompt.trim();
    if (!projectID || !trimmed) return undefined;

    function formatShortAgentTitle(raw: string): string {
      const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? raw;
      const cleaned = firstLine.replace(/[.!?:;]+$/, "").trim();
      const prefixed = /\bagent\b/i.test(cleaned) ? cleaned : `Agent: ${cleaned}`;
      if (prefixed.length <= 58) return prefixed;
      const sliced = prefixed.slice(0, 56);
      const boundary = sliced.lastIndexOf(" ");
      return `${(boundary > 24 ? sliced.slice(0, boundary) : sliced).trimEnd()}…`;
    }

    const title = input.title?.trim() || formatShortAgentTitle(trimmed);
    const ticketID = crypto.randomUUID();
    const result = await dependencies.mutate(async () => {
      await dependencies.planningStore.mutate.tickets.create({
        id: ticketID,
        projectId: projectID,
        title,
        description: trimmed.slice(0, 10_000),
        state: "inbox",
      }).server;
      dependencies.selectTicket(ticketID);
      await dependencies.refreshTicketDetail(ticketID);
    });
    return result.ok ? ticketID : undefined;
  }

  async function moveTicket(ticket: Ticket, state: "inbox" | "ready") {
    const mutation = dependencies.planningStore.mutate.tickets.move({
      projectId: ticket.projectId,
      ticketId: ticket.id,
      expectedVersion: ticket.version,
      state,
    });
    return runOptimisticPlanningMutation(
      ticket.projectId,
      `move:${ticket.id}`,
      mutation,
      undefined,
      () => dependencies.refreshTicketDetail(ticket.id),
    );
  }

  return {
    saveEpic,
    assignTicketEpic,
    editDependency,
    openTicketDraft,
    publishTicketDraft,
    createAgentPlanningTicket,
    moveTicket,
  };
}
