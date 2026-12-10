import { createHmac } from "node:crypto";
import { and, asc, desc, eq, sql as expression, inArray, isNull, lt } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  modelConnectionVersion,
  modelSettings,
  operation as operationTable,
  usageOperation,
} from "#db/schema";
import {
  type CodingReasoning,
  type ModelConnectionReference,
  type ModelConnectionView,
  type ModelConnectionWrite,
  type ModelProbeResult,
  type ModelProvider,
  modelConnectionWrite,
  modelProbeResult,
  modelProvider,
  modelRoleConnectionInput,
  modelRoleConnectionView,
  type PlanningReasoning,
} from "#domain/models";
import { unknownCounters } from "#domain/usage";
import type { createAccessController } from "../../platform/access/api";
import { assertInstallationAdmittingIn } from "../../platform/installation/maintenance";
import { createUsageJournal } from "../../platform/usage/api";
import { recordedMastraUsage } from "../../platform/usage/record-mastra";
import { CommandError } from "../../shared/command-error";
import {
  codingReasoningIn,
  createModelSettingsController,
  modelEnvironment,
  requireSystemManagerIn,
} from "./controller";
import type { ResolvedModelConnection } from "./inference-contracts";
import { providerCatalogue, validateModelEndpoint } from "./native";
import { probeModel } from "./probe";
import type { ModelSecrets, StoredModelConnection } from "./secrets";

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

