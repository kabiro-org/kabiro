import { z } from "zod";
import { nonNegInt, posInt, safeNonNegInt, trimmed } from "./schema-primitives";

export const modelIdInput = trimmed(200)
  .regex(/^[\w./:-]+$/)
  .refine((id) => !id.includes("://"));

const modelListInput = z
  .array(modelIdInput)
  .min(1)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length);

const modelRuleInput = z.strictObject({
  models: modelListInput,
  allowOverride: z.boolean(),
});

export const codingReasoningInput = z.enum(["medium", "high", "xhigh", "max"]);

export type CodingReasoning = z.infer<typeof codingReasoningInput>;

export const planningReasoningInput = z.enum(["low", "medium", "high", "xhigh", "max"]);

export type PlanningReasoning = z.infer<typeof planningReasoningInput>;

export const modelRulesInput = z.strictObject({
  planning: modelRuleInput.extend({ reasoningEffort: planningReasoningInput.optional() }),
  build: modelRuleInput.extend({ reasoningEffort: codingReasoningInput.default("medium") }),
});

export const modelDefaultsInput = z.strictObject({
  version: safeNonNegInt,
  planningModelId: modelIdInput,
  buildModelId: modelIdInput,
  rules: modelRulesInput.optional(),
});

export type ModelSettingsView = {
  version: number;
  planningModelId: string;
  buildModelId: string;
  rules: z.infer<typeof modelRulesInput>;
  source: "environment" | "administrator";
  models: string[];
  connection: {
    configured: boolean;
    host: string | null;
    buildProvider: ModelProvider;
  };
};

export function approvedModelCatalogue(input: {
  planningModelId: string;
  buildModelId: string;
  additionalIds?: string | undefined;
}) {
  return [
    ...new Set([
      input.planningModelId,
      input.buildModelId,
      ...(input.additionalIds
        ?.split(",")
        .map((id) => id.trim())
        .filter(Boolean) ?? []),
    ]),
  ].map((id) => modelIdInput.parse(id));
}

export const modelProvider = z.enum(["openai", "anthropic", "deepseek", "google"]);

export type ModelProvider = z.output<typeof modelProvider>;

export const modelConnectionMetadata = z.strictObject({
  provider: modelProvider,
  endpoint: z.string().max(500).nullable(),
});

export type ModelConnectionMetadata = z.output<typeof modelConnectionMetadata>;

export const modelConnectionWrite = modelConnectionMetadata
  .extend({
    commandID: z.uuid(),
    connectionID: z.uuid(),
    version: safeNonNegInt,
    apiKey: trimmed(4096).refine(
      (key) => !/[\r\n]/.test(key) && !key.includes(String.fromCharCode(0)),
    ),
  })
  .strict();

export type ModelConnectionWrite = z.output<typeof modelConnectionWrite>;

const nullableLimit = nonNegInt.nullable();

const modelProbeResult = z.strictObject({
  status: z.enum([
    "ready",
    "invalid-credentials",
    "model-denied",
    "rate-limited",
    "unsupported",
    "unavailable",
    "stopped",
    "timeout",
    "superseded",
  ]),
  modelId: modelIdInput,
  toolCall: z.boolean(),
  structuredOutput: z.boolean(),
  limits: z.strictObject({
    requests: nullableLimit,
    tokens: nullableLimit,
    remainingRequests: nullableLimit,
    remainingTokens: nullableLimit,
  }),
});

export type ModelProbeResult = z.output<typeof modelProbeResult>;

export type ModelConnectionView = ModelConnectionMetadata & {
  connectionID: string;
  version: number;
  configured: boolean;
};

export const modelConnectionReference = z.strictObject({
  connectionID: z.uuid(),
  version: posInt,
});

export type ModelConnectionReference = z.output<typeof modelConnectionReference>;

export const modelRoles = ["planning", "build"] as const;

export type ModelRole = (typeof modelRoles)[number];

