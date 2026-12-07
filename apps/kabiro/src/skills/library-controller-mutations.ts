import { createHash } from "node:crypto";
import { and, eq, sql as expression } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { libraryChoice, libraryShareProposal, skillLibrary, skillRevision } from "#db/schema";
import { defaultLibraryCover, libraryCoverInput } from "#domain/conversation/library-covers";
import {
  resolveLibraryChoice,
  skillChoiceInput,
  skillLibrarySaveInput,
  skillScopeInput,
} from "#domain/conversation/skill-library";
import { skillContentInput } from "#domain/conversation/skills";
import { CommandError } from "../command-error";
import {
  initializeLibraryCoverIn,
  libraryCoversIn,
  saveLibraryCoverIn,
} from "../library-covers/api";
import { viewSkillLibraryIn } from "./library-controller-queries";
import {
  authorizeSkillScopeIn,
  listSkillLibrariesIn,
  lockSkillsIn,
  NIL_UUID,
  type SkillLibraryRecord,
  skillCapabilitiesIn,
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

export async function proposeSkillSharingIn(
  sql: DatabaseTransaction,
  id: string,
  revisionId: string,
  target: "project" | "system",
  projectId: string | undefined,
  userId: string,
) {
  await lockSkillsIn(sql);
  await skillCapabilitiesIn(sql, userId, projectId);
  if (target === "project" && !projectId)
    throw new CommandError("conflict", "Select a Project to share with");
  const db = drizzleTransaction(sql);
  const [owned] = await db
    .select({ revisionId: skillRevision.id })
    .from(skillRevision)
    .innerJoin(skillLibrary, eq(skillLibrary.id, skillRevision.libraryId))
    .where(and(eq(skillRevision.id, revisionId), eq(skillLibrary.ownerId, userId)));
  if (!owned) throw new CommandError("not-found", "Personal skill version not found");
  const targetProjectId = target === "project" ? (projectId ?? null) : null;
  const [existing] = await db
    .select({
      kind: libraryShareProposal.kind,
      revisionId: libraryShareProposal.revisionId,
      proposedBy: libraryShareProposal.proposedBy,
      target: libraryShareProposal.target,
      projectId: libraryShareProposal.projectId,
    })
    .from(libraryShareProposal)
    .where(eq(libraryShareProposal.id, id));
  if (existing) {
    if (
      existing.kind !== "skill" ||
      existing.revisionId !== revisionId ||
      existing.proposedBy !== userId ||
      existing.target !== target ||
      existing.projectId !== targetProjectId
    )
      throw new CommandError("conflict", "Sharing identity reused with different input");
    return { id };
  }
  await db
    .insert(libraryShareProposal)
    .values({
      id,
      kind: "skill",
      revisionId,
      target,
      projectId: targetProjectId,
      state: "proposed",
      proposedBy: userId,
    })
    .onConflictDoNothing();
  return { id };
}

export async function acceptSkillSharingIn(
  sql: DatabaseTransaction,
  proposalId: string,
  userId: string,
) {
  await lockSkillsIn(sql);
  const db = drizzleTransaction(sql);
  const [proposal] = await db
    .select({
      revisionId: libraryShareProposal.revisionId,
      target: libraryShareProposal.target,
      projectId: libraryShareProposal.projectId,
      accepted: libraryShareProposal.acceptedLibraryId,
      content: skillRevision.content,
      sourceLibraryId: skillRevision.libraryId,
    })
    .from(libraryShareProposal)
    .innerJoin(skillRevision, eq(skillRevision.id, libraryShareProposal.revisionId))
    .where(and(eq(libraryShareProposal.id, proposalId), eq(libraryShareProposal.kind, "skill")));
  if (!proposal) throw new CommandError("not-found", "Sharing proposal not found");
  const target = skillScopeInput.extract(["system", "project"]).parse(proposal.target);
  await authorizeSkillScopeIn(sql, userId, target, proposal.projectId ?? undefined);
  if (proposal.accepted) return { libraryId: proposal.accepted };
  const library: SkillLibraryRecord = {
    id: proposalId,
    storageKey: `shared-${proposalId}`,
    scope: target,
    ownerId: null,
    projectId: proposal.projectId,
  };
  await db.insert(skillLibrary).values(library);
  const cover = proposal.sourceLibraryId
    ? (await libraryCoversIn(sql, "skill", [proposal.sourceLibraryId])).get(
        proposal.sourceLibraryId,
      )
    : undefined;
  await initializeLibraryCoverIn(
    sql,
    "skill",
    library.id,
    cover?.key ?? defaultLibraryCover(library.id),
    userId,
  );
  // Deterministic copy identity, isolated from the author's mutable future versions.
  const identity = createHash("md5").update(`shared-revision:${proposalId}`).digest("hex");
  const revisionId = `${identity.slice(0, 8)}-${identity.slice(8, 12)}-4${identity.slice(13, 16)}-8${identity.slice(17, 20)}-${identity.slice(20)}`;
  await writeSkillRevisionIn(
    sql,
    library,
    revisionId,
    0,
    skillContentInput.parse(proposal.content),
    userId,
    proposal.revisionId,
  );
  await db
    .update(libraryShareProposal)
    .set({
      state: "accepted",
      acceptedLibraryId: library.id,
      acceptedBy: userId,
      acceptedAt: expression<Date>`now()`,
      updatedAt: expression<Date>`now()`,
      completedAt: expression<Date>`now()`,
    })
    .where(and(eq(libraryShareProposal.id, proposalId), eq(libraryShareProposal.kind, "skill")));
  return { libraryId: library.id };
}
