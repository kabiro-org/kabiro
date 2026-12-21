import type { Accessor } from "solid-js";
import type { BootstrapInitialBoard } from "../../app/bootstrap/contracts";
import { createAsyncRead, SYSTEM_SCOPE_PROJECT_ID } from "../../app/realtime/reads";
import { getPlanningBoard, getPlanningProjects } from "../../platform/server-functions/planning";
import { plainErrorFor } from "../../shared/command-error";
import type { PlanningProjectBoardSnapshot, PlanningProjectsSnapshot } from "../board/contracts";
import { scopedSignal } from "../local-draft";

const sig = (signal?: AbortSignal) => (signal ? { signal } : {});

export function createProjectPlanning(
  projectID: Accessor<string | undefined>,
  initial?: {
    projects?: PlanningProjectsSnapshot | undefined;
    board?: BootstrapInitialBoard | undefined;
  },
) {
  const projectsQuery = createAsyncRead<PlanningProjectsSnapshot, string>({
    scope: () => SYSTEM_SCOPE_PROJECT_ID,
    readSource: () => ({
      projectId: SYSTEM_SCOPE_PROJECT_ID,
      scope: "projects",
      resourceId: SYSTEM_SCOPE_PROJECT_ID,
    }),
    fetch: (_id, signal) => getPlanningProjects(sig(signal)),
    initialData: () => initial?.projects,
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });

  const [ticketLimit, setTicketLimit] = scopedSignal(projectID, () => 200);
  const [historyLimit, setHistoryLimit] = scopedSignal(projectID, () => 50);
  const [trashLimit, setTrashLimit] = scopedSignal(projectID, () => 50);
  const [selectedEpicID, setSelectedEpicID] = scopedSignal(projectID, () => "");

  const boardQuery = createAsyncRead<
    PlanningProjectBoardSnapshot,
    { projectId: string; activeLimit: number; historyLimit: number }
  >({
    scope: () => {
      const projectId = projectID();
      return projectId
        ? { projectId, activeLimit: ticketLimit() + 1, historyLimit: historyLimit() + 1 }
        : undefined;
    },
    readSource: (t) => ({ projectId: t.projectId, scope: "planning", resourceId: t.projectId }),
    fetch: (t, signal) => getPlanningBoard({ ...sig(signal), data: t }),
    initialData: (t) =>
      initial?.board?.projectId === t.projectId ? initial.board.board : undefined,
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });

  return {
    projectsQuery,
    boardQuery,
    projects: () => projectsQuery.data()?.projects,
    memberships: () => projectsQuery.data()?.memberships,
    tickets: () => boardQuery.data()?.activeTickets,
    history: () => boardQuery.data()?.historyTickets,
    prerequisiteTickets: () => boardQuery.data()?.prerequisiteTickets,
    epics: () => boardQuery.data()?.epics,
    dependencies: () => boardQuery.data()?.dependencies,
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
