import type { Accessor } from "solid-js";
import { queryKeys } from "../../app/realtime/query-keys";
import {
  createAsyncRead,
  SYSTEM_SCOPE_PROJECT_ID,
  toPlanningResult,
} from "../../app/realtime/reads";
import { getPlanningBoard, getPlanningProjects } from "../../platform/server-functions/planning";
import { plainErrorFor } from "../../shared/command-error";
import type { PlanningProjectBoardSnapshot, PlanningProjectsSnapshot } from "../board/contracts";
import { scopedSignal } from "../local-draft";

const sig = (signal?: AbortSignal) => (signal ? { signal } : {});

export function createProjectPlanning(
  userId: Accessor<string>,
  projectID: Accessor<string | undefined>,
) {
  const projectsQuery = createAsyncRead<PlanningProjectsSnapshot, string>({
    scope: () => SYSTEM_SCOPE_PROJECT_ID,
    readSource: () => ({
      projectId: SYSTEM_SCOPE_PROJECT_ID,
      scope: "projects",
      resourceId: SYSTEM_SCOPE_PROJECT_ID,
    }),
    fetch: (_id, signal) => getPlanningProjects(sig(signal)),
    preloadKey: () => queryKeys.planningProjects(userId()),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });

  const [ticketLimit, setTicketLimit] = scopedSignal(projectID, () => 200);
  const [historyLimit, setHistoryLimit] = scopedSignal(projectID, () => 50);
  const [trashLimit, setTrashLimit] = scopedSignal(projectID, () => 50);
  const [selectedEpicID, setSelectedEpicID] = scopedSignal(projectID, () => "");

  const boardParams = () => {
    const projectId = projectID();
    return projectId
      ? { projectId, activeLimit: ticketLimit() + 1, historyLimit: historyLimit() + 1 }
      : undefined;
  };
  const boardQuery = createAsyncRead<
    PlanningProjectBoardSnapshot,
    { projectId: string; activeLimit: number; historyLimit: number }
  >({
    scope: boardParams,
    readSource: (t) => ({ projectId: t.projectId, scope: "planning", resourceId: t.projectId }),
    fetch: (t, signal) => getPlanningBoard({ ...sig(signal), data: t }),
    preloadKey: (t) => queryKeys.planningBoard(userId(), t.projectId),
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });
  const boardActive = () => boardParams() !== undefined;
  const always = () => true;

  return {
    projectsQuery,
    boardQuery,
    projects: toPlanningResult(projectsQuery, always, (s) => s.projects),
    memberships: toPlanningResult(projectsQuery, always, (s) => s.memberships),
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
