import { createHash } from "node:crypto";
import { and, asc, eq, sql as expression, inArray, isNull, or } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { libraryChoice, libraryItem, ticket } from "#db/schema";
import {
  canEditLibraryEntry,
  canManageLibraryScope,
  librarySkillAssignments,
  type SkillContent,
  type SkillLibraryView,
  type SkillRevision,
  type SkillRole,
  type SkillScope,
  skillChoiceInput,
  skillLibrarySaveInput,
} from "#domain/skills-and-mcp";
import { libraryCapabilitiesIn, projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { activeRuns } from "../active-runs";
import { starterSkills } from "./starters";

const starterById = new Map(starterSkills.map((s) => [s.id, s]));

const toRevision = (
  id: string,
  revision: number,
  raw: unknown,
  summaryOnly = false,
): SkillRevision => {
  const c = raw as SkillContent;
  return { id, revision, content: summaryOnly ? { ...c, instructions: "", references: [] } : c };
};

async function authorizeScopeIn(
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
  return access;
}

async function materializeStarterIn(db: DbExecutor, id: string) {
  const s = starterById.get(id);
  if (s)
    await db
      .insert(libraryItem)
      .values({ id: s.id, scope: "system", latestRevision: 1, currentContent: s.content })
      .onConflictDoNothing();
}

async function saveSkillIn(db: DbExecutor, value: unknown, userId: string) {
  const input = skillLibrarySaveInput.parse(value);
  const access = await authorizeScopeIn(db, userId, input.scope, input.projectId);
  await materializeStarterIn(db, input.libraryId);
  const [existing] = await db
    .select({
      id: libraryItem.id,
      scope: libraryItem.scope,
      ownerId: libraryItem.ownerId,
      projectId: libraryItem.projectId,
    })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "skill"), eq(libraryItem.id, input.libraryId)));
  const expectedProject = input.scope === "project" ? (input.projectId ?? null) : null;
  const expectedOwner = input.scope === "personal" ? userId : null;
  if (
    existing &&
    (!canEditLibraryEntry(existing, userId, access) ||
      existing.scope !== input.scope ||
      existing.projectId !== expectedProject)
  )
    throw new CommandError("not-found", "Skill not found");
  if (!existing) {
    const [created] = await db
      .insert(libraryItem)
      .values({
        id: input.libraryId,
        scope: input.scope,
        ownerId: expectedOwner,
        projectId: expectedProject,
        latestRevision: 1,
        currentContent: input.content,
      })
      .onConflictDoNothing()
      .returning({ id: libraryItem.id, revision: libraryItem.latestRevision });
    if (!created) throw new CommandError("conflict", "Skill already exists");
    return { libraryId: created.id, revision: created.revision };
  }
  const [updated] = await db
    .update(libraryItem)
    .set({
      latestRevision: expression`${libraryItem.latestRevision} + 1`,
      currentContent: input.content,
    })
    .where(
      and(
        eq(libraryItem.id, input.libraryId),
        eq(libraryItem.kind, "skill"),
        eq(libraryItem.scope, input.scope),
        expectedOwner ? eq(libraryItem.ownerId, expectedOwner) : isNull(libraryItem.ownerId),
        expectedProject
          ? eq(libraryItem.projectId, expectedProject)
          : isNull(libraryItem.projectId),
      ),
    )
    .returning({ id: libraryItem.id, revision: libraryItem.latestRevision });
  if (!updated) throw new CommandError("not-found", "Skill not found");
  return { libraryId: updated.id, revision: updated.revision };
}

async function chooseSkillIn(db: DbExecutor, value: unknown, userId: string, projectId?: string) {
  const input = skillChoiceInput.parse(value);
  if (projectId && input.projectId !== projectId)
    throw new CommandError("conflict", "Skill choice Project does not match its context");
  if (!input.projectId && input.scope !== "system")
    throw new CommandError("conflict", "Select a Project before saving choices");
  await authorizeScopeIn(db, userId, input.scope, input.projectId);
  await materializeStarterIn(db, input.libraryId);
  const [entry] = await db
    .select({
      id: libraryItem.id,
      scope: libraryItem.scope,
      ownerId: libraryItem.ownerId,
      projectId: libraryItem.projectId,
      content: libraryItem.currentContent,
    })
    .from(libraryItem)
    .where(
      and(
        eq(libraryItem.id, input.libraryId),
        eq(libraryItem.kind, "skill"),
        or(
          eq(libraryItem.scope, "system"),
          eq(libraryItem.ownerId, userId),
          input.projectId ? eq(libraryItem.projectId, input.projectId) : undefined,
        ),
      ),
    );
  if (!entry?.content) throw new CommandError("not-found", "Skill not found");
  if (input.scope === "system" && entry.scope !== "system")
    throw new CommandError("not-found", "Kabiro defaults require a Kabiro-owned entry");
  if (input.scope !== "personal" && entry.scope === "personal")
    throw new CommandError(
      "not-found",
      "Create a shared definition before setting shared defaults",
    );
  if (!(entry.content as SkillContent).roles.includes(input.role))
    throw new CommandError("conflict", "Entry is unavailable for this work type");
  const scopedProject = input.scope === "system" ? null : (input.projectId ?? null);
  const scopedUser = input.scope === "personal" ? userId : null;
  if (input.state === "inherit") {
    await db
      .delete(libraryChoice)
      .where(
        and(
          eq(libraryChoice.itemId, input.libraryId),
          eq(libraryChoice.scope, input.scope),
          scopedProject
            ? eq(libraryChoice.projectId, scopedProject)
            : isNull(libraryChoice.projectId),
          scopedUser ? eq(libraryChoice.userId, scopedUser) : isNull(libraryChoice.userId),
          eq(libraryChoice.role, input.role),
        ),
      );
    return { saved: true };
  }
  await db
    .insert(libraryChoice)
    .values({
      id: crypto.randomUUID(),
      itemId: input.libraryId,
      scope: input.scope,
      projectId: scopedProject,
      userId: scopedUser,
      role: input.role,
      state: input.state,
    })
    .onConflictDoUpdate({
      target: [
        libraryChoice.itemId,
        libraryChoice.scope,
        libraryChoice.projectId,
        libraryChoice.userId,
        libraryChoice.role,
      ],
      set: { state: input.state },
    });
  return { saved: true };
}