export function createModelConnections(
  database: ReturnType<typeof createDatabase>,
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

  async function readConnectionViewsIn(
    sql: DatabaseTransaction,
    ids: readonly string[],
  ): Promise<ModelConnectionView[]> {
    if (ids.length === 0) return [];
    const db = drizzleTransaction(sql);
    const versionRows = await db
      .selectDistinctOn([modelConnectionVersion.connectionId])
      .from(modelConnectionVersion)
      .where(inArray(modelConnectionVersion.connectionId, ids))
      .orderBy(asc(modelConnectionVersion.connectionId), desc(modelConnectionVersion.version));
    const pendingRows = await db
      .select({
        id: operationTable.scopeId,
        commandID: operationTable.id,
        payload: operationTable.payload,
      })
      .from(operationTable)
      .where(
        and(
          eq(operationTable.kind, MODEL_CONNECTION_WRITE_KIND),
          eq(operationTable.scopeType, CONNECTION_SCOPE_TYPE),
          inArray(operationTable.scopeId, ids),
          eq(operationTable.state, "write-intended"),
        ),
      );
    const versionByID = new Map(versionRows.map((row) => [row.connectionId, row]));
    const pendingByID = new Map(pendingRows.map((row) => [row.id, row]));
    return ids.map((connectionID) => {
      const row = versionByID.get(connectionID);
      const pending = pendingByID.get(connectionID);
      const metadata = row ?? (pending?.payload as ConnectionWritePayload | undefined);
      if (!metadata) throw new CommandError("not-found", "Model connection not found");
      return {
        connectionID,
        version: row?.version ?? 0,
        provider: metadata.provider,
        endpoint: metadata.endpoint,
        configured: Boolean(row),
        pendingCommandID: pending?.commandID ?? null,
      };
    });
  }

  async function get(connectionID: string, userID: string): Promise<ModelConnectionView> {
    return database.client.begin(async (sql) => {
      await requireSystemManagerIn(sql, userID);
      const [view] = await readConnectionViewsIn(sql, [connectionID]);
      if (!view) throw new CommandError("not-found", "Model connection not found");
      return view;
    });
  }

  async function resolve(connectionID: string, version: number): Promise<ResolvedModelConnection> {
    const [row] = await database.db
      .select({
        version: modelConnectionVersion.version,
        provider: modelConnectionVersion.provider,
        endpoint: modelConnectionVersion.endpoint,
        secretKey: modelConnectionVersion.secretKey,
        commandID: operationTable.id,
        fingerprint: expression<string>`${operationTable.payload}->>'fingerprint'`,
      })
      .from(modelConnectionVersion)
      .innerJoin(
        operationTable,
        and(
          eq(operationTable.kind, MODEL_CONNECTION_WRITE_KIND),
          eq(
            operationTable.idempotencyKey,
            expression`'models.connection_write:' || ${modelConnectionVersion.secretKey}`,
          ),
        ),
      )
      .where(
        and(
          eq(modelConnectionVersion.connectionId, connectionID),
          eq(modelConnectionVersion.version, version),
        ),
      );
    if (!row) throw new CommandError("unavailable", "The admitted model connection is unavailable");
    validateModelEndpoint({ provider: row.provider, endpoint: row.endpoint }, endpointOrigins);
    const stored = await secrets.read(row.secretKey);
    if (
      !stored ||
      stored.connectionID !== connectionID ||
      stored.provider !== row.provider ||
      stored.endpoint !== row.endpoint ||
      stored.commandID !== row.commandID ||
      stored.fingerprint !== row.fingerprint
    )
      throw new CommandError("unavailable", "The admitted model credential is unavailable");
    return { provider: stored.provider, baseURL: row.endpoint, apiKey: stored.apiKey };
  }

  return {
    get,
    resolve,
    async roles(userID: string) {
      return database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        await requireSystemManagerIn(sql, userID);
        const result = [];
        for (const role of ["planning", "build"] as const) {
          const [activeRow] = await db
            .select({
              connectionID: modelSettings.connectionId,
              version: modelSettings.connectionVersion,
              modelId: expression<string>`${modelSettings.settings}->>'modelId'`,
            })
            .from(modelSettings)
            .where(
              and(eq(modelSettings.scopeType, "role_connection"), eq(modelSettings.scopeKey, role)),
            );
          const active =
            activeRow?.connectionID && activeRow.version !== null
              ? {
                  connectionID: activeRow.connectionID,
                  version: activeRow.version,
                  modelId: activeRow.modelId,
                }
              : null;
          const [check] = await db
            .select({
              commandID: operationTable.id,
              state: operationTable.state,
              result: operationTable.result,
            })
            .from(operationTable)
            .where(
              and(
                eq(operationTable.kind, MODEL_ROLE_PROBE_KIND),
                expression`${operationTable.payload}->>'role' = ${role}`,
              ),
            )
            .orderBy(desc(operationTable.createdAt), desc(operationTable.id))
            .limit(1);
          result.push(
            modelRoleConnectionView.parse({ role, active: active ?? null, check: check ?? null }),
          );
        }
        return result;
      });
    },
    selectRole: (
      userID: string,
      value: z.output<typeof modelRoleConnectionInput>,
      signal: AbortSignal,
    ) => selectModelRole({ database, resolve, probe, userID, value, signal }),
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
          .selectDistinct({ id: operationTable.scopeId })
          .from(operationTable)
          .where(
            and(
              eq(operationTable.kind, MODEL_CONNECTION_WRITE_KIND),
              eq(operationTable.scopeType, CONNECTION_SCOPE_TYPE),
            ),
          )
          .orderBy(asc(operationTable.scopeId));
        return readConnectionViewsIn(
          sql,
          rows.map((row) => row.id),
        );
      });
    },
    save: (userID: string, value: ModelConnectionWrite) =>
      saveModelConnection({
        database,
        secrets,
        signingKey,
        endpointOrigins,
        getView: get,
        userID,
        value,
      }),
    async recover() {
      await recoverAbandonedRoleProbes(database);
      await recoverPendingConnectionWrites(database, secrets);
    },
  };
}

type ModelsDatabase = ReturnType<typeof createDatabase>;

const MODEL_CONNECTION_WRITE_KIND = "models.connection_write";
const MODEL_ROLE_PROBE_KIND = "models.role_probe";
const CONNECTION_SCOPE_TYPE = "connection";

const connectionWriteActiveKey = (connectionID: string) =>
  `${MODEL_CONNECTION_WRITE_KIND}:${connectionID}`;
