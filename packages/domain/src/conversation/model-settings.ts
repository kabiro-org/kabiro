import { z } from "zod";
import { safeNonNegInt, trimmed } from "../schema-primitives";

export const modelIdInput = trimmed(200)
  .regex(/^[\w./:-]+$/)
  .refine((id) => !id.includes("://"));
export const modelListInput = z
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
    buildProvider: z.enum(["openai", "anthropic", "deepseek"]).default("openai"),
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
