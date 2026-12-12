import { createHash } from "node:crypto";
import { and, desc, eq, exists, sql as expression, inArray, isNotNull, ne, or } from "drizzle-orm";
import { parse } from "yaml";
import { z } from "zod";
import {
  type createDatabase,
  type DatabaseTransaction,
  drizzleTransaction,
  isUniqueViolation,
} from "#db/client";
import { accountAccess, agentTurn, libraryChoice, libraryItem, libraryRevision } from "#db/schema";
import {
  defaultLibraryCover,
  libraryCoverInput,
  resolveLibraryChoice,
  type SkillContent,
  type SkillLibraryView,
  type SkillRevision,
  skillChoiceInput,
  skillChoiceView,
  skillContentInput,
  skillLibrarySaveInput,
  skillRevisionInput,
  skillScopeInput,
} from "#domain/skills-and-mcp";
import {
  initializeLibraryCoverIn,
  libraryCoversIn,
  saveLibraryCoverIn,
} from "../../integrations/library-covers/api";
import { projectAuthorityIn, requireActiveAccountIn } from "../../platform/access/authority";
import {
  type BlobRef,
  isBlobRef,
  type PrivateObjects,
  readJsonBlob,
  storeJsonBlob,
} from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { repositorySkillImportInput, skillImportInput } from "./commands";
import { starterSkills } from "./starters";

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

type SkillLibraryRecord = {
  id: string;
  storageKey: string;
  scope: "system" | "project" | "personal";
  ownerId: string | null;
  projectId: string | null;
};

type SkillCapabilities = {
  canManageSystem: boolean;
  canManageProject: boolean;
};

export const skillRevisionColumns = {
  id: libraryRevision.id,
  revision: libraryRevision.revision,
  content: libraryRevision.content,
  digest: libraryRevision.contentDigest,
  published: libraryRevision.published,
};

export function hashSkillContent(content: SkillContent) {
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

export async function encodeSkillContentForStorage(
  content: SkillContent,
  options?: { minBytes?: number; objects?: PrivateObjects },
): Promise<Record<string, unknown>> {
  const stored: Record<string, unknown> = { ...content };
  if (content.files && content.files.length > 0) {
    stored["files"] = await storeJsonBlob("skill-files", content.files, options);
  }
  if (content.sourceSkill !== undefined) {
    stored["sourceSkill"] = await storeJsonBlob("skill-source", content.sourceSkill, options);
  }
  return stored;
}

export async function decodeSkillContentFromStorage(
  raw: unknown,
  options?: { objects?: PrivateObjects },
): Promise<SkillContent> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return skillContentInput.parse(raw);
  }
  const record = raw as Record<string, unknown>;
  const hasBlobFiles = isBlobRef(record["files"]);
  const hasBlobSource = isBlobRef(record["sourceSkill"]);
  if (!hasBlobFiles && !hasBlobSource) {
    return skillContentInput.parse(raw);
  }
  const [files, sourceSkill] = await Promise.all([
    hasBlobFiles
      ? readJsonBlob<SkillContent["files"]>(record["files"] as BlobRef, options)
      : Promise.resolve(record["files"]),
    hasBlobSource
      ? readJsonBlob<SkillContent["sourceSkill"]>(record["sourceSkill"] as BlobRef, options)
      : Promise.resolve(record["sourceSkill"]),
  ]);
  return skillContentInput.parse({
    ...record,
    ...(files !== undefined ? { files } : {}),
    ...(sourceSkill !== undefined ? { sourceSkill } : {}),
  });
}

export async function parseSkillRevisionRow(
  row: {
    id: string;
    revision: number;
    content: unknown;
    digest: string;
    published: boolean;
  },
  options?: { objects?: PrivateObjects },
): Promise<SkillRevision> {
  const content = await decodeSkillContentFromStorage(row.content, options);
  return skillRevisionInput.parse({ ...row, content });
}

