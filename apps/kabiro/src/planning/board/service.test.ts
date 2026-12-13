import { expect, test } from "bun:test";
import type {
  addPlanningTicketDependency,
  assignPlanningTicketEpic,
  createPlanningEpic,
  createPlanningTicket,
  findPlanningTickets,
  getPlanningBoard,
  getPlanningKnowledgeOutline,
  getPlanningKnowledgePage,
  getPlanningProjects,
  getPlanningTrash,
  movePlanningKnowledgePage,
  movePlanningTicket,
  removePlanningTicketDependency,
  setPlanningKnowledgePageIcon,
  setProjectBackground,
  updatePlanningEpic,
} from "../../platform/server-functions/planning";
import { createPlanningService, moveKnowledgePage, setKnowledgePageIcon } from "./api";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  knowledgePageIconInput,
  moveKnowledgePageInput,
  moveTicketInput,
  type PlanningFindTicketsSnapshot,
  type PlanningKnowledgeOutlineSnapshot,
  type PlanningKnowledgePage,
  type PlanningProjectBoardSnapshot,
  type PlanningProjectsSnapshot,
  type PlanningTrashSnapshot,
  parseTicketSearchTokens,
  planningBoardQueryInput,
  planningFindTicketsQueryInput,
  planningKnowledgeOutlineQueryInput,
  planningKnowledgePageQueryInput,
  planningTrashQueryInput,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
} from "./contracts";
import { mapKnowledgeRevision } from "./projections";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const TICKET_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_ID = "33333333-3333-4333-8333-333333333333";
const USER_ID = "44444444-4444-4444-8444-444444444444";

test.each([
  ["empty string", "", []],
  ["whitespace only", "   \t  ", []],
  ["bare TCK prefix ignored", "TCK tck- invoice", [{ pattern: "%invoice%" }]],
  [
    "6-hex TCK overflow omits maxExclusive",
    "TCK-FFFFFF",
    [{ pattern: "%TCK-FFFFFF%", idRange: { min: "ffffff00-0000-0000-0000-000000000000" } }],
  ],
  [
    "4-hex TCK overflow omits maxExclusive",
    "TCK-FFFF",
    [{ pattern: "%TCK-FFFF%", idRange: { min: "ffff0000-0000-0000-0000-000000000000" } }],
  ],
  [
    "leading-zero 6-hex TCK range",
    "TCK-000001",
    [
      {
        pattern: "%TCK-000001%",
        idRange: {
          min: "00000100-0000-0000-0000-000000000000",
          maxExclusive: "00000200-0000-0000-0000-000000000000",
        },
      },
    ],
  ],
  [
    "short hex TCK prefix",
    "tck-ab",
    [
      {
        pattern: "%tck-ab%",
        idRange: {
          min: "ab000000-0000-0000-0000-000000000000",
          maxExclusive: "ac000000-0000-0000-0000-000000000000",
        },
      },
    ],
  ],
  [
    "bare 6-hex token matches UUID range",
    "00a1b2",
    [
      {
        pattern: "%00a1b2%",
        idRange: {
          min: "00a1b200-0000-0000-0000-000000000000",
          maxExclusive: "00a1b300-0000-0000-0000-000000000000",
        },
      },
    ],
  ],
  ["bare 5-hex token stays title-only", "00a1b", [{ pattern: "%00a1b%" }]],
  [
    "escapes ILIKE wildcards and backslash",
    "100%_done\\now",
    [{ pattern: "%100\\%\\_done\\\\now%" }],
  ],
])("parseTicketSearchTokens handles %s", (_label, input, expected) => {
  expect(parseTicketSearchTokens(input)).toEqual(expected);
});

test("parseTicketSearchTokens caps token count at 12", () => {
  const words = Array.from({ length: 16 }, (_, index) => `word${index}`).join(" ");
  expect(parseTicketSearchTokens(words)).toHaveLength(12);
});

