import { createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, sql as expression, isNull, lt } from "drizzle-orm";
import type { z } from "zod";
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
import { createUsageJournal } from "../../platform/usage/api";
import { recordedMastraUsage } from "../../platform/usage/record-mastra";
import { CommandError } from "../../shared/command-error";
import { codingReasoningIn, createModelSettingsController, modelEnvironment } from "./controller";
import type { ResolvedModelConnection } from "./inference-contracts";
import { providerCatalogue, validateModelEndpoint } from "./native";
import { probeModel } from "./probe";
import type { ModelSecrets } from "./secrets";

type ModelsDatabase = ReturnType<typeof createDatabase>;
type RoleSelectionInput = z.output<typeof modelRoleConnectionInput>;

// Deployment credentials remain server-only. Adoption uses the normal durable
// encrypted connection write; reading Settings never copies or probes a key.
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
    const hash = createHmac("sha256", signingKey).update(`deployment-model:${role}`).digest("hex");
    const connectionID = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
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

function connectionFingerprint(
  signingKey: string,
  input: {
    provider: ModelProvider;
    endpoint: string;
    commandID: string;
    connectionID: string;
    version: number;
    apiKey: string;
  },
) {
  return createHmac("sha256", signingKey)
    .update(
      JSON.stringify({
        provider: input.provider,
        endpoint: input.endpoint,
        commandID: input.commandID,
        connectionID: input.connectionID,
        version: input.version,
        apiKey: input.apiKey,
      }),
    )
    .digest("hex");
}

function sameHexDigest(actual: string, expected: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(actual) || !/^[0-9a-f]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function connectionConflict(): CommandError {
  return new CommandError("conflict", "Model connection changed. Reload before saving.");
}

async function readCurrentConnectionVersion(
  sql: DatabaseTransaction,
  id: string,
  lock?: "share" | "update",
) {
  const query = drizzleTransaction(sql)
    .select({
      version: modelSettings.connectionVersion,
      provider: expression<ModelProvider>`${modelSettings.settings}->>'provider'`,
      endpoint: expression<string>`${modelSettings.settings}->>'endpoint'`,
      secretKey: expression<string>`${modelSettings.settings}->>'secretKey'`,
      createdBy: modelSettings.updatedBy,
    })
    .from(modelSettings)
    .where(and(eq(modelSettings.scopeType, "connection"), eq(modelSettings.connectionId, id)))
    .orderBy(desc(modelSettings.connectionVersion))
    .limit(1);
  const [row] = lock ? await query.for(lock) : await query;
  if (!row || row.version === null) return undefined;
  return { ...row, version: row.version };
}

function toConnectionView(
  connectionID: string,
  row: { version: number; provider: ModelProvider; endpoint: string | null },
): ModelConnectionView {
  return {
    connectionID,
    version: row.version,
    provider: row.provider,
    endpoint: row.endpoint,
    configured: true,
  };
}

async function assertConnectionWritable(
  sql: DatabaseTransaction,
  userID: string,
  input: Pick<ModelConnectionWrite, "connectionID" | "version" | "provider">,
  lock?: "update",
) {
  await requireSystemManagerIn(sql, userID);
  const active = await readCurrentConnectionVersion(sql, input.connectionID, lock);
  if ((active?.version ?? 0) !== input.version) throw connectionConflict();
  if (active && active.provider !== input.provider)
    throw new CommandError("conflict", "Create a separate connection for a different provider");
}

async function saveModelConnection(params: {
  database: ModelsDatabase;
  secrets: ModelSecrets;
  signingKey: string;
  endpointOrigins: readonly string[];
  getView: (connectionID: string, userID: string) => Promise<ModelConnectionView>;
  userID: string;
  value: ModelConnectionWrite;
}): Promise<ModelConnectionView> {
  const { database, secrets, signingKey, endpointOrigins, getView, userID, value } = params;
  await requireSystemManagerIn(database.client, userID, undefined, false);
  const input = modelConnectionWrite.parse(value);
  const endpoint = validateModelEndpoint(input, endpointOrigins);
  const fingerprint = connectionFingerprint(signingKey, { ...input, endpoint });
  const secretKey = `models/${input.connectionID}/${input.commandID}`;

  await database.client.begin(async (sql) => {
    await assertConnectionWritable(sql, userID, input);
    if (!secrets.configured)
      throw new CommandError("unavailable", "Connect OpenBao before saving provider credentials");
  });

  try {
    await secrets.create(secretKey, {
      commandID: input.commandID,
      connectionID: input.connectionID,
      provider: input.provider,
      endpoint,
      fingerprint,
      apiKey: input.apiKey,
    });
  } catch {
    throw new CommandError(
      "unavailable",
      "Could not save provider credentials. Current settings remain active.",
    );
  }

  await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await assertConnectionWritable(sql, userID, input, "update");
    const nextVersion = input.version + 1;
    const [inserted] = await db
      .insert(modelSettings)
      .values({
        scopeType: "connection",
        scopeKey: `${input.connectionID}:${nextVersion}`,
        connectionId: input.connectionID,
        connectionVersion: nextVersion,
        version: nextVersion,
        settings: { provider: input.provider, endpoint, secretKey },
        updatedBy: userID,
      })
      .onConflictDoNothing()
      .returning({ version: modelSettings.connectionVersion });
    if (!inserted) throw connectionConflict();
  });
  return getView(input.connectionID, userID);
}

