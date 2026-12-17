import { createHmac } from "node:crypto";
import { and, asc, desc, eq, sql as expression, isNull, lt } from "drizzle-orm";
import type { z } from "zod";
import { kabiroSigningSecret } from "#auth/signing-secret";
import type { createDatabase, DbExecutor } from "#db/client";
import { modelConnection, modelPreference, usageOperation } from "#db/schema";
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
  modelProvider,
  modelRoleConnectionCheck,
  modelRoleConnectionInput,
  type PlanningReasoning,
} from "#domain/models";
import { unknownCounters } from "#domain/usage";
import type { createAccessController } from "../../platform/access/api";
import { requireSystemManagerIn } from "../../platform/access/authority";
import { assertInstallationAdmittingIn } from "../../platform/installation/maintenance";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";
import { createUsageJournal, recordedModelUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { codingReasoningIn, createModelSettingsController, modelEnvironment } from "./controller";
import type { ResolvedModelConnection } from "./inference-contracts";
import { providerCatalogue, validateModelEndpoint } from "./native";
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
};
export function createOpenBaoModelSecrets(input?: OpenBaoOptions): ModelSecrets {
  return createTypedOpenBaoStore<StoredModelConnection>((key) => {
    if (!/^models\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(key))
      throw new Error("Invalid model secret identity");
    return key;
  }, input);
}

export function installationPlanningConnection(): ResolvedModelConnection {
  const baseURL =
    process.env["KABIRO_PLANNING_MODEL_BASE_URL"]?.trim() ||
    process.env["KABIRO_MODEL_BASE_URL"]?.trim();
  const apiKey =
    process.env["KABIRO_PLANNING_MODEL_API_KEY"]?.trim() ||
    process.env["KABIRO_MODEL_API_KEY"]?.trim();
  if (!apiKey)
    throw new CommandError(
      "unavailable",
      "The Planning model is not configured. Configure a model connection in Settings before continuing.",
    );
  const provider = modelProvider.parse(
    process.env["KABIRO_PLANNING_MODEL_PROVIDER"]?.trim() ||
      process.env["KABIRO_MODEL_PROVIDER"]?.trim() ||
      "openai",
  );
  return { provider, ...(baseURL ? { baseURL: baseURL.replace(/\/$/, "") } : {}), apiKey };
}

type ModelsDatabase = ReturnType<typeof createDatabase>;
type RoleSelectionInput = z.output<typeof modelRoleConnectionInput>;

const DEFAULT_SETTINGS_WHERE = and(
  eq(modelPreference.scopeType, "default"),
  eq(modelPreference.scopeKey, "default"),
);

function deploymentModelConnections(signingKey: string) {
  return (["planning", "build"] as const).map((role) => {
    const planning = role === "planning";
    const apiKey =
      (planning && process.env["KABIRO_PLANNING_MODEL_API_KEY"]) ||
      process.env["KABIRO_MODEL_API_KEY"];
    const endpoint =
      (planning && process.env["KABIRO_PLANNING_MODEL_BASE_URL"]) ||
      process.env["KABIRO_MODEL_BASE_URL"] ||
      null;
    const provider = modelProvider.parse(
      (planning && process.env["KABIRO_PLANNING_MODEL_PROVIDER"]) ||
        process.env["KABIRO_MODEL_PROVIDER"] ||
        "openai",
    );
    const modelId =
      process.env[planning ? "KABIRO_PROJECT_AGENT_MODEL" : "KABIRO_AGENT_MODEL_ID"] ?? "";
    const h = createHmac("sha256", signingKey).update(`deployment-model:${role}`).digest("hex");
    const connectionID = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
    let valid = true;
    try {
      validateModelEndpoint({ provider, endpoint }, endpoint ? [new URL(endpoint).origin] : []);
    } catch {
      valid = false;
    }
    return {
      role,
      provider,
      modelId,
      endpoint,
      configured: Boolean(valid && apiKey && modelId),
      connectionID,
      apiKey,
    };
  });
}

async function readConnection(db: DbExecutor, id: string, version?: number) {
  const [row] = await db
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
    .limit(1);
  return row;
}

export async function readRoleConnectionReference(
  db: DbExecutor,
  role: "planning" | "build",
): Promise<ModelConnectionReference | undefined> {
  const [row] = await db
    .select({
      connectionID: modelPreference.connectionId,
      version: modelPreference.connectionVersion,
    })
    .from(modelPreference)
    .where(
      and(eq(modelPreference.scopeType, "role_connection"), eq(modelPreference.scopeKey, role)),
    )
    .limit(1);
  return row?.connectionID && row.version !== null
    ? { connectionID: row.connectionID, version: row.version }
    : undefined;
}