const connectionWriteIdempotencyKey = (secretKey: string) =>
  `${MODEL_CONNECTION_WRITE_KIND}:${secretKey}`;
const roleProbeIdempotencyKey = (commandID: string) => `${MODEL_ROLE_PROBE_KIND}:${commandID}`;

type ConnectionWritePhase = "write-intended" | "committed";

type ConnectionWritePayload = {
  connectionID: string;
  baseVersion: number;
  provider: ModelProvider;
  endpoint: string;
  fingerprint: string;
  secretKey: string;
};

type ConnectionWriteIntent = ConnectionWritePayload & {
  commandID: string;
  state: ConnectionWritePhase;
  createdBy: string;
};

type RoleProbePayload = {
  role: "planning" | "build";
  connectionID: string;
  connectionVersion: number;
  modelId: string;
  settingsVersion: number;
  reasoningEffort: CodingReasoning | null;
};

type RoleSelectionInput = z.output<typeof modelRoleConnectionInput>;
type TransactionDB = ReturnType<typeof drizzleTransaction>;

function connectionConflict(): CommandError {
  return new CommandError(
    "conflict",
    "Model connection changed or a save is pending. Reload or retry the same save.",
  );
}

async function lockConnection(sql: DatabaseTransaction, id: string) {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`model-connection:${id}`}, 0))`;
}

async function readCurrentConnectionVersion(sql: DatabaseTransaction, id: string) {
  const [row] = await drizzleTransaction(sql)
    .select({
      version: modelConnectionVersion.version,
      provider: modelConnectionVersion.provider,
      endpoint: modelConnectionVersion.endpoint,
      secretKey: modelConnectionVersion.secretKey,
    })
    .from(modelConnectionVersion)
    .where(eq(modelConnectionVersion.connectionId, id))
    .orderBy(desc(modelConnectionVersion.version))
    .limit(1);
  return row;
}

async function readConnectionWriteIntent(
  sql: DatabaseTransaction,
  commandID: string,
): Promise<ConnectionWriteIntent | undefined> {
  const [row] = await drizzleTransaction(sql)
    .select({
      commandID: operationTable.id,
      connectionID: operationTable.scopeId,
      state: operationTable.state,
      createdBy: operationTable.createdBy,
      payload: operationTable.payload,
    })
    .from(operationTable)
    .where(
      and(eq(operationTable.id, commandID), eq(operationTable.kind, MODEL_CONNECTION_WRITE_KIND)),
    );
  if (!row?.createdBy) return undefined;
  const payload = row.payload as ConnectionWritePayload;
  return {
    commandID: row.commandID,
    connectionID: payload.connectionID ?? row.connectionID,
    baseVersion: Number(payload.baseVersion),
    provider: payload.provider,
    endpoint: payload.endpoint,
    fingerprint: payload.fingerprint,
    secretKey: payload.secretKey,
    state: row.state as ConnectionWritePhase,
    createdBy: row.createdBy,
  };
}

async function settleConnectionWrite(
  database: ModelsDatabase,
  row: ConnectionWriteIntent,
  stored: StoredModelConnection,
): Promise<void> {
  if (
    stored.commandID !== row.commandID ||
    stored.connectionID !== row.connectionID ||
    stored.fingerprint !== row.fingerprint ||
    stored.provider !== row.provider ||
    stored.endpoint !== row.endpoint
  )
    throw new CommandError("unavailable", "Stored model connection does not match its save intent");
  await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await lockConnection(sql, row.connectionID);
    await requireSystemManagerIn(sql, row.createdBy);
    const latest = await readConnectionWriteIntent(sql, row.commandID);
    if (latest?.state === "committed") return;
    if (
      latest?.state !== "write-intended" ||
      ((await readCurrentConnectionVersion(sql, row.connectionID))?.version ?? 0) !==
        row.baseVersion
    )
      throw connectionConflict();
    await db.insert(modelConnectionVersion).values({
      connectionId: row.connectionID,
      version: row.baseVersion + 1,
      provider: row.provider,
      endpoint: row.endpoint,
      secretKey: row.secretKey,
      createdBy: row.createdBy,
    });
    await db
      .update(operationTable)
      .set({
        state: "committed",
        activeKey: null,
        updatedAt: expression`now()`,
        completedAt: expression`now()`,
      })
      .where(
        and(
          eq(operationTable.id, row.commandID),
          eq(operationTable.kind, MODEL_CONNECTION_WRITE_KIND),
          eq(operationTable.state, "write-intended"),
        ),
      );
  });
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
  const input = modelConnectionWrite.parse(value);
  const endpoint = validateModelEndpoint(input, endpointOrigins);
  const fingerprint = createHmac("sha256", signingKey)
    .update(JSON.stringify({ ...input, endpoint }))
    .digest("hex");
  const row = await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await lockConnection(sql, input.connectionID);
    await requireSystemManagerIn(sql, userID);
    if (!secrets.configured)
      throw new CommandError("unavailable", "Connect OpenBao before saving provider credentials");
    const previous = await readConnectionWriteIntent(sql, input.commandID);
    if (previous) {
      if (
        previous.fingerprint !== fingerprint ||
        previous.createdBy !== userID ||
        previous.connectionID !== input.connectionID
      )
        throw connectionConflict();
      return previous;
    }
    const active = await readCurrentConnectionVersion(sql, input.connectionID);
    if ((active?.version ?? 0) !== input.version) throw connectionConflict();
    if (active && active.provider !== input.provider)
      throw new CommandError("conflict", "Create a separate connection for a different provider");
    const [pending] = await db
      .select({ commandID: operationTable.id })
      .from(operationTable)
      .where(
        and(
          eq(operationTable.kind, MODEL_CONNECTION_WRITE_KIND),
          eq(operationTable.scopeType, CONNECTION_SCOPE_TYPE),
          eq(operationTable.scopeId, input.connectionID),
          eq(operationTable.state, "write-intended"),
        ),
      );
    if (pending) throw connectionConflict();
    const next: ConnectionWriteIntent = {
      commandID: input.commandID,
      connectionID: input.connectionID,
      baseVersion: input.version,
      provider: input.provider,
      endpoint,
      fingerprint,
      secretKey: `models/${input.connectionID}/${input.commandID}`,
      state: "write-intended",
      createdBy: userID,
    };
    await db.insert(operationTable).values({
      id: next.commandID,
      kind: MODEL_CONNECTION_WRITE_KIND,
      scopeType: CONNECTION_SCOPE_TYPE,
      scopeId: next.connectionID,
      idempotencyKey: connectionWriteIdempotencyKey(next.secretKey),
      activeKey: connectionWriteActiveKey(next.connectionID),
      state: "write-intended",
      payload: {
        connectionID: next.connectionID,
        baseVersion: next.baseVersion,
        provider: next.provider,
        endpoint,
        fingerprint,
        secretKey: next.secretKey,
      },
      result: null,
      error: null,
      createdBy: userID,
      completedAt: null,
    });
    return next;
  });
  if (row.state === "committed") return getView(input.connectionID, userID);
  let stored = await secrets.read(row.secretKey);
  if (!stored) {
    const candidate: StoredModelConnection = {
      commandID: row.commandID,
      connectionID: row.connectionID,
      provider: row.provider,
      endpoint: row.endpoint,
      fingerprint: row.fingerprint,
      apiKey: input.apiKey,
    };
    try {
      await secrets.create(row.secretKey, candidate);
      stored = candidate;
    } catch {
      stored = await secrets.read(row.secretKey);
      if (!stored)
        throw new CommandError(
          "unavailable",
          "Model save is unconfirmed. Retry the same save; current settings remain active.",
        );
    }
  }
  await settleConnectionWrite(database, row, stored);
  return getView(input.connectionID, userID);
}

async function recoverPendingConnectionWrites(
  database: ModelsDatabase,
  secrets: ModelSecrets,
): Promise<void> {
  if (!secrets.configured) return;
  const rows = await database.db
    .select({ commandID: operationTable.id })
    .from(operationTable)
    .where(
      and(
        eq(operationTable.kind, MODEL_CONNECTION_WRITE_KIND),
        eq(operationTable.state, "write-intended"),
      ),
    )
    .orderBy(asc(operationTable.createdAt))
    .limit(32);
  for (const { commandID } of rows) {
    const row = await database.client.begin((sql) => readConnectionWriteIntent(sql, commandID));
    if (row?.state !== "write-intended") continue;
    const stored = await secrets.read(row.secretKey);
    if (stored) await settleConnectionWrite(database, row, stored);
  }
}

async function findRoleProbeReplayIn(
  db: TransactionDB,
  userID: string,
  input: RoleSelectionInput,
): Promise<ModelProbeResult | undefined> {
  const [previous] = await db
    .select({
      state: operationTable.state,
      result: operationTable.result,
      createdBy: operationTable.createdBy,
      payload: operationTable.payload,
    })
    .from(operationTable)
    .where(
      and(eq(operationTable.id, input.commandID), eq(operationTable.kind, MODEL_ROLE_PROBE_KIND)),
    );
  if (!previous) return undefined;
  const payload = previous.payload as RoleProbePayload;
  const matches =
    previous.createdBy === userID &&
    payload.connectionID === input.connectionID &&
    Number(payload.connectionVersion) === input.version &&
    payload.modelId === input.modelId &&
    payload.role === input.role &&
    Number(payload.settingsVersion) === input.settingsVersion &&
    (payload.reasoningEffort ?? null) === (input.reasoningEffort ?? null);
  if (!matches) throw connectionConflict();
  if (previous.state === "probing")
    throw new CommandError(
      "conflict",
      "This check is already admitted. Observe its result; do not send another paid check.",
    );
  return modelProbeResult.parse(previous.result);
}

async function resolveProbeReasoningEffortIn(
  sql: DatabaseTransaction,
  input: RoleSelectionInput,
): Promise<PlanningReasoning> {
  return input.role === "build"
    ? (input.reasoningEffort ?? (await codingReasoningIn(sql)))
    : (input.reasoningEffort ?? "medium");
}

async function admitRoleProbe(
  database: ModelsDatabase,
  userID: string,
  input: RoleSelectionInput,
): Promise<{ result: ModelProbeResult } | { reasoningEffort: PlanningReasoning }> {
  let reasoningEffort: PlanningReasoning = "medium";
  const replayed = await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended('kabiro-model-settings', 0))`;
    await requireSystemManagerIn(sql, userID);
    const replay = await findRoleProbeReplayIn(db, userID, input);
    if (replay) return replay;
    const [defaults] = await db
      .select({ version: modelSettings.version })
      .from(modelSettings)
      .where(and(eq(modelSettings.scopeType, "default"), eq(modelSettings.scopeKey, "default")));
    if ((defaults?.version ?? 0) !== input.settingsVersion) throw connectionConflict();
    reasoningEffort = await resolveProbeReasoningEffortIn(sql, input);
    const selected = await readCurrentConnectionVersion(sql, input.connectionID);
    if (selected?.version !== input.version) throw connectionConflict();
    if (input.reasoningEffort && selected.provider !== "openai")
      throw new CommandError(
        "conflict",
        "Reasoning selection is available for OpenAI models only.",
      );
    await assertInstallationAdmittingIn(db);
    await db.insert(operationTable).values({
      id: input.commandID,
      kind: MODEL_ROLE_PROBE_KIND,
      scopeType: CONNECTION_SCOPE_TYPE,
      scopeId: input.connectionID,
      idempotencyKey: roleProbeIdempotencyKey(input.commandID),
      activeKey: null,
      state: "probing",
      payload: {
        role: input.role,
        connectionID: input.connectionID,
        connectionVersion: input.version,
        modelId: input.modelId,
        settingsVersion: input.settingsVersion,
        reasoningEffort: input.reasoningEffort ?? null,
      },
      result: null,
      error: null,
      createdBy: userID,
      completedAt: null,
    });
    return undefined;
  });
  return replayed ? { result: replayed } : { reasoningEffort };
}

