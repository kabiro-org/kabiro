import { and, asc, eq, sql as expression } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { modelConnection, modelPreference } from "#db/schema";
import {
  approvedModelCatalogue,
  codingReasoningInput,
  type EffectiveModel,
  type InheritedModelSettingsView,
  type ModelConnectionMetadata,
  type ModelConnectionReference,
  type ModelConnectionView,
  type ModelConnectionWrite,
  type ModelProvider,
  type ModelRole,
  type ModelRoleConnectionView,
  type ModelSettingsView,
  modelConnectionWrite,
  modelProvider,
  modelReasoningInput,
  modelRoleConnectionInput,
  modelRoles,
  type PersonalModelSettings,
  type ProjectModelSettings,
  personalModelInput,
  projectModelInput,
} from "#domain/models";
import { projectAuthorityIn, requireSystemManagerIn } from "../../platform/access/authority";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";
import { CommandError } from "../../shared/command-error";
import {
  discoverProviderModels,
  providerCatalogue,
  type ResolvedModelConnection,
  validateModelEndpoint,
} from "./native";

export type { ResolvedModelConnection };
export type StoredModelConnection = Omit<ModelConnectionMetadata, "discoveredModels"> & {
  connectionID: string;
  apiKey: string;
};
export type ModelSecrets = {
  readonly configured: boolean;
  read(key: string): Promise<StoredModelConnection | undefined>;
  create(key: string, value: StoredModelConnection): Promise<void>;
  put?(key: string, value: StoredModelConnection): Promise<void>;
};

type ModelsDatabase = ReturnType<typeof createDatabase>;

const CONNECTION_CONFLICT = "Model connection settings changed concurrently. Reload and try again.";
const emptyOverrides = { version: 0, planningModelId: null, buildModelId: null };
const personalKey = (projectID: string, userID: string) => `${projectID}:${userID}`;
const roleIdOf = (
  record: { planningModelId: string | null; buildModelId: string | null },
  role: ModelRole,
) => (role === "planning" ? record.planningModelId : record.buildModelId);

export const createOpenBaoModelSecrets = (input?: OpenBaoOptions): ModelSecrets =>
  createTypedOpenBaoStore<StoredModelConnection>((key) => {
    if (!/^models\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(key))
      throw new Error("Invalid model secret identity");
    return key;
  }, input);

export function readModelEnv(role?: ModelRole) {
  const pick = (key: string) =>
    (role === "planning" ? process.env[`KABIRO_PLANNING_${key}`]?.trim() : undefined) ||
    process.env[`KABIRO_${key}`]?.trim() ||
    undefined;
  return {
    provider: modelProvider.parse(pick("MODEL_PROVIDER") || "openai"),
    baseURL: pick("MODEL_BASE_URL")?.replace(/\/$/, ""),
    apiKey: pick("MODEL_API_KEY"),
    planningModelId: process.env["KABIRO_PROJECT_AGENT_MODEL"]?.trim() || "kabiro-planning-model",
    buildModelId: process.env["KABIRO_AGENT_MODEL_ID"]?.trim() || "kabiro-coding-model",
    allowedOrigins:
      process.env["KABIRO_MODEL_ALLOWED_ORIGINS"]
        ?.split(",")
        .map((o) => o.trim())
        .filter(Boolean) ?? [],
    additionalIds: process.env["KABIRO_MODEL_IDS"],
  };
}

export function modelEnvironment() {
  const env = readModelEnv();
  return {
    planningModelId: env.planningModelId,
    buildModelId: env.buildModelId,
    models: approvedModelCatalogue(env),
    baseURL: env.baseURL,
    apiKey: env.apiKey,
  };
}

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

const readRolePrefs = (db: DbExecutor, role?: ModelRole) =>
  db
    .select({
      scopeKey: modelPreference.scopeKey,
      version: modelPreference.version,
      connectionID: modelPreference.connectionId,
      settings: modelPreference.settings,
    })
    .from(modelPreference)
    .where(
      role
        ? and(eq(modelPreference.scopeType, "role_connection"), eq(modelPreference.scopeKey, role))
        : eq(modelPreference.scopeType, "role_connection"),
    );

const readConnection = async (db: DbExecutor, id: string) =>
  (
    await db
      .select({
        version: modelConnection.version,
        provider: modelConnection.provider,
        endpoint: modelConnection.endpoint,
        secretKey: modelConnection.secretKey,
      })
      .from(modelConnection)
      .where(eq(modelConnection.id, id))
      .limit(1)
  )[0];

export async function codingReasoningIn(db: DbExecutor) {
  const [row] = await readRolePrefs(db, "build");
  return codingReasoningInput.parse(row?.settings["reasoningEffort"] ?? "medium");
}

