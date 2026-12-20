import type { createDatabase, DbExecutor } from "#db/client";
import { type LibraryItemFailure, saveLibraryCoverIn } from "#db/library-item";
import { canManageLibraryScope, libraryCoverInput } from "#domain/skills-and-mcp";
import { libraryCapabilitiesIn, requireActiveAccountIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

export const libraryFail: LibraryItemFailure = (code, message) => {
  throw new CommandError(code, message);
};

async function authorizeCoverItem(
  tx: DbExecutor,
  kind: "skill" | "mcp",
  userId: string,
  item: Parameters<Parameters<typeof saveLibraryCoverIn>[1]["authorize"]>[0],
) {
  if (item.scope === "personal") {
    if (item.ownerId !== userId)
      throw new CommandError(
        kind === "mcp" ? "forbidden" : "not-found",
        kind === "mcp" ? "Personal MCP management requires ownership" : "Skill not found",
      );
    await requireActiveAccountIn(tx, userId);
    return;
  }
  const access = await libraryCapabilitiesIn(tx, userId, item.projectId ?? undefined);
  if (!canManageLibraryScope(access, item.scope, item.projectId ?? undefined))
    throw new CommandError(
      "forbidden",
      item.scope === "system"
        ? "Kabiro administrator access required"
        : kind === "mcp"
          ? "Manager access is required for shared MCP entries"
          : "Project manager access required",
    );
}

export function saveAuthorizedLibraryCover(
  database: ReturnType<typeof createDatabase>,
  kind: "skill" | "mcp",
  value: unknown,
  userId: string,
) {
  const input = libraryCoverInput.parse(value);
  return database.db.transaction((tx: DbExecutor) =>
    saveLibraryCoverIn(tx, {
      kind,
      libraryId: input.libraryId,
      key: input.key,
      fail: libraryFail,
      authorize: (item) => authorizeCoverItem(tx, kind, userId, item),
    }),
  );
}