export async function resolveRoleModelConnection(
  db: DbExecutor,
  role: "planning" | "build",
): Promise<{
  reference: ModelConnectionReference | null;
  provider: ModelProvider | null;
  defaultModelId: string | null;
}> {
  const [ref, [defaults]] = await Promise.all([
    readRoleConnectionReference(db, role),
    db
      .select({
        modelId:
          role === "planning"
            ? expression<string | null>`${modelPreference.settings}->>'planningModelId'`
            : expression<string | null>`${modelPreference.settings}->>'buildModelId'`,
      })
      .from(modelPreference)
      .where(DEFAULT_SETTINGS_WHERE)
      .limit(1),
  ]);
  const conn = ref ? await readConnection(db, ref.connectionID, ref.version) : undefined;
  return {
    reference: ref ?? null,
    provider: conn?.provider ?? null,
    defaultModelId: defaults?.modelId?.trim() || null,
  };
}

const toConnectionView = (
  connectionID: string,
  row: { version: number; provider: ModelProvider; endpoint: string | null },
): ModelConnectionView => ({
  connectionID,
  version: row.version,
  provider: row.provider,
  endpoint: row.endpoint,
  configured: true,
});

async function persistRoleSelectionIn(
  db: DbExecutor,
  database: ModelsDatabase,
  input: ReturnType<typeof modelRoleConnectionInput.parse>,
  userID: string,
  connectionVersion: number,
  reasoningEffort: PlanningReasoning,
  result: ModelProbeResult,
) {
  if (result.status !== "ready") return;
  await requireSystemManagerIn(db, userID);
  await db
    .insert(modelPreference)
    .values({
      scopeType: "default",
      scopeKey: "default",
      version: 0,
      settings: {},
      updatedBy: userID,
    })
    .onConflictDoNothing({ target: [modelPreference.scopeType, modelPreference.scopeKey] });
  const roleSettings = {
    modelId: input.modelId,
    check: { commandID: input.commandID, state: "finished" as const, result },
  };
  await db
    .insert(modelPreference)
    .values({
      scopeType: "role_connection",
      scopeKey: input.role,
      version: 1,
      connectionId: input.connectionID,
      connectionVersion,
      settings: roleSettings,
      updatedBy: userID,
    })
    .onConflictDoUpdate({
      target: [modelPreference.scopeType, modelPreference.scopeKey],
      set: {
        connectionId: input.connectionID,
        connectionVersion,
        settings: roleSettings,
        version: expression`${modelPreference.version} + 1`,
        updatedBy: userID,
        updatedAt: expression`now()`,
      },
    });
  const { rules } = await createModelSettingsController(database).get(db);
  rules[input.role].models = [...new Set([...rules[input.role].models, input.modelId])];
  if (input.role === "build") rules.build.reasoningEffort = reasoningEffort as CodingReasoning;
  else if (input.reasoningEffort) rules.planning.reasoningEffort = input.reasoningEffort;
  const env = modelEnvironment();
  const fallbackIds = JSON.stringify({
    planningModelId: env.planningModelId,
    buildModelId: env.buildModelId,
  });
  const patch = JSON.stringify({
    [input.role === "planning" ? "planningModelId" : "buildModelId"]: input.modelId,
    roleRules: rules,
  });
  await db
    .update(modelPreference)
    .set({
      settings: expression`CASE WHEN jsonb_typeof(${modelPreference.settings}) = 'object' AND (${modelPreference.settings} ? 'planningModelId' OR ${modelPreference.settings} ? 'buildModelId') THEN ${modelPreference.settings} || ${patch}::text::jsonb ELSE ${fallbackIds}::text::jsonb || ${patch}::text::jsonb END`,
      version: expression`${modelPreference.version} + 1`,
      updatedBy: userID,
      updatedAt: expression`now()`,
    })
    .where(DEFAULT_SETTINGS_WHERE);
}

