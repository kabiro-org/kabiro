import { expect, test } from "bun:test";
import { hasParentCycle } from "./schema-primitives";
import * as T from "./ticket";

const uid = () => crypto.randomUUID();

test("Ticket, Epic, Dependency, and Attention domain rules", () => {
  const [id, projectId] = [uid(), uid()];
  expect(T.createTicketInput.parse({ id, projectId, title: "  Add audit export  " }).title).toBe(
    "Add audit export",
  );
  expect([
    T.canPlanTicket("inbox", "ready"),
    T.canPlanTicket("cancelled", "inbox"),
    T.canPlanTicket("in-progress", "ready"),
  ]).toEqual([true, true, false]);

  expect(T.createEpicInput.parse({ id, projectId, title: "  Release onboarding  " })).toMatchObject(
    { title: "Release onboarding", parentId: null, description: "" },
  );
  expect(() => T.createEpicInput.parse({ id, projectId, title: "E", parentId: id })).toThrow(
    "own parent",
  );
  expect(() => T.updateEpicInput.parse({ projectId, epicId: id, expectedVersion: 1 })).toThrow(
    "planning field",
  );
  expect(() =>
    T.updateEpicInput.parse({ projectId, epicId: id, expectedVersion: 1, state: "done" }),
  ).toThrow();
  expect(
    T.assignTicketEpicInput.parse({ projectId, ticketId: id, epicId: null, expectedVersion: 1 })
      .epicId,
  ).toBeNull();
  expect(() =>
    T.assignTicketEpicInput.parse({ projectId, ticketId: id, epicId: null, expectedVersion: 0 }),
  ).toThrow();

  const epics = [
    { id: "root", parentId: null },
    { id: "child", parentId: "root" },
    { id: "leaf", parentId: "child" },
    { id: "other", parentId: null },
  ];
  expect([
    hasParentCycle(epics, "root", "leaf"),
    hasParentCycle(epics, "leaf", "root"),
    hasParentCycle(epics, "root", null),
    hasParentCycle([{ id: "a", parentId: "a" }], "other", "a"),
  ]).toEqual([true, false, false, true]);
  expect([
    [...T.epicFamilyIds(epics, "root")].sort(),
    [...T.epicFamilyIds(epics, "child")].sort(),
  ]).toEqual([
    ["child", "leaf", "root"],
    ["child", "leaf"],
  ]);

  const dIn = { projectId, ticketId: id, prerequisiteId: uid(), expectedVersion: 1 };
  expect(T.ticketDependencyInput.parse(dIn)).toEqual(dIn);
  for (const b of [{ prerequisiteId: id }, { expectedVersion: 0 }, { delivered: true }])
    expect(() => T.ticketDependencyInput.parse({ ...dIn, ...b })).toThrow();

  const deliv = {
    ticketState: "done",
    changeState: "delivered",
    verificationState: "succeeded",
    mergeState: "succeeded",
    promotionState: "succeeded",
  };
  expect([
    T.prerequisiteIsDelivered(deliv),
    T.prerequisiteIsDelivered({ ticketState: "done" }),
  ]).toEqual([true, false]);
  for (const k of Object.keys(deliv))
    expect([
      T.prerequisiteIsDelivered({ ...deliv, [k]: "cancelled" }),
      T.prerequisiteIsDelivered({ ...deliv, [k]: undefined }),
    ]).toEqual([false, false]);

  const deps = [
    { ticketId: "a", prerequisiteId: "b" },
    { ticketId: "b", prerequisiteId: "c" },
    { ticketId: "a", prerequisiteId: "d" },
  ];
  expect([
    T.dependencyWouldCycle(deps, "c", "a"),
    T.dependencyWouldCycle(deps, "b", "a"),
    T.dependencyWouldCycle(deps, "a", "a"),
    T.dependencyWouldCycle(deps, "d", "c"),
    T.dependencyWouldCycle(deps, "e", "a"),
    T.dependencyWouldCycle([...deps, { ticketId: "c", prerequisiteId: "b" }], "e", "a"),
  ]).toEqual([true, true, true, false, false, false]);

  const person = { id: "10000000-0000-4000-8000-000000000001", name: "Lee [Product]" };
  const tok = T.mentionText(person);
  expect([tok, T.mentionedPeople(`${tok} ${tok}`)]).toEqual([
    `[@Lee  Product](kabiro-person:${person.id})`,
    [person.id],
  ]);
  for (const s of [
    `\`${tok}\`\n\`\`\`md\n${tok}\n\`\`\``,
    `\\${tok}`,
    "[@Lee](javascript:alert(1)) @Lee",
  ])
    expect(T.mentionedPeople(s)).toEqual([]);
});