async function settleRoleProbe(params: {
  database: ModelsDatabase;
  userID: string;
  input: RoleSelectionInput;
  reasoningEffort: PlanningReasoning;
  result: ModelProbeResult;
}): Promise<void> {
  const { database, userID, input, reasoningEffort, result } = params;
  await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended('kabiro-model-settings', 0))`;
    await lockConnection(sql, input.connectionID);
    await requireSystemManagerIn(sql, userID);
    const probeWhere = and(
      eq(operationTable.id, input.commandID),
      eq(operationTable.kind, MODEL_ROLE_PROBE_KIND),
      eq(operationTable.state, "probing"),
    );
    const [probe] = await db
      .select({ commandID: operationTable.id, state: operationTable.state })
      .from(operationTable)
      .where(probeWhere)
      .for("update");
    if (!probe) return;
    const defaultWhere = and(
      eq(modelSettings.scopeType, "default"),
      eq(modelSettings.scopeKey, "default"),
    );
    const [defaults] = await db
      .select({ version: modelSettings.version, settings: modelSettings.settings })
      .from(modelSettings)
      .where(defaultWhere)
      .for("update");
    if (
      result.status === "ready" &&
      ((defaults?.version ?? 0) !== input.settingsVersion ||
        (await readCurrentConnectionVersion(sql, input.connectionID))?.version !== input.version)
    )
      result.status = "superseded";
    await db
      .update(operationTable)
      .set({
        state: "finished",
        result,
        updatedAt: expression`now()`,
        completedAt: expression`now()`,
      })
      .where(probeWhere);
    if (result.status !== "ready") return;
    await db
      .insert(modelSettings)
      .values({
        scopeType: "role_connection",
        scopeKey: input.role,
        version: 1,
        connectionId: input.connectionID,
        connectionVersion: input.version,
        settings: { modelId: input.modelId },
        updatedBy: userID,
      })
      .onConflictDoUpdate({
        target: [modelSettings.scopeType, modelSettings.scopeKey],
        set: {
          connectionId: input.connectionID,
          connectionVersion: input.version,
          settings: { modelId: input.modelId },
          version: expression`${modelSettings.version} + 1`,
          updatedBy: userID,
          updatedAt: expression`now()`,
        },
      });
    const { rules } = await createModelSettingsController(database).get(sql);
    rules[input.role].models = [...new Set([...rules[input.role].models, input.modelId])];
    if (input.role === "build") rules.build.reasoningEffort = reasoningEffort as CodingReasoning;
    else if (input.reasoningEffort) rules.planning.reasoningEffort = input.reasoningEffort;
    if (defaults) {
      const field = input.role === "planning" ? "planningModelId" : "buildModelId";
      await db
        .update(modelSettings)
        .set({
          settings: { ...defaults.settings, [field]: input.modelId, roleRules: rules },
          version: expression`${modelSettings.version}+1`,
          updatedBy: userID,
          updatedAt: expression`now()`,
        })
        .where(defaultWhere);
    } else {
      const environment = modelEnvironment();
      await db.insert(modelSettings).values({
        scopeType: "default",
        scopeKey: "default",
        version: 1,
        settings: {
          planningModelId: input.role === "planning" ? input.modelId : environment.planningModelId,
          buildModelId: input.role === "build" ? input.modelId : environment.buildModelId,
          roleRules: rules,
        },
        updatedBy: userID,
      });
    }
  });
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
  const admitted = await admitRoleProbe(database, userID, input);
  if ("result" in admitted) return admitted.result;
  const connection = await resolve(input.connectionID, input.version);
  const result = await probe({
    connection,
    modelId: input.modelId,
    signal,
    role: input.role,
    ...(input.role === "build"
      ? { reasoningEffort: admitted.reasoningEffort as CodingReasoning }
      : {}),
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
  await settleRoleProbe({
    database,
    userID,
    input,
    reasoningEffort: admitted.reasoningEffort,
    result,
  });
  return result;
}

async function recoverAbandonedRoleProbes(database: ModelsDatabase): Promise<void> {
  const interrupted: ModelProbeResult = {
    status: "unavailable",
    modelId: "unconfirmed",
    toolCall: false,
    structuredOutput: false,
    limits: { requests: null, tokens: null, remainingRequests: null, remainingTokens: null },
  };
  const abandoned = await database.db
    .update(operationTable)
    .set({
      state: "uncertain",
      result: expression`jsonb_set(${JSON.stringify(interrupted)}::jsonb, '{modelId}', COALESCE(${operationTable.payload}->'modelId', to_jsonb('unconfirmed'::text)))`,
      updatedAt: expression`now()`,
      completedAt: expression`now()`,
    })
    .where(
      and(
        eq(operationTable.kind, MODEL_ROLE_PROBE_KIND),
        eq(operationTable.state, "probing"),
        lt(operationTable.createdAt, expression`now() - interval '30 seconds'`),
      ),
    )
    .returning({ commandID: operationTable.id });
  const journal = createUsageJournal(database);
  for (const probe of abandoned) {
    const id = `probe:${probe.commandID}`;
    const [operation] = await database.db
      .select({ createdAt: usageOperation.createdAt })
      .from(usageOperation)
      .where(and(eq(usageOperation.id, id), isNull(usageOperation.settledAt)));
    if (operation) {
      await journal.record(id, {
        eventID: "unobserved",
        source: "unobserved",
        outcome: "unknown",
        counters: unknownCounters(),
        occurredAt: operation.createdAt.toISOString(),
      });
      await journal.settle(id, "unknown");
    }
  }
}

export function createModelService(dependencies: {
  settings: Pick<
    ReturnType<typeof createModelSettingsController>,
    "get" | "set" | "getInherited" | "setProject" | "setPersonal"
  >;
  connections: Pick<
    ReturnType<typeof createModelConnections>,
    "list" | "roles" | "get" | "save" | "selectRole"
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
    async set(userID: string, input: Parameters<typeof settings.set>[0]) {
      await access.requireSystemManager(userID);
      return settings.set(input, userID);
    },
    async inherited(userID: string, projectID: string) {
      await access.requireProject(userID, projectID);
      return settings.getInherited(projectID, userID);
    },
    async setProject(
      userID: string,
      projectID: string,
      input: Parameters<typeof settings.setProject>[2],
    ) {
      await access.requireProject(userID, projectID);
      return settings.setProject(projectID, userID, input);
    },
    async setPersonal(
      userID: string,
      projectID: string,
      input: Parameters<typeof settings.setPersonal>[2],
    ) {
      await access.requireProject(userID, projectID);
      return settings.setPersonal(projectID, userID, input);
    },
    async catalogue(userID: string) {
      await access.requireSystemManager(userID);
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
    async connection(userID: string, connectionID: string) {
      await access.requireSystemManager(userID);
      return connections.get(connectionID, userID);
    },
    async saveConnection(userID: string, input: Parameters<typeof connections.save>[1]) {
      await access.requireSystemManager(userID);
      return connections.save(userID, input);
    },
    async adoptDeployment(
      userID: string,
      input: { role: "planning" | "build"; commandID: string; version: number },
    ) {
      await access.requireSystemManager(userID);
      const configured = deploymentModelConnections(signingKey).find((v) => v.role === input.role);
      if (!configured?.configured || !configured.apiKey)
        throw new CommandError("conflict", "No deployment connection is configured for this role");
      const { connectionID, provider, endpoint, apiKey } = configured;
      const { commandID, version } = input;
      return connections.save(userID, {
        commandID,
        version,
        connectionID,
        provider,
        endpoint,
        apiKey,
      });
    },
    async selectRole(
      userID: string,
      input: Parameters<typeof connections.selectRole>[1],
      signal: AbortSignal,
    ) {
      await access.requireSystemManager(userID);
      return connections.selectRole(userID, input, signal);
    },
  };
}
