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

export function canPlanTicket(current: TicketState, next: TicketState) {
  if (current === "in-progress") return false;
  if (current === "cancelled") return next === "inbox";
  return next !== "in-progress";
}

export const createEpicInput = z
  .strictObject({
    id: z.uuid(),
    projectId: z.uuid(),
    title: trimmed(200),
    description: z.string().max(10_000).default(""),
    parentId: z.uuid().nullable().default(null),
  })
  .refine((value) => value.id !== value.parentId, "An Epic cannot be its own parent");

export const updateEpicInput = z
  .strictObject({
    projectId: z.uuid(),
    epicId: z.uuid(),
    expectedVersion: posInt,
    title: trimmed(200).optional(),
    description: z.string().max(10_000).optional(),
    parentId: z.uuid().nullable().optional(),
  })
  .refine((value) => value.epicId !== value.parentId, "An Epic cannot be its own parent")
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
  for (const epic of epics) {
    if (epic.parentId)
      children.set(epic.parentId, [...(children.get(epic.parentId) ?? []), epic.id]);
  }
  const family = new Set<string>();
  const remaining = [epicId];
  while (remaining.length) {
    const id = remaining.pop();
    if (!id || family.has(id)) continue;
    family.add(id);
    remaining.push(...(children.get(id) ?? []));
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
  .refine((value) => value.ticketId !== value.prerequisiteId, "A Ticket cannot depend on itself");

type TicketDependency = { ticketId: string; prerequisiteId: string };

export type PrerequisiteView = {
  id: string;
  title: string;
  state: "inbox" | "backlog" | "ready" | "in-progress" | "cancelled" | "done";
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
  dependencies: readonly TicketDependency[],
  ticketId: string,
  prerequisiteId: string,
) {
  const prerequisites = new Map<string, string[]>();
  for (const edge of dependencies) {
    prerequisites.set(edge.ticketId, [
      ...(prerequisites.get(edge.ticketId) ?? []),
      edge.prerequisiteId,
    ]);
  }
  const visited = new Set<string>();
  const remaining = [prerequisiteId];
  while (remaining.length) {
    const current = remaining.pop();
    if (current === ticketId) return true;
    if (!current || visited.has(current)) continue;
    visited.add(current);
    remaining.push(...(prerequisites.get(current) ?? []));
  }
  return false;
}

export type AttentionCapability = "contribute" | "develop" | "manage";

export type AttentionMember = {
  id: string;
  develop: boolean;
  manage: boolean;
};

// Responsibility coordinates a Ticket. It neither grants authority nor changes
// the admitted Agent commissioner, current writer, or decision's actual addressee.
export function receivesAttention(input: {
  viewer: AttentionMember;
  responsible?: AttentionMember | undefined;
  capability: AttentionCapability;
  addressedTo?: string | null | undefined;
  authorID?: string | null | undefined;
}) {
  const eligible = (member: AttentionMember) =>
    input.capability === "contribute" ||
    (input.capability === "develop" && (member.develop || member.id === input.authorID)) ||
    (input.capability === "manage" && member.manage);
  if (!eligible(input.viewer)) return false;
  if (input.addressedTo) return input.viewer.id === input.addressedTo;
  if (input.responsible && eligible(input.responsible))
    return input.viewer.id === input.responsible.id;
  return true;
}

export function mentionText(person: { id: string; name: string }) {
  const label = person.name.replace(/[\r\n[\]\\]/g, " ").trim() || "Member";
  return `[@${label}](kabiro-person:${person.id})`;
}

export function mentionedPeople(body: string): string[] {
  // Literal examples and escaped markup are not addressed messages.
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
      ].flatMap((match) => (match[1] ? [match[1].toLowerCase()] : [])),
    ),
  ];
}
