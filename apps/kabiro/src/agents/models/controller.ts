import { and, sql as drizzleSQL, eq, or } from "drizzle-orm";
import type { z } from "zod";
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
  type modelDefaultsInput,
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
import { discoveredModelsByConnection, providerCatalogue } from "./native";

const DEFAULT_SETTINGS_WHERE = and(
  eq(modelPreference.scopeType, "default"),
  eq(modelPreference.scopeKey, "default"),
);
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

export const readRoleAndDefaultPreferencesIn = (db: DbExecutor, role?: ModelRole) =>
  db
    .select({
      scopeType: modelPreference.scopeType,
      scopeKey: modelPreference.scopeKey,
      version: modelPreference.version,
      connectionID: modelPreference.connectionId,
      settings: modelPreference.settings,
    })
    .from(modelPreference)
    .where(
      or(
        role
          ? and(
              eq(modelPreference.scopeType, "role_connection"),
              eq(modelPreference.scopeKey, role),
            )
          : eq(modelPreference.scopeType, "role_connection"),
        DEFAULT_SETTINGS_WHERE,
      ),
    );

export async function codingReasoningIn(db: DbExecutor) {
  const rows = await readRoleAndDefaultPreferencesIn(db, "build");
  const roleReasoning = rows.find((r) => r.scopeType === "role_connection")?.settings[
    "reasoningEffort"
  ];
  const defaultReasoning = (
    rows.find((r) => r.scopeType === "default")?.settings["reasoning"] as
      | { build?: unknown }
      | undefined
  )?.build;
  return codingReasoningInput.parse(roleReasoning ?? defaultReasoning ?? "medium");
}

async function upsertVersionedModelSettingsIn(
  db: DbExecutor,
  params: {
    scopeType: "default" | "project" | "personal";
    scopeKey: string;
    version: number;
    settings: Record<string, unknown>;
    projectId?: string;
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
            ...(params.projectId ? { projectId: params.projectId } : {}),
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
    scopeType: "default" | "project" | "personal",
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

  const assertApproved = (
    input: { planningModelId: string | null; buildModelId: string | null },
    approved: readonly string[],
  ) => {
    for (const role of modelRoles) {
      const id = roleIdOf(input, role);
      if (id !== null && !approved.includes(id))
        throw new CommandError("conflict", "Choose a model from the approved catalogue");
    }
  };

  async function get(db: DbExecutor = database.db): Promise<ModelSettingsView> {
    const [connections, catalogue, storedRow] = await Promise.all([
      db
        .select({
          role: modelPreference.scopeKey,
          version: modelPreference.version,
          connectionId: modelConnection.id,
          provider: modelConnection.provider,
          settings: modelPreference.settings,
          endpoint: modelConnection.endpoint,
        })
        .from(modelPreference)
        .innerJoin(modelConnection, eq(modelConnection.id, modelPreference.connectionId))
        .where(eq(modelPreference.scopeType, "role_connection")),
      providerCatalogue(),
      readScopeRow(db, "default", "default"),
    ]);
    const bindingModelId = (b: (typeof connections)[number] | undefined) =>
      typeof b?.settings["modelId"] === "string" ? b.settings["modelId"] : undefined;
    const stored = storedRow?.settings as
      | { planningModelId?: string; buildModelId?: string; reasoning?: unknown }
      | undefined;
    const [planningBinding, buildBinding] = [
      connections.find((b) => b.role === "planning"),
      connections.find((b) => b.role === "build"),
    ];
    const models = [
      ...new Set([
        ...environment.models,
        ...(stored?.planningModelId ? [stored.planningModelId] : []),
        ...(stored?.buildModelId ? [stored.buildModelId] : []),
        ...connections.flatMap((binding) => [
          ...(bindingModelId(binding) ? [bindingModelId(binding) as string] : []),
          ...(Array.isArray(binding.settings["discoveredModels"])
            ? (binding.settings["discoveredModels"] as unknown[]).filter(
                (m): m is string => typeof m === "string",
              )
            : []),
          ...(discoveredModelsByConnection.get(binding.connectionId) ?? []),
          ...(catalogue.find((entry) => entry.provider === binding.provider)?.models ?? []),
        ]),
      ]),
    ];
    const storedReasoning = modelReasoningInput.parse(stored?.reasoning ?? {});
    const planningEffort = planningBinding?.settings["reasoningEffort"] ?? storedReasoning.planning;
    return {
      version: (storedRow?.version ?? 0) + connections.reduce((sum, e) => sum + e.version, 0),
      planningModelId:
        bindingModelId(planningBinding) ?? stored?.planningModelId ?? environment.planningModelId,
      buildModelId:
        bindingModelId(buildBinding) ?? stored?.buildModelId ?? environment.buildModelId,
      reasoning: modelReasoningInput.parse({
        ...(planningEffort !== undefined ? { planning: planningEffort } : {}),
        build: buildBinding?.settings["reasoningEffort"] ?? storedReasoning.build,
      }),
      source: storedRow || connections.length > 0 ? "administrator" : "environment",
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
      assertApproved(input, (await get(tx)).models);
      await upsertVersionedModelSettingsIn(tx, {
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
    set: (input: z.input<typeof modelDefaultsInput>, userID: string) =>
      database.db.transaction(async (tx) => {
        await requireSystemManagerIn(tx, userID);
        const [current, defaultRow] = await Promise.all([
          get(tx),
          readScopeRow(tx, "default", "default"),
        ]);
        if (input.version !== current.version)
          throw new CommandError(
            "conflict",
            "Model settings changed elsewhere. Reload before saving.",
          );
        assertApproved(input, current.models);
        await upsertVersionedModelSettingsIn(tx, {
          scopeType: "default",
          scopeKey: "default",
          version: defaultRow?.version ?? 0,
          settings: {
            planningModelId: input.planningModelId,
            buildModelId: input.buildModelId,
            reasoning: modelReasoningInput.parse(input.reasoning ?? current.reasoning),
          },
          updatedBy: userID,
        });
        return get(tx);
      }),
  };
}
