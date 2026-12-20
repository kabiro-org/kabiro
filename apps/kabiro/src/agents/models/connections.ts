import { and, asc, desc, eq, sql as expression } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { modelConnection, modelPreference } from "#db/schema";
import {
  type CodingReasoning,
  type ModelConnectionMetadata,
  type ModelConnectionReference,
  type ModelConnectionView,
  type ModelConnectionWrite,
  type ModelProbeResult,
  type ModelProvider,
  type ModelRoleConnectionView,
  modelConnectionWrite,
  modelRoleConnectionCheck,
  modelRoleConnectionInput,
  type PlanningReasoning,
} from "#domain/models";
import { requireSystemManagerIn } from "../../platform/access/authority";
import { assertInstallationAdmittingIn } from "../../platform/installation/maintenance";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";
import { recordedModelUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import {
  codingReasoningIn,
  type createModelSettingsController,
  readModelEnv,
  readRoleAndDefaultPreferencesIn,
} from "./controller";
import type { ResolvedModelConnection } from "./inference-contracts";
import { discoverProviderModels, providerCatalogue, validateModelEndpoint } from "./native";
import { probeModel } from "./probe";

export type StoredModelConnection = ModelConnectionMetadata & {
  commandID: string;
  connectionID: string;
  fingerprint?: string | undefined;
  apiKey: string;
};
export type ModelSecrets = {
  readonly configured: boolean;
  read(key: string): Promise<StoredModelConnection | undefined>;
  create(key: string, value: StoredModelConnection): Promise<void>;
  put?(key: string, value: StoredModelConnection): Promise<void>;
};
export const createOpenBaoModelSecrets = (input?: OpenBaoOptions): ModelSecrets =>
  createTypedOpenBaoStore<StoredModelConnection>((key) => {
    if (!/^models\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(key))
      throw new Error("Invalid model secret identity");
    return key;
  }, input);

export function installationPlanningConnection(): ResolvedModelConnection {
  const env = readModelEnv("planning");
  if (!env.apiKey)
    throw new CommandError(
      "unavailable",
      "The Planning model is not configured. Configure a model connection in Settings before continuing.",
    );
  return {
    provider: env.provider,
    ...(env.baseURL ? { baseURL: env.baseURL } : {}),
    apiKey: env.apiKey,
  };
}

type ModelsDatabase = ReturnType<typeof createDatabase>;

const readConnection = async (db: DbExecutor, id: string, version?: number) =>
  (
    await db
      .select({
        version: modelConnection.version,
        provider: modelConnection.provider,
        endpoint: modelConnection.endpoint,
        secretKey: modelConnection.secretKey,
      })
      .from(modelConnection)
      .where(
        and(
          eq(modelConnection.id, id),
          ...(version !== undefined ? [eq(modelConnection.version, version)] : []),
        ),
      )
      .orderBy(desc(modelConnection.version))
      .limit(1)
  )[0];

export async function readRoleConnectionReference(
  db: DbExecutor,
  role: "planning" | "build",
): Promise<ModelConnectionReference | undefined> {
  const [row] = await db
    .select({
      connectionID: modelPreference.connectionId,
      version: modelConnection.version,
    })
    .from(modelPreference)
    .leftJoin(modelConnection, eq(modelConnection.id, modelPreference.connectionId))
    .where(
      and(eq(modelPreference.scopeType, "role_connection"), eq(modelPreference.scopeKey, role)),
    )
    .limit(1);
  return row?.connectionID && row.version !== null
    ? { connectionID: row.connectionID, version: row.version }
    : undefined;
}

export async function resolveRoleModelConnection(db: DbExecutor, role: "planning" | "build") {
  const rows = await readRoleAndDefaultPreferencesIn(db, role);
  const roleRow = rows.find((r) => r.scopeType === "role_connection");
  const defaultRow = rows.find((r) => r.scopeType === "default");
  const conn = roleRow?.connectionID ? await readConnection(db, roleRow.connectionID) : undefined;
  const reference =
    roleRow?.connectionID && conn
      ? { connectionID: roleRow.connectionID, version: conn.version }
      : null;
  const roleModel =
    typeof roleRow?.settings["modelId"] === "string" ? roleRow.settings["modelId"].trim() : "";
  const defaultKey = role === "planning" ? "planningModelId" : "buildModelId";
  const defaultModel =
    typeof defaultRow?.settings[defaultKey] === "string"
      ? defaultRow.settings[defaultKey].trim()
      : "";
  return {
    reference,
    provider: conn?.provider ?? null,
    defaultModelId: roleModel || defaultModel || null,
  };
}

const toConnectionView = (
  connectionID: string,
  row: {
    version: number;
    provider: ModelProvider;
    endpoint: string | null;
    discoveredModels?: readonly string[] | undefined;
  },
): ModelConnectionView => ({
  connectionID,
  version: row.version,
  provider: row.provider,
  endpoint: row.endpoint,
  configured: true,
  ...(row.discoveredModels?.length ? { discoveredModels: [...row.discoveredModels] } : {}),
});

export function createModelConnections(
  database: ModelsDatabase,
  secrets: ModelSecrets,
  allowedOrigins: readonly string[] = [],
  probe: typeof probeModel = probeModel,
  discover: typeof discoverProviderModels = discoverProviderModels,
) {
  const endpointOrigins = [...new Set(allowedOrigins)];
  const discoveredCache = new Map<string, string[]>();

  async function resolve(connectionID: string, version?: number): Promise<ResolvedModelConnection> {
    const row = await readConnection(database.db, connectionID, version);
    if (
      !row ||
      (version !== undefined && row.version !== version) ||
      !row.provider ||
      !row.endpoint ||
      !row.secretKey
    )
      throw new CommandError("unavailable", "The admitted model connection is unavailable");
    validateModelEndpoint({ provider: row.provider, endpoint: row.endpoint }, endpointOrigins);
    const stored = await secrets.read(row.secretKey);
    if (!stored)
      throw new CommandError("unavailable", "The admitted model credential is unavailable");
    return {
      provider: stored.provider,
      baseURL: row.endpoint,
      apiKey: stored.apiKey,
    };
  }

  return {
    resolve,
    roles: (userID: string): Promise<ModelRoleConnectionView[]> =>
      database.db.transaction(async (tx) => {
        await requireSystemManagerIn(tx, userID);
        const rows = await tx
          .select({
            role: modelPreference.scopeKey,
            connectionID: modelPreference.connectionId,
            version: modelConnection.version,
            modelId: expression<string>`${modelPreference.settings}->>'modelId'`,
            settings: modelPreference.settings,
          })
          .from(modelPreference)
          .leftJoin(modelConnection, eq(modelConnection.id, modelPreference.connectionId))
          .where(eq(modelPreference.scopeType, "role_connection"));
        const byRole = new Map(rows.map((row) => [row.role, row]));
        return (["planning", "build"] as const).map((role) => {
          const activeRow = byRole.get(role);
          const parsedCheck = activeRow?.settings?.["check"]
            ? modelRoleConnectionCheck.safeParse(activeRow.settings["check"])
            : null;
          return {
            role,
            active:
              activeRow?.connectionID && activeRow.version !== null
                ? {
                    connectionID: activeRow.connectionID,
                    version: activeRow.version,
                    modelId: activeRow.modelId,
                  }
                : null,
            check: parsedCheck?.success ? parsedCheck.data : null,
          };
        });
      }),
    async selectRole(
      userID: string,
      value: z.output<typeof modelRoleConnectionInput>,
      signal: AbortSignal,
    ): Promise<ModelProbeResult> {
      const input = modelRoleConnectionInput.parse(value);
      const { reasoningEffort, connectionVersion } = await database.db.transaction(async (tx) => {
        await requireSystemManagerIn(tx, userID);
        const selected = await readConnection(tx, input.connectionID);
        if (!selected) throw new CommandError("not-found", "Model connection not found");
        if (input.reasoningEffort && selected.provider !== "openai")
          throw new CommandError(
            "conflict",
            "Reasoning selection is available for OpenAI models only.",
          );
        const prefs = await readRoleAndDefaultPreferencesIn(tx);
        if (prefs.reduce((sum, row) => sum + row.version, 0) !== input.settingsVersion)
          throw new CommandError("conflict", "Model settings changed concurrently. Try again.");
        await assertInstallationAdmittingIn(tx);
        const effort: PlanningReasoning =
          input.role === "build"
            ? (input.reasoningEffort ?? (await codingReasoningIn(tx)))
            : (input.reasoningEffort ?? "medium");
        return { reasoningEffort: effort, connectionVersion: selected.version };
      });
      const connection = await resolve(input.connectionID, connectionVersion);
      const [result, discovered] = await Promise.all([
        probe({
          connection,
          modelId: input.modelId,
          signal,
          role: input.role,
          ...(input.role === "build"
            ? { reasoningEffort: reasoningEffort as CodingReasoning }
            : {}),
          usageSink: recordedModelUsage(database, {
            id: `probe:${input.commandID}`,
            projectID: null,
            userID,
            provider: connection.provider ?? "openai",
            model: input.modelId,
            purpose: "probe",
          }),
        }),
        discover(connection, signal).catch(() => []),
      ]);
      const cacheKey = `${input.connectionID}:${connectionVersion}`;
      if (discovered.length) discoveredCache.set(cacheKey, [...discovered]);
      const effectiveDiscovered = discovered.length
        ? discovered
        : (discoveredCache.get(cacheKey) ?? []);
      if (result.status === "ready") {
        await database.db.transaction(async (tx) => {
          await requireSystemManagerIn(tx, userID);
          const roleSettings = {
            modelId: input.modelId,
            ...(input.role === "build"
              ? { reasoningEffort }
              : input.reasoningEffort
                ? { reasoningEffort: input.reasoningEffort }
                : {}),
            ...(effectiveDiscovered.length ? { discoveredModels: [...effectiveDiscovered] } : {}),
            check: { commandID: input.commandID, state: "finished" as const, result },
          };
          await tx
            .insert(modelPreference)
            .values({
              scopeType: "role_connection",
              scopeKey: input.role,
              version: 1,
              connectionId: input.connectionID,
              settings: roleSettings,
              updatedBy: userID,
            })
            .onConflictDoUpdate({
              target: [modelPreference.scopeType, modelPreference.scopeKey],
              set: {
                connectionId: input.connectionID,
                settings: roleSettings,
                version: expression`${modelPreference.version} + 1`,
                updatedBy: userID,
                updatedAt: expression`now()`,
              },
            });
        });
      }
      return result;
    },
    reference: (role: "planning" | "build", db: DbExecutor) =>
      readRoleConnectionReference(db, role),
    list: async (userID: string): Promise<ModelConnectionView[]> => {
      const rows = await database.db.transaction(async (tx) => {
        await requireSystemManagerIn(tx, userID);
        return tx
          .select({
            connectionId: modelConnection.id,
            version: modelConnection.version,
            provider: modelConnection.provider,
            endpoint: modelConnection.endpoint,
          })
          .from(modelConnection)
          .orderBy(asc(modelConnection.id));
      });
      return rows.map((row) =>
        toConnectionView(row.connectionId, {
          ...row,
          discoveredModels: discoveredCache.get(`${row.connectionId}:${row.version}`),
        }),
      );
    },
    async save(userID: string, value: ModelConnectionWrite): Promise<ModelConnectionView> {
      await requireSystemManagerIn(database.db, userID);
      const input = modelConnectionWrite.parse(value);
      const endpoint = validateModelEndpoint(input, endpointOrigins);
      if (!secrets.configured)
        throw new CommandError("unavailable", "Connect OpenBao before saving provider credentials");
      const discovered = await discover({
        provider: input.provider,
        baseURL: endpoint,
        apiKey: input.apiKey,
      }).catch(() => []);
      const effectiveDiscovered = discovered.length
        ? discovered
        : (discoveredCache.get(`${input.connectionID}:${input.version}`) ?? []);
      const secretKey = `models/${input.connectionID}/${input.commandID}`;
      try {
        await secrets.create(secretKey, {
          commandID: input.commandID,
          connectionID: input.connectionID,
          provider: input.provider,
          endpoint,
          apiKey: input.apiKey,
          ...(effectiveDiscovered.length ? { discoveredModels: effectiveDiscovered } : {}),
        });
      } catch {
        throw new CommandError(
          "unavailable",
          "Could not save provider credentials. Current settings remain active.",
        );
      }
      const nextVersion = input.version + 1;
      await database.db.transaction(async (tx) => {
        const active = await readConnection(tx, input.connectionID);
        if (active && active.provider !== input.provider)
          throw new CommandError(
            "conflict",
            "Create a separate connection for a different provider",
          );
        if ((active?.version ?? 0) !== input.version)
          throw new CommandError(
            "conflict",
            "Model connection settings changed concurrently. Reload and try again.",
          );
        try {
          if (active) {
            const updated = await tx
              .update(modelConnection)
              .set({
                version: nextVersion,
                endpoint,
                secretKey,
                updatedBy: userID,
                updatedAt: expression`now()`,
              })
              .where(
                and(
                  eq(modelConnection.id, input.connectionID),
                  eq(modelConnection.version, input.version),
                ),
              )
              .returning({ id: modelConnection.id });
            if (!updated.length)
              throw new CommandError(
                "conflict",
                "Model connection settings changed concurrently. Reload and try again.",
              );
          } else {
            await tx.insert(modelConnection).values({
              id: input.connectionID,
              version: nextVersion,
              provider: input.provider,
              endpoint,
              secretKey,
              updatedBy: userID,
            });
          }
        } catch (cause) {
          if (isUniqueViolation(cause))
            throw new CommandError(
              "conflict",
              "Model connection settings changed concurrently. Reload and try again.",
            );
          throw cause;
        }
      });
      const prefix = `${input.connectionID}:`;
      for (const key of discoveredCache.keys())
        if (key.startsWith(prefix)) discoveredCache.delete(key);
      discoveredCache.set(`${input.connectionID}:${nextVersion}`, [...effectiveDiscovered]);
      return toConnectionView(input.connectionID, {
        version: nextVersion,
        provider: input.provider,
        endpoint,
        discoveredModels: effectiveDiscovered,
      });
    },
  };
}

export const createDefaultModelConnections = (
  database: ModelsDatabase,
  options?: { allowedOrigins?: readonly string[] },
) =>
  createModelConnections(
    database,
    createOpenBaoModelSecrets(),
    options?.allowedOrigins ? [...options.allowedOrigins] : readModelEnv().allowedOrigins,
  );

export function createModelService({
  database,
  settings,
  connections,
}: {
  database: ReturnType<typeof createDatabase>;
  settings: Pick<
    ReturnType<typeof createModelSettingsController>,
    "get" | "set" | "getInherited" | "setProject" | "setPersonal"
  >;
  connections: Pick<
    ReturnType<typeof createModelConnections>,
    "list" | "roles" | "save" | "selectRole"
  >;
}) {
  return {
    get: async (userID: string) => {
      await requireSystemManagerIn(database.db, userID);
      return settings.get();
    },
    set: (userID: string, input: Parameters<typeof settings.set>[0]) => settings.set(input, userID),
    inherited: (userID: string, projectID: string) => settings.getInherited(projectID, userID),
    setProject: (
      userID: string,
      projectID: string,
      input: Parameters<typeof settings.setProject>[2],
    ) => settings.setProject(projectID, userID, input),
    setPersonal: (
      userID: string,
      projectID: string,
      input: Parameters<typeof settings.setPersonal>[2],
    ) => settings.setPersonal(projectID, userID, input),
    catalogue: async (userID: string) => {
      const [providers, connectionList, roles] = await Promise.all([
        providerCatalogue(),
        connections.list(userID),
        connections.roles(userID),
      ]);
      return { providers, connections: connectionList, roles };
    },
    saveConnection: connections.save,
    selectRole: connections.selectRole,
  };
}