test.each<readonly [string, () => unknown, Record<string, unknown>]>([
  [
    "projectBackgroundInput valid",
    () =>
      projectBackgroundInput.parse({
        projectId: PROJECT_ID,
        desktopBackgroundKey: "gulf-of-marseille",
      }),
    { projectId: PROJECT_ID, desktopBackgroundKey: "gulf-of-marseille" },
  ],
  [
    "createTicketInput trims title and defaults description",
    () =>
      createTicketInput.parse({
        id: TICKET_ID,
        projectId: PROJECT_ID,
        title: "  Ship board  ",
      }),
    { id: TICKET_ID, projectId: PROJECT_ID, title: "Ship board", description: "" },
  ],
  [
    "moveTicketInput accepts planning stages",
    () =>
      moveTicketInput.parse({
        projectId: PROJECT_ID,
        ticketId: TICKET_ID,
        expectedVersion: 2,
        state: "ready",
      }),
    { projectId: PROJECT_ID, ticketId: TICKET_ID, expectedVersion: 2, state: "ready" },
  ],
  [
    "assignTicketEpicInput accepts nullable epic",
    () =>
      assignTicketEpicInput.parse({
        projectId: PROJECT_ID,
        ticketId: TICKET_ID,
        expectedVersion: 1,
        epicId: null,
      }),
    { projectId: PROJECT_ID, ticketId: TICKET_ID, expectedVersion: 1, epicId: null },
  ],
  [
    "createEpicInput defaults description and parentId",
    () => createEpicInput.parse({ id: OTHER_ID, projectId: PROJECT_ID, title: "Release" }),
    { id: OTHER_ID, projectId: PROJECT_ID, title: "Release", description: "", parentId: null },
  ],
  [
    "updateEpicInput accepts parent move",
    () =>
      updateEpicInput.parse({
        projectId: PROJECT_ID,
        epicId: OTHER_ID,
        expectedVersion: 1,
        parentId: null,
      }),
    { projectId: PROJECT_ID, epicId: OTHER_ID, expectedVersion: 1, parentId: null },
  ],
  [
    "ticketDependencyInput accepts distinct tickets",
    () =>
      ticketDependencyInput.parse({
        projectId: PROJECT_ID,
        ticketId: TICKET_ID,
        prerequisiteId: OTHER_ID,
        expectedVersion: 1,
      }),
    {
      projectId: PROJECT_ID,
      ticketId: TICKET_ID,
      prerequisiteId: OTHER_ID,
      expectedVersion: 1,
    },
  ],
  [
    "moveKnowledgePageInput accepts nullable parent and before",
    () =>
      moveKnowledgePageInput.parse({
        projectId: PROJECT_ID,
        pageId: TICKET_ID,
        expectedVersion: 1,
        parentId: null,
        beforeId: null,
      }),
    {
      projectId: PROJECT_ID,
      pageId: TICKET_ID,
      expectedVersion: 1,
      parentId: null,
      beforeId: null,
    },
  ],
  [
    "knowledgePageIconInput accepts catalogue icons",
    () =>
      knowledgePageIconInput.parse({
        projectId: PROJECT_ID,
        pageId: TICKET_ID,
        expectedVersion: 2,
        icon: "home",
      }),
    { projectId: PROJECT_ID, pageId: TICKET_ID, expectedVersion: 2, icon: "home" },
  ],
])("mutation validator accepts %s", (_label, run, expected) => {
  expect(run()).toEqual(expected);
});

