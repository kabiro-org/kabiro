import { nonNegInt, posInt, safeNonNegInt, trimmed } from "./schema-primitives";
import { z } from "zod";

export const modelIdInput = trimmed(200)
  .regex(/^[\w./:-]+$/)
  .refine((id) => !id.includes("://"));

const modelListInput = z
  .array(modelIdInput)
  .min(1)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length);

export const modelRuleInput = z.strictObject({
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

export const modelSettingsView = modelDefaultsInput.extend({
  rules: modelRulesInput,
  source: z.enum(["environment", "administrator"]),
  models: z.array(modelIdInput),
  connection: z.object({
    configured: z.boolean(),
    host: z.string().nullable(),
    buildProvider: z.enum(["openai", "anthropic", "deepseek", "google"]).default("openai"),
  }),
});

export type ModelSettingsView = z.infer<typeof modelSettingsView>;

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

export const modelProbeResult = z.strictObject({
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

const modelConnectionView = modelConnectionMetadata
  .extend({
    connectionID: z.uuid(),
    version: nonNegInt,
    configured: z.boolean(),
    pendingCommandID: z.uuid().nullable(),
  })
  .strict();

export type ModelConnectionView = z.output<typeof modelConnectionView>;

export const modelConnectionReference = z.strictObject({
  connectionID: z.uuid(),
  version: posInt,
});

export type ModelConnectionReference = z.output<typeof modelConnectionReference>;

const roleEnum = z.enum(["planning", "build"]);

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

export const modelRoleConnectionView = z.strictObject({
  role: roleEnum,
  active: modelConnectionReference.extend({ modelId: modelIdInput }).nullable(),
  check: z
    .object({
      commandID: z.uuid(),
      state: z.enum(["probing", "finished", "uncertain"]),
      result: modelProbeResult.nullable(),
    })
    .nullable(),
});

export const modelRoles = ["planning", "build"] as const;

export type ModelRole = (typeof modelRoles)[number];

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

const effectiveModelView = z.object({
  modelId: modelIdInput,
  models: z.array(modelIdInput),
  source: z.enum(["system", "project", "personal"]),
  allowOverride: z.boolean(),
  lockedReason: z.string().nullable(),
  ignoredReason: z.string().nullable(),
  available: z.boolean(),
});

export type EffectiveModel = z.infer<typeof effectiveModelView>;

const roleEffectivePair = z.object({ planning: effectiveModelView, build: effectiveModelView });

export const inheritedModelSettingsView = z.object({
  system: modelSettingsView,
  project: projectModelInput,
  personal: personalModelInput,
  effective: roleEffectivePair,
  projectEffective: roleEffectivePair,
  canManageProject: z.boolean(),
});

export type InheritedModelSettingsView = z.infer<typeof inheritedModelSettingsView>;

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