export async function readRoleConnectionReference(
  db: DbExecutor,
  role: ModelRole,
): Promise<ModelConnectionReference | undefined> {
  const [row] = await readRolePrefs(db, role);
  return row?.connectionID ? { connectionID: row.connectionID } : undefined;
}

export async function resolveRoleModelConnection(db: DbExecutor, role: ModelRole) {
  const [row] = await readRolePrefs(db, role);
  const conn = row?.connectionID ? await readConnection(db, row.connectionID) : undefined;
  const roleModel =
    typeof row?.settings["modelId"] === "string" ? row.settings["modelId"].trim() : "";
  return {
    reference: row?.connectionID && conn ? { connectionID: row.connectionID } : null,
    provider: conn?.provider ?? null,
    defaultModelId: roleModel || null,
  };
}

async function upsertScopedPreferenceIn(
  tx: DbExecutor,
  p: {
    scopeType: "project" | "personal";
    scopeKey: string;
    projectId: string;
    userId: string;
    version: number;
    settings: { planningModelId: string | null; buildModelId: string | null };
  },
) {
  const [changed] =
    p.version === 0
      ? await tx
          .insert(modelPreference)
          .values({
            scopeType: p.scopeType,
            scopeKey: p.scopeKey,
            version: 1,
            settings: p.settings,
            projectId: p.projectId,
            ...(p.scopeType === "project" ? { updatedBy: p.userId } : { userId: p.userId }),
          })
          .onConflictDoNothing()
          .returning({ version: modelPreference.version })
      : await tx
          .update(modelPreference)
          .set({
            version: expression`${modelPreference.version} + 1`,
            settings: p.settings,
            ...(p.scopeType === "project" ? { updatedBy: p.userId } : {}),
            updatedAt: expression`now()`,
          })
          .where(
            and(
              eq(modelPreference.scopeType, p.scopeType),
              eq(modelPreference.scopeKey, p.scopeKey),
              eq(modelPreference.version, p.version),
            ),
          )
          .returning({ version: modelPreference.version });
  if (!changed)
    throw new CommandError("conflict", "Model settings changed elsewhere. Reload before saving.");
}

async function upsertConnectionIn(
  tx: DbExecutor,
  p: {
    input: ModelConnectionWrite;
    userID: string;
    endpoint: string;
    secretKey: string;
    discovered: readonly string[];
    nextVersion: number;
  },
) {
  const active = await readConnection(tx, p.input.connectionID);
  if (active && active.provider !== p.input.provider)
    throw new CommandError("conflict", "Create a separate connection for a different provider");
  if ((active?.version ?? 0) !== p.input.version)
    throw new CommandError("conflict", CONNECTION_CONFLICT);
  try {
    if (!active) {
      await tx.insert(modelConnection).values({
        id: p.input.connectionID,
        version: p.nextVersion,
        provider: p.input.provider,
        endpoint: p.endpoint,
        secretKey: p.secretKey,
        discoveredModels: [...p.discovered],
        updatedBy: p.userID,
      });
      return;
    }
    const updated = await tx
      .update(modelConnection)
      .set({
        version: p.nextVersion,
        endpoint: p.endpoint,
        secretKey: p.secretKey,
        ...(p.discovered.length > 0 || active.endpoint !== p.endpoint
          ? { discoveredModels: [...p.discovered] }
          : {}),
        updatedBy: p.userID,
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(modelConnection.id, p.input.connectionID),
          eq(modelConnection.version, p.input.version),
        ),
      )
      .returning({ id: modelConnection.id });
    if (!updated.length) throw new CommandError("conflict", CONNECTION_CONFLICT);
  } catch (cause) {
    if (isUniqueViolation(cause)) throw new CommandError("conflict", CONNECTION_CONFLICT);
    throw cause;
  }
}