async function skillCapabilitiesIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId?: string,
): Promise<SkillCapabilities> {
  await requireActiveAccountIn(sql, userId);
  const [admin] = await drizzleTransaction(sql)
    .select({ userId: accountAccess.userId })
    .from(accountAccess)
    .where(and(eq(accountAccess.userId, userId), isNotNull(accountAccess.administratorSince)))
    .for("share");
  return {
    canManageSystem: Boolean(admin),
    canManageProject: projectId ? await projectAuthorityIn(sql, userId, projectId) : false,
  };
}

async function authorizeSkillScopeIn(
  sql: DatabaseTransaction,
  userId: string,
  scope: SkillLibraryRecord["scope"],
  projectId?: string,
) {
  const access = await skillCapabilitiesIn(sql, userId, projectId);
  if (scope === "system" && !access.canManageSystem)
    throw new CommandError("forbidden", "Kabiro administrator access required");
  if (scope === "project" && (!projectId || !access.canManageProject))
    throw new CommandError("forbidden", "Project manager access required");
}

async function listSkillLibrariesIn(sql: DatabaseTransaction) {
  const rows = await drizzleTransaction(sql)
    .select({
      id: libraryItem.id,
      storageKey: libraryItem.storageKey,
      scope: libraryItem.scope,
      ownerId: libraryItem.ownerId,
      projectId: libraryItem.projectId,
    })
    .from(libraryItem)
    .where(eq(libraryItem.kind, "skill"))
    .orderBy(libraryItem.scope, libraryItem.storageKey);
  return rows.map((row): SkillLibraryRecord => {
    if (!row.storageKey)
      throw new CommandError("unavailable", "Skill library entry is missing its storage key");
    return { ...row, storageKey: row.storageKey, scope: skillScopeInput.parse(row.scope) };
  });
}

function sharedTurnSkillExists(
  db: ReturnType<typeof drizzleTransaction>,
  projectId: string | undefined,
) {
  return exists(
    db
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.projectId, projectId ?? NIL_UUID),
          isNotNull(agentTurn.ticketId),
          expression`${agentTurn.authority}->'skillRevisionIds' ? ${libraryRevision.id}::text`,
        ),
      ),
  );
}

async function writeSkillRevisionIn(
  sql: DatabaseTransaction,
  library: SkillLibraryRecord,
  revisionId: string,
  expected: number,
  content: SkillContent,
  userId: string,
  storedContent: Record<string, unknown> = content,
  copiedFrom?: string,
) {
  const digest = hashSkillContent(content);
  const db = drizzleTransaction(sql);
  const [existing] = await db
    .select({
      kind: libraryRevision.kind,
      digest: libraryRevision.contentDigest,
      revision: libraryRevision.revision,
      createdBy: libraryRevision.createdBy,
      libraryId: libraryRevision.libraryId,
    })
    .from(libraryRevision)
    .where(eq(libraryRevision.id, revisionId));
  if (existing) {
    if (
      existing.kind !== "skill" ||
      existing.digest !== digest ||
      existing.revision !== expected + 1 ||
      existing.createdBy !== userId ||
      existing.libraryId !== library.id
    )
      throw new CommandError("conflict", "Skill save identity was reused with different input");
    return;
  }
  const [latest] = await db
    .select({ revision: expression`COALESCE(max(${libraryRevision.revision}), 0)`.mapWith(Number) })
    .from(libraryRevision)
    .where(
      and(eq(libraryRevision.kind, "skill"), eq(libraryRevision.skillKey, library.storageKey)),
    );
  if (latest?.revision !== expected)
    throw new CommandError("conflict", "This skill changed elsewhere. Reload before saving.");
  try {
    await db.insert(libraryRevision).values({
      id: revisionId,
      kind: "skill",
      skillKey: library.storageKey,
      revision: expected + 1,
      content: storedContent,
      contentDigest: digest,
      createdBy: userId,
      libraryId: library.id,
      copiedFrom: copiedFrom ?? null,
      published: true,
      publishedUpdatedBy: userId,
      publishedUpdatedAt: expression`now()`,
    });
  } catch (cause) {
    if (isUniqueViolation(cause))
      throw new CommandError("conflict", "This skill changed elsewhere. Reload before saving.");
    throw cause;
  }
}

