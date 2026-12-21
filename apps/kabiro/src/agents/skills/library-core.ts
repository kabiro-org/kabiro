import type { DbExecutor } from "#db/client";
import { getLibraryItemIn, saveLibraryChoiceIn, upsertLibraryItemIn } from "#db/library-item";
import { resolveScopedChoice } from "#domain/schema-primitives";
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
  message?: string,
): Promise<LibraryCapabilities> {
  const access = await libraryCapabilitiesIn(db, userId, projectId);
  if (!canManageLibraryScope(access, scope, projectId))
    throw new CommandError(
      "forbidden",
      message ??
        (scope === "system"
          ? "Kabiro administrator access required"
          : "Project manager access required"),
    );
  return access;
}

function assertEditableExisting(
  kind: "skill" | "mcp",
  existing: { scope: SkillScope; ownerId: string | null; projectId: string | null },
  p: { scope: SkillScope; projectId?: string | undefined; userId: string },
  access: LibraryCapabilities,
) {
  if (!canEditLibraryEntry(existing, p.userId, access))
    throw new CommandError(
      kind === "skill" ? "not-found" : "forbidden",
      kind === "skill" ? "Skill not found" : "You cannot manage this MCP connection",
    );
  const expectedProject = p.scope === "project" ? (p.projectId ?? null) : null;
  if (existing.scope !== p.scope || existing.projectId !== expectedProject)
    throw new CommandError(
      kind === "skill" ? "not-found" : "conflict",
      kind === "skill"
        ? "Skill not found"
        : "MCP ownership cannot change; create a separate shared definition",
    );
}

export async function saveLibraryItemIn(
  db: DbExecutor,
  kind: "skill" | "mcp",
  p: {
    libraryId: string;
    expectedRevision?: number;
    scope: SkillScope;
    projectId?: string | undefined;
    userId: string;
    storedContent: Record<string, unknown>;
    reconnectOnChange?: boolean;
  },
) {
  const access = await authorizeLibraryScopeIn(
    db,
    p.userId,
    p.scope,
    p.projectId,
    kind === "mcp" ? "Manager access is required for shared MCP entries" : undefined,
  );
  const existing = await getLibraryItemIn(db, kind, p.libraryId);
  if (existing) assertEditableExisting(kind, existing, p, access);
  const saved = await upsertLibraryItemIn(db, kind, {
    libraryId: p.libraryId,
    expectedRevision: p.expectedRevision ?? existing?.latestRevision ?? 0,
    scope: p.scope,
    projectId: p.projectId,
    userId: p.userId,
    storedContent: p.storedContent,
    ...(p.reconnectOnChange ? { reconnectOnChange: true } : {}),
  });
  if (saved.status === "conflict")
    throw new CommandError(
      "conflict",
      `${kind === "skill" ? "Skill" : "MCP entry"} changed elsewhere. Reload before saving.`,
    );
  return saved.item;
}

function assertChoiceScope(
  kind: "skill" | "mcp",
  scope: SkillScope,
  entry: { scope: SkillScope; roles: readonly SkillRole[] } | undefined,
  role: SkillRole,
) {
  if (!entry)
    throw new CommandError("not-found", `${kind === "skill" ? "Skill" : "MCP entry"} not found`);
  if (scope === "system" && entry.scope !== "system")
    throw new CommandError(
      kind === "mcp" ? "conflict" : "not-found",
      "Kabiro defaults require a Kabiro-owned entry",
    );
  if (scope !== "personal" && entry.scope === "personal")
    throw new CommandError(
      kind === "mcp" ? "conflict" : "not-found",
      "Create a shared definition before setting shared defaults",
    );
  if (!entry.roles.includes(role))
    throw new CommandError("conflict", "Entry is unavailable for this work type");
}

export async function chooseLibraryItemIn(
  db: DbExecutor,
  kind: "skill" | "mcp",
  p: {
    userId: string;
    libraryId: string;
    scope: SkillScope;
    projectId?: string | undefined;
    role: SkillRole;
    state: "inherit" | "enable" | "disable" | "required";
    expectedVersion?: number;
    deleteOnInherit?: boolean;
    entry: { id: string; scope: SkillScope; roles: readonly SkillRole[] } | undefined;
    choices?: ReadonlyArray<{
      libraryId: string;
      scope: SkillScope;
      role: SkillRole;
      state: string;
    }>;
    onEnable?: () => Promise<void>;
  },
) {
  if (!p.projectId && p.scope !== "system")
    throw new CommandError("conflict", "Select a Project before saving choices");
  await authorizeLibraryScopeIn(db, p.userId, p.scope, p.projectId);
  if (p.scope === "personal" && p.state === "required")
    throw new CommandError(
      kind === "mcp" ? "forbidden" : "conflict",
      "Only managers can require this item",
    );
  assertChoiceScope(kind, p.scope, p.entry, p.role);
  if (p.choices && p.entry) {
    const parents = p.choices.filter(
      (i) => i.scope !== p.scope && (p.scope === "personal" || i.scope === "system"),
    );
    if (resolveScopedChoice(parents, p.entry.id, p.role)?.state === "required")
      throw new CommandError("conflict", "This item is required by an inherited rule");
  }
  if ((p.state === "enable" || p.state === "required") && p.onEnable) await p.onEnable();
  const res = await saveLibraryChoiceIn(db, { ...p, userId: p.userId });
  if (res === "conflict")
    throw new CommandError("conflict", "The choice changed. Reload before saving");
}

export { canEditLibraryEntry };
