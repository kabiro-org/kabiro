import { z } from "zod";
import { gitCommitSha, nonEmpty, posInt, sha256Hex, trimmed } from "../schema-primitives";

export const skillRoleInput = z.enum(["planning", "build"]);
export type SkillRole = z.infer<typeof skillRoleInput>;

export const skillInvocationViewInput = z.object({
  skills: z
    .array(z.object({ id: z.uuid(), key: z.string(), name: z.string(), description: z.string() }))
    .max(16),
  conflicts: z.array(z.string()).max(16),
});

export const skillRevisionIDsInput = z
  .array(z.uuid())
  .max(16)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate Skill revision");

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
              (path) =>
                !path.split("/").some((part) => part === "." || part === "..") &&
                path !== "SKILL.md",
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
        repository: z.url().refine((value) => {
          const url = new URL(value);
          return (
            url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
          );
        }, "Use a credential-free HTTPS repository URL"),
        commit: gitCommitSha,
        path: nonEmpty(240).regex(/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/SKILL\.md$/),
        licence: trimmed(100),
        licenceText: trimmed(16_000),
      })
      .optional(),
    review: z.strictObject({ trigger: trimmed(1_000), adaptations: trimmed(2_000) }).optional(),
  })
  .superRefine((value, context) => {
    const issue = (message: string, path?: string[]) =>
      context.addIssue({ code: "custom", message, ...(path ? { path } : {}) });
    const byteLen = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj)).byteLength;
    if (byteLen(value) > 2_000_000) issue("Skill package exceeds 2000000 bytes");
    const { files: _files, sourceSkill: _source, ...instructions } = value;
    if (byteLen(instructions) > 100_000) issue("Skill instruction text exceeds 100000 bytes");
    if (
      value.files?.some(
        (file) =>
          file.encoding === "base64" &&
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.body),
      )
    )
      issue("Binary resources need valid base64");
    const paths = [
      ...value.references.map((f) => f.path),
      ...(value.files ?? []).map((f) => f.path),
    ];
    if (new Set(paths).size !== paths.length) issue("Duplicate package path");
    if (
      value.roles.includes("planning") &&
      value.files?.some((file) => file.executable || file.path.startsWith("scripts/"))
    )
      issue("Skills requiring scripts are Build-only");
    if (new Set(value.roles).size !== value.roles.length) issue("Duplicate role", ["roles"]);
    if (new Set(value.references.map((r) => r.path)).size !== value.references.length)
      issue("Duplicate reference path", ["references"]);
    if (
      value.instructions.length + value.references.reduce((s, ref) => s + ref.body.length, 0) >
      48_000
    )
      issue("Skill instructions and references exceed 48000 characters");
  });
export type SkillContent = z.infer<typeof skillContentInput>;

export const skillRevisionInput = z.object({
  id: z.uuid(),
  revision: posInt,
  content: skillContentInput,
  digest: sha256Hex,
  published: z.boolean(),
});
export type SkillRevision = z.infer<typeof skillRevisionInput>;

export function skillInstructionText(revisions: SkillRevision[]) {
  return revisions
    .map((revision) =>
      [
        `Approved Skill: ${revision.content.name}, revision ${revision.revision}, identity ${revision.id}.`,
        revision.content.instructions,
        ...revision.content.references.map((ref) => `Reference ${ref.path}:\n${ref.body}`),
      ].join("\n\n"),
    )
    .join("\n\n");
}