async function selectModelRole(params: {
  database: ModelsDatabase;
  resolve: (connectionID: string, version: number) => Promise<ResolvedModelConnection>;
  probe: typeof probeModel;
  userID: string;
  value: RoleSelectionInput;
  signal: AbortSignal;
}): Promise<ModelProbeResult> {
  const { database, resolve, probe, userID, value, signal } = params;
  const input = modelRoleConnectionInput.parse(value);
  const reasoningEffort = await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await requireSystemManagerIn(sql, userID);
    const [defaults] = await db
      .select({ version: modelSettings.version })
      .from(modelSettings)
      .where(and(eq(modelSettings.scopeType, "default"), eq(modelSettings.scopeKey, "default")));
    if ((defaults?.version ?? 0) !== input.settingsVersion) throw connectionConflict();
    const effort: PlanningReasoning =
      input.role === "build"
        ? (input.reasoningEffort ?? (await codingReasoningIn(sql)))
        : (input.reasoningEffort ?? "medium");
    const selected = await readCurrentConnectionVersion(sql, input.connectionID);
    if (selected?.version !== input.version) throw connectionConflict();
    if (input.reasoningEffort && selected.provider !== "openai")
      throw new CommandError(
        "conflict",
        "Reasoning selection is available for OpenAI models only.",
      );
    await assertInstallationAdmittingIn(db);
    return effort;
  });

  const connection = await resolve(input.connectionID, input.version);
  const result = await probe({
    connection,
    modelId: input.modelId,
    signal,
    role: input.role,
    ...(input.role === "build" ? { reasoningEffort: reasoningEffort as CodingReasoning } : {}),
    usageSink: recordedMastraUsage(database, {
      engine: input.role === "build" ? "opencode" : "mastra",
      id: `probe:${input.commandID}`,
      projectID: null,
      userID,
      provider: connection.provider ?? "openai",
      model: input.modelId,
      purpose: "probe",
    }),
  });

  await database.client.begin((sql) =>
    persistRoleSelectionIn(sql, database, input, userID, reasoningEffort, result),
  );
  return result;
}

