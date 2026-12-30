import { z } from "zod";
import { desktopBackgroundKeys } from "./interface";
import { trimmed, UUID_PATTERN } from "./schema-primitives";

export type TicketState = "inbox" | "backlog" | "ready" | "in-progress" | "cancelled" | "done";
export type EpicRunState = "idle" | "running" | "paused";

const ticketBase = {
  id: z.uuid(),
  projectId: z.uuid(),
  title: trimmed(200),
  description: z.string().max(10_000).default(""),
};
const ticketMutation = { projectId: z.uuid(), ticketId: z.uuid() };

export const createTicketInput = z.strictObject({
  ...ticketBase,
  state: z.enum(["inbox", "ready"]).optional(),
  conversationId: z.uuid().optional(),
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
  current === "in-progress" || current === "done"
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
  const [visited, stack] = [new Set<string>(), [start]];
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

export const epicRunInput = z.strictObject({
  projectId: z.uuid(),
  epicId: z.uuid(),
  action: z.enum(["start", "pause"]),
});

export type EpicWave<T> = {
  readonly index: number;
  readonly tickets: readonly T[];
};

/**
 * Partitions an Epic's tickets into topological execution Waves based on
 * intra-Epic prerequisites. Wave 1 has no intra-Epic prerequisites; Wave N depends
 * only on Waves < N. Delivered prerequisites do not delay downstream waves.
 */
export function computeEpicWaves<T extends { readonly id: string; readonly state?: TicketState }>(
  tickets: readonly T[],
  dependencies: readonly { readonly ticketId: string; readonly prerequisiteId: string }[],
): EpicWave<T>[] {
  if (!tickets.length) return [];
  const memberIds = new Set(tickets.map((t) => t.id));
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const prereqs = new Map<string, string[]>();
  for (const t of tickets) prereqs.set(t.id, []);
  for (const edge of dependencies) {
    if (!memberIds.has(edge.ticketId) || !memberIds.has(edge.prerequisiteId)) continue;
    prereqs.get(edge.ticketId)?.push(edge.prerequisiteId);
  }
  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 1;
    visiting.add(id);
    let maxParent = 0;
    for (const p of prereqs.get(id) ?? []) {
      const pState = byId.get(p)?.state;
      if (pState === "cancelled" || pState === "done") continue;
      maxParent = Math.max(maxParent, depthOf(p));
    }
    visiting.delete(id);
    const wave = maxParent + 1;
    memo.set(id, wave);
    return wave;
  };
  const buckets = new Map<number, T[]>();
  for (const t of tickets) {
    const w = depthOf(t.id);
    const list = buckets.get(w);
    if (list) list.push(t);
    else buckets.set(w, [t]);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, list]) => ({ index, tickets: list }));
}

export type PrerequisiteView = {
  id: string;
  title: string;
  state: TicketState;
  delivered: boolean;
};

export const prerequisiteIsDelivered = (input: {
  ticketState: string;
  deliveryState?: string | null | undefined;
}) => input.ticketState === "done" && input.deliveryState === "delivered";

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

const MENTION_RE = new RegExp(`\\[@[^\\]\\n]+\\]\\(kabiro-person:(${UUID_PATTERN})\\)`, "gi");
export function mentionedPeople(body: string): string[] {
  const prose = body
    .replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, "$1")
    .replace(/(`+)[\s\S]*?\1/g, "")
    .replace(/\\./g, "");
  return [
    ...new Set([...prose.matchAll(MENTION_RE)].flatMap((m) => (m[1] ? [m[1].toLowerCase()] : []))),
  ];
}
