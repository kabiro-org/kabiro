import { type Accessor, createSignal } from "solid-js";
import {
  createLiveQuery,
  SYSTEM_SCOPE_PROJECT_ID,
  toPlanningResult,
} from "../../app/realtime/reads";
import { getPlanningBoard, getPlanningProjects } from "../../platform/server-functions/planning";
import { plainErrorFor } from "../../shared/command-error";
import type { PlanningProjectBoardSnapshot, PlanningProjectsSnapshot } from "../board/contracts";

const optSignal = (signal?: AbortSignal) => (signal ? { signal } : {});

export function createProjectPlanning(
  userId: Accessor<string>,
  projectID: Accessor<string | undefined>,
) {
  const projectsQuery = createLiveQuery<PlanningProjectsSnapshot, string>({
    scope: () => SYSTEM_SCOPE_PROJECT_ID,
    readSource: () => ({
      projectId: SYSTEM_SCOPE_PROJECT_ID,
      scope: "projects",
      resourceId: SYSTEM_SCOPE_PROJECT_ID,
    }),
    fetch: (_id, signal) => getPlanningProjects({ ...optSignal(signal), data: [] }),
    staleCacheKey: () => `planning:projects:${userId()}`,
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });

  const scopedSignal = <T>(initial: () => T) =>
    createSignal(() => {
      projectID();
      return initial();
    });
  const [ticketLimit, setTicketLimit] = scopedSignal(() => 200);
  const [historyLimit, setHistoryLimit] = scopedSignal(() => 50);
  const [trashLimit, setTrashLimit] = scopedSignal(() => 50);
  const [selectedEpicID, setSelectedEpicID] = scopedSignal(() => "");

  const boardParams = () => {
    const projectId = projectID();
    return projectId
      ? { projectId, activeLimit: ticketLimit() + 1, historyLimit: historyLimit() + 1 }
      : undefined;
  };
  const boardQuery = createLiveQuery<
    PlanningProjectBoardSnapshot,
    { projectId: string; activeLimit: number; historyLimit: number }
  >({
    scope: boardParams,
    readSource: (t) => ({ projectId: t.projectId, scope: "planning", resourceId: t.projectId }),
    fetch: (t, signal) => getPlanningBoard({ ...optSignal(signal), data: [t] }),
    staleCacheKey: (t) => `planning:board:${userId()}:${t.projectId}`,
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });
  const boardActive = () => boardParams() !== undefined;

  return {
    projectsQuery,
    boardQuery,
    projects: toPlanningResult(
      projectsQuery,
      () => true,
      (s) => s.projects,
    ),
    memberships: toPlanningResult(
      projectsQuery,
      () => true,
      (s) => s.memberships,
    ),
    tickets: toPlanningResult(boardQuery, boardActive, (s) => s.activeTickets),
    history: toPlanningResult(boardQuery, boardActive, (s) => s.historyTickets),
    prerequisiteTickets: toPlanningResult(boardQuery, boardActive, (s) => s.prerequisiteTickets),
    epics: toPlanningResult(boardQuery, boardActive, (s) => s.epics),
    dependencies: toPlanningResult(boardQuery, boardActive, (s) => s.dependencies),
    ticketLimit,
    setTicketLimit,
    historyLimit,
    setHistoryLimit,
    trashLimit,
    setTrashLimit,
    selectedEpicID,
    setSelectedEpicID,
  };
}
