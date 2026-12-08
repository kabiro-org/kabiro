import { expect, test } from "bun:test";
import { mentionedPeople, mentionText, receivesAttention } from "./attention";
import { dependencyWouldCycle, prerequisiteIsDelivered, ticketDependencyInput } from "./dependency";
import {
  assignTicketEpicInput,
  createEpicInput,
  epicFamilyIds,
  epicParentWouldCycle,
  updateEpicInput,
} from "./epic";
import { canPlanTicket, createTicketInput } from "./ticket";

const uid = () => crypto.randomUUID();

test("Ticket, Epic, Dependency, and Attention domain rules", () => {
  const t = createTicketInput.parse({ id: uid(), projectId: uid(), title: "  Add audit export  " });
  expect(t.title).toBe("Add audit export");
  expect([
    canPlanTicket("inbox", "ready"),
    canPlanTicket("cancelled", "inbox"),
    canPlanTicket("in-progress", "ready"),
  ]).toEqual([true, true, false]);

  const [id, projectId] = [uid(), uid()];
  const created = createEpicInput.parse({ id, projectId, title: "  Release onboarding  " });
  expect(created).toMatchObject({ title: "Release onboarding", parentId: null, description: "" });
  expect(() => createEpicInput.parse({ id, projectId, title: "E", parentId: id })).toThrow(
    "own parent",
  );
  expect(() => updateEpicInput.parse({ projectId, epicId: id, expectedVersion: 1 })).toThrow(
    "planning field",
  );
  expect(() =>
    updateEpicInput.parse({ projectId, epicId: id, expectedVersion: 1, state: "done" }),
  ).toThrow();
  const aBase = { projectId, ticketId: id, epicId: null };
  expect(assignTicketEpicInput.parse({ ...aBase, expectedVersion: 1 }).epicId).toBeNull();
  expect(() => assignTicketEpicInput.parse({ ...aBase, expectedVersion: 0 })).toThrow();

  const epics = [
    { id: "root", parentId: null },
    { id: "child", parentId: "root" },
    { id: "leaf", parentId: "child" },
    { id: "other", parentId: null },
  ];
  expect([
    epicParentWouldCycle(epics, "root", "leaf"),
    epicParentWouldCycle(epics, "leaf", "root"),
    epicParentWouldCycle(epics, "root", null),
    epicParentWouldCycle([{ id: "a", parentId: "a" }], "other", "a"),
  ]).toEqual([true, false, false, true]);
  expect([...epicFamilyIds(epics, "root")].sort()).toEqual(["child", "leaf", "root"]);
  expect([...epicFamilyIds(epics, "child")].sort()).toEqual(["child", "leaf"]);

  const dIn = { projectId: uid(), ticketId: uid(), prerequisiteId: uid(), expectedVersion: 1 };
  expect(ticketDependencyInput.parse(dIn)).toEqual(dIn);
  for (const b of [{ prerequisiteId: dIn.ticketId }, { expectedVersion: 0 }, { delivered: true }])
    expect(() => ticketDependencyInput.parse({ ...dIn, ...b })).toThrow();

  const deliv = {
    ticketState: "done",
    changeState: "delivered",
    verificationState: "succeeded",
    mergeState: "succeeded",
    promotionState: "succeeded",
  };
  expect([
    prerequisiteIsDelivered(deliv),
    prerequisiteIsDelivered({ ticketState: "done" }),
  ]).toEqual([true, false]);
  for (const k of Object.keys(deliv)) {
    expect(prerequisiteIsDelivered({ ...deliv, [k]: "cancelled" })).toBe(false);
    expect(prerequisiteIsDelivered({ ...deliv, [k]: undefined })).toBe(false);
  }
  const deps = [
    { ticketId: "a", prerequisiteId: "b" },
    { ticketId: "b", prerequisiteId: "c" },
    { ticketId: "a", prerequisiteId: "d" },
  ];
  expect([
    dependencyWouldCycle(deps, "c", "a"),
    dependencyWouldCycle(deps, "b", "a"),
    dependencyWouldCycle(deps, "a", "a"),
    dependencyWouldCycle(deps, "d", "c"),
    dependencyWouldCycle(deps, "e", "a"),
    dependencyWouldCycle([...deps, { ticketId: "c", prerequisiteId: "b" }], "e", "a"),
  ]).toEqual([true, true, true, false, false, false]);

  const c = { id: "c", develop: false, manage: false };
  const d = { id: "d", develop: true, manage: false };
  const p = { id: "p", develop: true, manage: false };
  const att = receivesAttention;
  expect([
    att({ viewer: d, responsible: p, capability: "develop" }),
    att({ viewer: p, responsible: p, capability: "develop" }),
    att({ viewer: c, responsible: c, capability: "develop" }),
    att({ viewer: d, responsible: c, capability: "develop" }),
    att({ viewer: c, capability: "contribute" }),
    att({ viewer: d, capability: "manage" }),
    att({ viewer: d, responsible: d, capability: "develop", addressedTo: p.id }),
    att({ viewer: c, responsible: c, capability: "develop", authorID: c.id }),
  ]).toEqual([false, true, false, true, true, false, false, true]);

  const person = { id: "10000000-0000-4000-8000-000000000001", name: "Lee [Product]" };
  const tok = mentionText(person);
  expect(tok).toBe(`[@Lee  Product](kabiro-person:${person.id})`);
  expect(mentionedPeople(`${tok} ${tok}`)).toEqual([person.id]);
  for (const s of [
    `\`${tok}\`\n\`\`\`md\n${tok}\n\`\`\``,
    `\\${tok}`,
    "[@Lee](javascript:alert(1)) @Lee",
  ])
    expect(mentionedPeople(s)).toEqual([]);
});
