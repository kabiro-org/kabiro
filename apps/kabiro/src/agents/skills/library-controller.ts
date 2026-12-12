import { createHash } from "node:crypto";
import { and, eq, exists, sql as expression, inArray, isNotNull, ne, or } from "drizzle-orm";
import { parse } from "yaml";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  agentTurn,
  type LibraryChoiceRecord,
  type LibraryRevisionRecord,
  libraryItem,
} from "#db/schema";
import {
  defaultLibraryCover,
  libraryChoiceKey,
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
const MAX_LIBRARY_REVISIONS = 10;

function appendLibraryRevision(
  existing: readonly LibraryRevisionRecord[],
  nextRevision: LibraryRevisionRecord,
  choices: Readonly<Record<string, LibraryChoiceRecord>>,
  connectionRevisionId?: string | null,
): LibraryRevisionRecord[] {
  const combined = [...existing, nextRevision];
  if (combined.length <= MAX_LIBRARY_REVISIONS) return combined;
  const pinnedIds = new Set<string>();
  for (const choice of Object.values(choices)) {
    if (choice.revisionId && choice.state !== "inherit") pinnedIds.add(choice.revisionId);
  }
  if (connectionRevisionId) pinnedIds.add(connectionRevisionId);
  const sorted = [...combined].sort((a, b) => a.revision - b.revision);
  const latestIds = new Set(sorted.slice(-MAX_LIBRARY_REVISIONS).map((rev) => rev.id));
  return sorted.filter((rev) => latestIds.has(rev.id) || pinnedIds.has(rev.id));
}

type SkillLibraryRecord = {
  id: string;
  storageKey: string;
  scope: "system" | "project" | "personal";
  ownerId: string | null;
  projectId: string | null;
  latestRevision: number;
  revisions: LibraryRevisionRecord[];
  choices: Record<string, LibraryChoiceRecord>;
};

type SkillCapabilities = {
  canManageSystem: boolean;
  canManageProject: boolean;
};

export const skillRevisionColumns = {
  id: expression<string>`rev.value->>'id'`,
  revision: expression<number>`(rev.value->>'revision')::int`,
  content: expression<unknown>`rev.value->'content'`,
  digest: expression<string>`rev.value->>'contentDigest'`,
  published: expression<boolean>`COALESCE((rev.value->>'published')::boolean, true)`,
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
      latestRevision: libraryItem.latestRevision,
      revisions: libraryItem.revisions,
      choices: libraryItem.choices,
    })
    .from(libraryItem)
    .where(eq(libraryItem.kind, "skill"))
    .orderBy(libraryItem.scope, libraryItem.storageKey);
  return rows.map((row): SkillLibraryRecord => {
    if (!row.storageKey)
      throw new CommandError("unavailable", "Skill library entry is missing its storage key");
    return {
      ...row,
      storageKey: row.storageKey,
      scope: skillScopeInput.parse(row.scope),
      revisions: Array.isArray(row.revisions) ? row.revisions : [],
      choices: (row.choices ?? {}) as Record<string, LibraryChoiceRecord>,
    };
  });
}