const starterSkillIds = starterSkills.map((starter) => starter.id);

async function hasAllStarterSkillsIn(sql: DatabaseTransaction): Promise<boolean> {
  if (starterSkillIds.length === 0) return true;
  const existing = await drizzleTransaction(sql)
    .select({ id: libraryItem.id })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "skill"), inArray(libraryItem.id, starterSkillIds)));
  return existing.length >= starterSkillIds.length;
}

async function prepareStarterSkills(
  database: ReturnType<typeof createDatabase>,
): Promise<Map<string, Record<string, unknown>>> {
  const existing = await database.db
    .select({ id: libraryItem.id })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "skill"), inArray(libraryItem.id, starterSkillIds)));
  const existingIds = new Set(existing.map((row) => row.id));
  const missing = starterSkills.filter((starter) => !existingIds.has(starter.id));
  if (missing.length === 0) return new Map();
  const entries = await Promise.all(
    missing.map(
      async (starter) =>
        [
          starter.id,
          await encodeSkillContentForStorage(skillContentInput.parse(starter.content)),
        ] as const,
    ),
  );
  return new Map(entries);
}

async function seedStarterSkillsIn(
  sql: DatabaseTransaction,
  userId: string,
  preEncodedStarters?: ReadonlyMap<string, Record<string, unknown>>,
) {
  const db = drizzleTransaction(sql);
  const existing = await db
    .select({ id: libraryItem.id })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "skill"), inArray(libraryItem.id, starterSkillIds)));
  const existingIds = new Set(existing.map((row) => row.id));
  const missing = starterSkills.filter((starter) => !existingIds.has(starter.id));
  if (missing.length === 0) return;
  const [admin] = await db
    .select({ id: accountAccess.userId })
    .from(accountAccess)
    .where(isNotNull(accountAccess.administratorSince))
    .orderBy(accountAccess.userId)
    .limit(1);
  for (const starter of missing) {
    const library: SkillLibraryRecord = {
      id: starter.id,
      storageKey: `library-${starter.id}`,
      scope: "system",
      ownerId: null,
      projectId: null,
    };
    const [inserted] = await db
      .insert(libraryItem)
      .values({
        id: library.id,
        kind: "skill",
        storageKey: library.storageKey,
        scope: "system",
      })
      .onConflictDoNothing()
      .returning({ id: libraryItem.id });
    if (!inserted) continue;
    const parsedContent = skillContentInput.parse(starter.content);
    await writeSkillRevisionIn(
      sql,
      library,
      starter.revisionId,
      0,
      parsedContent,
      admin?.id ?? userId,
      preEncodedStarters?.get(starter.id) ?? parsedContent,
    );
    if (starter.enabled)
      for (const role of starter.content.roles)
        await db
          .insert(libraryChoice)
          .values({
            id: crypto.randomUUID(),
            kind: "skill",
            libraryId: library.id,
            scope: "system",
            contextId: NIL_UUID,
            userId: NIL_UUID,
            role,
            state: "enable",
            revisionId: starter.revisionId,
            version: 1,
            createdBy: admin?.id ?? userId,
          })
          .onConflictDoNothing();
  }
}

