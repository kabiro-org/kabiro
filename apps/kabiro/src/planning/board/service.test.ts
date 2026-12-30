import { expect, test } from "bun:test";
import { synthesizeRequirementFromTicket } from "#domain/requirement";
import { computeEpicWaves } from "#domain/ticket";
import {
  assignTicketEpicInput,
  createEpicInput,
  createTicketInput,
  epicRunInput,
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

  expect(epicRunInput.parse({ projectId: P, epicId: O, action: "start" })).toEqual({
    projectId: P,
    epicId: O,
    action: "start",
  });
});

test("computeEpicWaves partitions a dependency DAG into topological waves", () => {
  const waves = computeEpicWaves(
    [
      { id: "a", state: "ready" },
      { id: "b", state: "ready" },
      { id: "c", state: "ready" },
      { id: "d", state: "ready" },
    ],
    [
      { ticketId: "c", prerequisiteId: "a" },
      { ticketId: "d", prerequisiteId: "b" },
      { ticketId: "d", prerequisiteId: "c" },
    ],
  );
  expect(waves.map((w) => [w.index, w.tickets.map((t) => t.id)])).toEqual([
    [1, ["a", "b"]],
    [2, ["c"]],
    [3, ["d"]],
  ]);
  const afterDone = computeEpicWaves(
    [
      { id: "a", state: "done" },
      { id: "c", state: "ready" },
    ],
    [{ ticketId: "c", prerequisiteId: "a" }],
  );
  expect(afterDone.map((w) => [w.index, w.tickets.map((t) => t.id)])).toEqual([[1, ["a", "c"]]]);
});

test.each([
  ["Fix button", "Short", false],
  ["Improve UX", "We should make this better at some point.", false],
  [
    "Add keyboard shortcut",
    "Support Cmd+K to open the command palette from any board or ticket screen, focusing the search input immediately.",
    true,
  ],
  [
    "Queue UI",
    "Show queue position on cards.\n- Render Queue #N pill on queued cards\n- Hide pill after delivery",
    true,
  ],
] as const)("synthesizeRequirementFromTicket(%s) => %s", (title, description, ok) => {
  const res = synthesizeRequirementFromTicket(title, description);
  expect(Boolean(res)).toBe(ok);
  if (res) expect(res.requirement.acceptanceCriteria.length).toBeGreaterThanOrEqual(1);
});
