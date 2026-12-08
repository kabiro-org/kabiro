import { z } from "zod";
import { nonNegInt, resolveScopedChoice } from "../schema-primitives";
import { libraryCoverState } from "./library-covers";
import { skillContentInput, skillRevisionInput, skillRoleInput } from "./skills";

export const skillScopeInput = z.enum(["system", "project", "personal"]);
export type SkillScope = z.infer<typeof skillScopeInput>;
const choiceState = z.enum(["inherit", "enable", "disable", "required"]);

export const skillLibrarySaveInput = z.strictObject({
  libraryId: z.uuid(),
  revisionId: z.uuid(),
  expectedRevision: nonNegInt,
  scope: skillScopeInput,
  projectId: z.uuid().optional(),
  content: skillContentInput,
});
export const skillChoiceInput = z.strictObject({
  libraryId: z.uuid(),
  scope: skillScopeInput,
  projectId: z.uuid().optional(),
  role: skillRoleInput,
  state: choiceState,
  revisionId: z.uuid().optional(),
  expectedVersion: nonNegInt,
});
export const skillChoiceView = z.object({
  libraryId: z.uuid(),
  scope: skillScopeInput,
  role: skillRoleInput,
  state: choiceState,
  revisionId: z.uuid(),
  version: z.number(),
});
export type LibraryChoice = z.infer<typeof skillChoiceView>;

const libraryEntryInput = z.object({
  id: z.uuid(),
  scope: skillScopeInput,
  ownerId: z.uuid().nullable(),
  projectId: z.uuid().nullable(),
  revisions: z.array(skillRevisionInput),
  editable: z.boolean(),
  cover: libraryCoverState.nullable().optional(),
});
export type SkillLibraryEntry = z.infer<typeof libraryEntryInput>;
export const skillLibraryView = z.object({
  sharedVersions: z.array(skillRevisionInput),
  entries: z.array(libraryEntryInput),
  choices: z.array(skillChoiceView),
  canManageProject: z.boolean(),
  canManageSystem: z.boolean(),
});
export type SkillLibraryView = z.infer<typeof skillLibraryView>;

// A choice only affects this library identity. Untouched identities continue to inherit.
// The revision is exact; a newer publication never changes an existing choice.
export const resolveLibraryChoice = (
  choices: LibraryChoice[],
  libraryId: string,
  role: "planning" | "build",
  personal = true,
) => resolveScopedChoice(choices, libraryId, role, personal);

export function librarySkillAssignments(
  entries: SkillLibraryEntry[],
  choices: LibraryChoice[],
  role: "planning" | "build",
  personal = true,
) {
  const assignments = entries.flatMap((entry) => {
    if (!personal && entry.scope === "personal") return [];
    const choice = resolveLibraryChoice(choices, entry.id, role, personal);
    if (!choice || choice.state === "disable") return [];
    const revision = entry.revisions.find((item) => item.id === choice.revisionId);
    if (!revision?.published || !revision.content.roles.includes(role))
      throw new Error("An enabled skill version is unavailable");
    return [{ revisionId: revision.id, required: choice.state === "required" }];
  });
  if (assignments.length > 16) throw new Error("At most 16 skills can be enabled per role");
  return assignments;
}

export function librarySkillsAvailable(
  entries: SkillLibraryEntry[],
  choices: LibraryChoice[],
  role: "planning" | "build",
  personal = true,
) {
  try {
    librarySkillAssignments(entries, choices, role, personal);
    return true;
  } catch {
    return false;
  }
}
