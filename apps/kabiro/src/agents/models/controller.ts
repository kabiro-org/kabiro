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
  type ProjectAllowedConnectionOption,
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
  allowedConnectionIds: null as string[] | null,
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

export function readModelEnv() {
  const pick = (key: string) => process.env[`KABIRO_${key}`]?.trim() || undefined;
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
  const env = readModelEnv();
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

const readAllowedConnectionIdsIn = async (
  db: DbExecutor,
  projectID: string,
): Promise<string[] | null> => {
  const [row] = await db
    .select({ settings: modelPreference.settings })
    .from(modelPreference)
    .where(and(eq(modelPreference.scopeType, "project"), eq(modelPreference.scopeKey, projectID)));
  const raw = row?.settings["allowedConnectionIds"];
  if (!Array.isArray(raw)) return null;
  return raw.filter((v): v is string => typeof v === "string");
};

export async function assertConnectionAllowedIn(
  db: DbExecutor,
  projectID: string,
  connectionID: string | null,
): Promise<void> {
  const allowed = await readAllowedConnectionIdsIn(db, projectID);
  if (allowed === null) return;
  if (!connectionID || !allowed.includes(connectionID))
    throw new CommandError("forbidden", "This model connection is not allowed for this project.");
}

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
      allowedConnectionIds?: string[] | null;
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
        label: p.input.label ?? null,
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
        ...(p.input.label !== undefined ? { label: p.input.label } : {}),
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

  type ModelSnapshot = {
    preferences: Awaited<ReturnType<typeof readRolePrefs>>;
    rows: Array<typeof modelConnection.$inferSelect>;
  };

  async function loadModelSnapshot(db: DbExecutor): Promise<ModelSnapshot> {
    const [preferences, rows] = await Promise.all([
      readRolePrefs(db),
      db.select(connectionColumns).from(modelConnection).orderBy(asc(modelConnection.id)),
    ]);
    return { preferences, rows };
  }

  function buildSystemFromSnapshot({ preferences, rows }: ModelSnapshot) {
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

  async function readSystem(db: DbExecutor = database.db) {
    return buildSystemFromSnapshot(await loadModelSnapshot(db));
  }
  const get = async (db: DbExecutor = database.db) => (await readSystem(db)).settings;

  const connectionModelsFor = (
    row: { id: string; provider: ModelProvider; discoveredModels: readonly string[] },
    roles: ReadonlyArray<{ connectionID: string | null; settings: Record<string, unknown> }>,
  ) => {
    const catalogue = providerCatalogue();
    return [
      ...new Set([
        ...roles
          .filter((r) => r.connectionID === row.id && typeof r.settings["modelId"] === "string")
          .map((r) => r.settings["modelId"] as string),
        ...row.discoveredModels,
        ...(catalogue.find((e) => e.provider === row.provider)?.models ?? []),
      ]),
    ];
  };

  async function inherited(
    db: DbExecutor,
    projectID: string,
    userID: string,
    personalSelection = true,
    preloaded?: { snapshot: ModelSnapshot; settings: ModelSettingsView },
  ): Promise<InheritedModelSettingsView> {
    const [canManageProject, projectRow, personalRow, snapshot] = await Promise.all([
      projectAuthorityIn(db, userID, projectID),
      readScope(db, "project", projectID),
      personalSelection ? readScope(db, "personal", personalKey(projectID, userID)) : undefined,
      preloaded ? Promise.resolve(preloaded.snapshot) : loadModelSnapshot(db),
    ]);
    const system = preloaded?.settings ?? buildSystemFromSnapshot(snapshot).settings;
    const decode = (
      r: { version: number; settings: Record<string, unknown> } | undefined,
      includeAllowed = false,
    ) =>
      r
        ? {
            version: r.version,
            planningModelId: (r.settings["planningModelId"] as string | null | undefined) ?? null,
            buildModelId: (r.settings["buildModelId"] as string | null | undefined) ?? null,
            subagentModelId: (r.settings["subagentModelId"] as string | null | undefined) ?? null,
            ...(includeAllowed ? { allowedConnectionIds: decodeAllowedIds(r.settings) } : {}),
          }
        : includeAllowed
          ? emptyOverrides
          : {
              version: 0,
              planningModelId: null,
              buildModelId: null,
              subagentModelId: null,
            };
    const project = decode(projectRow, true) as ProjectModelSettings;
    const personal = decode(personalRow, false) as PersonalModelSettings;
    const connections: ProjectAllowedConnectionOption[] = snapshot.rows.map((row) => ({
      connectionID: row.id,
      provider: row.provider,
      label: row.label ?? null,
      endpoint: row.endpoint,
      models: connectionModelsFor(row, snapshot.preferences),
    }));
    const allowedModels = approvedModelsForAllowed(
      system.models,
      snapshot.rows,
      snapshot.preferences,
      project.allowedConnectionIds ?? null,
    );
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
        available: Boolean(modelId) && allowedModels.includes(modelId),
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
      connections,
      canManageProject,
    };
  }

  const decodeAllowedIds = (settings: Record<string, unknown> | undefined) => {
    const raw = settings?.["allowedConnectionIds"];
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : null;
  };

  const approvedModelsForAllowed = (
    systemModels: readonly string[],
    connRows: ReadonlyArray<typeof modelConnection.$inferSelect>,
    rolePrefs: ReadonlyArray<{ connectionID: string | null; settings: Record<string, unknown> }>,
    allowedIds: readonly string[] | null,
  ) =>
    allowedIds === null
      ? [...systemModels]
      : [
          ...new Set(
            connRows
              .filter((c) => allowedIds.includes(c.id))
              .flatMap((c) => connectionModelsFor(c, rolePrefs)),
          ),
        ];

  const validateAllowedIds = (
    allowedIds: readonly string[] | null,
    connRows: ReadonlyArray<typeof modelConnection.$inferSelect>,
  ) => {
    if (allowedIds === null) return;
    const validIds = new Set(connRows.map((c) => c.id));
    if (allowedIds.some((id) => !validIds.has(id)))
      throw new CommandError("conflict", "Choose only configured model connections");
  };

  const validateScopedRoleSelections = (
    input: {
      planningModelId: string | null;
      buildModelId: string | null;
      subagentModelId?: string | null | undefined;
    },
    approved: readonly string[],
    restricted: boolean,
  ) => {
    for (const role of modelRoles) {
      const id = roleIdOf(input, role);
      if (id !== null && !approved.includes(id))
        throw new CommandError(
          "conflict",
          restricted
            ? "Choose a model from a connection allowed for this project"
            : "Choose a model from the approved catalogue",
        );
    }
  };

  const saveScoped = (
    scopeType: "project" | "personal",
    projectID: string,
    userID: string,
    input: {
      version: number;
      planningModelId: string | null;
      buildModelId: string | null;
      subagentModelId?: string | null | undefined;
      allowedConnectionIds?: string[] | null | undefined;
    },
  ) =>
    database.db.transaction(async (tx) => {
      await projectAuthorityIn(tx, userID, projectID, scopeType === "project");
      const [snapshot, existingProject] = await Promise.all([
        loadModelSnapshot(tx),
        readScope(tx, "project", projectID),
      ]);
      const { settings: system } = buildSystemFromSnapshot(snapshot);
      const nextAllowed =
        scopeType === "project" && input.allowedConnectionIds !== undefined
          ? input.allowedConnectionIds
          : decodeAllowedIds(existingProject?.settings);
      if (scopeType === "project") validateAllowedIds(nextAllowed, snapshot.rows);
      const approved = approvedModelsForAllowed(
        system.models,
        snapshot.rows,
        snapshot.preferences,
        nextAllowed,
      );
      validateScopedRoleSelections(input, approved, nextAllowed !== null);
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
          ...(scopeType === "project" && nextAllowed !== null
            ? { allowedConnectionIds: nextAllowed }
            : {}),
        },
      });
      return inherited(tx, projectID, userID, true, { snapshot, settings: system });
    });

  const toView = (
    connectionID: string,
    row: Pick<typeof modelConnection.$inferSelect, "version" | "provider" | "endpoint"> & {
      label?: string | null | undefined;
      discoveredModels?: readonly string[];
    },
  ): ModelConnectionView => ({
    connectionID,
    version: row.version,
    provider: row.provider,
    endpoint: row.endpoint,
    label: row.label ?? null,
    configured: true,
    ...(row.discoveredModels?.length ? { discoveredModels: [...row.discoveredModels] } : {}),
  });

  const resolvedSecrets = new Map<string, StoredModelConnection>();
  async function resolveConnection(connectionID: string): Promise<ResolvedModelConnection> {
    const row = await readConnection(database.db, connectionID);
    if (!row?.provider || !row.endpoint || !row.secretKey)
      throw new CommandError("unavailable", "The admitted model connection is unavailable");
    validateModelEndpoint({ provider: row.provider, endpoint: row.endpoint }, endpointOrigins);
    let stored = resolvedSecrets.get(row.secretKey);
    if (!stored) {
      stored = await secrets.read(row.secretKey);
      if (!stored)
        throw new CommandError("unavailable", "The admitted model credential is unavailable");
      if (resolvedSecrets.size >= 64) {
        const oldest = resolvedSecrets.keys().next().value;
        if (oldest !== undefined) resolvedSecrets.delete(oldest);
      }
      resolvedSecrets.set(row.secretKey, stored);
    }
    return { provider: stored.provider, baseURL: row.endpoint, apiKey: stored.apiKey };
  }

  function selectConnectionFromSnapshot(
    snapshot: ModelSnapshot,
    modelId: string,
    fallbackConnection?: ModelConnectionReference,
    allowedConnectionIds?: readonly string[] | null,
  ): ModelConnectionReference | undefined {
    const rows =
      allowedConnectionIds != null
        ? snapshot.rows.filter((row) => allowedConnectionIds.includes(row.id))
        : snapshot.rows;
    const catalogue = providerCatalogue();
    const owns = (row: (typeof rows)[number]) =>
      snapshot.preferences.some(
        (role) => role.connectionID === row.id && role.settings["modelId"] === modelId,
      ) ||
      row.discoveredModels.includes(modelId) ||
      (catalogue.find((entry) => entry.provider === row.provider)?.models.includes(modelId) ??
        false);
    const fallback = rows.find((row) => row.id === fallbackConnection?.connectionID);
    const match = (fallback && owns(fallback) ? fallback : undefined) ?? rows.find(owns);
    if (match) return { connectionID: match.id };
    if (allowedConnectionIds != null) return undefined;
    if (environment.models.includes(modelId) && fallback?.provider !== readModelEnv().provider)
      return undefined;
    return fallbackConnection;
  }

  async function resolveConnectionForModel(
    tx: DbExecutor,
    modelId: string,
    fallbackConnection?: ModelConnectionReference,
    allowedConnectionIds?: readonly string[] | null,
  ): Promise<ModelConnectionReference | undefined> {
    return selectConnectionFromSnapshot(
      await loadModelSnapshot(tx),
      modelId,
      fallbackConnection,
      allowedConnectionIds,
    );
  }

  function subagentAdmissionFromSnapshot(
    snapshot: ModelSnapshot,
    modelId: string,
    roles: readonly ModelRoleConnectionView[],
    fallback?: ModelConnectionReference,
    allowedConnectionIds?: readonly string[] | null,
  ) {
    const active = roles.find((role) => role.role === "subagent")?.active;
    return {
      subagentModelId: modelId,
      subagentModelConnection: selectConnectionFromSnapshot(
        snapshot,
        modelId,
        active ? { connectionID: active.connectionID } : fallback,
        allowedConnectionIds,
      ),
    };
  }

  const assertEffectiveAvailable = (
    role: ModelRole,
    effectiveRoles: InheritedModelSettingsView["effective"] | undefined,
  ) => {
    const effective = effectiveRoles?.[role];
    if (
      (effective && !effective.available) ||
      (role === "build" && effectiveRoles?.subagent?.available === false)
    )
      throw new CommandError(
        "unavailable",
        "The effective model is no longer approved. Ask a manager to update model settings.",
      );
    return effective;
  };

  async function nativeModelCatalog(tx: DbExecutor = database.db): Promise<{
    readonly models: Array<{ id: string; provider: ModelProvider }>;
    readonly connectionProviders: ReadonlyMap<string, ModelProvider>;
  }> {
    const snapshot = await loadModelSnapshot(tx);
    const { settings } = buildSystemFromSnapshot(snapshot);
    const catalogue = providerCatalogue();
    const connectionProviders = new Map(snapshot.rows.map((r) => [r.id, r.provider]));
    const fallbackProvider = readModelEnv().provider;
    const allModelIds = [
      ...new Set([
        ...settings.models,
        ...snapshot.rows.flatMap((row) => [
          ...(catalogue.find((e) => e.provider === row.provider)?.models ?? []),
          ...row.discoveredModels,
        ]),
      ]),
    ];
    const models = allModelIds.map((id) => {
      const owner = selectConnectionFromSnapshot(snapshot, id);
      const provider =
        (owner ? connectionProviders.get(owner.connectionID) : undefined) ?? fallbackProvider;
      return { id, provider };
    });
    return { models, connectionProviders };
  }

  return {
    get,
    nativeModelCatalog,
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
      const snapshot = await loadModelSnapshot(tx);
      const { settings, data } = buildSystemFromSnapshot(snapshot);
      const view = context
        ? await inherited(tx, context.projectID, context.userID, context.personal !== false, {
            snapshot,
            settings,
          })
        : undefined;
      const effectiveRoles = view
        ? context?.personal === false
          ? view.projectEffective
          : view.effective
        : undefined;
      const allowedConnectionIds = view?.project.allowedConnectionIds ?? null;
      const effective = assertEffectiveAvailable(role, effectiveRoles);
      const active =
        data.roles.find((r) => r.role === role)?.active ??
        (role === "subagent" ? data.roles.find((r) => r.role === "build")?.active : null);
      const modelId = effective?.modelId ?? roleIdOf(settings, role) ?? settings.buildModelId;
      const connection = selectConnectionFromSnapshot(
        snapshot,
        modelId,
        active ? { connectionID: active.connectionID } : undefined,
        allowedConnectionIds,
      );
      if (allowedConnectionIds !== null && !connection)
        throw new CommandError(
          "forbidden",
          "No allowed model connection is available for this project.",
        );
      const subagent =
        role === "build"
          ? subagentAdmissionFromSnapshot(
              snapshot,
              effectiveRoles?.subagent?.modelId ?? settings.subagentModelId ?? modelId,
              data.roles,
              connection,
              allowedConnectionIds,
            )
          : { subagentModelId: undefined, subagentModelConnection: undefined };
      if (role === "build" && allowedConnectionIds !== null && !subagent.subagentModelConnection)
        throw new CommandError(
          "forbidden",
          "No allowed model connection is available for this project's subagent model.",
        );
      return {
        modelId,
        availableModels: settings.models,
        modelConnection: connection,
        provider:
          data.connections.find((c) => c.connectionID === connection?.connectionID)?.provider ??
          readModelEnv().provider,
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
        label: input.label ?? null,
        discoveredModels: discovered,
      });
    },
  };
}
