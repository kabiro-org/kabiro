import { and, eq, sql as expression } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { libraryChoice, skillLibrary } from "#db/schema";
import { defaultLibraryCover, libraryCoverInput } from "#domain/conversation/library-covers";
import {
  resolveLibraryChoice,
  skillChoiceInput,
  skillLibrarySaveInput,
} from "#domain/conversation/skill-library";
import { CommandError } from "../command-error";
import { initializeLibraryCoverIn, saveLibraryCoverIn } from "../library-covers/api";
import { viewSkillLibraryIn } from "./library-controller-queries";
import {
  authorizeSkillScopeIn,
  listSkillLibrariesIn,
  lockSkillsIn,
  NIL_UUID,
  writeSkillRevisionIn,
} from "./library-controller-store";

export async function saveSkillIn(sql: DatabaseTransaction, value: unknown, userId: string) {
  const input = skillLibrarySaveInput.parse(value);
  await lockSkillsIn(sql);
  await authorizeSkillScopeIn(sql, userId, input.scope, input.projectId);
  let library = (await listSkillLibrariesIn(sql)).find((item) => item.id === input.libraryId);
  if (library) {
    if (
      library.scope !== input.scope ||
      (library.scope === "personal" && library.ownerId !== userId) ||
      (library.scope === "project" && library.projectId !== input.projectId)
    )
      throw new CommandError("not-found", "Skill not found");
  } else {
    if (input.expectedRevision !== 0)
      throw new CommandError("conflict", "The previous skill version is unavailable");
    library = {
      id: input.libraryId,
      storageKey: `library-${input.libraryId}`,
      scope: input.scope,
      ownerId: input.scope === "personal" ? userId : null,
      projectId: input.scope === "project" ? (input.projectId ?? null) : null,
    };
    await drizzleTransaction(sql).insert(skillLibrary).values(library);
    await initializeLibraryCoverIn(
      sql,
      "skill",
      library.id,
      defaultLibraryCover(library.id),
      userId,
    );
  }
  await writeSkillRevisionIn(
    sql,
    library,
    input.revisionId,
    input.expectedRevision,
    input.content,
    userId,
  );
  return { libraryId: library.id, revisionId: input.revisionId };
}

export async function saveSkillCoverIn(sql: DatabaseTransaction, value: unknown, userId: string) {
  const input = libraryCoverInput.parse(value);
  await lockSkillsIn(sql);
  const library = (await listSkillLibrariesIn(sql)).find((item) => item.id === input.libraryId);
  if (!library || (library.scope === "personal" && library.ownerId !== userId))
    throw new CommandError("not-found", "Skill not found");
  await authorizeSkillScopeIn(sql, userId, library.scope, library.projectId ?? undefined);
  return saveLibraryCoverIn(sql, "skill", input, userId);
}

export async function chooseSkillIn(sql: DatabaseTransaction, value: unknown, userId: string) {
  const input = skillChoiceInput.parse(value);
  await lockSkillsIn(sql);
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
  const [current] = await db
    .select({ version: libraryChoice.version })
    .from(libraryChoice)
    .where(
      and(
        eq(libraryChoice.kind, "skill"),
        eq(libraryChoice.libraryId, entry.id),
        eq(libraryChoice.scope, input.scope),
        eq(libraryChoice.contextId, context),
        eq(libraryChoice.userId, owner),
        eq(libraryChoice.role, input.role),
      ),
    );
  if ((current?.version ?? 0) !== input.expectedVersion)
    throw new CommandError("conflict", "Skill choices changed elsewhere. Reload before saving.");
  const nextVersion = (current?.version ?? 0) + 1;
  await db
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
    .onConflictDoUpdate({
      target: [
        libraryChoice.kind,
        libraryChoice.libraryId,
        libraryChoice.scope,
        libraryChoice.contextId,
        libraryChoice.userId,
        libraryChoice.role,
      ],
      set: {
        state: input.state,
        revisionId: revision.id,
        version: nextVersion,
        updatedAt: expression`now()`,
      },
    });
  return { saved: true };
}
