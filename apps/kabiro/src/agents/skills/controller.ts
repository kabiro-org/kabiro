import { createHash } from "node:crypto";
import { and, asc, eq, exists, sql as expression, inArray, isNotNull, or } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import {
  listVisibleLibraryChoicesIn,
  listVisibleSkillsIn,
  saveLibraryChoiceIn,
  upsertSkillCurrentRevisionIn,
} from "#db/library-item";
import { agentTurn, authUser, change, libraryChoice, libraryItem } from "#db/schema";
import { agentTurnAuthorityInput } from "#domain/agent-execution";
import { resolveScopedChoice } from "#domain/schema-primitives";
import {
  canEditLibraryEntry,
  canManageLibraryScope,
  type LibraryCapabilities,
  librarySkillAssignments,
  NIL_UUID,
  parseLibraryCoverKey,
  type SkillContent,
  type SkillLibraryView,
  type SkillRevision,
  type SkillRole,
  type SkillScope,
  skillChoiceInput,
  skillContentInput,
  skillLibrarySaveInput,
  skillRevisionInput,
  skillScopeInput,
} from "#domain/skills-and-mcp";
import { libraryCapabilitiesIn, projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { libraryFail, saveAuthorizedLibraryCover } from "./library-shared";
import { starterSkills } from "./starters";

const starterSkillIds = starterSkills.map((s) => s.id);
const skillRevisionColumns = {
  id: libraryItem.currentRevisionId,
  revision: libraryItem.latestRevision,
  content: libraryItem.currentContent,
  digest: libraryItem.currentContentDigest,
};

export const hashSkillContent = (content: SkillContent) =>
  createHash("sha256").update(JSON.stringify(content)).digest("hex");

const parseSkillRevisionRow = (row: {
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
  const existingIds = new Set(
    (
      await db
        .select({ id: libraryItem.id })
        .from(libraryItem)
        .where(and(eq(libraryItem.kind, "skill"), inArray(libraryItem.id, starterSkillIds)))
    ).map((r) => r.id),
  );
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
      .insert(libraryItem)
      .values({
        id: starter.id,
        kind: "skill",
        scope: "system",
        latestRevision: 1,
        currentRevisionId: starter.revisionId,
        currentContent: starter.content,
        currentContentDigest: hashSkillContent(starter.content),
        currentCreatedBy: authorId,
      })
      .onConflictDoNothing()
      .returning({ id: libraryItem.id });
    if (inserted && starter.enabled && starter.content.roles.length)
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

async function viewSkillLibraryIn(
  db: DbExecutor,
  userId: string,
  projectId?: string,
  existingAccess?: LibraryCapabilities,
  summaryOnly = false,
): Promise<SkillLibraryView> {
  const access = existingAccess ?? (await libraryCapabilitiesIn(db, userId, projectId));
  const visible = await listVisibleSkillsIn(db, userId, projectId, summaryOnly);
  const choices = (
    await listVisibleLibraryChoicesIn(
      db,
      "skill",
      visible.map((s) => s.id),
      userId,
      projectId,
    )
  ).map(({ libraryId, choice: { scope, role, state } }) => ({ libraryId, scope, role, state }));
  const entries = visible.flatMap((library) => {
    if (!library.currentRevisionId || !library.currentContent || !library.currentContentDigest)
      return [];
    const contentInput = summaryOnly
      ? {
          ...(library.currentContent as Record<string, unknown>),
          instructions: "summary",
          references: [],
        }
      : library.currentContent;
    const parsed = parseSkillRevisionRow({
      id: library.currentRevisionId,
      revision: library.latestRevision,
      content: contentInput,
      digest: library.currentContentDigest,
    });
    const current = summaryOnly
      ? {
          ...parsed,
          content: { ...parsed.content, instructions: "", references: [] },
        }
      : parsed;
    return [
      {
        id: library.id,
        scope: skillScopeInput.parse(library.scope),
        ownerId: library.ownerId,
        projectId: library.projectId,
        editable: canEditLibraryEntry(library, userId, access),
        coverKey: parseLibraryCoverKey(library.coverKey),
        current,
      },
    ];
  });
  return { ...access, choices, entries };
}

export function createSkillController(database: ReturnType<typeof createDatabase>) {
  let startersSeeded = false;
  let seedingPromise: Promise<void> | undefined;
  const ensureStartersCommitted = (userId: string): Promise<void> => {
    if (startersSeeded) return Promise.resolve();
    if (!seedingPromise) {
      seedingPromise = database.db
        .transaction((tx) => seedStarterSkillsIn(tx, userId))
        .then(
          () => {
            startersSeeded = true;
          },
          (cause) => {
            seedingPromise = undefined;
            throw cause;
          },
        );
    }
    return seedingPromise;
  };
  const viewIn = async (
    db: DbExecutor,
    userId: string,
    projectId?: string,
    summaryOnly = false,
  ) => {
    const access = await libraryCapabilitiesIn(db, userId, projectId);
    if (!startersSeeded) await seedStarterSkillsIn(db, userId);
    return viewSkillLibraryIn(db, userId, projectId, access, summaryOnly);
  };
  const library = {
    viewIn,
    view: async (userId: string, projectId?: string, summaryOnly = false) => {
      await ensureStartersCommitted(userId);
      const access = await libraryCapabilitiesIn(database.db, userId, projectId);
      return viewSkillLibraryIn(database.db, userId, projectId, access, summaryOnly);
    },
    save: (value: unknown, userId: string) =>
      database.db.transaction(async (db) => {
        const input = skillLibrarySaveInput.parse(value);
        await authorizeSkillScopeIn(db, userId, input.scope, input.projectId);
        const [existing] = await db
          .select({ latestRevision: libraryItem.latestRevision })
          .from(libraryItem)
          .where(and(eq(libraryItem.id, input.libraryId), eq(libraryItem.kind, "skill")));
        const saved = await upsertSkillCurrentRevisionIn(db, {
          ...input,
          expectedRevision: existing?.latestRevision ?? 0,
          userId,
          storedContent: input.content,
          digest: hashSkillContent(input.content),
          verifyExisting(item) {
            if (
              item.scope !== input.scope ||
              (item.scope === "personal" && item.ownerId !== userId) ||
              (item.scope === "project" && item.projectId !== input.projectId)
            )
              throw new CommandError("not-found", "Skill not found");
          },
          fail: libraryFail,
        });
        return { libraryId: saved.libraryId, revisionId: saved.revisionId };
      }),
    choose: (value: unknown, userId: string, projectId?: string) =>
      database.db.transaction(async (db) => {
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
          fail: libraryFail,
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
                item.scope !== input.scope &&
                (input.scope === "personal" || item.scope === "system"),
            );
            if (resolveScopedChoice(parents, entry.id, input.role)?.state === "required")
              throw new CommandError("conflict", "This skill is required by an inherited rule");
            if (!entry.current.content.roles.includes(input.role))
              throw new CommandError("conflict", "Select an available role for this skill");
          },
        });
        return { saved: true };
      }),
    saveCover: (value: unknown, userId: string) =>
      saveAuthorizedLibraryCover(database, "skill", value, userId),
    inspect: (revisionId: string, userId: string, projectId?: string) =>
      database.db.transaction(async (db) => {
        await libraryCapabilitiesIn(db, userId, projectId);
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
      }),
  };

  return {
    library,
    getLibraryIn: library.viewIn,
    getLibrary: library.view,
    chooseLibrary: library.choose,
    async resolveAssignment(
      role: SkillRole,
      tx: DbExecutor,
      context: { projectID: string; userID: string; personal?: boolean },
    ) {
      const view = await library.viewIn(tx, context.userID, context.projectID, true);
      try {
        const assignments = librarySkillAssignments(
          view.entries,
          view.choices,
          role,
          context.personal !== false,
        );
        return {
          revisionIds: assignments.map((i) => i.revisionId),
          requiredRevisionIds: assignments.filter((i) => i.required).map((i) => i.revisionId),
        };
      } catch (error) {
        throw new CommandError(
          "unavailable",
          error instanceof Error ? error.message : "Skill choices are unavailable",
        );
      }
    },
    async resolve(role: SkillRole, tx: DbExecutor, context: { projectID: string; userID: string }) {
      return (await this.resolveAssignment(role, tx, context)).revisionIds;
    },
    async load(ids: string[], tx?: DbExecutor): Promise<SkillRevision[]> {
      if (!ids.length) return [];
      const rows = await (tx ?? database.db)
        .select(skillRevisionColumns)
        .from(libraryItem)
        .where(and(eq(libraryItem.kind, "skill"), inArray(skillRevisionColumns.id, ids)));
      const byId = new Map(rows.map((row) => [row.id, parseSkillRevisionRow(row)] as const));
      return ids.map((id) => {
        const rev = byId.get(id);
        if (!rev)
          throw new CommandError(
            "unavailable",
            "The exact admitted Skill content could not be loaded",
          );
        return rev;
      });
    },
    async invocations(projectID: string, userID: string, role: SkillRole, changeID?: string) {
      return database.db.transaction(async (tx) => {
        await projectAuthorityIn(tx, userID, projectID);
        let ids: string[] | undefined;
        if (changeID) {
          if (role !== "build")
            throw new CommandError("conflict", "A Change selects Coding guidance only");
          const [row] = await tx
            .select({ id: change.id })
            .from(change)
            .where(and(eq(change.id, changeID), eq(change.projectId, projectID)));
          if (!row) throw new CommandError("not-found", "Change not found");
          const [first] = await tx
            .select({ authority: agentTurn.authority })
            .from(agentTurn)
            .where(
              and(
                eq(agentTurn.changeId, changeID),
                expression`NOT (${agentTurn.authority} ? 'review')`,
              ),
            )
            .orderBy(asc(agentTurn.createdAt), asc(agentTurn.id))
            .limit(1);
          if (first) ids = agentTurnAuthorityInput.parse(first.authority).skillRevisionIds;
        }
        ids ??= (await this.resolveAssignment(role, tx, { projectID, userID })).revisionIds;
        const revisions = await this.load(ids, tx);
        const counts = new Map<string, number>();
        for (const rev of revisions)
          counts.set(rev.content.key, (counts.get(rev.content.key) ?? 0) + 1);
        return {
          skills: revisions
            .filter((rev) => counts.get(rev.content.key) === 1)
            .map(({ id, content: { key, name, description } }) => ({ id, key, name, description })),
          conflicts: [...counts].filter(([, count]) => count > 1).map(([key]) => key),
        };
      });
    },
  };
}

