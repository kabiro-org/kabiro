import { asc, eq } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { project as projectTable } from "#db/schema";
import {
  projectImportURL,
  type RepositoryMirror,
  type RepositoryMirrorProject,
  type RepositoryMirrorView,
  repositoryMirrorCreate,
  repositoryMirrorRemove,
} from "#domain/project";
import type { ForgeRepository } from "#forge/contracts";
import { type createForgejoClient, ForgeHttpError } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { requireSystemManagerIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

type Database = ReturnType<typeof createDatabase>;

export function createRepositoryMirrorController(options: {
  database: Database;
  forge: Pick<ReturnType<typeof createForgejoClient>, "pushMirrors">;
  apiURL: string;
  publicURL: string;
  owner: string;
  allowedOrigins: readonly string[];
  resolveAllowedOrigins?: () => Promise<readonly string[]>;
}) {
  const { database, forge } = options;

  async function project(projectID: string): Promise<ForgeRepository> {
    const [row] = await database.db
      .select({ url: projectTable.repositoryUrl })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!row) throw new CommandError("not-found", "Project not found");
    return forgeRepositoryFromURL(
      row.url,
      () => new CommandError("conflict", "Project does not identify this Kabiro's repository"),
    );
  }

  async function listMirrors(
    projectID: string,
    repo: ForgeRepository,
  ): Promise<RepositoryMirrorView> {
    let mirrors: RepositoryMirror[];
    try {
      mirrors = await forge.pushMirrors.list(repo);
    } catch {
      throw new CommandError("unavailable", "Mirror status is unavailable. Reload to check again.");
    }
    return { projectID, mirrors };
  }

  async function execute(
    actor: string,
    projectID: string,
    effect: (repo: ForgeRepository) => Promise<unknown>,
  ): Promise<RepositoryMirrorView> {
    await requireSystemManagerIn(database.db, actor);
    const repo = await project(projectID);
    try {
      await effect(repo);
    } catch (cause) {
      if (cause instanceof CommandError) throw cause;
      const refused =
        cause instanceof ForgeHttpError &&
        cause.status >= 400 &&
        cause.status < 500 &&
        cause.status !== 408 &&
        cause.status !== 429;
      throw new CommandError(
        refused ? "conflict" : "unavailable",
        refused
          ? "Forgejo refused the mirror operation. Check the target URL, allowed host and access token."
          : "Mirror operation is unconfirmed. Reload to observe it; it was not automatically repeated.",
      );
    }
    return listMirrors(projectID, repo);
  }

  return {
    async get(actor: string, projectID: string): Promise<RepositoryMirrorView> {
      await requireSystemManagerIn(database.db, actor);
      return listMirrors(projectID, await project(projectID));
    },
    async projects(actor: string): Promise<RepositoryMirrorProject[]> {
      await requireSystemManagerIn(database.db, actor);
      return database.db
        .select({ id: projectTable.id, name: projectTable.name })
        .from(projectTable)
        .orderBy(asc(projectTable.name), asc(projectTable.id));
    },
    async create(actor: string, projectID: string, value: z.output<typeof repositoryMirrorCreate>) {
      const input = repositoryMirrorCreate.parse(value);
      const allowedOrigins = options.resolveAllowedOrigins
        ? await options.resolveAllowedOrigins()
        : options.allowedOrigins;
      let targetURL: string;
      try {
        targetURL = projectImportURL(input.targetURL, allowedOrigins);
        if (
          [new URL(options.apiURL).origin, new URL(options.publicURL).origin].includes(
            new URL(targetURL).origin,
          )
        )
          throw new Error("Mirror target must be external");
      } catch {
        throw new CommandError("conflict", "Use an approved HTTPS Git URL without credentials.");
      }
      return execute(actor, projectID, (repo) =>
        forge.pushMirrors.create(repo, { ...input, targetURL }),
      );
    },
    remove(actor: string, projectID: string, value: z.output<typeof repositoryMirrorRemove>) {
      const input = repositoryMirrorRemove.parse(value);
      return execute(actor, projectID, (repo) => forge.pushMirrors.remove(repo, input.remoteName));
    },
    sync(actor: string, projectID: string) {
      return execute(actor, projectID, (repo) => forge.pushMirrors.sync(repo));
    },
  };
}