export function createModelConnections(
  database: ModelsDatabase,
  secrets: ModelSecrets,
  signingKey: string,
  allowedOrigins: readonly string[] = [],
  probe = probeModel,
) {
  const endpointOrigins = [
    ...new Set([
      ...allowedOrigins,
      ...deploymentModelConnections(signingKey).flatMap((v) =>
        v.configured && v.endpoint ? [new URL(v.endpoint).origin] : [],
      ),
    ]),
  ];
  const resolvedCache = new Map<string, ResolvedModelConnection>();

  function invalidateCachedConnection(connectionID: string) {
    const prefix = `${connectionID}:`;
    for (const key of resolvedCache.keys()) if (key.startsWith(prefix)) resolvedCache.delete(key);
  }

  async function resolve(connectionID: string, version?: number): Promise<ResolvedModelConnection> {
    const cacheKey = `${connectionID}:${version ?? "latest"}`;
    const cached = resolvedCache.get(cacheKey);
    if (cached) return { ...cached };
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
    const resolved: ResolvedModelConnection = {
      provider: stored.provider,
      baseURL: row.endpoint,
      apiKey: stored.apiKey,
    };
    if (resolvedCache.size >= 256) {
      const oldest = resolvedCache.keys().next().value;
      if (oldest !== undefined) resolvedCache.delete(oldest);
    }
    resolvedCache.set(cacheKey, resolved);
    return { ...resolved };
  }

  return {
    get: (connectionID: string, userID: string): Promise<ModelConnectionView> =>
      database.db.transaction(async (tx) => {
        await requireSystemManagerIn(tx, userID);
        const row = await readConnection(tx, connectionID);
        if (!row) throw new CommandError("not-found", "Model connection not found");
        return toConnectionView(connectionID, row);
      }),
    resolve,
    roles: (userID: string) =>
      database.db.transaction(async (tx) => {
        await requireSystemManagerIn(tx, userID);
        const rows = await tx
          .select({
            role: modelPreference.scopeKey,
            connectionID: modelPreference.connectionId,
            version: modelPreference.connectionVersion,
            modelId: expression<string>`${modelPreference.settings}->>'modelId'`,
            settings: modelPreference.settings,
          })
          .from(modelPreference)
          .where(eq(modelPreference.scopeType, "role_connection"));
        const byRole = new Map(rows.map((row) => [row.role, row]));
        return (["planning", "build"] as const).map((role): ModelRoleConnectionView => {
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
      value: RoleSelectionInput,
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
        const [defaults] = await tx
          .select({ version: modelPreference.version })
          .from(modelPreference)
          .where(DEFAULT_SETTINGS_WHERE)
          .limit(1);
        if ((defaults?.version ?? 0) !== input.settingsVersion)
          throw new CommandError("conflict", "Model settings changed concurrently. Try again.");
        await assertInstallationAdmittingIn(tx);
        const effort: PlanningReasoning =
          input.role === "build"
            ? (input.reasoningEffort ?? (await codingReasoningIn(tx)))
            : (input.reasoningEffort ?? "medium");
        return { reasoningEffort: effort, connectionVersion: selected.version };
      });
      const connection = await resolve(input.connectionID, connectionVersion);
      const result = await probe({
        connection,
        modelId: input.modelId,
        signal,
        role: input.role,
        ...(input.role === "build" ? { reasoningEffort: reasoningEffort as CodingReasoning } : {}),
        usageSink: recordedModelUsage(database, {
          engine: input.role === "build" ? "opencode" : "native",
          id: `probe:${input.commandID}`,
          projectID: null,
          userID,
          provider: connection.provider ?? "openai",
          model: input.modelId,
          purpose: "probe",
        }),
      });
      await database.db.transaction((tx) =>
        persistRoleSelectionIn(
          tx,
          database,
          input,
          userID,
          connectionVersion,
          reasoningEffort,
          result,
        ),
      );
      return result;
    },
    reference: (
      role: "planning" | "build",
      db: DbExecutor,
    ): Promise<ModelConnectionReference | undefined> => readRoleConnectionReference(db, role),
    list: (userID: string): Promise<ModelConnectionView[]> =>
      database.db.transaction(async (tx) => {
        await requireSystemManagerIn(tx, userID);
        const rows = await tx
          .selectDistinctOn([modelConnection.id], {
            connectionId: modelConnection.id,
            version: modelConnection.version,
            provider: modelConnection.provider,
            endpoint: modelConnection.endpoint,
          })
          .from(modelConnection)
          .orderBy(asc(modelConnection.id), desc(modelConnection.version));
        return rows.map((row) => toConnectionView(row.connectionId, row));
      }),
    async save(userID: string, value: ModelConnectionWrite): Promise<ModelConnectionView> {
      await requireSystemManagerIn(database.db, userID);
      const input = modelConnectionWrite.parse(value);
      const endpoint = validateModelEndpoint(input, endpointOrigins);
      if (!secrets.configured)
        throw new CommandError("unavailable", "Connect OpenBao before saving provider credentials");
      const secretKey = `models/${input.connectionID}/${input.commandID}`;
      try {
        await secrets.create(secretKey, {
          commandID: input.commandID,
          connectionID: input.connectionID,
          provider: input.provider,
          endpoint,
          apiKey: input.apiKey,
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
          await tx.insert(modelConnection).values({
            id: input.connectionID,
            version: nextVersion,
            provider: input.provider,
            endpoint,
            secretKey,
            updatedBy: userID,
          });
        } catch (cause) {
          const code =
            (cause as { code?: unknown; cause?: { code?: unknown } } | null)?.code ??
            (cause as { cause?: { code?: unknown } } | null)?.cause?.code;
          if (code === "23505")
            throw new CommandError(
              "conflict",
              "Model connection settings changed concurrently. Reload and try again.",
            );
          throw cause;
        }
      });
      invalidateCachedConnection(input.connectionID);
      return toConnectionView(input.connectionID, {
        version: nextVersion,
        provider: input.provider,
        endpoint,
      });
    },
    async recover(): Promise<void> {
      const abandoned = await database.db
        .select({ id: usageOperation.id, createdAt: usageOperation.createdAt })
        .from(usageOperation)
        .where(
          and(
            eq(usageOperation.purpose, "probe"),
            isNull(usageOperation.settledAt),
            lt(usageOperation.createdAt, expression`now() - interval '30 seconds'`),
          ),
        );
      const journal = createUsageJournal(database);
      for (const operation of abandoned) {
        await journal.record(operation.id, {
          eventID: "unobserved",
          source: "unobserved",
          outcome: "unknown",
          counters: unknownCounters(),
          occurredAt: operation.createdAt.toISOString(),
        });
        await journal.settle(operation.id, "unknown");
      }
    },
  };
}

export function createDefaultModelConnections(
  database: ModelsDatabase,
  options?: { signingKey?: string; allowedOrigins?: readonly string[] },
) {
  const allowedOrigins = options?.allowedOrigins
    ? [...options.allowedOrigins]
    : (process.env["KABIRO_MODEL_ALLOWED_ORIGINS"]
        ?.split(",")
        .map((origin) => origin.trim())
        .filter(Boolean) ?? []);
  return createModelConnections(
    database,
    createOpenBaoModelSecrets(),
    options?.signingKey ?? kabiroSigningSecret(),
    allowedOrigins,
  );
}

export function createModelService(dependencies: {
  settings: Pick<
    ReturnType<typeof createModelSettingsController>,
    "get" | "set" | "getInherited" | "setProject" | "setPersonal"
  >;
  connections: Pick<
    ReturnType<typeof createModelConnections>,
    "list" | "roles" | "save" | "selectRole"
  >;
  access: Pick<
    ReturnType<typeof createAccessController>,
    "requireSystemManager" | "requireProject"
  >;
  signingKey: string;
}) {
  const { settings, connections, access, signingKey } = dependencies;
  return {
    get: async (userID: string) => {
      await access.requireSystemManager(userID);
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
    async catalogue(userID: string) {
      const [providers, connectionList, roles] = await Promise.all([
        providerCatalogue(),
        connections.list(userID),
        connections.roles(userID),
      ]);
      return {
        providers,
        connections: connectionList,
        roles,
        deployment: deploymentModelConnections(signingKey).map(({ apiKey: _s, ...meta }) => meta),
      };
    },
    saveConnection: connections.save,
    selectRole: connections.selectRole,
    async adoptDeployment(
      userID: string,
      input: { role: "planning" | "build"; commandID: string; version: number },
    ) {
      await access.requireSystemManager(userID);
      const configured = deploymentModelConnections(signingKey).find((v) => v.role === input.role);
      if (!configured?.configured || !configured.apiKey)
        throw new CommandError("conflict", "No deployment connection is configured for this role");
      return connections.save(userID, {
        commandID: input.commandID,
        version: input.version,
        connectionID: configured.connectionID,
        provider: configured.provider,
        endpoint: configured.endpoint,
        apiKey: configured.apiKey,
      });
    },
  };
}
