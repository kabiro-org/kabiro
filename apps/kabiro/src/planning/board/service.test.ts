import { expect, test } from "bun:test";
import type { z } from "zod";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  knowledgePageIconInput,
  moveKnowledgePageInput,
  moveTicketInput,
  type PlanningTrashSnapshot,
  parseTicketSearchTokens,
  planningBoardQueryInput,
  planningFindTicketsQueryInput,
  planningKnowledgePageQueryInput,
  planningTrashQueryInput,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
} from "./contracts";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const TICKET_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_ID = "33333333-3333-4333-8333-333333333333";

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
  const words = Array.from({ length: 16 }, (_, i) => `word${i}`).join(" ");
  expect(parseTicketSearchTokens(words)).toHaveLength(12);
  const emptyTrash: PlanningTrashSnapshot = { tickets: [] };
  expect(emptyTrash.tickets).toEqual([]);
});

test.each<readonly [string, z.ZodType, unknown, Record<string, unknown>]>([
  [
    "projectBackgroundInput",
    projectBackgroundInput,
    { projectId: PROJECT_ID, desktopBackgroundKey: "gulf-of-marseille" },
    { projectId: PROJECT_ID, desktopBackgroundKey: "gulf-of-marseille" },
  ],
  [
    "createTicketInput trims & defaults",
    createTicketInput,
    { id: TICKET_ID, projectId: PROJECT_ID, title: "  Ship board  " },
    { id: TICKET_ID, projectId: PROJECT_ID, title: "Ship board", description: "" },
  ],
  [
    "moveTicketInput",
    moveTicketInput,
    { projectId: PROJECT_ID, ticketId: TICKET_ID, expectedVersion: 2, state: "ready" },
    { projectId: PROJECT_ID, ticketId: TICKET_ID, expectedVersion: 2, state: "ready" },
  ],
  [
    "assignTicketEpicInput",
    assignTicketEpicInput,
    { projectId: PROJECT_ID, ticketId: TICKET_ID, expectedVersion: 1, epicId: null },
    { projectId: PROJECT_ID, ticketId: TICKET_ID, expectedVersion: 1, epicId: null },
  ],
  [
    "createEpicInput defaults",
    createEpicInput,
    { id: OTHER_ID, projectId: PROJECT_ID, title: "Release" },
    { id: OTHER_ID, projectId: PROJECT_ID, title: "Release", description: "", parentId: null },
  ],
  [
    "updateEpicInput",
    updateEpicInput,
    { projectId: PROJECT_ID, epicId: OTHER_ID, expectedVersion: 1, parentId: null },
    { projectId: PROJECT_ID, epicId: OTHER_ID, expectedVersion: 1, parentId: null },
  ],
  [
    "ticketDependencyInput",
    ticketDependencyInput,
    { projectId: PROJECT_ID, ticketId: TICKET_ID, prerequisiteId: OTHER_ID, expectedVersion: 1 },
    { projectId: PROJECT_ID, ticketId: TICKET_ID, prerequisiteId: OTHER_ID, expectedVersion: 1 },
  ],
  [
    "moveKnowledgePageInput",
    moveKnowledgePageInput,
    {
      projectId: PROJECT_ID,
      pageId: TICKET_ID,
      expectedVersion: 1,
      parentId: null,
      beforeId: null,
    },
    {
      projectId: PROJECT_ID,
      pageId: TICKET_ID,
      expectedVersion: 1,
      parentId: null,
      beforeId: null,
    },
  ],
  [
    "knowledgePageIconInput",
    knowledgePageIconInput,
    { projectId: PROJECT_ID, pageId: TICKET_ID, expectedVersion: 2, icon: "home" },
    { projectId: PROJECT_ID, pageId: TICKET_ID, expectedVersion: 2, icon: "home" },
  ],
  [
    "planningBoardQueryInput defaults",
    planningBoardQueryInput,
    { projectId: PROJECT_ID },
    { projectId: PROJECT_ID, activeLimit: 201, historyLimit: 51 },
  ],
  [
    "planningTrashQueryInput defaults",
    planningTrashQueryInput,
    { projectId: PROJECT_ID },
    { projectId: PROJECT_ID, limit: 51 },
  ],
  [
    "planningFindTicketsQueryInput",
    planningFindTicketsQueryInput,
    { projectId: PROJECT_ID, text: "abc" },
    { projectId: PROJECT_ID, text: "abc" },
  ],
  [
    "planningKnowledgePageQueryInput",
    planningKnowledgePageQueryInput,
    { projectId: PROJECT_ID, pageId: TICKET_ID },
    { projectId: PROJECT_ID, pageId: TICKET_ID },
  ],
])("planning validator accepts %s", (_label, schema, input, expected) => {
  expect(schema.parse(input)).toEqual(expected);
});

test.each<readonly [string, z.ZodType, unknown, string]>([
  [
    "unknown background art",
    projectBackgroundInput,
    { projectId: PROJECT_ID, desktopBackgroundKey: "https://example.invalid/art.jpg" },
    "Choose a background from the Project artwork collection",
  ],
  [
    "non-planning ticket state",
    moveTicketInput,
    { projectId: PROJECT_ID, ticketId: TICKET_ID, expectedVersion: 1, state: "in-progress" },
    "Ticket planning state is unsupported",
  ],
  [
    "self-dependency",
    ticketDependencyInput,
    { projectId: PROJECT_ID, ticketId: TICKET_ID, prerequisiteId: TICKET_ID, expectedVersion: 1 },
    "A Ticket cannot depend on itself",
  ],
  [
    "self-parent epic",
    createEpicInput,
    { id: OTHER_ID, projectId: PROJECT_ID, title: "Self", parentId: OTHER_ID },
    "An Epic cannot be its own parent",
  ],
  [
    "empty epic update",
    updateEpicInput,
    { projectId: PROJECT_ID, epicId: OTHER_ID, expectedVersion: 1 },
    "An Epic update must change a planning field",
  ],
])("planning validator rejects %s", (_label, schema, input, expectedMessage) => {
  expect(() => schema.parse(input)).toThrow(expectedMessage);
});
