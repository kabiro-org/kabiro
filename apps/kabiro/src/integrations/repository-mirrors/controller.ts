import { asc, eq } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { project as projectTable } from "#db/schema";
import {
  projectImportURL,
  type RepositoryMirror,
  repositoryMirrorCreate,
  type RepositoryMirrorProject,
  repositoryMirrorRemove,
  type RepositoryMirrorView,
} from "#domain/project";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { ForgeMirrorWriteError } from "#forge/mirrors";
import { boundForgeRepositoryFromURL } from "#forge/repository";
import { createAccessController } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";

type Database = ReturnType<typeof createDatabase>;
type MirrorAction = "create" | "remove" | "sync";

function assertMirrorActionAdmissible(
  action: MirrorAction,
  before: RepositoryMirrorView,
  value: { targetURL?: string; remoteName?: string },
) {
  if (action === "create" && before.mirrors.some((item) => item.targetURL === value.targetURL))
    throw new CommandError("conflict", "This repository already has a mirror for that target.");
  if (
    action === "remove" &&
    !before.mirrors.some(
      (item) => item.remoteName === value.remoteName && item.targetURL === value.targetURL,
    )
  )
    throw new CommandError("conflict", "Mirror identity changed. Reload before removing it.");
  if (action === "sync" && before.mirrors.length === 0)
    throw new CommandError("conflict", "Configure a mirror before synchronizing.");
}

export function createRepositoryMirrorController(options: {
  database: Database;
  forge: Pick<ReturnType<typeof createForgejoClient>, "pushMirrors">;
  apiURL: string;
  publicURL: string;
  owner: string;
  allowedOrigins: readonly string[];
  access?: Pick<ReturnType<typeof createAccessController>, "requireSystemManager">;
}) {
  const { database, forge } = options;
  const access = options.access ?? createAccessController(database);
  const inFlight = new Map<string, Promise<unknown>>();

  function serializeProject<T>(projectID: string, fn: () => Promise<T>): Promise<T> {
    const previous = inFlight.get(projectID) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    inFlight.set(projectID, tail);
    void tail.finally(() => {
      if (inFlight.get(projectID) === tail) inFlight.delete(projectID);
    });
    return run;
  }

  async function project(projectID: string): Promise<ForgeRepository> {
    const [row] = await drizzleTransaction(database.client)
      .select({ url: projectTable.repositoryUrl })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!row) throw new CommandError("not-found", "Project not found");
    return boundForgeRepositoryFromURL(
      row.url,
      options,
      () => new CommandError("conflict", "Project does not identify this Kabiro's repository"),
    );
  }

  async function get(actor: string, projectID: string): Promise<RepositoryMirrorView> {
    await access.requireSystemManager(actor);
    const repo = await project(projectID);
    let mirrors: RepositoryMirror[];
    try {
      mirrors = await forge.pushMirrors.list(repo);
    } catch {
      throw new CommandError("unavailable", "Mirror status is unavailable. Reload to check again.");
    }
    return {
      projectID,
      mirrors,
      pending: null,
    };
  }

  async function execute(
    actor: string,
    projectID: string,
    action: MirrorAction,
    value: { targetURL?: string; remoteName?: string },
    effect: (repo: ForgeRepository) => Promise<unknown>,
  ): Promise<RepositoryMirrorView> {
    await access.requireSystemManager(actor);
    const repo = await project(projectID);
    return serializeProject(projectID, async () => {
      const before = await get(actor, projectID);
      assertMirrorActionAdmissible(action, before, value);
      try {
        await access.requireSystemManager(actor);
        await effect(repo);
      } catch (cause) {
        if (cause instanceof CommandError) throw cause;
        const uncertain = !(cause instanceof ForgeMirrorWriteError) || cause.unconfirmed;
        throw new CommandError(
          "unavailable",
          uncertain
            ? "Mirror operation is unconfirmed. Reload to observe it; it was not automatically repeated."
            : "Forgejo refused the mirror operation. Check the target URL, allowed host and access token.",
        );
      }
      return get(actor, projectID);
    });
  }

  return {
    get,
    async projects(actor: string): Promise<RepositoryMirrorProject[]> {
      await access.requireSystemManager(actor);
      return drizzleTransaction(database.client)
        .select({ id: projectTable.id, name: projectTable.name })
        .from(projectTable)
        .orderBy(asc(projectTable.name), asc(projectTable.id));
    },
    async create(actor: string, projectID: string, value: z.output<typeof repositoryMirrorCreate>) {
      const input = repositoryMirrorCreate.parse(value);
      let targetURL: string;
      try {
        targetURL = projectImportURL(input.targetURL, options.allowedOrigins);
        if (
          [new URL(options.apiURL).origin, new URL(options.publicURL).origin].includes(
            new URL(targetURL).origin,
          )
        )
          throw new Error("Mirror target must be external");
      } catch {
        throw new CommandError("conflict", "Use an approved HTTPS Git URL without credentials.");
      }
      return execute(actor, projectID, "create", { targetURL }, (repo) =>
        forge.pushMirrors.create(repo, { ...input, targetURL }),
      );
    },
    remove(actor: string, projectID: string, value: z.output<typeof repositoryMirrorRemove>) {
      const input = repositoryMirrorRemove.parse(value);
      return execute(actor, projectID, "remove", input, (repo) =>
        forge.pushMirrors.remove(repo, input.remoteName),
      );
    },
    sync(actor: string, projectID: string, _commandID: string) {
      return execute(actor, projectID, "sync", {}, (repo) => forge.pushMirrors.sync(repo));
    },
    async acknowledge(actor: string, projectID: string, _commandID: string) {
      return get(actor, projectID);
    },
  };
}
