import { createHash } from "node:crypto";
import { and, eq, exists, sql as expression, inArray, isNotNull, or } from "drizzle-orm";
import { parse } from "yaml";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import {
  type LibraryItemFailure,
  listVisibleLibraryChoicesIn,
  listVisibleSkillsIn,
  saveLibraryChoiceIn,
  saveLibraryCoverIn,
  upsertSkillCurrentRevisionIn,
} from "#db/library-item";
import { agentTurn, authUser, libraryChoice, skill } from "#db/schema";
import {
  canEditLibraryEntry,
  canManageLibraryScope,
  type LibraryCapabilities,
  libraryCoverInput,
  NIL_UUID,
  parseLibraryCoverKey,
  resolveLibraryChoice,
  type SkillContent,
  type SkillLibraryView,
  type SkillRevision,
  type SkillScope,
  skillChoiceInput,
  skillContentInput,
  skillImportInput,
  skillLibrarySaveInput,
  skillRevisionInput,
  skillScopeInput,
} from "#domain/skills-and-mcp";
import { libraryCapabilitiesIn, requireActiveAccountIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { starterSkills } from "./starters";

const starterSkillIds = starterSkills.map((s) => s.id);
const fail: LibraryItemFailure = (code, message) => {
  throw new CommandError(code, message);
};

export const skillRevisionColumns = {
  id: skill.currentRevisionId,
  revision: skill.latestRevision,
  content: skill.currentContent,
  digest: skill.currentContentDigest,
};

export const hashSkillContent = (content: SkillContent) =>
  createHash("sha256").update(JSON.stringify(content)).digest("hex");

export const parseSkillRevisionRow = (row: {
  id: string | null;
  revision: number;
  content: unknown;
  digest: string | null;
}): SkillRevision =>
  skillRevisionInput.parse({ ...row, content: skillContentInput.parse(row.content) });

async function authorizeSkillScopeIn(
  db: DbExecutor,
  userId: string,
  scope: SkillScope,
  projectId?: string,
) {
  const access = await libraryCapabilitiesIn(db, userId, projectId);
  if (!canManageLibraryScope(access, scope, projectId))
    throw new CommandError(
      "forbidden",
      scope === "system"
        ? "Kabiro administrator access required"
        : "Project manager access required",
    );
}

async function seedStarterSkillsIn(db: DbExecutor, userId: string) {
  if (!starterSkillIds.length) return;
  const existing = await db
    .select({ id: skill.id })
    .from(skill)
    .where(inArray(skill.id, starterSkillIds));
  const existingIds = new Set(existing.map((r) => r.id));
  const missing = starterSkills.filter((s) => !existingIds.has(s.id));
  if (!missing.length) return;
  const [admin] = await db
    .select({ id: authUser.id })
    .from(authUser)
    .where(isNotNull(authUser.administratorSince))
    .orderBy(authUser.id)
    .limit(1);
  const authorId = admin?.id ?? userId;
  for (const starter of missing) {
    const [inserted] = await db
      .insert(skill)
      .values({
        id: starter.id,
        scope: "system",
        latestRevision: 1,
        currentRevisionId: starter.revisionId,
        currentContent: starter.content,
        currentContentDigest: hashSkillContent(starter.content),
        currentCreatedBy: authorId,
      })
      .onConflictDoNothing()
      .returning({ id: skill.id });
    if (inserted && starter.enabled && starter.content.roles.length) {
      await db
        .insert(libraryChoice)
        .values(
          starter.content.roles.map((role) => ({
            itemKind: "skill" as const,
            itemId: starter.id,
            scope: "system" as const,
            contextId: NIL_UUID,
            userId: NIL_UUID,
            role,
            state: "enable" as const,
            revisionId: null,
            version: 0,
            createdBy: authorId,
          })),
        )
        .onConflictDoNothing();
    }
  }
}

async function viewSkillLibraryIn(
  db: DbExecutor,
  userId: string,
  projectId?: string,
  existingAccess?: LibraryCapabilities,
): Promise<SkillLibraryView> {
  const access = existingAccess ?? (await libraryCapabilitiesIn(db, userId, projectId));
  const visible = await listVisibleSkillsIn(db, userId, projectId);
  const choices = (
    await listVisibleLibraryChoicesIn(
      db,
      "skill",
      visible.map((s) => s.id),
      userId,
      projectId,
    )
  ).map(({ libraryId, choice: { scope, role, state } }) => ({ libraryId, scope, role, state }));
  const entries = visible.flatMap((library) =>
    library.currentRevisionId && library.currentContent && library.currentContentDigest
      ? [
          {
            id: library.id,
            scope: skillScopeInput.parse(library.scope),
            ownerId: library.ownerId,
            projectId: library.projectId,
            editable: canEditLibraryEntry(library, userId, access),
            coverKey: parseLibraryCoverKey(library.coverKey),
            current: parseSkillRevisionRow({
              id: library.currentRevisionId,
              revision: library.latestRevision,
              content: library.currentContent,
              digest: library.currentContentDigest,
            }),
          },
        ]
      : [],
  );
  return { ...access, choices, entries };
}

async function inspectSkillRevisionIn(
  db: DbExecutor,
  revisionId: string,
  userId: string,
  projectId?: string,
): Promise<SkillRevision> {
  await libraryCapabilitiesIn(db, userId, projectId);
  const [row] = await db
    .select(skillRevisionColumns)
    .from(skill)
    .where(
      and(
        eq(skill.currentRevisionId, revisionId),
        or(
          eq(skill.scope, "system"),
          eq(skill.ownerId, userId),
          eq(skill.projectId, projectId ?? NIL_UUID),
          exists(
            db
              .select({ id: agentTurn.id })
              .from(agentTurn)
              .where(
                and(
                  eq(agentTurn.projectId, projectId ?? NIL_UUID),
                  isNotNull(agentTurn.ticketId),
                  expression`${agentTurn.authority}->'skillRevisionIds' ? (${skill.currentRevisionId}::text)`,
                ),
              ),
          ),
        ),
      ),
    );
  if (!row) throw new CommandError("not-found", "Skill version not found");
  return parseSkillRevisionRow(row);
}

async function saveSkillIn(db: DbExecutor, value: unknown, userId: string) {
  const input = skillLibrarySaveInput.parse(value);
  await authorizeSkillScopeIn(db, userId, input.scope, input.projectId);
  const [existing] = await db
    .select({ latestRevision: skill.latestRevision })
    .from(skill)
    .where(eq(skill.id, input.libraryId));
  const saved = await upsertSkillCurrentRevisionIn(db, {
    ...input,
    expectedRevision: existing?.latestRevision ?? 0,
    userId,
    storedContent: input.content,
    digest: hashSkillContent(input.content),
    verifyExisting(library) {
      if (
        library.scope !== input.scope ||
        (library.scope === "personal" && library.ownerId !== userId) ||
        (library.scope === "project" && library.projectId !== input.projectId)
      )
        throw new CommandError("not-found", "Skill not found");
    },
    fail,
  });
  return { libraryId: saved.libraryId, revisionId: saved.revisionId };
}

async function chooseSkillIn(db: DbExecutor, value: unknown, userId: string, projectId?: string) {
  const input = skillChoiceInput.parse(value);
  if (projectId && input.projectId !== projectId)
    throw new CommandError("conflict", "Skill choice Project does not match its context");
  await authorizeSkillScopeIn(db, userId, input.scope, input.projectId);
  if (input.scope !== "system" && !input.projectId)
    throw new CommandError("conflict", "Select a Project for skill choices");
  if (input.state === "required" && input.scope === "personal")
    throw new CommandError("conflict", "Only managers can require a skill");
  await saveLibraryChoiceIn(db, {
    kind: "skill",
    ...input,
    userId,
    deleteOnInherit: true,
    notFoundMessage: "Skill is unavailable at this scope",
    fail,
    async beforeWrite() {
      const view = await viewSkillLibraryIn(db, userId, input.projectId);
      const entry = view.entries.find((item) => item.id === input.libraryId);
      if (
        !entry ||
        (input.scope === "system" && entry.scope !== "system") ||
        (input.scope === "project" && entry.scope === "personal")
      )
        throw new CommandError("not-found", "Skill is unavailable at this scope");
      const parents = view.choices.filter(
        (item) =>
          item.scope !== input.scope && (input.scope === "personal" || item.scope === "system"),
      );
      if (resolveLibraryChoice(parents, entry.id, input.role)?.state === "required")
        throw new CommandError("conflict", "This skill is required by an inherited rule");
      if (!entry.current.content.roles.includes(input.role))
        throw new CommandError("conflict", "Select an available role for this skill");
    },
  });
  return { saved: true };
}

const seededSkillDatabases = new WeakSet<object>();
const seededSkillPromises = new WeakMap<object, Promise<void>>();

export function createSkillLibraryController(database: ReturnType<typeof createDatabase>) {
  const ensureStarterSkills = (userId: string) => {
    if (seededSkillDatabases.has(database)) return Promise.resolve();
    let pending = seededSkillPromises.get(database);
    if (!pending) {
      pending = seedStarterSkillsIn(database.db, userId)
        .then(() => {
          seededSkillDatabases.add(database);
        })
        .finally(() => {
          if (seededSkillPromises.get(database) === pending) seededSkillPromises.delete(database);
        });
      seededSkillPromises.set(database, pending);
    }
    return pending;
  };
  const viewIn = async (db: DbExecutor, userId: string, projectId?: string) => {
    const access = await libraryCapabilitiesIn(db, userId, projectId);
    if (!seededSkillDatabases.has(database)) {
      if (db === database.db) await ensureStarterSkills(userId);
      else await seedStarterSkillsIn(db, userId);
    }
    return viewSkillLibraryIn(db, userId, projectId, access);
  };
  return {
    async preview(value: unknown, userId: string) {
      await requireActiveAccountIn(database.db, userId);
      try {
        return previewSkillImport(value);
      } catch (cause) {
        if (cause instanceof CommandError) throw cause;
        throw new CommandError(
          "invalid",
          cause instanceof Error ? cause.message : "Could not preview this package",
        );
      }
    },
    viewIn,
    view: async (userId: string, projectId?: string) => {
      await ensureStarterSkills(userId);
      return database.db.transaction((tx) => viewIn(tx, userId, projectId));
    },
    save: (value: unknown, userId: string) =>
      database.db.transaction((tx) => saveSkillIn(tx, value, userId)),
    choose: (value: unknown, userId: string, projectId?: string) =>
      database.db.transaction((tx) => chooseSkillIn(tx, value, userId, projectId)),
    saveCover: (value: unknown, userId: string) => {
      const input = libraryCoverInput.parse(value);
      return database.db.transaction((tx) =>
        saveLibraryCoverIn(tx, {
          kind: "skill",
          libraryId: input.libraryId,
          key: input.key,
          fail,
          async authorize(item) {
            if (item.scope === "personal") {
              if (item.ownerId !== userId) throw new CommandError("not-found", "Skill not found");
              await requireActiveAccountIn(tx, userId);
            } else {
              await authorizeSkillScopeIn(tx, userId, item.scope, item.projectId ?? undefined);
            }
          },
        }),
      );
    },
    inspect: (revisionId: string, userId: string, projectId?: string) =>
      database.db.transaction((tx) => inspectSkillRevisionIn(tx, revisionId, userId, projectId)),
  };
}

export function previewSkillImport(value: unknown) {
  const input = skillImportInput.parse(value);
  const original = input.files.find((file) => file.path === "SKILL.md");
  if (original?.encoding !== "utf8")
    throw new Error("Choose a package containing a text SKILL.md at its root");
  const match = original.body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) throw new Error("SKILL.md needs name and description in YAML frontmatter");
  const metadata = z
    .object({
      name: z.string(),
      description: z.string(),
      "disable-model-invocation": z.boolean().optional(),
      compatibility: z.unknown().optional(),
    })
    .loose()
    .parse(parse(match[1] ?? "", { maxAliasCount: 0 }));
  const files = input.files.filter((file) => file.path !== "SKILL.md");
  const buildOnly = files.some((file) => file.path.startsWith("scripts/") || file.executable);
  return {
    content: skillContentInput.parse({
      key: metadata.name,
      name: metadata.name.replaceAll("-", " "),
      description: metadata.description,
      instructions: match[2],
      references: [],
      files,
      sourceSkill: original.body,
      roles: buildOnly ? ["build"] : ["planning", "build"],
      ...(metadata["disable-model-invocation"] ? { manualOnly: true } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
    }),
    warnings: [
      ...(buildOnly
        ? [
            "This package includes executable resources and is available in Build only. Installing it does not run them.",
          ]
        : []),
      ...(metadata.compatibility
        ? [
            `Source compatibility requirements: ${JSON.stringify(metadata.compatibility)}. Check them against your Sandbox before use.`,
          ]
        : []),
      ...(!input.origin
        ? [
            "This file import has no repository or licence provenance. Keep the original attribution and confirm your right to share it.",
          ]
        : []),
    ],
  };
}
