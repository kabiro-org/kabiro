import { z } from "zod";
import { desktopBackgroundKeys } from "#domain/interface";
import { type RequirementContent, requirementContentInput } from "#domain/requirement";
import type { RequirementRevision } from "../../coding/change/contracts";
import type { PlanningEpic } from "../board/contracts";

export type Epic = Pick<
  PlanningEpic,
  "id" | "projectId" | "parentId" | "title" | "description" | "version"
>;

export const projectSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  desktopBackgroundKey: z.enum(desktopBackgroundKeys),
  repositoryUrl: z.string(),
  defaultBranch: z.string(),
  actorTemplatePath: z.string(),
  createdAt: z.union([z.number(), z.string()]),
});

export type ProjectSummary = z.infer<typeof projectSchema>;

export function requirementContent(revision?: RequirementRevision): RequirementContent | undefined {
  if (!revision) return undefined;
  try {
    const parsed = requirementContentInput.safeParse(JSON.parse(revision.canonicalContent));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function ticketReference(ticketID: string) {
  return `TCK-${ticketID.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
}
