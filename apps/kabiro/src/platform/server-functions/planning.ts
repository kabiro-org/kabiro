import { createServerFn } from "@tanstack/solid-start";
import type { z } from "zod";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  knowledgePageIconInput,
  moveKnowledgePageInput,
  moveTicketInput,
  planningBoardQueryInput,
  planningFindTicketsQueryInput,
  planningKnowledgeOutlineQueryInput,
  planningKnowledgePageQueryInput,
  planningTrashQueryInput,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
  updateTicketInput,
} from "../../planning/board/contracts";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getPlanningProjects = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () => kabiroRead((context) => context.planning.listProjects(context.actorID)));

export const getPlanningBoard = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof planningBoardQueryInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroRead((context) => {
      const parsed = planningBoardQueryInput.parse(input);
      return context.planning.getProjectBoard(context.actorID, parsed.projectId, {
        activeLimit: parsed.activeLimit,
        historyLimit: parsed.historyLimit,
      });
    }),
  );

export const getPlanningTrash = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof planningTrashQueryInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroRead((context) => {
      const parsed = planningTrashQueryInput.parse(input);
      return context.planning.listTrashTickets(context.actorID, parsed.projectId, parsed.limit);
    }),
  );

export const findPlanningTickets = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof planningFindTicketsQueryInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroRead((context) => {
      const parsed = planningFindTicketsQueryInput.parse(input);
      return context.planning.findTickets(context.actorID, parsed.projectId, parsed.text);
    }),
  );

export const getPlanningKnowledgeOutline = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => {
      const parsed = planningKnowledgeOutlineQueryInput.parse({ projectId: projectID });
      return context.planning.listKnowledgeOutline(context.actorID, parsed.projectId);
    }),
  );

export const getPlanningKnowledgePage = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, pageID: string]) => args)
  .handler(async ({ data: [projectID, pageID] }) =>
    kabiroRead((context) => {
      const parsed = planningKnowledgePageQueryInput.parse({
        projectId: projectID,
        pageId: pageID,
      });
      return context.planning.getKnowledgePage(context.actorID, parsed.projectId, parsed.pageId);
    }),
  );

export const setProjectBackground = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof projectBackgroundInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.setProjectBackground(context.actorID, projectBackgroundInput.parse(input)),
    ),
  );

export const createPlanningTicket = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof createTicketInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.createTicket(context.actorID, createTicketInput.parse(input)),
    ),
  );

export const updatePlanningTicket = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof updateTicketInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.updateTicket(context.actorID, updateTicketInput.parse(input)),
    ),
  );

export const movePlanningTicket = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof moveTicketInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.moveTicket(context.actorID, moveTicketInput.parse(input)),
    ),
  );

export const assignPlanningTicketEpic = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof assignTicketEpicInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.assignTicketEpic(context.actorID, assignTicketEpicInput.parse(input)),
    ),
  );

export const createPlanningEpic = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof createEpicInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.createEpic(context.actorID, createEpicInput.parse(input)),
    ),
  );

export const updatePlanningEpic = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof updateEpicInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.updateEpic(context.actorID, updateEpicInput.parse(input)),
    ),
  );

export const addPlanningTicketDependency = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof ticketDependencyInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.addTicketDependency(context.actorID, ticketDependencyInput.parse(input)),
    ),
  );

export const removePlanningTicketDependency = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof ticketDependencyInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.removeTicketDependency(context.actorID, ticketDependencyInput.parse(input)),
    ),
  );

export const movePlanningKnowledgePage = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof moveKnowledgePageInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.moveKnowledgePage(context.actorID, moveKnowledgePageInput.parse(input)),
    ),
  );

export const setPlanningKnowledgePageIcon = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof knowledgePageIconInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.planning.setKnowledgePageIcon(context.actorID, knowledgePageIconInput.parse(input)),
    ),
  );

registerSharedReads(
  getPlanningProjects,
  getPlanningBoard,
  getPlanningTrash,
  findPlanningTickets,
  getPlanningKnowledgeOutline,
  getPlanningKnowledgePage,
);
