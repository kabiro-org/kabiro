import { and, eq, sql as expression } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { project } from "#db/schema";
import {
  type EnvironmentSettingsView,
  type EnvironmentWriteInput,
  environmentManifest,
  environmentMetadata,
  environmentWrite,
  type ProjectEnvironment,
  replaceEnvironment,
} from "#domain/project";
import { projectAccessIn, projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { type EnvironmentSecrets, emptyEnvironment } from "./openbao";

const CONFLICT = "Environment settings changed. Reload before saving.";

export function createEnvironmentController(
  database: ReturnType<typeof createDatabase>,
  secrets: EnvironmentSecrets,
  options?: {
    readonly onMainPreviewUpdated?: (projectID: string, userID: string) => void | Promise<void>;
  },
) {
  async function current(db: DbExecutor, projectID: string, environment: ProjectEnvironment) {
    const [row] = await db
      .select({ environments: project.environments })
      .from(project)
      .where(eq(project.id, projectID));
    const entry = row?.environments?.[environment];
    return entry
      ? {
          version: Number(entry.version),
          manifest: environmentManifest.parse(entry.manifest),
          secretKey: entry.secretKey ?? null,
        }
      : { version: 0, manifest: { variables: [] }, secretKey: null };
  }

  async function persistEnvironment(
    projectID: string,
    userID: string,
    environment: ProjectEnvironment,
    value: EnvironmentWriteInput,
    authorize: (tx: DbExecutor) => Promise<void>,
  ): Promise<EnvironmentSettingsView> {
    const input = environmentWrite.parse(value);
    const write = secrets.put ?? secrets.create;
    if (!secrets.configured || !write)
      throw new CommandError(
        "unavailable",
        "OpenBao is not configured. Ask a System Manager to connect the secret store.",
      );
    const active = await database.db.transaction(async (tx) => {
      await authorize(tx);
      return current(tx, projectID, environment);
    });
    if (active.version !== input.version) throw new CommandError("conflict", CONFLICT);
    const previous = active.secretKey ? await secrets.read(active.secretKey) : undefined;
    if (active.secretKey && !previous)
      throw new CommandError("unavailable", "The current environment values are unavailable.");
    let bundle: ReturnType<typeof replaceEnvironment>;
    try {
      bundle = replaceEnvironment(input, previous?.bundle ?? emptyEnvironment);
    } catch {
      throw new CommandError(
        "conflict",
        "A new variable needs a value. Existing values remain masked.",
      );
    }
    const manifest = environmentMetadata(bundle);
    const nextVersion = input.version + 1;
    const secretKey = `projects/${projectID}/${environment}/${crypto.randomUUID()}`;
    await write(secretKey, { bundle }).catch(() => {
      throw new CommandError(
        "unavailable",
        "Could not save environment values. Existing settings remain active.",
      );
    });
    const entry = {
      version: nextVersion,
      manifest,
      secretKey,
      updatedBy: userID,
      updatedAt: new Date().toISOString(),
    };
    await database.db.transaction(async (tx) => {
      await authorize(tx);
      const [hit] = await tx
        .update(project)
        .set({
          environments: expression`jsonb_set(COALESCE(${project.environments}, '{}'::jsonb), ARRAY[${environment}::text], ${JSON.stringify(entry)}::text::jsonb, true)`,
        })
        .where(
          and(
            eq(project.id, projectID),
            expression`COALESCE((${project.environments}->${environment}->>'version')::int, 0) = ${input.version}`,
          ),
        )
        .returning({ id: project.id });
      if (!hit) throw new CommandError("conflict", CONFLICT);
      await notifyInvalidation(tx, [
        {
          projectId: projectID,
          scope: "environments",
          resourceId: projectID,
          audience: "shared",
        },
        {
          projectId: projectID,
          scope: "lifecycle",
          resourceId: projectID,
          audience: "shared",
        },
        {
          projectId: projectID,
          scope: "workspace",
          resourceId: projectID,
          audience: "shared",
        },
      ]);
    });
    return {
      ...manifest,
      environment,
      version: nextVersion,
      canManage: true,
      storeConfigured: secrets.configured,
    };
  }

  return {
    async get(
      projectID: string,
      userID: string,
      environment: ProjectEnvironment,
    ): Promise<EnvironmentSettingsView> {
      const access = await projectAccessIn(database.db, userID, projectID);
      if (!access.manage && !access.develop)
        throw new CommandError("forbidden", "Developer access required");
      const row = await current(database.db, projectID, environment);
      return {
        ...row.manifest,
        environment,
        version: row.version,
        canManage: access.manage,
        storeConfigured: secrets.configured,
      };
    },
    async save(
      projectID: string,
      userID: string,
      environment: ProjectEnvironment,
      value: EnvironmentWriteInput,
    ): Promise<EnvironmentSettingsView> {
      const saved = await persistEnvironment(projectID, userID, environment, value, async (tx) => {
        await projectAuthorityIn(tx, userID, projectID, true);
      });
      if (environment === "main-preview" && options?.onMainPreviewUpdated) {
        void Promise.resolve(options.onMainPreviewUpdated(projectID, userID)).catch(() => {});
      }
      return saved;
    },
    seedInitial(
      projectID: string,
      userID: string,
      environment: ProjectEnvironment,
      variables: EnvironmentWriteInput["variables"],
    ): Promise<EnvironmentSettingsView> {
      return persistEnvironment(
        projectID,
        userID,
        environment,
        { version: 0, variables },
        async (tx) => {
          const access = await projectAccessIn(tx, userID, projectID);
          if (!access.develop && !access.manage)
            throw new CommandError("forbidden", "Developer access required");
        },
      );
    },
  };
}
