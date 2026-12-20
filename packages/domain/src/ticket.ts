import { z } from "zod";
import { desktopBackgroundKeys } from "./interface";
import { posInt, trimmed, UUID_PATTERN } from "./schema-primitives";

export type TicketState = "inbox" | "backlog" | "ready" | "in-progress" | "cancelled" | "done";

const ticketBase = {
  id: z.uuid(),
  projectId: z.uuid(),
  title: trimmed(200),
  description: z.string().max(10_000).default(""),
};
const ticketMutation = { projectId: z.uuid(), ticketId: z.uuid(), expectedVersion: posInt };

export const createTicketInput = z.strictObject({
  ...ticketBase,
  state: z.enum(["inbox", "ready"]).optional(),
});

export const projectBackgroundInput = z.strictObject({
  projectId: z.uuid(),
  desktopBackgroundKey: z.enum(desktopBackgroundKeys, {
    error: "Choose a background from the Project artwork collection",
  }),
});

export const moveTicketInput = z.strictObject({
  ...ticketMutation,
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
  .strictObject({ ...ticketBase, parentId: z.uuid().nullable().default(null) })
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
  ...ticketMutation,
  epicId: z.uuid().nullable(),
});

function walkReachable(
  edges: ReadonlyArray<readonly [string, string]>,
  start: string,
): Set<string> {
  const adj = new Map<string, string[]>();
  for (const [from, to] of edges) adj.set(from, [...(adj.get(from) ?? []), to]);
  const visited = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const id = stack.pop();
    if (!id || visited.has(id)) continue;
    visited.add(id);
    stack.push(...(adj.get(id) ?? []));
  }
  return visited;
}

export const epicFamilyIds = (
  epics: readonly { id: string; parentId?: string | null }[],
  epicId: string,
) =>
  walkReachable(
    epics.flatMap((e) => (e.parentId ? [[e.parentId, e.id] as const] : [])),
    epicId,
  );

export const ticketDependencyInput = z
  .strictObject({ ...ticketMutation, prerequisiteId: z.uuid() })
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

export const dependencyWouldCycle = (
  dependencies: readonly { ticketId: string; prerequisiteId: string }[],
  ticketId: string,
  prerequisiteId: string,
) =>
  walkReachable(
    dependencies.map((e) => [e.ticketId, e.prerequisiteId] as const),
    prerequisiteId,
  ).has(ticketId);

export const mentionText = (person: { id: string; name: string }) =>
  `[@${person.name.replace(/[\r\n[\]\\]/g, " ").trim() || "Member"}](kabiro-person:${person.id})`;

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
