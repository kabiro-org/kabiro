import { z } from "zod";
import { desktopBackgroundKeys } from "./interface";
import { posInt, trimmed, UUID_PATTERN } from "./schema-primitives";

export type TicketState = "inbox" | "backlog" | "ready" | "in-progress" | "cancelled" | "done";

export const createTicketInput = z.strictObject({
  id: z.uuid(),
  projectId: z.uuid(),
  title: trimmed(200),
  description: z.string().max(10_000).default(""),
  state: z.enum(["inbox", "ready"]).optional(),
});

export const projectBackgroundInput = z.strictObject({
  projectId: z.uuid(),
  desktopBackgroundKey: z.enum(desktopBackgroundKeys, {
    error: "Choose a background from the Project artwork collection",
  }),
});

export const moveTicketInput = z.strictObject({
  projectId: z.uuid(),
  ticketId: z.uuid(),
  expectedVersion: posInt,
  state: z.enum(["inbox", "backlog", "ready", "cancelled"], {
    error: "Ticket planning state is unsupported",
  }),
});

export const canPlanTicket = (current: TicketState, next: TicketState) =>
  current === "in-progress"
    ? false
    : current === "cancelled"
      ? next === "inbox"
      : next !== "in-progress";

export const createEpicInput = z
  .strictObject({
    id: z.uuid(),
    projectId: z.uuid(),
    title: trimmed(200),
    description: z.string().max(10_000).default(""),
    parentId: z.uuid().nullable().default(null),
  })
  .refine((v) => v.id !== v.parentId, "An Epic cannot be its own parent");

export const updateEpicInput = z
  .strictObject({
    projectId: z.uuid(),
    epicId: z.uuid(),
    expectedVersion: posInt,
    title: trimmed(200).optional(),
    description: z.string().max(10_000).optional(),
    parentId: z.uuid().nullable().optional(),
  })
  .refine((v) => v.epicId !== v.parentId, "An Epic cannot be its own parent")
  .refine(
    (v) => v.title !== undefined || v.description !== undefined || v.parentId !== undefined,
    "An Epic update must change a planning field",
  );

export const assignTicketEpicInput = z.strictObject({
  projectId: z.uuid(),
  ticketId: z.uuid(),
  expectedVersion: posInt,
  epicId: z.uuid().nullable(),
});

export function epicFamilyIds(
  epics: readonly { id: string; parentId?: string | null }[],
  epicId: string,
) {
  const children = new Map<string, string[]>();
  for (const e of epics)
    if (e.parentId) children.set(e.parentId, [...(children.get(e.parentId) ?? []), e.id]);
  const family = new Set<string>();
  const stack = [epicId];
  while (stack.length) {
    const id = stack.pop();
    if (!id || family.has(id)) continue;
    family.add(id);
    stack.push(...(children.get(id) ?? []));
  }
  return family;
}

export const ticketDependencyInput = z
  .strictObject({
    projectId: z.uuid(),
    ticketId: z.uuid(),
    prerequisiteId: z.uuid(),
    expectedVersion: posInt,
  })
  .refine((v) => v.ticketId !== v.prerequisiteId, "A Ticket cannot depend on itself");

export type PrerequisiteView = {
  id: string;
  title: string;
  state: TicketState;
  delivered: boolean;
};

export const prerequisiteIsDelivered = (input: {
  ticketState: string;
  changeState?: string | undefined;
  verificationState?: string | undefined;
  mergeState?: string | undefined;
  promotionState?: string | undefined;
}) =>
  input.ticketState === "done" &&
  input.changeState === "delivered" &&
  input.verificationState === "succeeded" &&
  input.mergeState === "succeeded" &&
  input.promotionState === "succeeded";

export function dependencyWouldCycle(
  dependencies: readonly { ticketId: string; prerequisiteId: string }[],
  ticketId: string,
  prerequisiteId: string,
) {
  const adj = new Map<string, string[]>();
  for (const e of dependencies)
    adj.set(e.ticketId, [...(adj.get(e.ticketId) ?? []), e.prerequisiteId]);
  const visited = new Set<string>();
  const stack = [prerequisiteId];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === ticketId) return true;
    if (!cur || visited.has(cur)) continue;
    visited.add(cur);
    stack.push(...(adj.get(cur) ?? []));
  }
  return false;
}

export type AttentionCapability = "contribute" | "develop" | "manage";
export type AttentionMember = { id: string; develop: boolean; manage: boolean };

export function receivesAttention(input: {
  viewer: AttentionMember;
  responsible?: AttentionMember | undefined;
  capability: AttentionCapability;
  addressedTo?: string | null | undefined;
  authorID?: string | null | undefined;
}) {
  const eligible = (m: AttentionMember) =>
    input.capability === "contribute" ||
    (input.capability === "develop" && (m.develop || m.id === input.authorID)) ||
    (input.capability === "manage" && m.manage);
  if (!eligible(input.viewer)) return false;
  if (input.addressedTo) return input.viewer.id === input.addressedTo;
  return input.responsible && eligible(input.responsible)
    ? input.viewer.id === input.responsible.id
    : true;
}

export function mentionText(person: { id: string; name: string }) {
  const label = person.name.replace(/[\r\n[\]\\]/g, " ").trim() || "Member";
  return `[@${label}](kabiro-person:${person.id})`;
}

export function mentionedPeople(body: string): string[] {
  const prose = body
    .replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, "$1")
    .replace(/(`+)[\s\S]*?\1/g, "")
    .replace(/\\./g, "");
  return [
    ...new Set(
      [
        ...prose.matchAll(
          new RegExp(`\\[@[^\\]\\n]+\\]\\(kabiro-person:(${UUID_PATTERN})\\)`, "gi"),
        ),
      ].flatMap((m) => (m[1] ? [m[1].toLowerCase()] : [])),
    ),
  ];
}