async function viewSkillLibraryIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId?: string,
  existingAccess?: SkillCapabilities,
): Promise<SkillLibraryView> {
  const access = existingAccess ?? (await skillCapabilitiesIn(sql, userId, projectId));
  const all = await listSkillLibrariesIn(sql);
  const visible = all.filter(
    (item) =>
      item.scope === "system" ||
      item.ownerId === userId ||
      (item.scope === "project" && item.projectId === projectId),
  );
  const covers = await libraryCoversIn(
    sql,
    "skill",
    visible.map((item) => item.id),
  );
  const db = drizzleTransaction(sql);
  const rows = visible.length
    ? await db
        .select({ libraryId: libraryRevision.libraryId, ...skillRevisionColumns })
        .from(libraryRevision)
        .where(
          and(
            eq(libraryRevision.kind, "skill"),
            inArray(
              libraryRevision.libraryId,
              visible.map((item) => item.id),
            ),
          ),
        )
        .orderBy(desc(libraryRevision.revision))
    : [];
  const choices = (
    await db
      .select({
        libraryId: libraryChoice.libraryId,
        scope: libraryChoice.scope,
        role: libraryChoice.role,
        state: libraryChoice.state,
        revisionId: libraryChoice.revisionId,
        version: libraryChoice.version,
      })
      .from(libraryChoice)
      .where(
        and(
          eq(libraryChoice.kind, "skill"),
          or(
            eq(libraryChoice.scope, "system"),
            and(
              eq(libraryChoice.contextId, projectId ?? NIL_UUID),
              or(
                eq(libraryChoice.scope, "project"),
                and(eq(libraryChoice.scope, "personal"), eq(libraryChoice.userId, userId)),
              ),
            ),
          ),
        ),
      )
  ).map((row) => skillChoiceView.parse(row));
  const sharedVersionRows = await db
    .selectDistinct(skillRevisionColumns)
    .from(libraryRevision)
    .innerJoin(
      libraryItem,
      and(eq(libraryItem.id, libraryRevision.libraryId), eq(libraryItem.kind, "skill")),
    )
    .where(
      and(
        eq(libraryRevision.kind, "skill"),
        eq(libraryItem.scope, "personal"),
        ne(libraryItem.ownerId, userId),
        sharedTurnSkillExists(db, projectId),
      ),
    )
    .limit(100);
  const [sharedVersions, parsedRows] = await Promise.all([
    Promise.all(sharedVersionRows.map((row) => parseSkillRevisionRow(row))),
    Promise.all(
      rows.map(async (row) => ({
        libraryId: row.libraryId,
        revision: await parseSkillRevisionRow(row),
      })),
    ),
  ]);
  return {
    ...access,
    sharedVersions,
    choices: choices.filter((choice) => visible.some((item) => item.id === choice.libraryId)),
    entries: visible.map((library) => ({
      ...library,
      cover: covers.get(library.id) ?? null,
      editable:
        library.ownerId === userId ||
        (library.scope === "system" && access.canManageSystem) ||
        (library.scope === "project" && access.canManageProject),
      revisions: parsedRows
        .filter((row) => row.libraryId === library.id)
        .map((row) => row.revision),
    })),
  };
}

async function inspectSkillRevisionIn(
  sql: DatabaseTransaction,
  revisionId: string,
  userId: string,
  projectId?: string,
): Promise<SkillRevision> {
  await skillCapabilitiesIn(sql, userId, projectId);
  const db = drizzleTransaction(sql);
  const [row] = await db
    .select(skillRevisionColumns)
    .from(libraryRevision)
    .innerJoin(
      libraryItem,
      and(eq(libraryItem.id, libraryRevision.libraryId), eq(libraryItem.kind, "skill")),
    )
    .where(
      and(
        eq(libraryRevision.kind, "skill"),
        eq(libraryRevision.id, revisionId),
        or(
          eq(libraryItem.scope, "system"),
          eq(libraryItem.ownerId, userId),
          eq(libraryItem.projectId, projectId ?? NIL_UUID),
          sharedTurnSkillExists(db, projectId),
        ),
      ),
    );
  if (!row) throw new CommandError("not-found", "Skill version not found");
  return parseSkillRevisionRow(row);
}

async function lockSkillLibraryIn(
  sql: DatabaseTransaction,
  libraryId: string,
): Promise<SkillLibraryRecord | undefined> {
  const [row] = await drizzleTransaction(sql)
    .select({
      id: libraryItem.id,
      storageKey: libraryItem.storageKey,
      scope: libraryItem.scope,
      ownerId: libraryItem.ownerId,
      projectId: libraryItem.projectId,
    })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "skill"), eq(libraryItem.id, libraryId)))
    .for("update");
  if (!row) return undefined;
  if (!row.storageKey)
    throw new CommandError("unavailable", "Skill library entry is missing its storage key");
  return { ...row, storageKey: row.storageKey, scope: skillScopeInput.parse(row.scope) };
}

