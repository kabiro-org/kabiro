import { createHash } from "node:crypto";
import { and, eq, exists, sql as expression, inArray, isNotNull, or } from "drizzle-orm";
import { parse } from "yaml";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  type LibraryItemFailure,
  listVisibleLibraryItemsIn,
  lockLibraryItemIn,
  saveLibraryChoiceIn,
  upsertLibraryCurrentRevisionIn,
  visibleLibraryChoices,
} from "#db/library-item";
import { accountAccess, agentTurn, type LibraryChoiceRecord, libraryItem } from "#db/schema";
import {
  buildLibraryChoiceRecord,
  canEditLibraryEntry,
  canManageLibraryScope,
  defaultLibraryCover,
  type LibraryCapabilities,
  libraryChoiceKey,
  libraryCoverInput,
  NIL_UUID,
  resolveLibraryChoice,
  type SkillContent,
  type SkillLibraryView,
  type SkillRevision,
  type SkillScope,
  skillChoiceInput,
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

const starterSkillIds = starterSkills.map((s) => s.id);
const fail: LibraryItemFailure = (code, message) => {
  throw new CommandError(code, message);
};

export const skillRevisionColumns = {
  id: libraryItem.currentRevisionId,
  revision: libraryItem.latestRevision,
  content: libraryItem.currentContent,
  digest: libraryItem.currentContentDigest,
};

export const hashSkillContent = (content: SkillContent) =>
  createHash("sha256").update(JSON.stringify(content)).digest("hex");

export async function encodeSkillContentForStorage(
  content: SkillContent,
  options?: { minBytes?: number; objects?: PrivateObjects },
): Promise<Record<string, unknown>> {
  const stored: Record<string, unknown> = { ...content };
  if (content.files?.length)
    stored["files"] = await storeJsonBlob("skill-files", content.files, options);
  if (content.sourceSkill !== undefined)
    stored["sourceSkill"] = await storeJsonBlob("skill-source", content.sourceSkill, options);
  return stored;
}

export async function decodeSkillContentFromStorage(
  raw: unknown,
  options?: { objects?: PrivateObjects },
): Promise<SkillContent> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return skillContentInput.parse(raw);
  const record = raw as Record<string, unknown>;
  const hasFiles = isBlobRef(record["files"]);
  const hasSource = isBlobRef(record["sourceSkill"]);
  if (!hasFiles && !hasSource) return skillContentInput.parse(raw);
  const [files, sourceSkill] = await Promise.all([
    hasFiles
      ? readJsonBlob<SkillContent["files"]>(record["files"] as BlobRef, options)
      : record["files"],
    hasSource
      ? readJsonBlob<SkillContent["sourceSkill"]>(record["sourceSkill"] as BlobRef, options)
      : record["sourceSkill"],
  ]);
  return skillContentInput.parse({
    ...record,
    ...(files !== undefined ? { files } : {}),
    ...(sourceSkill !== undefined ? { sourceSkill } : {}),
  });
}

export async function parseSkillRevisionRow(
  row: { id: string | null; revision: number; content: unknown; digest: string | null },
  options?: { objects?: PrivateObjects },
): Promise<SkillRevision> {
  return skillRevisionInput.parse({
    ...row,
    content: await decodeSkillContentFromStorage(row.content, options),
  });
}

async function skillCapabilitiesIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId?: string,
): Promise<LibraryCapabilities> {
  const { systemManager } = await requireActiveAccountIn(sql, userId, true);
  return {
    canManageSystem: systemManager,
    canManageProject: projectId
      ? await projectAuthorityIn(sql, userId, projectId, false, true, { systemManager })
      : false,
  };
}

async function authorizeSkillScopeIn(
  sql: DatabaseTransaction,
  userId: string,
  scope: SkillScope,
  projectId?: string,
) {
  const access = await skillCapabilitiesIn(sql, userId, projectId);
  if (!canManageLibraryScope(access, scope, projectId))
    throw new CommandError(
      "forbidden",
      scope === "system"
        ? "Kabiro administrator access required"
        : "Project manager access required",
    );
}

async function missingStarterSkills(db: ReturnType<typeof drizzleTransaction>) {
  if (!starterSkillIds.length) return [];
  const existing = await db
    .select({ id: libraryItem.id })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "skill"), inArray(libraryItem.id, starterSkillIds)));
  const existingIds = new Set(existing.map((r) => r.id));
  return starterSkills.filter((s) => !existingIds.has(s.id));
}

