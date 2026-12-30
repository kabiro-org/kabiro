import { and, asc, eq, sql as expression, getTableColumns } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { modelConnection, modelPreference } from "#db/schema";
import {
  approvedModelCatalogue,
  type EffectiveModel,
  type InheritedModelSettingsView,
  type ModelConnectionMetadata,
  type ModelConnectionReference,
  type ModelConnectionView,
  type ModelConnectionWrite,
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
import { createTypedOpenBaoStore } from "../../platform/secrets/openbao";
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
const emptyOverrides = {
  version: 0,
  planningModelId: null,
  buildModelId: null,
  subagentModelId: null,
};
const personalKey = (projectID: string, userID: string) => `${projectID}:${userID}`;
const roleIdOf = (
  record: {
    planningModelId: string | null;
    buildModelId: string | null;
    subagentModelId?: string | null | undefined;
  },
  role: ModelRole,
) =>
  role === "planning"
    ? record.planningModelId
    : role === "subagent"
      ? (record.subagentModelId ?? null)
      : record.buildModelId;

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

const readRolePrefs = (db: DbExecutor) =>
  db
    .select({
      scopeKey: modelPreference.scopeKey,
      version: modelPreference.version,
      connectionID: modelPreference.connectionId,
      settings: modelPreference.settings,
    })
    .from(modelPreference)
    .where(eq(modelPreference.scopeType, "role_connection"));

const connectionColumns = getTableColumns(modelConnection);
const readConnection = async (db: DbExecutor, id: string) =>
  (
    await db
      .select(connectionColumns)
      .from(modelConnection)
      .where(eq(modelConnection.id, id))
      .limit(1)
  )[0];

async function upsertScopedPreferenceIn(
  tx: DbExecutor,
  p: {
    scopeType: "project" | "personal";
    scopeKey: string;
    projectId: string;
    userId: string;
    version: number;
    settings: {
      planningModelId: string | null;
      buildModelId: string | null;
      subagentModelId?: string | null;
    };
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

export function createModelsController(
  database: ModelsDatabase,
  options: {
    secrets?: ModelSecrets;
    allowedOrigins?: readonly string[];
    discover?: typeof discoverProviderModels;
    environment?: ReturnType<typeof modelEnvironment>;
  } = {},
) {
  const environment = options.environment ?? modelEnvironment();
  const secrets =
    options.secrets ??
    createTypedOpenBaoStore<StoredModelConnection>((key) => {
      if (!/^models\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(key))
        throw new Error("Invalid model secret identity");
      return key;
    });
  const discover = options.discover ?? discoverProviderModels;
  const endpointOrigins = [...new Set(options.allowedOrigins ?? readModelEnv().allowedOrigins)];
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

  async function readSystem(db: DbExecutor = database.db) {
    const [preferences, rows] = await Promise.all([
      readRolePrefs(db),
      db.select(connectionColumns).from(modelConnection).orderBy(asc(modelConnection.id)),
    ]);
    const connections = preferences.flatMap((p) => {
      const row = rows.find((r) => r.id === p.connectionID);
      return row ? [{ ...row, ...p, role: p.scopeKey }] : [];
    });
    const catalogue = providerCatalogue();
    const modelOf = (b: (typeof connections)[number] | undefined) =>
      typeof b?.settings["modelId"] === "string" ? b.settings["modelId"] : undefined;
    const [plan, build, subagent] = [
      connections.find((b) => b.role === "planning"),
      connections.find((b) => b.role === "build"),
      connections.find((b) => b.role === "subagent"),
    ];
    const settings: ModelSettingsView = {
      version: connections.reduce((max, e) => Math.max(max, e.version), 0),
      planningModelId: modelOf(plan) ?? environment.planningModelId,
      buildModelId: modelOf(build) ?? environment.buildModelId,
      subagentModelId: modelOf(subagent) ?? null,
      reasoning: modelReasoningInput.parse({
        planning: plan?.settings["reasoningEffort"],
        build: build?.settings["reasoningEffort"],
        subagent: subagent?.settings["reasoningEffort"],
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
    return {
      settings,
      data: {
        providers: catalogue,
        connections: rows.map((r) => toView(r.id, r)),
        roles: modelRoles.map((role): ModelRoleConnectionView => {
          const r = connections.find((c) => c.role === role);
          return { role, active: r ? { connectionID: r.id, modelId: modelOf(r) ?? "" } : null };
        }),
      },
    };
  }
  const get = async (db: DbExecutor = database.db) => (await readSystem(db)).settings;

  async function inherited(
    db: DbExecutor,
    projectID: string,
    userID: string,
    personalSelection = true,
    systemView?: ModelSettingsView,
  ): Promise<InheritedModelSettingsView> {
    const [canManageProject, system, projectRow, personalRow] = await Promise.all([
      projectAuthorityIn(db, userID, projectID),
      systemView ?? get(db),
      readScope(db, "project", projectID),
      personalSelection ? readScope(db, "personal", personalKey(projectID, userID)) : undefined,
    ]);
    const decode = (r: { version: number; settings: Record<string, unknown> } | undefined) =>
      r
        ? {
            version: r.version,
            planningModelId: (r.settings["planningModelId"] as string | null | undefined) ?? null,
            buildModelId: (r.settings["buildModelId"] as string | null | undefined) ?? null,
            subagentModelId: (r.settings["subagentModelId"] as string | null | undefined) ?? null,
          }
        : emptyOverrides;
    const [project, personal] = [decode(projectRow), decode(personalRow)];
    const resolve = (role: ModelRole, includePersonal = true): EffectiveModel => {
      const personalId = includePersonal ? roleIdOf(personal, role) : null;
      const projectId = roleIdOf(project, role);
      const fallback = role === "subagent" ? resolve("build", includePersonal) : undefined;
      const modelId = personalId ?? projectId ?? roleIdOf(system, role) ?? fallback?.modelId ?? "";
      return {
        modelId,
        source: personalId
          ? "personal"
          : projectId
            ? "project"
            : roleIdOf(system, role)
              ? "system"
              : (fallback?.source ?? "system"),
        available: Boolean(modelId) && system.models.includes(modelId),
      };
    };
    return {
      system,
      project,
      personal,
      effective: {
        planning: resolve("planning"),
        build: resolve("build"),
        subagent: resolve("subagent"),
      },
      projectEffective: {
        planning: resolve("planning", false),
        build: resolve("build", false),
        subagent: resolve("subagent", false),
      },
      canManageProject,
    };
  }

  const saveScoped = (
    scopeType: "project" | "personal",
    projectID: string,
    userID: string,
    input: {
      version: number;
      planningModelId: string | null;
      buildModelId: string | null;
      subagentModelId?: string | null | undefined;
    },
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
        settings: {
          planningModelId: input.planningModelId,
          buildModelId: input.buildModelId,
          subagentModelId: input.subagentModelId ?? null,
        },
      });
      return inherited(tx, projectID, userID);
    });

  const toView = (
    connectionID: string,
    row: Pick<typeof modelConnection.$inferSelect, "version" | "provider" | "endpoint"> & {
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

  async function resolveConnection(connectionID: string): Promise<ResolvedModelConnection> {
    const row = await readConnection(database.db, connectionID);
    if (!row?.provider || !row.endpoint || !row.secretKey)
      throw new CommandError("unavailable", "The admitted model connection is unavailable");
    validateModelEndpoint({ provider: row.provider, endpoint: row.endpoint }, endpointOrigins);
    const stored = await secrets.read(row.secretKey);
    if (!stored)
      throw new CommandError("unavailable", "The admitted model credential is unavailable");
    return { provider: stored.provider, baseURL: row.endpoint, apiKey: stored.apiKey };
  }

  async function resolveConnectionForModel(
    tx: DbExecutor,
    modelId: string,
    fallbackConnection?: ModelConnectionReference,
  ): Promise<ModelConnectionReference | undefined> {
    const [rows, roles] = await Promise.all([
      tx.select(connectionColumns).from(modelConnection).orderBy(asc(modelConnection.id)),
      readRolePrefs(tx),
    ]);
    const catalogue = providerCatalogue();
    const owns = (row: (typeof rows)[number]) =>
      roles.some((role) => role.connectionID === row.id && role.settings["modelId"] === modelId) ||
      row.discoveredModels.includes(modelId) ||
      (catalogue.find((entry) => entry.provider === row.provider)?.models.includes(modelId) ??
        false);
    const fallback = rows.find((row) => row.id === fallbackConnection?.connectionID);
    const match = (fallback && owns(fallback) ? fallback : undefined) ?? rows.find(owns);
    if (match) return { connectionID: match.id };
    if (environment.models.includes(modelId) && fallback?.provider !== readModelEnv().provider)
      return undefined;
    return fallbackConnection;
  }

  async function subagentAdmissionIn(
    tx: DbExecutor,
    modelId: string,
    roles: readonly ModelRoleConnectionView[],
    fallback?: ModelConnectionReference,
  ) {
    const active = roles.find((role) => role.role === "subagent")?.active;
    return {
      subagentModelId: modelId,
      subagentModelConnection: await resolveConnectionForModel(
        tx,
        modelId,
        active ? { connectionID: active.connectionID } : fallback,
      ),
    };
  }

  return {
    get,
    resolveConnection,
    resolveConnectionForModel,
    getForManager: (userID: string) =>
      database.db.transaction(async (tx) => {
        await requireSystemManagerIn(tx, userID);
        return readSystem(tx);
      }),
    getInherited: (projectID: string, userID: string) =>
      database.db.transaction((tx) => inherited(tx, projectID, userID)),
    async resolveRole(
      role: ModelRole,
      tx: DbExecutor,
      context?: { projectID: string; userID: string; personal?: boolean },
    ) {
      const { settings, data } = await readSystem(tx);
      const view = context
        ? await inherited(
            tx,
            context.projectID,
            context.userID,
            context.personal !== false,
            settings,
          )
        : undefined;
      const effectiveRoles = view
        ? context?.personal === false
          ? view.projectEffective
          : view.effective
        : undefined;
      const effective = effectiveRoles?.[role];
      if (
        (effective && !effective.available) ||
        (role === "build" && effectiveRoles?.subagent?.available === false)
      )
        throw new CommandError(
          "unavailable",
          "The effective model is no longer approved. Ask a manager to update model settings.",
        );
      const active =
        data.roles.find((r) => r.role === role)?.active ??
        (role === "subagent" ? data.roles.find((r) => r.role === "build")?.active : null);
      const modelId = effective?.modelId ?? roleIdOf(settings, role) ?? settings.buildModelId;
      const connection = await resolveConnectionForModel(
        tx,
        modelId,
        active ? { connectionID: active.connectionID } : undefined,
      );
      const subagent =
        role === "build"
          ? await subagentAdmissionIn(
              tx,
              effectiveRoles?.subagent?.modelId ?? settings.subagentModelId ?? modelId,
              data.roles,
              connection,
            )
          : { subagentModelId: undefined, subagentModelConnection: undefined };
      return {
        modelId,
        modelConnection: connection,
        provider:
          data.connections.find((c) => c.connectionID === connection?.connectionID)?.provider ??
          readModelEnv(role).provider,
        reasoning: settings.reasoning,
        subagentReasoning: settings.reasoning.subagent,
        ...subagent,
      };
    },
    setProject: (projectID: string, userID: string, value: ProjectModelSettings) =>
      saveScoped("project", projectID, userID, projectModelInput.parse(value)),
    setPersonal: (projectID: string, userID: string, value: PersonalModelSettings) =>
      saveScoped("personal", projectID, userID, personalModelInput.parse(value)),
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
          ? (input.reasoningEffort ?? (await get(tx)).reasoning.build)
          : input.reasoningEffort;
      });
      const discovered = await discover(await resolveConnection(input.connectionID), signal).catch(
        () => [],
      );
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
  };
}
