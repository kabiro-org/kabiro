import { z } from "zod";
import { nonNegInt, posInt, safeNonNegInt, trimmed } from "./schema-primitives";

export const modelIdInput = trimmed(200)
  .regex(/^[\w./:-]+$/)
  .refine((id) => !id.includes("://"));

export const codingReasoningInput = z.enum(["medium", "high", "xhigh", "max"]);
export type CodingReasoning = z.infer<typeof codingReasoningInput>;

export const planningReasoningInput = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type PlanningReasoning = z.infer<typeof planningReasoningInput>;

export const modelReasoningInput = z.strictObject({
  planning: planningReasoningInput.optional(),
  build: codingReasoningInput.default("medium"),
});

export const modelDefaultsInput = z.strictObject({
  version: safeNonNegInt,
  planningModelId: modelIdInput,
  buildModelId: modelIdInput,
  reasoning: modelReasoningInput.optional(),
});

export type ModelSettingsView = {
  version: number;
  planningModelId: string;
  buildModelId: string;
  reasoning: z.infer<typeof modelReasoningInput>;
  source: "environment" | "administrator";
  models: string[];
  connection: { configured: boolean; host: string | null; buildProvider: ModelProvider };
};

export const approvedModelCatalogue = (input: {
  planningModelId: string;
  buildModelId: string;
  additionalIds?: string | undefined;
}) =>
  [
    ...new Set([
      input.planningModelId,
      input.buildModelId,
      ...(input.additionalIds
        ?.split(",")
        .map((id) => id.trim())
        .filter(Boolean) ?? []),
    ]),
  ].map((id) => modelIdInput.parse(id));

export const modelProvider = z.enum(["openai", "anthropic", "deepseek", "google"]);
export type ModelProvider = z.output<typeof modelProvider>;

const modelConnectionMetadata = z.strictObject({
  provider: modelProvider,
  endpoint: z.string().max(500).nullable(),
  discoveredModels: z.array(modelIdInput).max(500).optional(),
});
export type ModelConnectionMetadata = z.output<typeof modelConnectionMetadata>;

export const modelConnectionWrite = z.strictObject({
  provider: modelProvider,
  endpoint: z.string().max(500).nullable(),
  commandID: z.uuid(),
  connectionID: z.uuid(),
  version: safeNonNegInt,
  apiKey: trimmed(4096).refine((k) => !/[\r\n\0]/.test(k)),
});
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

export const modelConnectionReference = z.strictObject({ connectionID: z.uuid(), version: posInt });
export type ModelConnectionReference = z.output<typeof modelConnectionReference>;

export const modelRoles = ["planning", "build"] as const;
export type ModelRole = (typeof modelRoles)[number];

export const modelRoleConnectionInput = z
  .strictObject({
    ...modelConnectionReference.shape,
    commandID: z.uuid(),
    settingsVersion: nonNegInt,
    role: z.enum(modelRoles),
    modelId: modelIdInput,
    reasoningEffort: planningReasoningInput.optional(),
    confirmInference: z.literal(true),
  })
  .refine(
    (i) => i.role === "planning" || i.reasoningEffort === undefined || i.reasoningEffort !== "low",
    { message: "Coding reasoning must be medium or higher", path: ["reasoningEffort"] },
  );

export const modelRoleConnectionCheck = z.object({
  commandID: z.uuid(),
  state: z.literal("finished"),
  result: modelProbeResult.nullable(),
});

export type ModelRoleConnectionView = {
  role: ModelRole;
  active: { connectionID: string; version: number; modelId: string } | null;
  check: z.output<typeof modelRoleConnectionCheck> | null;
};

const scopedModelOverrideInput = z.strictObject({
  version: safeNonNegInt,
  planningModelId: modelIdInput.nullable(),
  buildModelId: modelIdInput.nullable(),
});
export const projectModelInput = scopedModelOverrideInput;
export type ProjectModelSettings = z.infer<typeof projectModelInput>;
export const personalModelInput = scopedModelOverrideInput;
export type PersonalModelSettings = z.infer<typeof personalModelInput>;

export type EffectiveModel = {
  modelId: string;
  source: "system" | "project" | "personal";
  available: boolean;
};

export type InheritedModelSettingsView = {
  system: ModelSettingsView;
  project: ProjectModelSettings;
  personal: PersonalModelSettings;
  effective: { planning: EffectiveModel; build: EffectiveModel };
  projectEffective: { planning: EffectiveModel; build: EffectiveModel };
  canManageProject: boolean;
};
