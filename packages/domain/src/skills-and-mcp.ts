import { z } from "zod";
import {
  hasUnique,
  nonEmpty,
  posInt,
  resolveScopedChoice,
  trimmed,
  utf8Bytes,
} from "./schema-primitives";

export const skillRoleInput = z.enum(["planning", "build"]);
export type SkillRole = z.infer<typeof skillRoleInput>;
const referencePath = z
  .string()
  .max(200)
  .regex(/^references\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*\.(?:md|txt)$/);

export const skillContentInput = z
  .strictObject({
    key: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/),
    name: trimmed(100),
    description: trimmed(500),
    roles: z.array(skillRoleInput).min(1).max(2),
    instructions: trimmed(24_000),
    references: z.array(z.strictObject({ path: referencePath, body: nonEmpty(16_000) })).max(8),
    manualOnly: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    const issue = (message: string, path?: string[]) =>
      ctx.addIssue({ code: "custom", message, ...(path ? { path } : {}) });
    if (utf8Bytes(JSON.stringify(v)) > 100_000)
      issue("Skill instruction text exceeds 100000 bytes");
    if (!hasUnique(v.roles)) issue("Duplicate role", ["roles"]);
    if (!hasUnique(v.references, (r) => r.path)) issue("Duplicate reference path", ["references"]);
    if (v.instructions.length + v.references.reduce((s, r) => s + r.body.length, 0) > 48_000)
      issue("Skill instructions and references exceed 48000 characters");
  });
export type SkillContent = z.infer<typeof skillContentInput>;

export const skillRevisionInput = z.object({
  id: z.uuid(),
  revision: posInt,
  content: skillContentInput,
});
export type SkillRevision = z.infer<typeof skillRevisionInput>;
export const skillScopeInput = z.enum(["system", "project", "personal"]);
export type SkillScope = z.infer<typeof skillScopeInput>;
export type LibraryCapabilities = { canManageSystem: boolean; canManageProject: boolean };

export const canManageLibraryScope = (
  access: LibraryCapabilities,
  scope: SkillScope,
  projectId?: string,
) =>
  scope === "system"
    ? access.canManageSystem
    : scope === "project"
      ? Boolean(projectId) && access.canManageProject
      : true;
export const canEditLibraryEntry = (
  entry: { scope: string; ownerId: string | null },
  userId: string,
  access: LibraryCapabilities,
) =>
  entry.scope === "personal"
    ? entry.ownerId === userId
    : entry.scope === "system"
      ? access.canManageSystem
      : access.canManageProject;

const choiceState = z.enum(["inherit", "enable", "disable"]);

export const skillLibrarySaveInput = z.strictObject({
  libraryId: z.uuid(),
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
});

export type LibraryChoice = {
  libraryId: string;
  scope: SkillScope;
  role: SkillRole;
  state: z.infer<typeof choiceState>;
};
export type SkillLibraryEntry = {
  id: string;
  scope: SkillScope;
  ownerId: string | null;
  projectId: string | null;
  editable: boolean;
  current: SkillRevision;
};
export type SkillLibraryView = LibraryCapabilities & {
  entries: SkillLibraryEntry[];
  choices: LibraryChoice[];
};

const STARTER_COVERS: Readonly<Record<string, string>> = {
  "faca0001-0000-4000-8000-000000000001": "requirements-interview",
  "faca0001-0000-4000-8000-000000000002": "diagnosing-bugs",
  "faca0001-0000-4000-8000-000000000003": "verify-completion",
  "faca0001-0000-4000-8000-000000000004": "grill-me",
  "faca0001-0000-4000-8000-000000000005": "tdd",
  "faca0001-0000-4000-8000-000000000006": "code-review",
  "faca0001-0000-4000-8000-000000000007": "frontend-design",
};

export const skillCover = (id: string) =>
  `/art/skills/${STARTER_COVERS[id] ?? "personal-fallback"}.webp`;

export function skillAvailability(
  entry: SkillLibraryEntry,
  choices: LibraryChoice[],
  scope: SkillScope,
  role: SkillRole,
) {
  const scoped = choices.filter(
    (c) =>
      scope === "personal" || (scope === "project" ? c.scope !== "personal" : c.scope === "system"),
  );
  const own = scoped.find((c) => c.libraryId === entry.id && c.role === role && c.scope === scope);
  const inherited = resolveScopedChoice(
    scoped.filter((c) => c.scope !== scope),
    entry.id,
    role,
  );
  const effective = resolveScopedChoice(scoped, entry.id, role);
  const compatible = entry.current.content.roles.includes(role);
  return {
    own,
    inherited,
    compatible,
    enabled: compatible && Boolean(effective && effective.state !== "disable"),
  };
}

export function librarySkillAssignments(
  entries: SkillLibraryEntry[],
  choices: LibraryChoice[],
  role: SkillRole,
  personal = true,
) {
  const assignments = entries.flatMap((entry) => {
    if (!personal && entry.scope === "personal") return [];
    const choice = resolveScopedChoice(choices, entry.id, role, personal);
    if (!choice || choice.state === "disable") return [];
    if (!entry.current.content.roles.includes(role))
      throw new Error("An enabled skill version is unavailable");
    return [entry.id];
  });
  if (assignments.length > 16) throw new Error("At most 16 skills can be enabled per role");
  return assignments;
}
