import { z } from "zod";
import { hasParentCycle, posInt, trimmed } from "../schema-primitives";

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

export const epicParentWouldCycle = (
  epics: readonly { id: string; parentId?: string | null }[],
  epicId: string,
  parentId: string | null,
) => hasParentCycle(epics, epicId, parentId);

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
