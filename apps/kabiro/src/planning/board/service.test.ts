import { expect, test } from "bun:test";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  knowledgePageIconInput,
  moveKnowledgePageInput,
  moveTicketInput,
  planningBoardQueryInput,
  planningKnowledgePageQueryInput,
  planningTrashQueryInput,
  projectBackgroundInput,
  ticketDependencyInput,
  updateEpicInput,
} from "./contracts";

const [P, T, O] = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
];

test("planning contract validators accept valid inputs and reject invalid ones", () => {
  expect([
    projectBackgroundInput.parse({ projectId: P, desktopBackgroundKey: "gulf-of-marseille" }),
    createTicketInput.parse({ id: T, projectId: P, title: "  Ship  " }),
    moveTicketInput.parse({ projectId: P, ticketId: T, expectedVersion: 2, state: "ready" }),
    assignTicketEpicInput.parse({ projectId: P, ticketId: T, expectedVersion: 1, epicId: null }),
    createEpicInput.parse({ id: O, projectId: P, title: "Release" }),
    updateEpicInput.parse({ projectId: P, epicId: O, expectedVersion: 1, parentId: null }),
    ticketDependencyInput.parse({
      projectId: P,
      ticketId: T,
      prerequisiteId: O,
      expectedVersion: 1,
    }),
    moveKnowledgePageInput.parse({
      projectId: P,
      pageId: T,
      expectedVersion: 1,
      parentId: null,
      beforeId: null,
    }),
    knowledgePageIconInput.parse({ projectId: P, pageId: T, expectedVersion: 2, icon: "home" }),
    planningBoardQueryInput.parse({ projectId: P }),
    planningTrashQueryInput.parse({ projectId: P }),
    planningKnowledgePageQueryInput.parse({ projectId: P, pageId: T }),
  ]).toMatchObject([
    { desktopBackgroundKey: "gulf-of-marseille" },
    { title: "Ship", description: "" },
    { state: "ready" },
    { epicId: null },
    { title: "Release", parentId: null },
    { parentId: null },
    { prerequisiteId: O },
    { beforeId: null },
    { icon: "home" },
    { activeLimit: 201, historyLimit: 51 },
    { limit: 51 },
    { pageId: T },
  ]);

  for (const [fn, msg] of [
    [
      () => projectBackgroundInput.parse({ projectId: P, desktopBackgroundKey: "bad" }),
      "Project artwork collection",
    ],
    [
      () =>
        moveTicketInput.parse({
          projectId: P,
          ticketId: T,
          expectedVersion: 1,
          state: "in-progress",
        }),
      "unsupported",
    ],
    [
      () =>
        ticketDependencyInput.parse({
          projectId: P,
          ticketId: T,
          prerequisiteId: T,
          expectedVersion: 1,
        }),
      "depend on itself",
    ],
    [
      () => createEpicInput.parse({ id: O, projectId: P, title: "Self", parentId: O }),
      "own parent",
    ],
    [
      () => updateEpicInput.parse({ projectId: P, epicId: O, expectedVersion: 1 }),
      "change a planning field",
    ],
  ] as const)
    expect(fn).toThrow(msg);
});