async function saveSkillIn(
  sql: DatabaseTransaction,
  value: unknown,
  userId: string,
  storedContent?: Record<string, unknown>,
) {
  const input = skillLibrarySaveInput.parse(value);
  await authorizeSkillScopeIn(sql, userId, input.scope, input.projectId);
  let library = await lockSkillLibraryIn(sql, input.libraryId);
  if (!library) {
    if (input.expectedRevision !== 0)
      throw new CommandError("conflict", "The previous skill version is unavailable");
    const candidate: SkillLibraryRecord = {
      id: input.libraryId,
      storageKey: `library-${input.libraryId}`,
      scope: input.scope,
      ownerId: input.scope === "personal" ? userId : null,
      projectId: input.scope === "project" ? (input.projectId ?? null) : null,
    };
    const [inserted] = await drizzleTransaction(sql)
      .insert(libraryItem)
      .values({ ...candidate, kind: "skill" })
      .onConflictDoNothing()
      .returning({ id: libraryItem.id });
    if (inserted) {
      library = candidate;
      await initializeLibraryCoverIn(
        sql,
        "skill",
        library.id,
        defaultLibraryCover(library.id),
        userId,
      );
    } else {
      library = await lockSkillLibraryIn(sql, input.libraryId);
    }
  }
  if (
    !library ||
    library.scope !== input.scope ||
    (library.scope === "personal" && library.ownerId !== userId) ||
    (library.scope === "project" && library.projectId !== input.projectId)
  )
    throw new CommandError("not-found", "Skill not found");
  await writeSkillRevisionIn(
    sql,
    library,
    input.revisionId,
    input.expectedRevision,
    input.content,
    userId,
    storedContent ?? input.content,
  );
  return { libraryId: library.id, revisionId: input.revisionId };
}

async function saveSkillCoverIn(sql: DatabaseTransaction, value: unknown, userId: string) {
  const input = libraryCoverInput.parse(value);
  const library = await lockSkillLibraryIn(sql, input.libraryId);
  if (!library || (library.scope === "personal" && library.ownerId !== userId))
    throw new CommandError("not-found", "Skill not found");
  await authorizeSkillScopeIn(sql, userId, library.scope, library.projectId ?? undefined);
  return saveLibraryCoverIn(sql, "skill", input, userId);
}