export function createModelSettingsController(
  database: ModelsDatabase,
  environment = modelEnvironment(),
) {
  const { baseURL, apiKey } = environment;
  const readScope = async (db: DbExecutor, scopeType: "project" | "personal", scopeKey: string) =>
    (
      await db
        .select({ version: modelPreference.version, settings: modelPreference.settings })
        .from(modelPreference)
        .where(
          and(eq(modelPreference.scopeType, scopeType), eq(modelPreference.scopeKey, scopeKey)),
        )
    )[0];

  async function get(db: DbExecutor = database.db): Promise<ModelSettingsView> {
    const connections = await db
      .select({
        role: modelPreference.scopeKey,
        version: modelPreference.version,
        provider: modelConnection.provider,
        settings: modelPreference.settings,
        endpoint: modelConnection.endpoint,
        discoveredModels: modelConnection.discoveredModels,
      })
      .from(modelPreference)
      .innerJoin(modelConnection, eq(modelConnection.id, modelPreference.connectionId))
      .where(eq(modelPreference.scopeType, "role_connection"));
    const catalogue = providerCatalogue();
    const modelOf = (b: (typeof connections)[number] | undefined) =>
      typeof b?.settings["modelId"] === "string" ? b.settings["modelId"] : undefined;
    const [plan, build] = [
      connections.find((b) => b.role === "planning"),
      connections.find((b) => b.role === "build"),
    ];
    return {
      version: connections.reduce((max, e) => Math.max(max, e.version), 0),
      planningModelId: modelOf(plan) ?? environment.planningModelId,
      buildModelId: modelOf(build) ?? environment.buildModelId,
      reasoning: modelReasoningInput.parse({
        ...(plan?.settings["reasoningEffort"] !== undefined
          ? { planning: plan.settings["reasoningEffort"] }
          : {}),
        ...(build?.settings["reasoningEffort"] !== undefined
          ? { build: build.settings["reasoningEffort"] }
          : {}),
      }),
      source: connections.length > 0 ? "administrator" : "environment",
      models: [
        ...new Set([
          ...environment.models,
          ...connections.flatMap((b) => [
            ...(modelOf(b) ? [modelOf(b) as string] : []),
            ...b.discoveredModels,
            ...(catalogue.find((e) => e.provider === b.provider)?.models ?? []),
          ]),
        ]),
      ],
      connection: {
        configured: Boolean(connections.length || (baseURL && apiKey)),
        buildProvider: build?.provider ?? readModelEnv().provider,
        host: connections[0]
          ? new URL(connections[0].endpoint).host
          : baseURL
            ? new URL(baseURL).host
            : null,
      },
    };
  }

  async function inherited(
    db: DbExecutor,
    projectID: string,
    userID: string,
    personalSelection = true,
  ): Promise<InheritedModelSettingsView> {
    const [canManageProject, system, projectRow, personalRow] = await Promise.all([
      projectAuthorityIn(db, userID, projectID),
      get(db),
      readScope(db, "project", projectID),
      personalSelection ? readScope(db, "personal", personalKey(projectID, userID)) : undefined,
    ]);
    const decode = (r: { version: number; settings: Record<string, unknown> } | undefined) =>
      r
        ? {
            version: r.version,
            planningModelId: (r.settings["planningModelId"] as string | null | undefined) ?? null,
            buildModelId: (r.settings["buildModelId"] as string | null | undefined) ?? null,
          }
        : emptyOverrides;
    const [project, personal] = [decode(projectRow), decode(personalRow)];
    const resolve = (role: ModelRole, includePersonal = true): EffectiveModel => {
      const personalId = includePersonal ? roleIdOf(personal, role) : null;
      const projectId = roleIdOf(project, role);
      const modelId = personalId ?? projectId ?? roleIdOf(system, role) ?? "";
      return {
        modelId,
        source: personalId ? "personal" : projectId ? "project" : "system",
        available: Boolean(modelId) && system.models.includes(modelId),
      };
    };
    return {
      system,
      project,
      personal,
      effective: { planning: resolve("planning"), build: resolve("build") },
      projectEffective: { planning: resolve("planning", false), build: resolve("build", false) },
      canManageProject,
    };
  }

  const saveScoped = (
    scopeType: "project" | "personal",
    projectID: string,
    userID: string,
    input: { version: number; planningModelId: string | null; buildModelId: string | null },
  ) =>
    database.db.transaction(async (tx) => {
      if (scopeType === "project") await projectAuthorityIn(tx, userID, projectID, true);
      const approved = (await get(tx)).models;
      for (const role of modelRoles) {
        const id = roleIdOf(input, role);
        if (id !== null && !approved.includes(id))
          throw new CommandError("conflict", "Choose a model from the approved catalogue");
      }
      await upsertScopedPreferenceIn(tx, {
        scopeType,
        scopeKey: scopeType === "project" ? projectID : personalKey(projectID, userID),
        projectId: projectID,
        userId: userID,
        version: input.version,
        settings: { planningModelId: input.planningModelId, buildModelId: input.buildModelId },
      });
      return inherited(tx, projectID, userID);
    });

  return {
    get,
    async getForManager(userID: string): Promise<ModelSettingsView> {
      await requireSystemManagerIn(database.db, userID);
      return get();
    },
    getInherited: (projectID: string, userID: string) =>
      database.db.transaction((tx) => inherited(tx, projectID, userID)),
    async resolve(
      role: ModelRole,
      tx: DbExecutor,
      context: { projectID: string; userID: string; personal?: boolean },
    ) {
      const view = await inherited(
        tx,
        context.projectID,
        context.userID,
        context.personal !== false,
      );
      const effective = (context.personal === false ? view.projectEffective : view.effective)[role];
      if (!effective.available)
        throw new CommandError(
          "unavailable",
          "The effective model is no longer approved. Ask a manager to update model settings.",
        );
      return effective.modelId;
    },
    setProject: (projectID: string, userID: string, value: ProjectModelSettings) =>
      saveScoped("project", projectID, userID, projectModelInput.parse(value)),
    setPersonal: (projectID: string, userID: string, value: PersonalModelSettings) =>
      saveScoped("personal", projectID, userID, personalModelInput.parse(value)),
  };
}