async function seedStarterSkillsIn(
  sql: DatabaseTransaction,
  userId: string,
  preEncodedStarters?: ReadonlyMap<string, Record<string, unknown>>,
) {
  const db = drizzleTransaction(sql);
  const missing = await missingStarterSkills(db);
  if (!missing.length) return;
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
    const choices: Record<string, LibraryChoiceRecord> = {};
    if (starter.enabled)
      for (const role of parsedContent.roles)
        choices[libraryChoiceKey("system", NIL_UUID, NIL_UUID, role)] = buildLibraryChoiceRecord({
          scope: "system",
          contextId: NIL_UUID,
          userId: NIL_UUID,
          role,
          state: "enable",
          createdBy: authorId,
          now,
        });
    await db
      .insert(libraryItem)
      .values({
        id: starter.id,
        kind: "skill",
        scope: "system",
        latestRevision: 1,
        currentRevisionId: starter.revisionId,
        currentContent: preEncodedStarters?.get(starter.id) ?? parsedContent,
        currentContentDigest: hashSkillContent(parsedContent),
        currentCreatedBy: authorId,
        currentCreatedAt: new Date(now),
        choices,
      })
      .onConflictDoNothing();
  }
}

async function viewSkillLibraryIn(
  sql: DatabaseTransaction,
  userId: string,
  projectId?: string,
  existingAccess?: LibraryCapabilities,
): Promise<SkillLibraryView> {
  const access = existingAccess ?? (await skillCapabilitiesIn(sql, userId, projectId));
  const visible = await listVisibleLibraryItemsIn(sql, "skill", userId, projectId);
  const covers = await libraryCoversIn(
    sql,
    "skill",
    visible.map((i) => i.id),
  );
  const choices = visibleLibraryChoices(visible, userId, projectId).map(
    ({ libraryId, choice: { scope, role, state } }) => ({ libraryId, scope, role, state }),
  );
  const entries = (
    await Promise.all(
      visible.map(async (library) => {
        if (!library.currentRevisionId || !library.currentContent || !library.currentContentDigest)
          return null;
        return {
          id: library.id,
          scope: skillScopeInput.parse(library.scope),
          ownerId: library.ownerId,
          projectId: library.projectId,
          cover: covers.get(library.id) ?? null,
          editable: canEditLibraryEntry(library, userId, access),
          current: await parseSkillRevisionRow({
            id: library.currentRevisionId,
            revision: library.latestRevision,
            content: library.currentContent,
            digest: library.currentContentDigest,
          }),
        };
      }),
    )
  ).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  return { ...access, choices, entries };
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
    .where(
      and(
        eq(libraryItem.kind, "skill"),
        eq(libraryItem.currentRevisionId, revisionId),
        or(
          eq(libraryItem.scope, "system"),
          eq(libraryItem.ownerId, userId),
          eq(libraryItem.projectId, projectId ?? NIL_UUID),
          exists(
            db
              .select({ id: agentTurn.id })
              .from(agentTurn)
              .where(
                and(
                  eq(agentTurn.projectId, projectId ?? NIL_UUID),
                  isNotNull(agentTurn.ticketId),
                  expression`${agentTurn.authority}->'skillRevisionIds' ? (${libraryItem.currentRevisionId}::text)`,
                ),
              ),
          ),
        ),
      ),
    );
  if (!row) throw new CommandError("not-found", "Skill version not found");
  return parseSkillRevisionRow(row);
}

async function saveSkillIn(
  sql: DatabaseTransaction,
  value: unknown,
  userId: string,
  storedContent?: Record<string, unknown>,
) {
  const input = skillLibrarySaveInput.parse(value);
  await authorizeSkillScopeIn(sql, userId, input.scope, input.projectId);
  const existing = await lockLibraryItemIn(sql, "skill", input.libraryId);
  const saved = await upsertLibraryCurrentRevisionIn(sql, {
    kind: "skill",
    ...input,
    expectedRevision: existing?.latestRevision ?? 0,
    userId,
    storedContent: storedContent ?? input.content,
    digest: hashSkillContent(input.content),
    verifyExisting(library) {
      if (
        library.scope !== input.scope ||
        (library.scope === "personal" && library.ownerId !== userId) ||
        (library.scope === "project" && library.projectId !== input.projectId)
      )
        throw new CommandError("not-found", "Skill not found");
    },
    onInserted: (inserted) =>
      initializeLibraryCoverIn(sql, "skill", inserted.id, defaultLibraryCover(inserted.id), userId),
    fail,
  });
  return { libraryId: saved.libraryId, revisionId: saved.revisionId };
}

