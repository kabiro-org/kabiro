import { and, sql as drizzleSQL, eq } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { modelConnection, modelPreference } from "#db/schema";
import {
  approvedModelCatalogue,
  codingReasoningInput,
  type EffectiveModel,
  type InheritedModelSettingsView,
  type ModelProvider,
  type ModelRole,
  type ModelSettingsView,
  modelProvider,
  modelReasoningInput,
  modelRoles,
  type PersonalModelSettings,
  type ProjectModelSettings,
  personalModelInput,
  projectModelInput,
} from "#domain/models";
import { projectAuthorityIn, requireSystemManagerIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { providerCatalogue } from "./native";

const personalScopeKey = (projectID: string, userID: string) => `${projectID}:${userID}`;
const roleIdOf = (
  record: { planningModelId: string | null; buildModelId: string | null },
  role: ModelRole,
) => (role === "planning" ? record.planningModelId : record.buildModelId);

export function readModelEnv(role?: ModelRole): {
  provider: ModelProvider;
  baseURL: string | undefined;
  apiKey: string | undefined;
  planningModelId: string;
  buildModelId: string;
  allowedOrigins: string[];
  additionalIds: string | undefined;
} {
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

export const readRolePreferencesIn = (db: DbExecutor, role?: ModelRole) =>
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

export async function codingReasoningIn(db: DbExecutor) {
  const [row] = await readRolePreferencesIn(db, "build");
  return codingReasoningInput.parse(row?.settings["reasoningEffort"] ?? "medium");
}

async function upsertScopedModelSettingsIn(
  db: DbExecutor,
  params: {
    scopeType: "project" | "personal";
    scopeKey: string;
    version: number;
    settings: Record<string, unknown>;
    projectId: string;
    userId?: string;
    updatedBy?: string;
  },
) {
  const [changed] =
    params.version === 0
      ? await db
          .insert(modelPreference)
          .values({
            scopeType: params.scopeType,
            scopeKey: params.scopeKey,
            version: 1,
            settings: params.settings,
            projectId: params.projectId,
            ...(params.userId ? { userId: params.userId } : {}),
            ...(params.updatedBy ? { updatedBy: params.updatedBy } : {}),
          })
          .onConflictDoNothing()
          .returning({ version: modelPreference.version })
      : await db
          .update(modelPreference)
          .set({
            version: drizzleSQL`${modelPreference.version} + 1`,
            settings: params.settings,
            ...(params.updatedBy ? { updatedBy: params.updatedBy } : {}),
            updatedAt: drizzleSQL`now()`,
          })
          .where(
            and(
              eq(modelPreference.scopeType, params.scopeType),
              eq(modelPreference.scopeKey, params.scopeKey),
              eq(modelPreference.version, params.version),
            ),
          )
          .returning({ version: modelPreference.version });
  if (!changed)
    throw new CommandError("conflict", "Model settings changed elsewhere. Reload before saving.");
}

export function createModelSettingsController(
  database: ReturnType<typeof createDatabase>,
  environment = modelEnvironment(),
) {
  const { baseURL, apiKey } = environment;
  const emptyOverrides = { version: 0, planningModelId: null, buildModelId: null };
  const readScopeRow = async (
    db: DbExecutor,
    scopeType: "project" | "personal",
    scopeKey: string,
  ) =>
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
      })
      .from(modelPreference)
      .innerJoin(modelConnection, eq(modelConnection.id, modelPreference.connectionId))
      .where(eq(modelPreference.scopeType, "role_connection"));
    const catalogue = providerCatalogue();
    const modelOf = (b: (typeof connections)[number] | undefined) =>
      typeof b?.settings["modelId"] === "string" ? b.settings["modelId"] : undefined;
    const [planningBinding, buildBinding] = [
      connections.find((b) => b.role === "planning"),
      connections.find((b) => b.role === "build"),
    ];
    const models = [
      ...new Set([
        ...environment.models,
        ...connections.flatMap((binding) => [
          ...(modelOf(binding) ? [modelOf(binding) as string] : []),
          ...(Array.isArray(binding.settings["discoveredModels"])
            ? (binding.settings["discoveredModels"] as unknown[]).filter(
                (m): m is string => typeof m === "string",
              )
            : []),
          ...(catalogue.find((entry) => entry.provider === binding.provider)?.models ?? []),
        ]),
      ]),
    ];
    const planningEffort = planningBinding?.settings["reasoningEffort"];
    return {
      version: connections.reduce((max, e) => Math.max(max, e.version), 0),
      planningModelId: modelOf(planningBinding) ?? environment.planningModelId,
      buildModelId: modelOf(buildBinding) ?? environment.buildModelId,
      reasoning: modelReasoningInput.parse({
        ...(planningEffort !== undefined ? { planning: planningEffort } : {}),
        ...(buildBinding?.settings["reasoningEffort"] !== undefined
          ? { build: buildBinding.settings["reasoningEffort"] }
          : {}),
      }),
      source: connections.length > 0 ? "administrator" : "environment",
      models,
      connection: {
        configured: Boolean(connections.length || (baseURL && apiKey)),
        buildProvider: buildBinding?.provider ?? readModelEnv().provider,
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
      readScopeRow(db, "project", projectID),
      personalSelection
        ? readScopeRow(db, "personal", personalScopeKey(projectID, userID))
        : Promise.resolve(undefined),
    ]);
    const parseOverrides = <T extends typeof projectModelInput | typeof personalModelInput>(
      row: { version: number; settings: Record<string, unknown> } | undefined,
      schema: T,
    ) =>
      row
        ? schema.parse({
            version: row.version,
            planningModelId: row.settings["planningModelId"] ?? null,
            buildModelId: row.settings["buildModelId"] ?? null,
          })
        : emptyOverrides;
    const [project, personal] = [
      parseOverrides(projectRow, projectModelInput),
      parseOverrides(personalRow, personalModelInput),
    ];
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

  const saveScopedOverrides = (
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
      await upsertScopedModelSettingsIn(tx, {
        scopeType,
        scopeKey: scopeType === "project" ? projectID : personalScopeKey(projectID, userID),
        version: input.version,
        settings: { planningModelId: input.planningModelId, buildModelId: input.buildModelId },
        projectId: projectID,
        ...(scopeType === "project" ? { updatedBy: userID } : { userId: userID }),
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
      saveScopedOverrides("project", projectID, userID, projectModelInput.parse(value)),
    setPersonal: (projectID: string, userID: string, value: PersonalModelSettings) =>
      saveScopedOverrides("personal", projectID, userID, personalModelInput.parse(value)),
  };
}