export function createModelConnections(
  database: ModelsDatabase,
  secrets: ModelSecrets,
  allowedOrigins: readonly string[] = [],
  discover: typeof discoverProviderModels = discoverProviderModels,
) {
  const endpointOrigins = [...new Set(allowedOrigins)];
  const toView = (
    connectionID: string,
    row: {
      version: number;
      provider: ModelProvider;
      endpoint: string | null;
      discoveredModels?: readonly string[];
    },
  ): ModelConnectionView => ({
    connectionID,
    version: row.version,
    provider: row.provider,
    endpoint: row.endpoint,
    configured: true,
    ...(row.discoveredModels?.length ? { discoveredModels: [...row.discoveredModels] } : {}),
  });

  async function resolve(connectionID: string): Promise<ResolvedModelConnection> {
    const row = await readConnection(database.db, connectionID);
    if (!row?.provider || !row.endpoint || !row.secretKey)
      throw new CommandError("unavailable", "The admitted model connection is unavailable");
    validateModelEndpoint({ provider: row.provider, endpoint: row.endpoint }, endpointOrigins);
    const stored = await secrets.read(row.secretKey);
    if (!stored)
      throw new CommandError("unavailable", "The admitted model credential is unavailable");
    return { provider: stored.provider, baseURL: row.endpoint, apiKey: stored.apiKey };
  }

  return {
    resolve,
    reference: (role: ModelRole, db: DbExecutor) => readRoleConnectionReference(db, role),
    roles: (userID: string): Promise<ModelRoleConnectionView[]> =>
      database.db.transaction(async (tx) => {
        await requireSystemManagerIn(tx, userID);
        const byRole = new Map((await readRolePrefs(tx)).map((r) => [r.scopeKey, r]));
        return modelRoles.map((role) => {
          const r = byRole.get(role);
          const modelId = typeof r?.settings["modelId"] === "string" ? r.settings["modelId"] : "";
          return {
            role,
            active: r?.connectionID ? { connectionID: r.connectionID, modelId } : null,
          };
        });
      }),
    async selectRole(
      userID: string,
      value: z.output<typeof modelRoleConnectionInput>,
      signal: AbortSignal,
    ): Promise<ModelRoleConnectionView> {
      const input = modelRoleConnectionInput.parse(value);
      const reasoningEffort = await database.db.transaction(async (tx) => {
        await requireSystemManagerIn(tx, userID);
        const selected = await readConnection(tx, input.connectionID);
        if (!selected) throw new CommandError("not-found", "Model connection not found");
        if (input.reasoningEffort && selected.provider !== "openai")
          throw new CommandError(
            "conflict",
            "Reasoning selection is available for OpenAI models only.",
          );
        return input.role === "build"
          ? (input.reasoningEffort ?? (await codingReasoningIn(tx)))
          : input.reasoningEffort;
      });
      const discovered = await discover(await resolve(input.connectionID), signal).catch(() => []);
      await database.db.transaction(async (tx) => {
        await requireSystemManagerIn(tx, userID);
        const roleSettings = {
          modelId: input.modelId,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        };
        if (discovered.length)
          await tx
            .update(modelConnection)
            .set({ discoveredModels: [...discovered], updatedAt: expression`now()` })
            .where(eq(modelConnection.id, input.connectionID));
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
      return {
        role: input.role,
        active: { connectionID: input.connectionID, modelId: input.modelId },
      };
    },
    list: (userID: string): Promise<ModelConnectionView[]> =>
      database.db.transaction(async (tx) => {
        await requireSystemManagerIn(tx, userID);
        const rows = await tx
          .select({
            id: modelConnection.id,
            version: modelConnection.version,
            provider: modelConnection.provider,
            endpoint: modelConnection.endpoint,
            discoveredModels: modelConnection.discoveredModels,
          })
          .from(modelConnection)
          .orderBy(asc(modelConnection.id));
        return rows.map((r) => toView(r.id, r));
      }),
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
      const secretKey = `models/${input.connectionID}/${crypto.randomUUID()}`;
      try {
        await secrets.create(secretKey, {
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
      await database.db.transaction((tx) =>
        upsertConnectionIn(tx, { input, userID, endpoint, secretKey, discovered, nextVersion }),
      );
      return toView(input.connectionID, {
        version: nextVersion,
        provider: input.provider,
        endpoint,
        discoveredModels: discovered,
      });
    },
    async catalogue(userID: string) {
      const [connections, roles] = await Promise.all([this.list(userID), this.roles(userID)]);
      return { providers: providerCatalogue(), connections, roles };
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
