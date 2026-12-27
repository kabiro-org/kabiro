import { createHash } from "node:crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { listVisibleLibraryChoicesIn, listVisibleSkillsIn } from "#db/library-item";
import { libraryItem, ticket } from "#db/schema";
import {
  type LibraryCapabilities,
  librarySkillAssignments,
  type SkillLibraryView,
  type SkillRevision,
  type SkillRole,
  skillChoiceInput,
  skillContentInput,
  skillLibrarySaveInput,
  skillRevisionInput,
  skillScopeInput,
} from "#domain/skills-and-mcp";
import { libraryCapabilitiesIn, projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { activeRuns } from "../active-runs";
import { canEditLibraryEntry, chooseLibraryItemIn, saveLibraryItemIn } from "./library-core";
import { starterSkills } from "./starters";

const starterById = new Map(starterSkills.map((s) => [s.id, s]));
const skillRevisionColumns = {
  id: libraryItem.id,
  revision: libraryItem.latestRevision,
  content: libraryItem.currentContent,
};
const { key, name, description, roles, manualOnly, origin, review } = skillContentInput.shape;
const skillSummarySchema = z.object({ key, name, description, roles, manualOnly, origin, review });
const revisionMetaSchema = skillRevisionInput.omit({ content: true });

const parseSkillRevisionRow = (
  row: { id: string; revision: number; content: unknown },
  summaryOnly = false,
): SkillRevision =>
  summaryOnly
    ? {
        ...revisionMetaSchema.parse(row),
        content: { ...skillSummarySchema.parse(row.content), instructions: "", references: [] },
      }
    : skillRevisionInput.parse({ ...row, content: skillContentInput.parse(row.content) });

async function materializeStarterIn(db: DbExecutor, id: string, userId: string) {
  const starter = starterById.get(id);
  if (!starter) return;
  await db
    .insert(libraryItem)
    .values({
      id: starter.id,
      kind: "skill",
      scope: "system",
      latestRevision: 1,
      currentContent: starter.content,
      currentCreatedBy: userId,
    })
    .onConflictDoNothing();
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
  const dbIds = new Set(visible.map((s) => s.id));
  const allIds = [...dbIds, ...starterSkills.map((s) => s.id).filter((id) => !dbIds.has(id))];
  const dbChoices = (await listVisibleLibraryChoicesIn(db, allIds, userId, projectId)).map(
    ({ libraryId, choice: { scope, role, state } }) => ({ libraryId, scope, role, state }),
  );
  const hasSystemChoice = new Set(
    dbChoices.filter((c) => c.scope === "system").map((c) => `${c.libraryId}:${c.role}`),
  );
  const choices = [
    ...dbChoices,
    ...starterSkills.flatMap((s) =>
      s.enabled
        ? s.content.roles
            .filter((role) => !hasSystemChoice.has(`${s.id}:${role}`))
            .map((role) => ({
              libraryId: s.id,
              scope: "system" as const,
              role,
              state: "enable" as const,
            }))
        : [],
    ),
  ];
  const dbEntries = visible.flatMap((library) =>
    library.currentContent
      ? [
          {
            id: library.id,
            scope: skillScopeInput.parse(library.scope),
            ownerId: library.ownerId,
            projectId: library.projectId,
            editable: canEditLibraryEntry(library, userId, access),
            current: parseSkillRevisionRow(
              { id: library.id, revision: library.latestRevision, content: library.currentContent },
              summaryOnly,
            ),
          },
        ]
      : [],
  );
  const memoryStarters = starterSkills
    .filter((s) => !dbIds.has(s.id))
    .map((s) => ({
      id: s.id,
      scope: "system" as const,
      ownerId: null,
      projectId: null,
      editable: access.canManageSystem,
      current: parseSkillRevisionRow({ id: s.id, revision: 1, content: s.content }, summaryOnly),
    }));
  return { ...access, choices, entries: [...dbEntries, ...memoryStarters] };
}

export function createSkillController(database: ReturnType<typeof createDatabase>) {
  const viewIn = (db: DbExecutor, userId: string, projectId?: string, summaryOnly = false) =>
    viewSkillLibraryIn(db, userId, projectId, undefined, summaryOnly);

  const library = {
    viewIn,
    view: (userId: string, projectId?: string, summaryOnly = false) =>
      viewSkillLibraryIn(database.db, userId, projectId, undefined, summaryOnly),
    save: (value: unknown, userId: string) =>
      database.db.transaction(async (db) => {
        const input = skillLibrarySaveInput.parse(value);
        if (starterById.has(input.libraryId))
          await materializeStarterIn(db, input.libraryId, userId);
        const item = await saveLibraryItemIn(db, "skill", {
          libraryId: input.libraryId,
          scope: input.scope,
          projectId: input.projectId,
          userId,
          storedContent: input.content,
        });
        return { libraryId: item.id, revision: item.latestRevision };
      }),
    choose: (value: unknown, userId: string, projectId?: string) =>
      database.db.transaction(async (db) => {
        const input = skillChoiceInput.parse(value);
        if (projectId && input.projectId !== projectId)
          throw new CommandError("conflict", "Skill choice Project does not match its context");
        await materializeStarterIn(db, input.libraryId, userId);
        const view = await viewSkillLibraryIn(db, userId, input.projectId, undefined, true);
        const entry = view.entries.find((item) => item.id === input.libraryId);
        await chooseLibraryItemIn(db, "skill", {
          ...input,
          userId,
          entry: entry
            ? { id: entry.id, scope: entry.scope, roles: entry.current.content.roles }
            : undefined,
        });
        return { saved: true };
      }),
    inspect: (id: string, userId: string, projectId?: string) =>
      database.db.transaction(async (db) => {
        await libraryCapabilitiesIn(db, userId, projectId);
        const active =
          Boolean(projectId) &&
          activeRuns
            .all()
            .some(
              (r) =>
                r.projectId === projectId && r.ticketId !== null && r.skillRevisionIds.includes(id),
            );
        const [row] = await db
          .select(skillRevisionColumns)
          .from(libraryItem)
          .where(
            and(
              eq(libraryItem.kind, "skill"),
              eq(libraryItem.id, id),
              ...(active
                ? []
                : [
                    or(
                      eq(libraryItem.scope, "system"),
                      eq(libraryItem.ownerId, userId),
                      projectId ? eq(libraryItem.projectId, projectId) : undefined,
                    ),
                  ]),
            ),
          );
        if (row) return parseSkillRevisionRow(row);
        const starter = starterById.get(id);
        if (starter)
          return parseSkillRevisionRow({ id: starter.id, revision: 1, content: starter.content });
        throw new CommandError("not-found", "Skill version not found");
      }),
  };

  async function load(ids: string[], tx?: DbExecutor): Promise<SkillRevision[]> {
    if (!ids.length) return [];
    const rows = await (tx ?? database.db)
      .select(skillRevisionColumns)
      .from(libraryItem)
      .where(and(eq(libraryItem.kind, "skill"), inArray(libraryItem.id, ids)));
    const byId = new Map(rows.map((row) => [row.id, parseSkillRevisionRow(row)] as const));
    return ids.map((id) => {
      const rev = byId.get(id);
      if (rev) return rev;
      const starter = starterById.get(id);
      if (starter)
        return parseSkillRevisionRow({ id: starter.id, revision: 1, content: starter.content });
      throw new CommandError("unavailable", "The exact admitted Skill content could not be loaded");
    });
  }

  async function resolveAssignment(
    role: SkillRole,
    tx: DbExecutor,
    context: { projectID: string; userID: string; personal?: boolean },
  ) {
    const view = await library.viewIn(tx, context.userID, context.projectID, true);
    let revisionIds: string[];
    try {
      revisionIds = librarySkillAssignments(
        view.entries,
        view.choices,
        role,
        context.personal !== false,
      );
    } catch (error) {
      throw new CommandError(
        "unavailable",
        error instanceof Error ? error.message : "Skill choices are unavailable",
      );
    }
    return { revisions: await load(revisionIds, tx), revisionIds };
  }

  return {
    library,
    getLibraryIn: library.viewIn,
    getLibrary: library.view,
    chooseLibrary: library.choose,
    resolveAssignment,
    async resolve(role: SkillRole, tx: DbExecutor, context: { projectID: string; userID: string }) {
      return (await resolveAssignment(role, tx, context)).revisionIds;
    },
    load,
    async invocations(projectID: string, userID: string, role: SkillRole, changeID?: string) {
      return database.db.transaction(async (tx) => {
        await projectAuthorityIn(tx, userID, projectID);
        let revisions: SkillRevision[] | undefined;
        if (changeID) {
          if (role !== "build")
            throw new CommandError("conflict", "A Change selects Coding guidance only");
          const [row] = await tx
            .select({ id: ticket.id })
            .from(ticket)
            .where(and(eq(ticket.id, changeID), eq(ticket.projectId, projectID)));
          if (!row) throw new CommandError("not-found", "Change not found");
          const active = activeRuns.byChange(changeID) ?? activeRuns.byTicket(changeID);
          if (active && active.kind !== "review")
            revisions = await load(active.skillRevisionIds, tx);
        }
        revisions ??= (await resolveAssignment(role, tx, { projectID, userID })).revisions;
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

export function invokedSkills(prompt: string, revisions: readonly SkillRevision[]) {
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

export const nativeInputSkills = (prompt: string, revisions: readonly SkillRevision[]) =>
  invokedSkills(prompt, revisions).map((r) => ({ id: nativeSkillId(r) }));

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
