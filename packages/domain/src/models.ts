import { z } from "zod";
import { safeNonNegInt, trimmed } from "./schema-primitives";

export const modelIdInput = trimmed(200)
  .regex(/^[\w./:-]+$/)
  .refine((id) => !id.includes("://"));

export const codingReasoningInput = z.enum(["medium", "high", "xhigh", "max"]);
export type CodingReasoning = z.infer<typeof codingReasoningInput>;

export const planningReasoningInput = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type PlanningReasoning = z.infer<typeof planningReasoningInput>;

export const modelReasoningInput = z.strictObject({
  planning: planningReasoningInput.optional(),
  subagent: planningReasoningInput.optional(),
  build: codingReasoningInput.default("medium"),
});

export type ModelSettingsView = {
  version: number;
  planningModelId: string;
  buildModelId: string;
  subagentModelId?: string | null;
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

const connectionLabelInput = z
  .string()
  .trim()
  .max(80)
  .transform((v) => (v.length > 0 ? v : null))
  .nullable()
  .optional();

const modelConnectionMetadata = z.strictObject({
  provider: modelProvider,
  endpoint: z.string().max(500).nullable(),
  label: connectionLabelInput,
  discoveredModels: z.array(modelIdInput).max(500).optional(),
});
export type ModelConnectionMetadata = z.output<typeof modelConnectionMetadata>;

export const modelConnectionWrite = z.strictObject({
  provider: modelProvider,
  endpoint: z.string().max(500).nullable(),
  label: connectionLabelInput,
  connectionID: z.uuid(),
  version: safeNonNegInt,
  apiKey: trimmed(4096).refine((k) => !/[\r\n\0]/.test(k)),
});
export type ModelConnectionWrite = z.output<typeof modelConnectionWrite>;

export type ModelConnectionView = ModelConnectionMetadata & {
  connectionID: string;
  version: number;
  configured: boolean;
};

export const modelConnectionReference = z.object({ connectionID: z.uuid() });
export type ModelConnectionReference = z.output<typeof modelConnectionReference>;

export const modelRoles = ["planning", "build", "subagent"] as const;
export type ModelRole = (typeof modelRoles)[number];

export const modelRoleConnectionInput = z
  .strictObject({
    connectionID: z.uuid(),
    role: z.enum(modelRoles),
    modelId: modelIdInput,
    reasoningEffort: planningReasoningInput.optional(),
  })
  .refine(
    (i) => i.role !== "build" || i.reasoningEffort === undefined || i.reasoningEffort !== "low",
    { message: "Coding reasoning must be medium or higher", path: ["reasoningEffort"] },
  );

export type ModelRoleConnectionView = {
  role: ModelRole;
  active: { connectionID: string; modelId: string } | null;
};

const scopedModelOverrideInput = z.strictObject({
  version: safeNonNegInt,
  planningModelId: modelIdInput.nullable(),
  buildModelId: modelIdInput.nullable(),
  subagentModelId: modelIdInput.nullable().optional(),
});
export const projectModelInput = scopedModelOverrideInput.extend({
  allowedConnectionIds: z
    .array(z.uuid())
    .max(64)
    .transform((ids) => [...new Set(ids)])
    .nullable()
    .optional(),
});
export type ProjectModelSettings = z.infer<typeof projectModelInput>;
export const personalModelInput = scopedModelOverrideInput;
export type PersonalModelSettings = z.infer<typeof personalModelInput>;

export type ProjectAllowedConnectionOption = {
  connectionID: string;
  provider: ModelProvider;
  label: string | null;
  endpoint: string | null;
  models: string[];
};

export type EffectiveModel = {
  modelId: string;
  source: "system" | "project" | "personal";
  available: boolean;
};

export type InheritedModelSettingsView = {
  system: ModelSettingsView;
  project: ProjectModelSettings;
  personal: PersonalModelSettings;
  effective: { planning: EffectiveModel; build: EffectiveModel; subagent?: EffectiveModel };
  projectEffective: { planning: EffectiveModel; build: EffectiveModel; subagent?: EffectiveModel };
  connections: ProjectAllowedConnectionOption[];
  canManageProject: boolean;
};