test.each([
  [
    "projectBackgroundInput rejects unknown art",
    () =>
      projectBackgroundInput.parse({
        projectId: PROJECT_ID,
        desktopBackgroundKey: "https://example.invalid/art.jpg",
      }),
    "Choose a background from the Project artwork collection",
  ],
  [
    "moveTicketInput rejects non-planning state",
    () =>
      moveTicketInput.parse({
        projectId: PROJECT_ID,
        ticketId: TICKET_ID,
        expectedVersion: 1,
        state: "in-progress",
      }),
    "Ticket planning state is unsupported",
  ],
  [
    "ticketDependencyInput rejects self-dependency",
    () =>
      ticketDependencyInput.parse({
        projectId: PROJECT_ID,
        ticketId: TICKET_ID,
        prerequisiteId: TICKET_ID,
        expectedVersion: 1,
      }),
    "A Ticket cannot depend on itself",
  ],
  [
    "createEpicInput rejects self-parent",
    () =>
      createEpicInput.parse({
        id: OTHER_ID,
        projectId: PROJECT_ID,
        title: "Self",
        parentId: OTHER_ID,
      }),
    "An Epic cannot be its own parent",
  ],
  [
    "updateEpicInput rejects empty update",
    () =>
      updateEpicInput.parse({
        projectId: PROJECT_ID,
        epicId: OTHER_ID,
        expectedVersion: 1,
      }),
    "An Epic update must change a planning field",
  ],
])("mutation validator rejects %s", (_label, run, expectedMessage) => {
  expect(run).toThrow(expectedMessage);
});

test("query inputs validate planning query payloads and snapshots match contract shapes", () => {
  const now = Date.now();
  expect(planningBoardQueryInput.parse({ projectId: PROJECT_ID })).toEqual({
    projectId: PROJECT_ID,
    activeLimit: 201,
    historyLimit: 51,
  });
  expect(planningTrashQueryInput.parse({ projectId: PROJECT_ID })).toEqual({
    projectId: PROJECT_ID,
    limit: 51,
  });
  expect(planningFindTicketsQueryInput.parse({ projectId: PROJECT_ID, text: "abc" })).toEqual({
    projectId: PROJECT_ID,
    text: "abc",
  });
  expect(planningKnowledgeOutlineQueryInput.parse({ projectId: PROJECT_ID })).toEqual({
    projectId: PROJECT_ID,
  });
  expect(
    planningKnowledgePageQueryInput.parse({ projectId: PROJECT_ID, pageId: TICKET_ID }),
  ).toEqual({
    projectId: PROJECT_ID,
    pageId: TICKET_ID,
  });

  const sampleTicket = {
    id: TICKET_ID,
    projectId: PROJECT_ID,
    title: "Sample",
    description: "",
    state: "inbox" as const,
    version: 1,
    createdBy: USER_ID,
    createdAt: now,
    updatedAt: now,
    epicId: null,
    trashedAt: null,
    trashStopPending: false,
    trashError: null,
    convertedToEpicId: null,
    responsibleUserId: null,
    approvedRequirementRevisionId: null,
    approvedTechnicalDesignRevisionId: null,
    requirementApprovedBy: null,
    requirementApprovedAt: null,
  };
  const sampleOutline = {
    id: TICKET_ID,
    projectId: PROJECT_ID,
    slug: "guide",
    title: "Guide",
    state: "active" as const,
    version: 1,
    currentRevisionId: OTHER_ID,
    createdAt: now,
    updatedAt: now,
    parentId: null,
    sortOrder: 0,
    icon: "knowledge" as const,
  };

  const projectsSnapshot: PlanningProjectsSnapshot = {
    projects: [
      {
        id: PROJECT_ID,
        slug: "demo",
        name: "Demo",
        repositoryUrl: "https://forge.test/kabiro/demo.git",
        defaultBranch: "main",
        actorTemplatePath: ".kabiro/actor-template.json",
        createdAt: now,
        updatedAt: now,
        desktopBackgroundKey: "seaport-at-sunrise",
      },
    ],
    memberships: [
      { projectId: PROJECT_ID, userId: USER_ID, role: "developer", manageProject: true },
    ],
  };
  const boardSnapshot: PlanningProjectBoardSnapshot = {
    activeTickets: [sampleTicket],
    historyTickets: [],
    prerequisiteTickets: [],
    epics: [
      {
        id: OTHER_ID,
        projectId: PROJECT_ID,
        parentId: null,
        title: "Release",
        description: "",
        version: 1,
        createdBy: USER_ID,
        createdAt: now,
        updatedAt: now,
      },
    ],
    dependencies: [
      {
        projectId: PROJECT_ID,
        ticketId: TICKET_ID,
        prerequisiteId: OTHER_ID,
        createdBy: USER_ID,
        createdAt: now,
      },
    ],
  };
  const trashSnapshot: PlanningTrashSnapshot = { tickets: [] };
  const findSnapshot: PlanningFindTicketsSnapshot = { tickets: [sampleTicket] };
  const outlineSnapshot: PlanningKnowledgeOutlineSnapshot = { pages: [sampleOutline] };
  const page: PlanningKnowledgePage = {
    ...sampleOutline,
    currentRevision: {
      id: OTHER_ID,
      pageId: TICKET_ID,
      ordinal: 1,
      title: "Guide",
      body: "Wiki content",
      createdAt: now,
    },
  };

  expect(projectsSnapshot.projects).toHaveLength(1);
  expect(boardSnapshot.activeTickets).toHaveLength(1);
  expect(trashSnapshot.tickets).toEqual([]);
  expect(findSnapshot.tickets).toHaveLength(1);
  expect(outlineSnapshot.pages[0]).not.toHaveProperty("body");
  expect(page.currentRevision?.body).toBe("Wiki content");
});