async function persistRoleSelectionIn(
  sql: DatabaseTransaction,
  database: ModelsDatabase,
  input: ReturnType<typeof modelRoleConnectionInput.parse>,
  userID: string,
  reasoningEffort: PlanningReasoning,
  result: ModelProbeResult,
) {
  const db = drizzleTransaction(sql);
  await requireSystemManagerIn(sql, userID);
  const defaultWhere = and(
    eq(modelSettings.scopeType, "default"),
    eq(modelSettings.scopeKey, "default"),
  );
  const [defaults] = await db
    .select({ version: modelSettings.version, settings: modelSettings.settings })
    .from(modelSettings)
    .where(defaultWhere)
    .for("update");
  const versionChanged = (defaults?.version ?? 0) !== input.settingsVersion;
  const latestConn = await readCurrentConnectionVersion(sql, input.connectionID, "share");
  const connChanged = latestConn?.version !== input.version;
  if (result.status === "ready" && (versionChanged || connChanged)) result.status = "superseded";
  if (result.status !== "ready") return;
  if (!defaults) {
    const [inserted] = await db
      .insert(modelSettings)
      .values({
        scopeType: "default",
        scopeKey: "default",
        version: 1,
        settings: {},
        updatedBy: userID,
      })
      .onConflictDoNothing({ target: [modelSettings.scopeType, modelSettings.scopeKey] })
      .returning({ version: modelSettings.version });
    if (!inserted) {
      result.status = "superseded";
      return;
    }
  }
  const roleSettings = {
    modelId: input.modelId,
    check: {
      commandID: input.commandID,
      state: "finished" as const,
      result,
    },
  };
  await db
    .insert(modelSettings)
    .values({
      scopeType: "role_connection",
      scopeKey: input.role,
      version: 1,
      connectionId: input.connectionID,
      connectionVersion: input.version,
      settings: roleSettings,
      updatedBy: userID,
    })
    .onConflictDoUpdate({
      target: [modelSettings.scopeType, modelSettings.scopeKey],
      set: {
        connectionId: input.connectionID,
        connectionVersion: input.version,
        settings: roleSettings,
        version: expression`${modelSettings.version} + 1`,
        updatedBy: userID,
        updatedAt: expression`now()`,
      },
    });
  const { rules } = await createModelSettingsController(database).get(sql);
  rules[input.role].models = [...new Set([...rules[input.role].models, input.modelId])];
  if (input.role === "build") rules.build.reasoningEffort = reasoningEffort as CodingReasoning;
  else if (input.reasoningEffort) rules.planning.reasoningEffort = input.reasoningEffort;
  const settings = defaults
    ? {
        ...defaults.settings,
        [input.role === "planning" ? "planningModelId" : "buildModelId"]: input.modelId,
        roleRules: rules,
      }
    : {
        planningModelId:
          input.role === "planning" ? input.modelId : modelEnvironment().planningModelId,
        buildModelId: input.role === "build" ? input.modelId : modelEnvironment().buildModelId,
        roleRules: rules,
      };
  await db
    .update(modelSettings)
    .set({
      settings,
      version: defaults ? expression`${modelSettings.version} + 1` : 1,
      updatedBy: userID,
      updatedAt: expression`now()`,
    })
    .where(defaultWhere);
}