function sharedTurnSkillExists(
  db: ReturnType<typeof drizzleTransaction>,
  projectId: string | undefined,
  revisionIdExpr = expression`rev.value->>'id'`,
) {
  return exists(
    db
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.projectId, projectId ?? NIL_UUID),
          isNotNull(agentTurn.ticketId),
          expression`${agentTurn.authority}->'skillRevisionIds' ? (${revisionIdExpr})`,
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
  const existing = library.revisions.find((rev) => rev.id === revisionId);
  if (existing) {
    if (
      existing.contentDigest !== digest ||
      existing.revision !== expected + 1 ||
      existing.createdBy !== userId
    )
      throw new CommandError("conflict", "Skill save identity was reused with different input");
    return;
  }
  const [other] = await db
    .select({ id: libraryItem.id })
    .from(libraryItem)
    .where(
      and(
        ne(libraryItem.id, library.id),
        expression`${libraryItem.revisions} @> ${JSON.stringify([{ id: revisionId }])}::jsonb`,
      ),
    )
    .limit(1);
  if (other)
    throw new CommandError("conflict", "Skill save identity was reused with different input");
  if (library.latestRevision !== expected)
    throw new CommandError("conflict", "This skill changed elsewhere. Reload before saving.");
  const now = new Date().toISOString();
  const nextRevision: LibraryRevisionRecord = {
    id: revisionId,
    revision: expected + 1,
    content: storedContent,
    contentDigest: digest,
    published: true,
    publishedUpdatedBy: userId,
    publishedUpdatedAt: now,
    ...(copiedFrom ? { copiedFrom } : {}),
    createdBy: userId,
    createdAt: now,
  };
  const nextRevisions = appendLibraryRevision(library.revisions, nextRevision, library.choices);
  const [updated] = await db
    .update(libraryItem)
    .set({
      latestRevision: expected + 1,
      revisions: nextRevisions,
    })
    .where(
      and(
        eq(libraryItem.id, library.id),
        eq(libraryItem.kind, "skill"),
        eq(libraryItem.latestRevision, expected),
      ),
    )
    .returning({ id: libraryItem.id });
  if (!updated)
    throw new CommandError("conflict", "This skill changed elsewhere. Reload before saving.");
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
  const authorId = admin?.id ?? userId;
  const now = new Date().toISOString();
  for (const starter of missing) {
    const parsedContent = skillContentInput.parse(starter.content);
    const storedContent = preEncodedStarters?.get(starter.id) ?? parsedContent;
    const initialRevision: LibraryRevisionRecord = {
      id: starter.revisionId,
      revision: 1,
      content: storedContent,
      contentDigest: hashSkillContent(parsedContent),
      published: true,
      publishedUpdatedBy: authorId,
      publishedUpdatedAt: now,
      createdBy: authorId,
      createdAt: now,
    };
    const choices: Record<string, LibraryChoiceRecord> = {};
    if (starter.enabled) {
      for (const role of parsedContent.roles) {
        choices[libraryChoiceKey("system", NIL_UUID, NIL_UUID, role)] = {
          scope: "system",
          contextId: NIL_UUID,
          userId: NIL_UUID,
          role,
          state: "enable",
          revisionId: starter.revisionId,
          version: 1,
          createdBy: authorId,
          createdAt: now,
          updatedAt: now,
        };
      }
    }
    await db
      .insert(libraryItem)
      .values({
        id: starter.id,
        kind: "skill",
        storageKey: `library-${starter.id}`,
        scope: "system",
        latestRevision: 1,
        revisions: [initialRevision],
        choices,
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
  const targetContextId = projectId ?? NIL_UUID;
  const choices = visible.flatMap((library) =>
    Object.values(library.choices)
      .filter(
        (choice) =>
          choice.revisionId !== null &&
          (choice.scope === "system" ||
            (choice.contextId === targetContextId &&
              (choice.scope === "project" ||
                (choice.scope === "personal" && choice.userId === userId)))),
      )
      .map((choice) =>
        skillChoiceView.parse({
          libraryId: library.id,
          scope: choice.scope,
          role: choice.role,
          state: choice.state,
          revisionId: choice.revisionId,
          version: choice.version,
        }),
      ),
  );
  const sharedVersionRows = await db
    .selectDistinct(skillRevisionColumns)
    .from(libraryItem)
    .innerJoin(
      expression`LATERAL jsonb_array_elements(${libraryItem.revisions}) rev(value)`,
      expression`true`,
    )
    .where(
      and(
        eq(libraryItem.kind, "skill"),
        eq(libraryItem.scope, "personal"),
        ne(libraryItem.ownerId, userId),
        sharedTurnSkillExists(db, projectId),
      ),
    )
    .limit(100);
  const [sharedVersions, entries] = await Promise.all([
    Promise.all(sharedVersionRows.map((row) => parseSkillRevisionRow(row))),
    Promise.all(
      visible.map(async (library) => {
        const sortedRevisions = [...library.revisions].sort((a, b) => b.revision - a.revision);
        return {
          id: library.id,
          storageKey: library.storageKey,
          scope: library.scope,
          ownerId: library.ownerId,
          projectId: library.projectId,
          cover: covers.get(library.id) ?? null,
          editable:
            library.ownerId === userId ||
            (library.scope === "system" && access.canManageSystem) ||
            (library.scope === "project" && access.canManageProject),
          revisions: await Promise.all(
            sortedRevisions.map((rev) =>
              parseSkillRevisionRow({
                id: rev.id,
                revision: rev.revision,
                content: rev.content,
                digest: rev.contentDigest,
                published: rev.published ?? true,
              }),
            ),
          ),
        };
      }),
    ),
  ]);
  return {
    ...access,
    sharedVersions,
    choices,
    entries,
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
    .from(libraryItem)
    .innerJoin(
      expression`LATERAL jsonb_array_elements(${libraryItem.revisions}) rev(value)`,
      expression`true`,
    )
    .where(
      and(
        eq(libraryItem.kind, "skill"),
        expression`${libraryItem.revisions} @> ${JSON.stringify([{ id: revisionId }])}::jsonb`,
        expression`rev.value->>'id' = ${revisionId}`,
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
      latestRevision: libraryItem.latestRevision,
      revisions: libraryItem.revisions,
      choices: libraryItem.choices,
    })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "skill"), eq(libraryItem.id, libraryId)))
    .for("update");
  if (!row) return undefined;
  if (!row.storageKey)
    throw new CommandError("unavailable", "Skill library entry is missing its storage key");
  return {
    ...row,
    storageKey: row.storageKey,
    scope: skillScopeInput.parse(row.scope),
    revisions: Array.isArray(row.revisions) ? row.revisions : [],
    choices: (row.choices ?? {}) as Record<string, LibraryChoiceRecord>,
  };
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
      latestRevision: 0,
      revisions: [],
      choices: {},
    };
    const [inserted] = await drizzleTransaction(sql)
      .insert(libraryItem)
      .values({
        id: candidate.id,
        kind: "skill",
        storageKey: candidate.storageKey,
        scope: candidate.scope,
        ownerId: candidate.ownerId,
        projectId: candidate.projectId,
      })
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
  const key = libraryChoiceKey(input.scope, context, owner, input.role);
  const db = drizzleTransaction(sql);
  const [locked] = await db
    .select({ choices: libraryItem.choices })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "skill"), eq(libraryItem.id, entry.id)))
    .for("update");
  if (!locked) throw new CommandError("not-found", "Skill is unavailable at this scope");
  const choicesMap = (locked.choices ?? {}) as Record<string, LibraryChoiceRecord>;
  const current = choicesMap[key];
  if ((current?.version ?? 0) !== input.expectedVersion)
    throw new CommandError("conflict", "Skill choices changed elsewhere. Reload before saving.");
  // Omit redundant default "inherit" entries when no prior versioned choice exists;
  // keep existing versioned choices so optimistic expectedVersion checks stay monotonic.
  if (!current && input.state === "inherit") return { saved: true };
  const now = new Date().toISOString();
  const nextChoice: LibraryChoiceRecord = {
    scope: input.scope,
    contextId: context,
    userId: owner,
    role: input.role,
    state: input.state,
    revisionId: revision.id,
    version: (current?.version ?? 0) + 1,
    createdBy: current?.createdBy ?? userId,
    createdAt: current?.createdAt ?? now,
    updatedAt: now,
  };
  await db
    .update(libraryItem)
    .set({
      choices: expression`jsonb_set(${libraryItem.choices}, ARRAY[${key}::text], ${JSON.stringify(nextChoice)}::jsonb, true)`,
    })
    .where(and(eq(libraryItem.kind, "skill"), eq(libraryItem.id, entry.id)));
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