const roleEnum = z.enum(modelRoles);

export const modelRoleConnectionInput = modelConnectionReference
  .extend({
    commandID: z.uuid(),
    settingsVersion: nonNegInt,
    role: roleEnum,
    modelId: modelIdInput,
    reasoningEffort: planningReasoningInput.optional(),
    confirmInference: z.literal(true),
  })
  .strict()
  .refine(
    (input) =>
      input.role === "planning" ||
      input.reasoningEffort === undefined ||
      input.reasoningEffort !== "low",
    { message: "Coding reasoning must be medium or higher", path: ["reasoningEffort"] },
  );

export const modelRoleConnectionCheck = z.object({
  commandID: z.uuid(),
  state: z.literal("finished"),
  result: modelProbeResult.nullable(),
});

type ModelRoleConnectionCheck = z.output<typeof modelRoleConnectionCheck>;

export type ModelRoleConnectionView = {
  role: ModelRole;
  active: { connectionID: string; version: number; modelId: string } | null;
  check: ModelRoleConnectionCheck | null;
};

const projectRoleInput = z.strictObject({
  modelId: modelIdInput.nullable(),
  models: modelListInput.nullable(),
  allowOverride: z.boolean().nullable(),
});

export const projectModelInput = z.strictObject({
  version: safeNonNegInt,
  planning: projectRoleInput,
  build: projectRoleInput,
});

export const personalModelInput = z.strictObject({
  version: safeNonNegInt,
  planningModelId: modelIdInput.nullable(),
  buildModelId: modelIdInput.nullable(),
});

export type ProjectModelSettings = z.infer<typeof projectModelInput>;

export type PersonalModelSettings = z.infer<typeof personalModelInput>;

type EffectiveModel = {
  modelId: string;
  models: string[];
  source: "system" | "project" | "personal";
  allowOverride: boolean;
  lockedReason: string | null;
  ignoredReason: string | null;
  available: boolean;
};

type RoleEffectivePair = { planning: EffectiveModel; build: EffectiveModel };

export type InheritedModelSettingsView = {
  system: ModelSettingsView;
  project: ProjectModelSettings;
  personal: PersonalModelSettings;
  effective: RoleEffectivePair;
  projectEffective: RoleEffectivePair;
  canManageProject: boolean;
};

export function resolveRoleModel(input: {
  systemModelId: string;
  systemRule: z.infer<typeof modelRuleInput>;
  catalogue: readonly string[];
  project: ProjectModelSettings[ModelRole];
  personalModelId: string | null;
}): EffectiveModel {
  const systemModels = input.systemRule.models.filter((id) => input.catalogue.includes(id));
  const models =
    input.project.models === null
      ? systemModels
      : systemModels.filter((id) => input.project.models?.includes(id));
  const projectDefault =
    input.systemRule.allowOverride &&
    input.project.modelId !== null &&
    models.includes(input.project.modelId)
      ? input.project.modelId
      : null;
  const allowOverride = input.systemRule.allowOverride && input.project.allowOverride !== false;
  const personalAllowed =
    allowOverride && input.personalModelId !== null && models.includes(input.personalModelId);
  const modelId =
    personalAllowed && input.personalModelId !== null
      ? input.personalModelId
      : (projectDefault ?? input.systemModelId);
  return {
    modelId,
    models,
    source: personalAllowed ? "personal" : projectDefault ? "project" : "system",
    allowOverride,
    lockedReason: !input.systemRule.allowOverride
      ? "Locked by System Manager"
      : input.project.allowOverride === false
        ? "Locked by Project Manager"
        : null,
    ignoredReason:
      input.personalModelId !== null && !personalAllowed
        ? "Your saved selection is not permitted by the current rules. Using the inherited default."
        : input.project.modelId !== null && !projectDefault
          ? "The saved Project default is not permitted by the current System rules."
          : null,
    available: models.includes(modelId),
  };
}
