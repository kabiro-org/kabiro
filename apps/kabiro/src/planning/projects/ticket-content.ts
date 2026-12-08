import type { RequirementContent } from "#domain/requirement/content";
import { requirementContentInput } from "#domain/requirement/content";
import type { RequirementRevision } from "../../coding/change/contracts";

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
