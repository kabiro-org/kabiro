import { createHmac } from "node:crypto";
import { and, asc, desc, eq, sql as expression, isNull, lt } from "drizzle-orm";
import type { z } from "zod";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { modelSettings, usageOperation } from "#db/schema";
import {
  type CodingReasoning,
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
import { createUsageJournal, recordedModelUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { codingReasoningIn, createModelSettingsController, modelEnvironment } from "./controller";
import type { ResolvedModelConnection } from "./inference-contracts";
import { providerCatalogue, validateModelEndpoint } from "./native";
import { probeModel } from "./probe";
import { createOpenBaoModelSecrets, type ModelSecrets } from "./secrets";

type ModelsDatabase = ReturnType<typeof createDatabase>;
type RoleSelectionInput = z.output<typeof modelRoleConnectionInput>;

const DEFAULT_SETTINGS_WHERE = and(
  eq(modelSettings.scopeType, "default"),
  eq(modelSettings.scopeKey, "default"),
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

function connectionDb(
  target: DatabaseTransaction | ModelsDatabase["db"],
): ModelsDatabase["db"] | ReturnType<typeof drizzleTransaction> {
  return "select" in target ? target : drizzleTransaction(target);
}

async function readConnection(
  db: ModelsDatabase["db"] | ReturnType<typeof drizzleTransaction>,
  id: string,
  version?: number,
) {
  const conditions = [
    eq(modelSettings.scopeType, "connection"),
    eq(modelSettings.connectionId, id),
  ];
  if (version !== undefined) conditions.push(eq(modelSettings.connectionVersion, version));
  const [row] = await db
    .select({
      version: modelSettings.connectionVersion,
      provider: expression<ModelProvider>`${modelSettings.settings}->>'provider'`,
      endpoint: expression<string>`${modelSettings.settings}->>'endpoint'`,
      secretKey: expression<string>`${modelSettings.settings}->>'secretKey'`,
    })
    .from(modelSettings)
    .where(and(...conditions))
    .orderBy(desc(modelSettings.connectionVersion))
    .limit(1);
  return row && row.version !== null ? { ...row, version: row.version } : undefined;
}

export async function readRoleConnectionReference(
  target: DatabaseTransaction | ModelsDatabase["db"],
  role: "planning" | "build",
): Promise<ModelConnectionReference | undefined> {
  const [row] = await connectionDb(target)
    .select({
      connectionID: modelSettings.connectionId,
      version: modelSettings.connectionVersion,
    })
    .from(modelSettings)
    .where(and(eq(modelSettings.scopeType, "role_connection"), eq(modelSettings.scopeKey, role)))
    .limit(1);
  return row?.connectionID && row.version !== null
    ? { connectionID: row.connectionID, version: row.version }
    : undefined;
}

export async function resolveRoleModelConnection(
  target: DatabaseTransaction | ModelsDatabase["db"],
  role: "planning" | "build",
): Promise<{
  reference: ModelConnectionReference | null;
  provider: ModelProvider | null;
  defaultModelId: string | null;
}> {
  const db = connectionDb(target);
  const [ref, [defaults]] = await Promise.all([
    readRoleConnectionReference(db, role),
    db
      .select({
        modelId:
          role === "planning"
            ? expression<string | null>`${modelSettings.settings}->>'planningModelId'`
            : expression<string | null>`${modelSettings.settings}->>'buildModelId'`,
      })
      .from(modelSettings)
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

function buildDefaultModelSettings(
  current: Record<string, unknown>,
  role: "planning" | "build",
  modelId: string,
  rules: Awaited<ReturnType<ReturnType<typeof createModelSettingsController>["get"]>>["rules"],
) {
  const hasModelIds =
    typeof current["planningModelId"] === "string" || typeof current["buildModelId"] === "string";
  if (hasModelIds) {
    return {
      ...current,
      [role === "planning" ? "planningModelId" : "buildModelId"]: modelId,
      roleRules: rules,
    };
  }
  const env = modelEnvironment();
  return {
    planningModelId: role === "planning" ? modelId : (env?.planningModelId ?? ""),
    buildModelId: role === "build" ? modelId : (env?.buildModelId ?? ""),
    roleRules: rules,
  };
}

async function persistRoleSelectionIn(
  sql: DatabaseTransaction,
  database: ModelsDatabase,
  input: ReturnType<typeof modelRoleConnectionInput.parse>,
  userID: string,
  connectionVersion: number,
  reasoningEffort: PlanningReasoning,
  result: ModelProbeResult,
) {
  if (result.status !== "ready") return;
  const db = drizzleTransaction(sql);
  await requireSystemManagerIn(sql, userID);
  await db
    .insert(modelSettings)
    .values({
      scopeType: "default",
      scopeKey: "default",
      version: 0,
      settings: {},
      updatedBy: userID,
    })
    .onConflictDoNothing({ target: [modelSettings.scopeType, modelSettings.scopeKey] });
  const roleSettings = {
    modelId: input.modelId,
    check: { commandID: input.commandID, state: "finished" as const, result },
  };
  await db
    .insert(modelSettings)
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
      target: [modelSettings.scopeType, modelSettings.scopeKey],
      set: {
        connectionId: input.connectionID,
        connectionVersion,
        settings: roleSettings,
        version: expression`${modelSettings.version} + 1`,
        updatedBy: userID,
        updatedAt: expression`now()`,
      },
    });
  for (let attempt = 0; attempt < 6; attempt++) {
    const [defaults] = await db
      .select({ version: modelSettings.version, settings: modelSettings.settings })
      .from(modelSettings)
      .where(DEFAULT_SETTINGS_WHERE);
    if (!defaults) break;
    const { rules } = await createModelSettingsController(database).get(sql);
    rules[input.role].models = [...new Set([...rules[input.role].models, input.modelId])];
    if (input.role === "build") rules.build.reasoningEffort = reasoningEffort as CodingReasoning;
    else if (input.reasoningEffort) rules.planning.reasoningEffort = input.reasoningEffort;
    const settings = buildDefaultModelSettings(
      (defaults.settings ?? {}) as Record<string, unknown>,
      input.role,
      input.modelId,
      rules,
    );
    const [saved] = await db
      .update(modelSettings)
      .set({
        settings,
        version: expression`${modelSettings.version} + 1`,
        updatedBy: userID,
        updatedAt: expression`now()`,
      })
      .where(and(DEFAULT_SETTINGS_WHERE, eq(modelSettings.version, defaults.version)))
      .returning({ version: modelSettings.version });
    if (saved) return;
  }
  throw new CommandError("conflict", "Model settings changed concurrently. Try again.");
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
    for (const key of resolvedCache.keys()) {
      if (key.startsWith(prefix)) resolvedCache.delete(key);
    }
  }

  async function get(connectionID: string, userID: string): Promise<ModelConnectionView> {
    return database.client.begin(async (sql) => {
      await requireSystemManagerIn(sql, userID);
      const row = await readConnection(connectionDb(sql), connectionID);
      if (!row) throw new CommandError("not-found", "Model connection not found");
      return toConnectionView(connectionID, row);
    });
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
    get,
    resolve,
    async roles(userID: string) {
      return database.client.begin(async (sql) => {
        await requireSystemManagerIn(sql, userID);
        const rows = await drizzleTransaction(sql)
          .select({
            role: modelSettings.scopeKey,
            connectionID: modelSettings.connectionId,
            version: modelSettings.connectionVersion,
            modelId: expression<string>`${modelSettings.settings}->>'modelId'`,
            settings: modelSettings.settings,
          })
          .from(modelSettings)
          .where(eq(modelSettings.scopeType, "role_connection"));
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
      });
    },
    async selectRole(
      userID: string,
      value: RoleSelectionInput,
      signal: AbortSignal,
    ): Promise<ModelProbeResult> {
      const input = modelRoleConnectionInput.parse(value);
      const { reasoningEffort, connectionVersion } = await database.client.begin(async (sql) => {
        const db = connectionDb(sql);
        await requireSystemManagerIn(sql, userID);
        const selected = await readConnection(db, input.connectionID);
        if (!selected) throw new CommandError("not-found", "Model connection not found");
        if (input.reasoningEffort && selected.provider !== "openai")
          throw new CommandError(
            "conflict",
            "Reasoning selection is available for OpenAI models only.",
          );
        const [defaults] = await db
          .select({ version: modelSettings.version })
          .from(modelSettings)
          .where(DEFAULT_SETTINGS_WHERE)
          .limit(1);
        if ((defaults?.version ?? 0) !== input.settingsVersion)
          throw new CommandError("conflict", "Model settings changed concurrently. Try again.");
        await assertInstallationAdmittingIn(db);
        const effort: PlanningReasoning =
          input.role === "build"
            ? (input.reasoningEffort ?? (await codingReasoningIn(sql)))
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
          engine: input.role === "build" ? "opencode" : "ai-sdk",
          id: `probe:${input.commandID}`,
          projectID: null,
          userID,
          provider: connection.provider ?? "openai",
          model: input.modelId,
          purpose: "probe",
        }),
      });
      await database.client.begin((sql) =>
        persistRoleSelectionIn(
          sql,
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
      sql: DatabaseTransaction,
    ): Promise<ModelConnectionReference | undefined> => readRoleConnectionReference(sql, role),
    async list(userID: string): Promise<ModelConnectionView[]> {
      return database.client.begin(async (sql) => {
        await requireSystemManagerIn(sql, userID);
        const rows = await drizzleTransaction(sql)
          .selectDistinctOn([modelSettings.connectionId], {
            connectionId: modelSettings.connectionId,
            version: modelSettings.connectionVersion,
            provider: expression<ModelProvider>`${modelSettings.settings}->>'provider'`,
            endpoint: expression<string | null>`${modelSettings.settings}->>'endpoint'`,
          })
          .from(modelSettings)
          .where(eq(modelSettings.scopeType, "connection"))
          .orderBy(asc(modelSettings.connectionId), desc(modelSettings.connectionVersion));
        return rows.flatMap((row) =>
          row.connectionId && row.version !== null
            ? [toConnectionView(row.connectionId, { ...row, version: row.version })]
            : [],
        );
      });
    },
    async save(userID: string, value: ModelConnectionWrite): Promise<ModelConnectionView> {
      await requireSystemManagerIn(database.client, userID);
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
      await database.client.begin(async (sql) => {
        const db = connectionDb(sql);
        await requireSystemManagerIn(sql, userID);
        const active = await readConnection(db, input.connectionID);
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
        const nextVersion = input.version + 1;
        try {
          await db.insert(modelSettings).values({
            scopeType: "connection",
            scopeKey: `${input.connectionID}:${nextVersion}`,
            connectionId: input.connectionID,
            connectionVersion: nextVersion,
            version: nextVersion,
            settings: { provider: input.provider, endpoint, secretKey },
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
      return get(input.connectionID, userID);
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
    async get(userID: string) {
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
      const { connectionID, provider, endpoint, apiKey } = configured;
      return connections.save(userID, {
        commandID: input.commandID,
        version: input.version,
        connectionID,
        provider,
        endpoint,
        apiKey,
      });
    },
  };
}