async function chooseSkillIn(sql: DatabaseTransaction, value: unknown, userId: string) {
  const input = skillChoiceInput.parse(value);
  await authorizeSkillScopeIn(sql, userId, input.scope, input.projectId);
  if (input.scope !== "system" && !input.projectId)
    throw new CommandError("conflict", "Select a Project for skill choices");
  if (input.state === "required" && input.scope === "personal")
    throw new CommandError("conflict", "Only managers can require a skill");
  const view = await viewSkillLibraryIn(sql, userId, input.projectId);
  const entry = view.entries.find((item) => item.id === input.libraryId);
  if (
    !entry ||
    (input.scope === "system" && entry.scope !== "system") ||
    (input.scope === "project" && entry.scope === "personal")
  )
    throw new CommandError("not-found", "Skill is unavailable at this scope");
  const parents = view.choices.filter(
    (item) => item.scope !== input.scope && (input.scope === "personal" || item.scope === "system"),
  );
  const required = resolveLibraryChoice(parents, entry.id, input.role);
  if (required?.state === "required")
    throw new CommandError("conflict", "This skill is required by an inherited rule");
  const revisionId = input.revisionId ?? entry.revisions[0]?.id;
  const revision = entry.revisions.find((item) => item.id === revisionId);
  if (!revision?.published || !revision.content.roles.includes(input.role))
    throw new CommandError("conflict", "Select an available version for this role");
  const context = input.scope === "system" ? NIL_UUID : (input.projectId ?? NIL_UUID);
  const owner = input.scope === "personal" ? userId : NIL_UUID;
  const db = drizzleTransaction(sql);
  const choiceWhere = and(
    eq(libraryChoice.kind, "skill"),
    eq(libraryChoice.libraryId, entry.id),
    eq(libraryChoice.scope, input.scope),
    eq(libraryChoice.contextId, context),
    eq(libraryChoice.userId, owner),
    eq(libraryChoice.role, input.role),
  );
  const [current] = await db
    .select({ version: libraryChoice.version })
    .from(libraryChoice)
    .where(choiceWhere)
    .for("update");
  if ((current?.version ?? 0) !== input.expectedVersion)
    throw new CommandError("conflict", "Skill choices changed elsewhere. Reload before saving.");
  const nextVersion = (current?.version ?? 0) + 1;
  if (current) {
    const [updated] = await db
      .update(libraryChoice)
      .set({
        state: input.state,
        revisionId: revision.id,
        version: nextVersion,
        updatedAt: expression`now()`,
      })
      .where(and(choiceWhere, eq(libraryChoice.version, input.expectedVersion)))
      .returning({ id: libraryChoice.id });
    if (!updated)
      throw new CommandError("conflict", "Skill choices changed elsewhere. Reload before saving.");
  } else {
    const [inserted] = await db
      .insert(libraryChoice)
      .values({
        id: crypto.randomUUID(),
        kind: "skill",
        libraryId: entry.id,
        scope: input.scope,
        contextId: context,
        userId: owner,
        role: input.role,
        state: input.state,
        revisionId: revision.id,
        version: nextVersion,
        createdBy: userId,
      })
      .onConflictDoNothing()
      .returning({ id: libraryChoice.id });
    if (!inserted)
      throw new CommandError("conflict", "Skill choices changed elsewhere. Reload before saving.");
  }
  return { saved: true };
}