async function recoverAbandonedRoleProbes(database: ModelsDatabase): Promise<void> {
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
      ...deploymentModelConnections(signingKey).flatMap((value) =>
        value.configured && value.endpoint ? [new URL(value.endpoint).origin] : [],
      ),
    ]),
  ];

  async function get(connectionID: string, userID: string): Promise<ModelConnectionView> {
    return database.client.begin(async (sql) => {
      await requireSystemManagerIn(sql, userID);
      const row = await readCurrentConnectionVersion(sql, connectionID);
      if (!row) throw new CommandError("not-found", "Model connection not found");
      return toConnectionView(connectionID, row);
    });
  }

  const CREDENTIAL_CACHE_MAX_ENTRIES = 64;
  const CREDENTIAL_CACHE_TTL_MS = 15_000;
  const credentialCache = new Map<string, { value: ResolvedModelConnection; expiresAt: number }>();

  function evictConnectionCredentials(connectionID: string) {
    const prefix = `${connectionID}:`;
    for (const key of [...credentialCache.keys()]) {
      if (key.startsWith(prefix)) credentialCache.delete(key);
    }
  }

  async function resolve(connectionID: string, version: number): Promise<ResolvedModelConnection> {
    const cacheKey = `${connectionID}:${version}`;
    const now = Date.now();
    const cached = credentialCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > now) {
        credentialCache.delete(cacheKey);
        credentialCache.set(cacheKey, cached);
        return { ...cached.value };
      }
      credentialCache.delete(cacheKey);
    }
    const [row] = await database.db
      .select({
        version: modelSettings.connectionVersion,
        provider: expression<ModelProvider>`${modelSettings.settings}->>'provider'`,
        endpoint: expression<string>`${modelSettings.settings}->>'endpoint'`,
        secretKey: expression<string>`${modelSettings.settings}->>'secretKey'`,
      })
      .from(modelSettings)
      .where(
        and(
          eq(modelSettings.scopeType, "connection"),
          eq(modelSettings.connectionId, connectionID),
          eq(modelSettings.connectionVersion, version),
        ),
      );
    if (!row || row.version === null || !row.provider || !row.endpoint || !row.secretKey)
      throw new CommandError("unavailable", "The admitted model connection is unavailable");
    validateModelEndpoint({ provider: row.provider, endpoint: row.endpoint }, endpointOrigins);
    const stored = await secrets.read(row.secretKey);
    if (
      !stored ||
      row.secretKey !== `models/${connectionID}/${stored.commandID}` ||
      stored.connectionID !== connectionID ||
      stored.provider !== row.provider ||
      stored.endpoint !== row.endpoint ||
      !sameHexDigest(
        stored.fingerprint,
        connectionFingerprint(signingKey, {
          provider: stored.provider,
          endpoint: row.endpoint,
          commandID: stored.commandID,
          connectionID,
          version: row.version - 1,
          apiKey: stored.apiKey,
        }),
      )
    )
      throw new CommandError("unavailable", "The admitted model credential is unavailable");
    const resolved: ResolvedModelConnection = {
      provider: stored.provider,
      baseURL: row.endpoint,
      apiKey: stored.apiKey,
    };
    if (credentialCache.size >= CREDENTIAL_CACHE_MAX_ENTRIES) {
      const oldestKey = credentialCache.keys().next().value;
      if (oldestKey !== undefined) credentialCache.delete(oldestKey);
    }
    credentialCache.set(cacheKey, {
      value: resolved,
      expiresAt: Date.now() + CREDENTIAL_CACHE_TTL_MS,
    });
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
          const active =
            activeRow?.connectionID && activeRow.version !== null
              ? {
                  connectionID: activeRow.connectionID,
                  version: activeRow.version,
                  modelId: activeRow.modelId,
                }
              : null;
          const rawCheck = activeRow?.settings?.["check"] ?? null;
          const parsedCheck = rawCheck ? modelRoleConnectionCheck.safeParse(rawCheck) : null;
          return {
            role,
            active,
            check: parsedCheck?.success ? parsedCheck.data : null,
          };
        });
      });
    },
    selectRole: (userID: string, value: RoleSelectionInput, signal: AbortSignal) =>
      selectModelRole({ database, resolve, probe, userID, value, signal }),
    async reference(
      role: "planning" | "build",
      sql: DatabaseTransaction,
    ): Promise<ModelConnectionReference | undefined> {
      const [row] = await drizzleTransaction(sql)
        .select({
          connectionID: modelSettings.connectionId,
          version: modelSettings.connectionVersion,
        })
        .from(modelSettings)
        .where(
          and(eq(modelSettings.scopeType, "role_connection"), eq(modelSettings.scopeKey, role)),
        );
      if (!row?.connectionID || row.version === null) return undefined;
      return { connectionID: row.connectionID, version: row.version };
    },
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
            ? [
                toConnectionView(row.connectionId, {
                  version: row.version,
                  provider: row.provider,
                  endpoint: row.endpoint,
                }),
              ]
            : [],
        );
      });
    },
    async save(userID: string, value: ModelConnectionWrite) {
      const saved = await saveModelConnection({
        database,
        secrets,
        signingKey,
        endpointOrigins,
        getView: get,
        userID,
        value,
      });
      evictConnectionCredentials(saved.connectionID);
      return saved;
    },
    recover: () => recoverAbandonedRoleProbes(database),
  };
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
  const asManager = async <T>(userID: string, run: () => Promise<T>): Promise<T> => {
    await access.requireSystemManager(userID);
    return run();
  };
  return {
    get: (userID: string) => asManager(userID, () => settings.get()),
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
      const deployment = deploymentModelConnections(signingKey).map(
        ({ apiKey: _s, ...meta }) => meta,
      );
      return { providers, connections: connectionList, roles, deployment };
    },
    saveConnection: (userID: string, input: Parameters<typeof connections.save>[1]) =>
      connections.save(userID, input),
    adoptDeployment: (
      userID: string,
      input: { role: "planning" | "build"; commandID: string; version: number },
    ) =>
      asManager(userID, () => {
        const configured = deploymentModelConnections(signingKey).find(
          (v) => v.role === input.role,
        );
        if (!configured?.configured || !configured.apiKey)
          throw new CommandError(
            "conflict",
            "No deployment connection is configured for this role",
          );
        const { connectionID, provider, endpoint, apiKey } = configured;
        return connections.save(userID, {
          commandID: input.commandID,
          version: input.version,
          connectionID,
          provider,
          endpoint,
          apiKey,
        });
      }),
    selectRole: (
      userID: string,
      input: Parameters<typeof connections.selectRole>[1],
      signal: AbortSignal,
    ) => connections.selectRole(userID, input, signal),
  };
}