async function viewSkillLibraryIn(
  db: DbExecutor,
  userId: string,
  projectId?: string,
  summaryOnly = false,
): Promise<SkillLibraryView> {
  const access = await libraryCapabilitiesIn(db, userId, projectId);
  const visible = await db
    .select({
      id: libraryItem.id,
      scope: libraryItem.scope,
      ownerId: libraryItem.ownerId,
      projectId: libraryItem.projectId,
      latestRevision: libraryItem.latestRevision,
      currentContent: summaryOnly
        ? expression<
            typeof libraryItem.$inferSelect.currentContent
          >`${libraryItem.currentContent} - 'instructions' - 'references'`
        : libraryItem.currentContent,
    })
    .from(libraryItem)
    .where(
      and(
        eq(libraryItem.kind, "skill"),
        or(
          eq(libraryItem.scope, "system"),
          eq(libraryItem.ownerId, userId),
          projectId ? eq(libraryItem.projectId, projectId) : undefined,
        ),
      ),
    )
    .orderBy(asc(libraryItem.scope), asc(libraryItem.id));

  const dbIds = new Set(visible.map((s) => s.id));
  const allIds = [...dbIds, ...starterSkills.map((s) => s.id).filter((id) => !dbIds.has(id))];
  const dbChoices = allIds.length
    ? await db
        .select({
          libraryId: libraryChoice.itemId,
          scope: libraryChoice.scope,
          role: libraryChoice.role,
          state: libraryChoice.state,
        })
        .from(libraryChoice)
        .where(
          and(
            inArray(libraryChoice.itemId, allIds),
            or(
              eq(libraryChoice.scope, "system"),
              projectId
                ? and(eq(libraryChoice.projectId, projectId), eq(libraryChoice.scope, "project"))
                : undefined,
              and(
                projectId
                  ? eq(libraryChoice.projectId, projectId)
                  : isNull(libraryChoice.projectId),
                eq(libraryChoice.scope, "personal"),
                eq(libraryChoice.userId, userId),
              ),
            ),
          ),
        )
    : [];

  const sysKeys = new Set(
    dbChoices.filter((c) => c.scope === "system").map((c) => `${c.libraryId}:${c.role}`),
  );
  return {
    ...access,
    choices: [
      ...dbChoices.map((c) => ({
        libraryId: c.libraryId,
        scope: c.scope as SkillScope,
        role: c.role as SkillRole,
        state: c.state as "inherit" | "enable" | "disable",
      })),
      ...starterSkills.flatMap((s) =>
        s.enabled
          ? s.content.roles
              .filter((role) => !sysKeys.has(`${s.id}:${role}`))
              .map((role) => ({
                libraryId: s.id,
                scope: "system" as const,
                role,
                state: "enable" as const,
              }))
          : [],
      ),
    ],
    entries: [
      ...visible.flatMap((r) =>
        r.currentContent
          ? [
              {
                id: r.id,
                scope: r.scope as SkillScope,
                ownerId: r.ownerId,
                projectId: r.projectId,
                editable: canEditLibraryEntry(r, userId, access),
                current: toRevision(r.id, r.latestRevision, r.currentContent, summaryOnly),
              },
            ]
          : [],
      ),
      ...starterSkills
        .filter((s) => !dbIds.has(s.id))
        .map((s) => ({
          id: s.id,
          scope: "system" as const,
          ownerId: null,
          projectId: null,
          editable: access.canManageSystem,
          current: toRevision(s.id, 1, s.content, summaryOnly),
        })),
    ],
  };
}

export function createSkillController(database: ReturnType<typeof createDatabase>) {
  async function load(ids: string[], tx?: DbExecutor): Promise<SkillRevision[]> {
    if (!ids.length) return [];
    const rows = await (tx ?? database.db)
      .select({
        id: libraryItem.id,
        revision: libraryItem.latestRevision,
        content: libraryItem.currentContent,
      })
      .from(libraryItem)
      .where(and(eq(libraryItem.kind, "skill"), inArray(libraryItem.id, ids)));
    const byId = new Map(rows.map((r) => [r.id, toRevision(r.id, r.revision, r.content)] as const));
    return ids.map((id) => {
      const rev = byId.get(id);
      if (rev) return rev;
      const starter = starterById.get(id);
      if (starter) return toRevision(starter.id, 1, starter.content);
      throw new CommandError("unavailable", "The exact admitted Skill content could not be loaded");
    });
  }

  async function resolveAssignment(
    role: SkillRole,
    tx: DbExecutor,
    context: { projectID: string; userID: string; personal?: boolean },
  ) {
    const view = await viewSkillLibraryIn(tx, context.userID, context.projectID, true);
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
    viewIn: viewSkillLibraryIn,
    view: (userId: string, projectId?: string, summaryOnly = false) =>
      viewSkillLibraryIn(database.db, userId, projectId, summaryOnly),
    save: (value: unknown, userId: string) =>
      database.db.transaction((db) => saveSkillIn(db, value, userId)),
    choose: (value: unknown, userId: string, projectId?: string) =>
      database.db.transaction((db) => chooseSkillIn(db, value, userId, projectId)),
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