export function createSkillLibraryController(database: ReturnType<typeof createDatabase>) {
  return {
    async checkSource(revisionId: string, userId: string, projectId?: string) {
      const revision = await database.client.begin((sql) =>
        inspectSkillRevisionIn(sql, revisionId, userId, projectId),
      );
      if (!revision.content.origin)
        throw new CommandError("conflict", "This skill has no repository source");
      const { repository, commit, path } = revision.content.origin;
      return checkSkillSourceUpdate({ repository, commit, path });
    },
    async preview(value: unknown, userId: string, repository = false) {
      await database.client.begin((sql) => requireActiveAccountIn(sql, userId));
      return repository ? previewRepositorySkill(value) : previewSkillImport(value);
    },
    async prepareStarters() {
      return prepareStarterSkills(database);
    },
    async viewIn(
      sql: DatabaseTransaction,
      userId: string,
      projectId?: string,
      preEncodedStarters?: ReadonlyMap<string, Record<string, unknown>>,
    ) {
      const access = await skillCapabilitiesIn(sql, userId, projectId);
      if (!(await hasAllStarterSkillsIn(sql))) {
        await seedStarterSkillsIn(sql, userId, preEncodedStarters);
      }
      return viewSkillLibraryIn(sql, userId, projectId, access);
    },
    async saveIn(
      sql: DatabaseTransaction,
      value: unknown,
      userId: string,
      storedContent?: Record<string, unknown>,
    ) {
      return saveSkillIn(sql, value, userId, storedContent);
    },
    async save(value: unknown, userId: string) {
      const input = skillLibrarySaveInput.parse(value);
      const storedContent = await encodeSkillContentForStorage(input.content);
      return database.client.begin((sql) => saveSkillIn(sql, input, userId, storedContent));
    },
    async cover(value: unknown, userId: string) {
      return database.client.begin((sql) => saveSkillCoverIn(sql, value, userId));
    },
    async chooseIn(sql: DatabaseTransaction, value: unknown, userId: string) {
      return chooseSkillIn(sql, value, userId);
    },
    async choose(value: unknown, userId: string) {
      return database.client.begin((sql) => chooseSkillIn(sql, value, userId));
    },
    async inspect(revisionId: string, userId: string, projectId?: string): Promise<SkillRevision> {
      return database.client.begin((sql) =>
        inspectSkillRevisionIn(sql, revisionId, userId, projectId),
      );
    },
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
  const warnings = [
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
  ];
  const content = skillContentInput.parse({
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
  });
  return { content, warnings };
}

function parseGitHubSource(value: unknown) {
  const input = repositorySkillImportInput.parse(value);
  return {
    input,
    repository: input.repository.replace(/\/$/, "").slice("https://github.com/".length),
    directory: input.path.slice(0, -"/SKILL.md".length),
  };
}

async function previewRepositorySkill(value: unknown) {
  const { input, repository, directory } = parseGitHubSource(value);
  const fetchPinned = async (url: string) => {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`The pinned source could not be read (${response.status})`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > 2_000_000) throw new Error("Source response exceeds the package limit");
    return bytes;
  };
  const tree = z
    .object({
      truncated: z.boolean(),
      tree: z.array(
        z.object({
          path: z.string(),
          type: z.string(),
          mode: z.string(),
          size: z.number().optional(),
        }),
      ),
    })
    .parse(
      JSON.parse(
        new TextDecoder().decode(
          await fetchPinned(
            `https://api.github.com/repos/${repository}/git/trees/${input.commit}?recursive=1`,
          ),
        ),
      ),
    );
  if (tree.truncated)
    throw new Error("Repository tree is truncated; use a complete file package import");
  const selected = tree.tree.filter(
    (file) => file.path.startsWith(`${directory}/`) && file.type === "blob",
  );
  const licenceFile =
    selected.find((file) =>
      /^LICENSE(?:\.txt|\.md)?$/i.test(file.path.slice(directory.length + 1)),
    ) ?? tree.tree.find((file) => /^LICENSE(?:\.txt|\.md)?$/i.test(file.path));
  if (licenceFile && !selected.includes(licenceFile)) selected.push(licenceFile);
  if (
    selected.length > 65 ||
    selected.some((file) => !["100644", "100755"].includes(file.mode)) ||
    selected.reduce((sum, file) => sum + (file.size ?? 2_000_001), 0) > 1_400_000
  )
    throw new Error(
      "Import needs a bounded package of regular files; symlinks and oversized packages are unsupported",
    );
  const files = [];
  let licenceText = "";
  for (const file of selected) {
    const bytes = await fetchPinned(
      `https://raw.githubusercontent.com/${repository}/${input.commit}/${file.path.split("/").map(encodeURIComponent).join("/")}`,
    );
    let text: string | undefined;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      /* Preserve binary assets exactly. */
    }
    if (file === licenceFile) licenceText = text ?? "";
    files.push({
      path: file.path.startsWith(`${directory}/`)
        ? file.path.slice(directory.length + 1)
        : "LICENSE.txt",
      body: text ?? Buffer.from(bytes).toString("base64"),
      encoding: text === undefined ? ("base64" as const) : ("utf8" as const),
      ...(file.mode === "100755" ? { executable: true } : {}),
    });
  }
  const preview = previewSkillImport({
    files,
    origin: {
      ...input,
      licence: licenceText.includes("Apache License")
        ? "Apache-2.0"
        : licenceText.includes("MIT License")
          ? "MIT"
          : "See source",
      licenceText: licenceText || "No licence text supplied by this source.",
    },
  });
  if (!licenceText)
    preview.warnings.push(
      "No source licence was found. Confirm usage and sharing rights before installation.",
    );
  return preview;
}

async function checkSkillSourceUpdate(value: unknown) {
  const { input, repository, directory } = parseGitHubSource(value);
  const response = await fetch(
    `https://api.github.com/repos/${repository}/commits?path=${encodeURIComponent(directory)}&per_page=1`,
    { redirect: "error", signal: AbortSignal.timeout(15000) },
  );
  if (!response.ok) throw new Error("The source update could not be checked");
  const [latest] = z
    .array(z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }))
    .parse(await response.json());
  if (!latest || latest.sha === input.commit) return { current: true as const };
  return {
    current: false as const,
    ...(await previewRepositorySkill({ ...input, commit: latest.sha })),
  };
}
