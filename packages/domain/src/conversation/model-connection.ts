import { z } from "zod";
import { nonNegInt, posInt, safeNonNegInt, trimmed } from "../schema-primitives";
import { modelIdInput, planningReasoningInput } from "./model-settings";

export const modelProvider = z.enum(["openai", "anthropic", "deepseek"]);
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
