import { type Accessor, createEffect, createSignal } from "solid-js";
import { usePlanning } from "../../app/realtime/planning-state";

export function createProjectPlanning(projectID: Accessor<string | undefined>) {
  const planning = usePlanning();
  const { projects, memberships } = planning.useProjects();
  const [ticketLimit, setTicketLimit] = createSignal(200);
  const [historyLimit, setHistoryLimit] = createSignal(50);
  const [trashLimit, setTrashLimit] = createSignal(50);
  const [find, setFind] = createSignal({ open: false, query: "" });
  const [preloadProjectID, setPreloadProjectID] = createSignal<string>();
  const [projectMenuOpen, setProjectMenuOpen] = createSignal(false);
  const [selectedEpicID, setSelectedEpicID] = createSignal("");
  const { tickets, history, prerequisiteTickets, epics, dependencies } = planning.useBoard(() => {
    const projectId = projectID();
    return projectId
      ? {
          projectId,
          activeLimit: ticketLimit() + 1,
          historyLimit: historyLimit() + 1,
        }
      : null;
  });
  const foundTickets = planning.useFindTickets(() => {
    const projectId = projectID();
    return projectId && find().open ? { projectId, text: find().query } : null;
  });
  const hoveredProjectID = () => {
    const projectId = projectMenuOpen() ? preloadProjectID() : undefined;
    return projectId && projectId !== projectID() ? projectId : undefined;
  };
  createEffect(hoveredProjectID, (projectId) => {
    if (projectId) planning.preloadProject(projectId);
  });
  createEffect(projectID, () => {
    setSelectedEpicID("");
    setTicketLimit(200);
    setHistoryLimit(50);
    setTrashLimit(50);
    setFind({ open: false, query: "" });
  });
  return {
    projects,
    memberships,
    tickets,
    history,
    prerequisiteTickets,
    foundTickets,
    epics,
    dependencies,
    ticketLimit,
    setTicketLimit,
    historyLimit,
    setHistoryLimit,
    trashLimit,
    setTrashLimit,
    setFind,
    setPreloadProjectID,
    projectMenuOpen,
    setProjectMenuOpen,
    selectedEpicID,
    setSelectedEpicID,
  };
}