export const nativeSkillId = (revision: SkillRevision) => `kabiro-${revision.id}`;

export function invokedSkills(prompt: string, revisions: SkillRevision[]) {
  const keys = [...prompt.matchAll(/(?:^|\s)\/([a-z][a-z0-9-]{1,63})(?=\s|$|[.,!?])/g)].map(
    (m) => m[1],
  );
  return [...new Set(keys)].flatMap((key) => {
    const matches = revisions.filter((r) => r.content.key === key);
    if (matches.length > 1)
      throw new Error(`/${key} matches multiple enabled skills. Rename one before invoking it.`);
    return matches;
  });
}

export function nativeInputSkills(
  prompt: string,
  revisions: SkillRevision[],
  requiredRevisionIDs: readonly string[],
) {
  const required = revisions.filter(
    (r) => requiredRevisionIDs.includes(r.id) && r.content.manualOnly !== true,
  );
  return [
    ...new Map([...required, ...invokedSkills(prompt, revisions)].map((r) => [r.id, r])).values(),
  ].map((r) => ({ id: nativeSkillId(r) }));
}

export function nativeSkillManifest(revisions: SkillRevision[]) {
  const files = revisions.flatMap((revision) => {
    const c = revision.content;
    const frontmatter = `---\nname: ${JSON.stringify(c.name)}\ndescription: ${JSON.stringify(c.description)}\ndisable-model-invocation: ${c.manualOnly ? "true" : "false"}\n---\n${c.instructions}\n`;
    return [{ path: "SKILL.md", body: frontmatter }, ...c.references].map((file) => {
      const bytes = Buffer.from(file.body, "utf8");
      return {
        path: `${nativeSkillId(revision)}/${file.path}`,
        body: bytes.toString("base64"),
        digest: createHash("sha256").update(bytes).digest("hex"),
        executable: false,
      };
    });
  });
  const encoded = JSON.stringify(files);
  if (Buffer.byteLength(encoded) > 7_000_000)
    throw new Error("Enabled skill packages exceed the runtime installation limit");
  return { digest: createHash("sha256").update(encoded).digest("hex"), files };
}

export const skillAdvertisement = (revisions: SkillRevision[]) =>
  revisions
    .map(
      (r) =>
        `/${r.content.key} (${nativeSkillId(r)}): ${r.content.description}${r.content.manualOnly ? " Load only on explicit human invocation." : ""}`,
    )
    .join("\n");
