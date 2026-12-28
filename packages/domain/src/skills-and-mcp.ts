import { z } from "zod";
import {
  gitCommitSha,
  hasUnique,
  isPlainUrl,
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
    files: z
      .array(
        z.strictObject({
          path: z
            .string()
            .max(240)
            .regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/)
            .refine(
              (p) =>
                !p.split("/").some((part) => part === "." || part === "..") && p !== "SKILL.md",
            ),
          body: z.string().max(1_000_000),
          encoding: z.enum(["utf8", "base64"]),
          executable: z.boolean().optional(),
        }),
      )
      .max(64)
      .optional(),
    sourceSkill: z.string().max(100_000).optional(),
    manualOnly: z.boolean().optional(),
    origin: z
      .strictObject({
        repository: z
          .url()
          .refine(
            (v) => isPlainUrl(new URL(v), "https:"),
            "Use a credential-free HTTPS repository URL",
          ),
        commit: gitCommitSha,
        path: nonEmpty(240).regex(/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/SKILL\.md$/),
        licence: trimmed(100),
        licenceText: trimmed(16_000),
      })
      .optional(),
    review: z.strictObject({ trigger: trimmed(1_000), adaptations: trimmed(2_000) }).optional(),
  })
  .superRefine((v, ctx) => {
    const issue = (message: string, path?: string[]) =>
      ctx.addIssue({ code: "custom", message, ...(path ? { path } : {}) });
    if (utf8Bytes(JSON.stringify(v)) > 2_000_000) issue("Skill package exceeds 2000000 bytes");
    const { files: _f, sourceSkill: _s, ...instructions } = v;
    if (utf8Bytes(JSON.stringify(instructions)) > 100_000)
      issue("Skill instruction text exceeds 100000 bytes");
    if (
      v.files?.some(
        (f) =>
          f.encoding === "base64" &&
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(f.body),
      )
    )
      issue("Binary resources need valid base64");
    if (!hasUnique([...v.references.map((f) => f.path), ...(v.files ?? []).map((f) => f.path)]))
      issue("Duplicate package path");
    if (
      v.roles.includes("planning") &&
      v.files?.some((f) => f.executable || f.path.startsWith("scripts/"))
    )
      issue("Skills requiring scripts are Build-only");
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