async function chooseSkillIn(
  sql: DatabaseTransaction,
  value: unknown,
  userId: string,
  projectId?: string,
) {
  const input = skillChoiceInput.parse(value);
  if (projectId && input.projectId !== projectId)
    throw new CommandError("conflict", "Skill choice Project does not match its context");
  await authorizeSkillScopeIn(sql, userId, input.scope, input.projectId);
  if (input.scope !== "system" && !input.projectId)
    throw new CommandError("conflict", "Select a Project for skill choices");
  if (input.state === "required" && input.scope === "personal")
    throw new CommandError("conflict", "Only managers can require a skill");
  await saveLibraryChoiceIn(sql, {
    kind: "skill",
    ...input,
    userId,
    deleteOnInherit: true,
    notFoundMessage: "Skill is unavailable at this scope",
    fail,
    async beforeWrite() {
      const view = await viewSkillLibraryIn(sql, userId, input.projectId);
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

export function createSkillLibraryController(database: ReturnType<typeof createDatabase>) {
  return {
    async checkSource(revisionId: string, userId: string, projectId?: string) {
      const revision = await database.client.begin((sql) =>
        inspectSkillRevisionIn(sql, revisionId, userId, projectId),
      );
      if (!revision.content.origin)
        throw new CommandError("conflict", "This skill has no repository source");
      return checkSkillSourceUpdate({
        repository: revision.content.origin.repository,
        commit: revision.content.origin.commit,
        path: revision.content.origin.path,
      });
    },
    async preview(value: unknown, userId: string, repository = false) {
      await requireActiveAccountIn(database.client, userId);
      return repository ? previewRepositorySkill(value) : previewSkillImport(value);
    },
    async view(userId: string, projectId?: string) {
      const missing = await missingStarterSkills(database.db);
      const starters = missing.length
        ? new Map(
            await Promise.all(
              missing.map(
                async (s) =>
                  [
                    s.id,
                    await encodeSkillContentForStorage(skillContentInput.parse(s.content)),
                  ] as const,
              ),
            ),
          )
        : undefined;
      return database.client.begin((sql) => this.viewIn(sql, userId, projectId, starters));
    },
    async viewIn(
      sql: DatabaseTransaction,
      userId: string,
      projectId?: string,
      preEncodedStarters?: ReadonlyMap<string, Record<string, unknown>>,
    ) {
      const access = await skillCapabilitiesIn(sql, userId, projectId);
      await seedStarterSkillsIn(sql, userId, preEncodedStarters);
      return viewSkillLibraryIn(sql, userId, projectId, access);
    },
    saveIn: saveSkillIn,
    async save(value: unknown, userId: string) {
      const input = skillLibrarySaveInput.parse(value);
      const storedContent = await encodeSkillContentForStorage(input.content);
      return database.client.begin((sql) => saveSkillIn(sql, input, userId, storedContent));
    },
    cover: (value: unknown, userId: string) =>
      database.client.begin(async (sql) => {
        const input = libraryCoverInput.parse(value);
        const library = await lockLibraryItemIn(sql, "skill", input.libraryId);
        if (!library || (library.scope === "personal" && library.ownerId !== userId))
          throw new CommandError("not-found", "Skill not found");
        await authorizeSkillScopeIn(
          sql,
          userId,
          skillScopeInput.parse(library.scope),
          library.projectId ?? undefined,
        );
        return saveLibraryCoverIn(sql, "skill", input, userId);
      }),
    chooseIn: chooseSkillIn,
    choose: (value: unknown, userId: string, projectId?: string) =>
      database.client.begin((sql) => chooseSkillIn(sql, value, userId, projectId)),
    inspect: (revisionId: string, userId: string, projectId?: string) =>
      database.client.begin((sql) => inspectSkillRevisionIn(sql, revisionId, userId, projectId)),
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

function parseGitHubSource(value: unknown) {
  const input = repositorySkillImportInput.parse(value);
  return {
    input,
    repository: input.repository.replace(/\/$/, "").slice("https://github.com/".length),
    directory: input.path.slice(0, -"/SKILL.md".length),
  };
}

async function fetchPinnedBytes(url: string) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`The pinned source could not be read (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > 2_000_000) throw new Error("Source response exceeds the package limit");
  return bytes;
}

async function previewRepositorySkill(value: unknown) {
  const { input, repository, directory } = parseGitHubSource(value);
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
          await fetchPinnedBytes(
            `https://api.github.com/repos/${repository}/git/trees/${input.commit}?recursive=1`,
          ),
        ),
      ),
    );
  if (tree.truncated)
    throw new Error("Repository tree is truncated; use a complete file package import");
  const selected = tree.tree.filter((f) => f.path.startsWith(`${directory}/`) && f.type === "blob");
  const licenceFile =
    selected.find((f) => /^LICENSE(?:\.txt|\.md)?$/i.test(f.path.slice(directory.length + 1))) ??
    tree.tree.find((f) => /^LICENSE(?:\.txt|\.md)?$/i.test(f.path));
  if (licenceFile && !selected.includes(licenceFile)) selected.push(licenceFile);
  if (
    selected.length > 65 ||
    selected.some((f) => !["100644", "100755"].includes(f.mode)) ||
    selected.reduce((sum, f) => sum + (f.size ?? 2_000_001), 0) > 1_400_000
  )
    throw new Error(
      "Import needs a bounded package of regular files; symlinks and oversized packages are unsupported",
    );
  const files = [];
  let licenceText = "";
  for (const file of selected) {
    const bytes = await fetchPinnedBytes(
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
    { redirect: "error", signal: AbortSignal.timeout(15_000) },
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
