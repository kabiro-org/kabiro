import type { desktopBackgroundKeys } from "#domain/interface";
import {
  type RequirementContent,
  requirementContentInput,
  ticketDocumentInput,
} from "#domain/requirement";
import type { PlanningEpic } from "../board/contracts";

export type Epic = Pick<PlanningEpic, "id" | "projectId" | "parentId" | "title" | "description">;

export type ProjectSummary = {
  id: string;
  slug: string;
  name: string;
  desktopBackgroundKey: (typeof desktopBackgroundKeys)[number];
  repositoryUrl: string;
  defaultBranch: string;
  actorTemplatePath: string;
  createdAt: number | string;
};

export function requirementContent(
  raw?: string | null,
  allowDraft = false,
): RequirementContent | undefined {
  if (!raw) return undefined;
  try {
    const schema = allowDraft ? ticketDocumentInput.shape.requirement : requirementContentInput;
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? (parsed.data ?? undefined) : undefined;
  } catch {
    return undefined;
  }
}

export function ticketReference(ticketID: string) {
  return `TCK-${ticketID.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
}
