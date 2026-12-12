import { and, eq, sql as expression } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { projectEnvironment } from "#db/schema";
import {
  type EnvironmentBundle,
  environmentManifest,
  type EnvironmentManifest,
  environmentMetadata,
  type EnvironmentSettingsView,
  environmentWrite,
  type EnvironmentWriteInput,
  type ProjectEnvironment,
  replaceEnvironment,
} from "#domain/project";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { type EnvironmentSecrets, emptyEnvironment, environmentBundleFingerprint } from "./openbao";

type Database = ReturnType<typeof createDatabase>;
type SettingsRow = {
  version: number;
  manifest: EnvironmentManifest;
  secretKey: string | null;
};

export function createEnvironmentController(
  database: Database,
  secrets: EnvironmentSecrets,
  signingKey: string,
) {
  const conflict = () =>
    new CommandError("conflict", "Environment settings changed. Reload before saving.");

  async function current(
    sql: DatabaseTransaction,
    projectID: string,
    environment: ProjectEnvironment,
  ): Promise<SettingsRow> {
    const [row] = await drizzleTransaction(sql)
      .select({
        version: projectEnvironment.version,
        manifest: projectEnvironment.manifest,
        secretKey: projectEnvironment.secretKey,
      })
      .from(projectEnvironment)
      .where(
        and(
          eq(projectEnvironment.projectId, projectID),
          eq(projectEnvironment.environment, environment),
        ),
      );
    if (!row) return { version: 0, manifest: { variables: [] }, secretKey: null };
    return {
      version: Number(row.version),
      manifest: environmentManifest.parse(row.manifest),
      secretKey: row.secretKey ?? null,
    };
  }

  async function get(
    projectID: string,
    userID: string,
    environment: ProjectEnvironment,
  ): Promise<EnvironmentSettingsView> {
    return database.client.begin(async (sql) => {
      const canManage = await projectAuthorityIn(sql, userID, projectID);
      if (!canManage) await projectDevelopmentAuthorityIn(sql, userID, projectID);
      const row = await current(sql, projectID, environment);
      return {
        ...row.manifest,
        environment,
        version: row.version,
        canManage,
        storeConfigured: secrets.configured,
        pending: false,
        pendingCommandID: null,
      };
    });
  }

  async function loadReplacementBundle(
    active: SettingsRow,
    input: EnvironmentWriteInput,
  ): Promise<EnvironmentBundle> {
    const previous = active.secretKey ? await secrets.read(active.secretKey) : undefined;
    if (active.secretKey && !previous)
      throw new CommandError("unavailable", "The current environment values are unavailable.");
    try {
      return replaceEnvironment(input, previous?.bundle ?? emptyEnvironment);
    } catch {
      throw new CommandError(
        "conflict",
        "A new variable needs a value. Existing values remain masked.",
      );
    }
  }

  async function save(
    projectID: string,
    userID: string,
    environment: ProjectEnvironment,
    value: EnvironmentWriteInput,
  ): Promise<EnvironmentSettingsView> {
    const input = environmentWrite.parse(value);
    const active = await database.client.begin(async (sql) => {
      await projectAuthorityIn(sql, userID, projectID, true);
      if (!secrets.configured)
        throw new CommandError(
          "unavailable",
          "OpenBao is not configured. Ask a System Manager to connect the secret store.",
        );
      return current(sql, projectID, environment);
    });
    if (active.version !== input.version) throw conflict();

    const bundle = await loadReplacementBundle(active, input);
    const secretKey = `projects/${projectID}/${environment}/${input.commandID}`;
    const fingerprint = environmentBundleFingerprint(signingKey, {
      commandID: input.commandID,
      version: input.version,
      variables: bundle.variables,
    });
    try {
      await secrets.create(secretKey, { commandID: input.commandID, fingerprint, bundle });
    } catch {
      throw new CommandError(
        "unavailable",
        "Could not save environment values. Existing settings remain active.",
      );
    }

    const manifest = environmentMetadata(bundle);
    const nextVersion = input.version + 1;
    const updated = await database.client.begin(async (sql) => {
      await projectAuthorityIn(sql, userID, projectID, true);
      const db = drizzleTransaction(sql);
      if (input.version === 0) {
        const [row] = await db
          .insert(projectEnvironment)
          .values({
            projectId: projectID,
            environment,
            version: nextVersion,
            manifest,
            secretKey,
            updatedBy: userID,
          })
          .onConflictDoUpdate({
            target: [projectEnvironment.projectId, projectEnvironment.environment],
            set: {
              version: nextVersion,
              manifest,
              secretKey,
              updatedBy: userID,
              updatedAt: expression`now()`,
            },
            where: eq(projectEnvironment.version, 0),
          })
          .returning({ version: projectEnvironment.version });
        return row;
      }
      const [row] = await db
        .update(projectEnvironment)
        .set({
          version: nextVersion,
          manifest,
          secretKey,
          updatedBy: userID,
          updatedAt: expression`now()`,
        })
        .where(
          and(
            eq(projectEnvironment.projectId, projectID),
            eq(projectEnvironment.environment, environment),
            eq(projectEnvironment.version, input.version),
          ),
        )
        .returning({ version: projectEnvironment.version });
      return row;
    });
    if (!updated) throw conflict();
    return get(projectID, userID, environment);
  }

  return {
    get,
    save,
    async discard(
      projectID: string,
      userID: string,
      environment: ProjectEnvironment,
      _commandID: string,
    ) {
      await database.client.begin((sql) => projectAuthorityIn(sql, userID, projectID, true));
      return get(projectID, userID, environment);
    },
  };
}
