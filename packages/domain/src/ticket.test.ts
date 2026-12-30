import { expect, test } from "bun:test";
import { hasParentCycle } from "./schema-primitives";
import * as T from "./ticket";

test.each(["inbox", "backlog", "ready", "in-progress", "cancelled", "done"] as const)(
  "completed Tickets cannot move to %s",
  (state) => {
    expect(T.canPlanTicket("done", state)).toBe(false);
  },
);

test("Ticket planning transitions, Epic/Dependency cycles, and safe Mention extraction", () => {
  expect([
    T.canPlanTicket("inbox", "ready"),
    T.canPlanTicket("cancelled", "inbox"),
    T.canPlanTicket("in-progress", "ready"),
    T.prerequisiteIsDelivered({ ticketState: "done", deliveryState: "delivered" }),
    T.prerequisiteIsDelivered({ ticketState: "done", deliveryState: "delivering" }),
  ]).toEqual([true, true, false, true, false]);

  const epics = [
    { id: "root", parentId: null },
    { id: "child", parentId: "root" },
    { id: "leaf", parentId: "child" },
  ];
  expect([
    hasParentCycle(epics, "root", "leaf"),
    hasParentCycle(epics, "leaf", "root"),
    [...T.epicFamilyIds(epics, "root")].sort(),
  ]).toEqual([true, false, ["child", "leaf", "root"]]);

  const deps = [
    { ticketId: "a", prerequisiteId: "b" },
    { ticketId: "b", prerequisiteId: "c" },
  ];
  expect([
    T.dependencyWouldCycle(deps, "c", "a"),
    T.dependencyWouldCycle(deps, "a", "a"),
    T.dependencyWouldCycle(deps, "d", "a"),
  ]).toEqual([true, true, false]);

  const person = { id: "10000000-0000-4000-8000-000000000001", name: "Lee [Product]" };
  const tok = T.mentionText(person);
  expect(T.mentionedPeople(`${tok} ${tok}`)).toEqual([person.id]);
  for (const s of [
    `\`${tok}\`\n\`\`\`md\n${tok}\n\`\`\``,
    `\\${tok}`,
    "[@Lee](javascript:alert(1)) @Lee",
  ])
    expect(T.mentionedPeople(s)).toEqual([]);
});
