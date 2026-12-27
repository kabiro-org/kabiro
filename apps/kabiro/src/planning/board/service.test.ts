import { expect, test } from "bun:test";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  moveKnowledgePageInput,
  moveTicketInput,
  planningBoardQueryInput,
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
    moveTicketInput.parse({ projectId: P, ticketId: T, state: "ready" }),
    assignTicketEpicInput.parse({ projectId: P, ticketId: T, epicId: null }),
    createEpicInput.parse({ id: O, projectId: P, title: "Release" }),
    updateEpicInput.parse({ projectId: P, epicId: O, parentId: null }),
    ticketDependencyInput.parse({
      projectId: P,
      ticketId: T,
      prerequisiteId: O,
    }),
    moveKnowledgePageInput.parse({
      projectId: P,
      pageId: T,
      parentId: null,
      beforeId: null,
    }),
    planningBoardQueryInput.parse({ projectId: P }),
    planningTrashQueryInput.parse({ projectId: P }),
  ]).toMatchObject([
    { desktopBackgroundKey: "gulf-of-marseille" },
    { title: "Ship", description: "" },
    { state: "ready" },
    { epicId: null },
    { title: "Release", parentId: null },
    { parentId: null },
    { prerequisiteId: O },
    { beforeId: null },
    { activeLimit: 201, historyLimit: 51 },
    { limit: 51 },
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
        }),
      "depend on itself",
    ],
    [
      () => createEpicInput.parse({ id: O, projectId: P, title: "Self", parentId: O }),
      "own parent",
    ],
    [() => updateEpicInput.parse({ projectId: P, epicId: O }), "change a planning field"],
  ] as const)
    expect(fn).toThrow(msg);
});
