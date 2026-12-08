import { createHmac } from "node:crypto";
import { and, asc, desc, eq, sql as expression, isNull, lt } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  installationSetting,
  modelConnectionVersion,
  modelSettings,
  operation as operationTable,
  usageOperation,
} from "#db/schema";
import {
  type ModelConnectionView,
  type ModelConnectionWrite,
  type ModelProbeResult,
  modelConnectionWrite,
  modelProbeResult,
  modelRoleConnectionInput,
} from "#domain/conversation/model-connection";
import type { CodingReasoning, PlanningReasoning } from "#domain/conversation/model-settings";
import { unknownCounters } from "#domain/conversation/usage";
import { CommandError } from "../command-error";
import { createUsageJournal } from "../usage/api";
import { recordedMastraUsage } from "../usage/record-mastra";
import {
  codingReasoningIn,
  createModelSettingsController,
  modelEnvironment,
  requireSystemManagerIn,
} from "./controller";
import type { ResolvedModelConnection } from "./inference-contracts";
import { validateModelEndpoint } from "./native";
import type { probeModel } from "./probe";
import type { ModelSecrets, StoredModelConnection } from "./secrets";

export type ModelsDatabase = ReturnType<typeof createDatabase>;

export const MODEL_CONNECTION_WRITE_KIND = "models.connection_write";
export const MODEL_ROLE_PROBE_KIND = "models.role_probe";
export const CONNECTION_SCOPE_TYPE = "connection";

const connectionWriteActiveKey = (connectionID: string) =>
  `${MODEL_CONNECTION_WRITE_KIND}:${connectionID}`;
const connectionWriteIdempotencyKey = (secretKey: string) =>
  `${MODEL_CONNECTION_WRITE_KIND}:${secretKey}`;
const roleProbeIdempotencyKey = (commandID: string) => `${MODEL_ROLE_PROBE_KIND}:${commandID}`;

type ConnectionWritePhase = "write-intended" | "committed";

export type ConnectionWritePayload = {
  connectionID: string;
  baseVersion: number;
  provider: "openai" | "anthropic" | "deepseek";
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

export async function readCurrentConnectionVersion(sql: DatabaseTransaction, id: string) {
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

export async function saveModelConnection(params: {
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

export async function recoverPendingConnectionWrites(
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

async function assertMaintenanceAllowedIn(db: TransactionDB): Promise<void> {
  const [maintenance] = await db
    .select({ state: installationSetting.state })
    .from(installationSetting)
    .where(eq(installationSetting.key, "maintenance"))
    .for("share");
  if (!maintenance) throw new Error("Installation maintenance state is unavailable");
  if (maintenance.state === "enabled")
    throw new CommandError("unavailable", "Kabiro is in maintenance; new work was not admitted");
}

async function resolveProbeReasoningEffortIn(
  sql: DatabaseTransaction,
  input: RoleSelectionInput,
): Promise<PlanningReasoning> {
  if (input.role === "build") return input.reasoningEffort ?? (await codingReasoningIn(sql));
  return input.reasoningEffort ?? "medium";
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
    await assertMaintenanceAllowedIn(db);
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
    if (input.role === "build") {
      rules.build.reasoningEffort = reasoningEffort as CodingReasoning;
    } else if (input.reasoningEffort) {
      rules.planning.reasoningEffort = input.reasoningEffort;
    }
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

export async function selectModelRole(params: {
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

export async function recoverAbandonedRoleProbes(database: ModelsDatabase): Promise<void> {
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
