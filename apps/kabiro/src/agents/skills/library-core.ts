import type { DbExecutor } from "#db/client";
import { getLibraryItemIn, saveLibraryChoiceIn, upsertLibraryItemIn } from "#db/library-item";
import {
  canEditLibraryEntry,
  canManageLibraryScope,
  type LibraryCapabilities,
  type SkillRole,
  type SkillScope,
} from "#domain/skills-and-mcp";
import { libraryCapabilitiesIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

async function authorizeLibraryScopeIn(
  db: DbExecutor,
  userId: string,
  scope: SkillScope,
  projectId: string | undefined,
): Promise<LibraryCapabilities> {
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

export async function saveLibraryItemIn(
  db: DbExecutor,
  p: {
    libraryId: string;
    scope: SkillScope;
    projectId?: string | undefined;
    userId: string;
    storedContent: Record<string, unknown>;
  },
) {
  const access = await authorizeLibraryScopeIn(db, p.userId, p.scope, p.projectId);
  const existing = await getLibraryItemIn(db, p.libraryId);
  if (existing) {
    if (!canEditLibraryEntry(existing, p.userId, access))
      throw new CommandError("not-found", "Skill not found");
    const expectedProject = p.scope === "project" ? (p.projectId ?? null) : null;
    if (existing.scope !== p.scope || existing.projectId !== expectedProject)
      throw new CommandError("not-found", "Skill not found");
  }
  return upsertLibraryItemIn(db, p);
}

export async function chooseLibraryItemIn(
  db: DbExecutor,
  p: {
    userId: string;
    libraryId: string;
    scope: SkillScope;
    projectId?: string | undefined;
    role: SkillRole;
    state: "inherit" | "enable" | "disable";
    entry: { id: string; scope: SkillScope; roles: readonly SkillRole[] } | undefined;
  },
) {
  if (!p.projectId && p.scope !== "system")
    throw new CommandError("conflict", "Select a Project before saving choices");
  await authorizeLibraryScopeIn(db, p.userId, p.scope, p.projectId);
  if (!p.entry) throw new CommandError("not-found", "Skill not found");
  if (p.scope === "system" && p.entry.scope !== "system")
    throw new CommandError("not-found", "Kabiro defaults require a Kabiro-owned entry");
  if (p.scope !== "personal" && p.entry.scope === "personal")
    throw new CommandError(
      "not-found",
      "Create a shared definition before setting shared defaults",
    );
  if (!p.entry.roles.includes(p.role))
    throw new CommandError("conflict", "Entry is unavailable for this work type");
  await saveLibraryChoiceIn(db, p);
}

export { canEditLibraryEntry };