test("planning board api and server functions expose all expected entrypoints", () => {
  expect(typeof createPlanningService).toBe("function");
  expect(typeof moveKnowledgePage).toBe("function");
  expect(typeof setKnowledgePageIcon).toBe("function");

  type PlanningServerFunctionSurface = {
    getPlanningProjects: typeof getPlanningProjects;
    getPlanningBoard: typeof getPlanningBoard;
    getPlanningTrash: typeof getPlanningTrash;
    findPlanningTickets: typeof findPlanningTickets;
    getPlanningKnowledgeOutline: typeof getPlanningKnowledgeOutline;
    getPlanningKnowledgePage: typeof getPlanningKnowledgePage;
    setProjectBackground: typeof setProjectBackground;
    createPlanningTicket: typeof createPlanningTicket;
    movePlanningTicket: typeof movePlanningTicket;
    assignPlanningTicketEpic: typeof assignPlanningTicketEpic;
    createPlanningEpic: typeof createPlanningEpic;
    updatePlanningEpic: typeof updatePlanningEpic;
    addPlanningTicketDependency: typeof addPlanningTicketDependency;
    removePlanningTicketDependency: typeof removePlanningTicketDependency;
    movePlanningKnowledgePage: typeof movePlanningKnowledgePage;
    setPlanningKnowledgePageIcon: typeof setPlanningKnowledgePageIcon;
  };
  const expectedCount: keyof PlanningServerFunctionSurface = "getPlanningProjects";
  expect(expectedCount).toBe("getPlanningProjects");
});

test.each([
  ["valid ISO timestamp", "2026-06-15T12:00:00.000Z", Date.parse("2026-06-15T12:00:00.000Z")],
  ["unparseable timestamp falls back to 0", "not-a-date", 0],
])("mapKnowledgeRevision maps JSONB revision with %s", (_label, createdAt, expectedMs) => {
  expect(
    mapKnowledgeRevision(TICKET_ID, {
      id: OTHER_ID,
      ordinal: 3,
      kind: "human",
      title: "Guide",
      body: "Body text",
      sourceCommitSha: "a".repeat(40),
      citations: [],
      generationId: null,
      createdBy: USER_ID,
      createdAt,
    }),
  ).toEqual({
    id: OTHER_ID,
    pageId: TICKET_ID,
    ordinal: 3,
    title: "Guide",
    body: "Body text",
    createdAt: expectedMs,
  });
});
