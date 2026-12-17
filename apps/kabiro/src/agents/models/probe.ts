import { ai, tool } from "@opencode/ai";
import { model as anthropicModel } from "@opencode/ai/providers/anthropic";
import { model as deepseekModel } from "@opencode/ai/providers/deepseek";
import { model as googleModel } from "@opencode/ai/providers/google";
import { model as openaiModel } from "@opencode/ai/providers/openai/responses";
import { z } from "zod";
import { codingReasoningInput, type ModelProbeResult } from "#domain/models";
import { unknownCounters } from "#domain/usage";
import { openCodeModelConfiguration } from "#runtime-kubernetes/agent-process";
import { createModelUsage } from "../../platform/usage/api";
import { ModelExecutionBoundError, nativeInputSize, runModelLoop } from "./execution-policy";
import type { ModelProbeInput } from "./inference-contracts";
import { createNativeModel } from "./native";

export function reportedModelLimits(
  headers: Headers | Record<string, string> | undefined,
): ModelProbeResult["limits"] {
  const values = new Headers(headers);
  function count(...names: string[]) {
    for (const name of names) {
      const value = values.get(name);
      if (value === null || !/^\d{1,16}$/.test(value)) continue;
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
    return null;
  }
  return {
    requests: count("x-ratelimit-limit-requests", "anthropic-ratelimit-requests-limit"),
    tokens: count("x-ratelimit-limit-tokens", "anthropic-ratelimit-tokens-limit"),
    remainingRequests: count(
      "x-ratelimit-remaining-requests",
      "anthropic-ratelimit-requests-remaining",
    ),
    remainingTokens: count("x-ratelimit-remaining-tokens", "anthropic-ratelimit-tokens-remaining"),
  };
}

function errorHttpStatus(rec: Record<string, unknown>): number | undefined {
  if (typeof rec["statusCode"] === "number") return rec["statusCode"];
  if (typeof rec["status"] === "number") return rec["status"];
  const http = rec["http"];
  if (
    http &&
    typeof http === "object" &&
    typeof (http as Record<string, unknown>)["status"] === "number"
  ) {
    return (http as Record<string, unknown>)["status"] as number;
  }
  return undefined;
}

export function modelProbeFailure(
  cause: unknown,
  signal?: AbortSignal,
): ModelProbeResult["status"] {
  if (signal?.aborted)
    return signal.reason instanceof Error && signal.reason.name === "TimeoutError"
      ? "timeout"
      : "stopped";
  let current: unknown = cause;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth++) {
    const rec = current as Record<string, unknown>;
    const status = errorHttpStatus(rec);
    if (status === 401) return "invalid-credentials";
    if (status === 403 || status === 404) return "model-denied";
    if (status === 429) return "rate-limited";
    if (status === 400 || status === 422) return "unsupported";
    current = rec["reason"] ?? rec["cause"];
  }
  return cause instanceof z.ZodError ? "unsupported" : "unavailable";
}

const probeOutput = z
  .object({ verified: z.literal(true), value: z.literal("kabiro-connection-ok") })
  .strict();

const buildProviderModels = {
  anthropic: anthropicModel,
  deepseek: deepseekModel,
  google: googleModel,
  openai: openaiModel,
} as const;

async function runProbe(
  modelId: string,
  baseSignal: AbortSignal,
  timeoutMs: number,
  execute: (
    signal: AbortSignal,
    state: {
      toolCall: boolean;
      limits: ReturnType<typeof reportedModelLimits>;
    },
  ) => Promise<boolean>,
  onError?: (signal: AbortSignal) => Promise<void>,
): Promise<ModelProbeResult> {
  const signal = AbortSignal.any([baseSignal, AbortSignal.timeout(timeoutMs)]);
  const state = { toolCall: false, limits: reportedModelLimits(undefined) };
  try {
    signal.throwIfAborted();
    const structuredOutput = await execute(signal, state);
    return {
      status: state.toolCall && structuredOutput ? "ready" : "unsupported",
      modelId,
      toolCall: state.toolCall,
      structuredOutput,
      limits: state.limits,
    };
  } catch (cause) {
    await onError?.(signal);
    return {
      status: modelProbeFailure(cause, signal),
      modelId,
      toolCall: state.toolCall,
      structuredOutput: false,
      limits: state.limits,
    };
  }
}

async function probeBuildModel(input: Omit<ModelProbeInput, "role">): Promise<ModelProbeResult> {
  let admitted = false;
  return runProbe(
    input.modelId,
    input.signal,
    60_000,
    async (signal, state) => {
      const settings = {
        apiKey: input.connection.apiKey,
        ...(input.connection.baseURL ? { baseURL: input.connection.baseURL } : {}),
        ...openCodeModelConfiguration({
          ...input.connection,
          modelID: input.modelId,
          reasoningEffort: codingReasoningInput.parse(input.reasoningEffort ?? "medium"),
        }).settings,
      };
      const createModel = buildProviderModels[input.connection.provider ?? "openai"] ?? openaiModel;
      await input.usageSink?.begin();
      admitted = true;
      const response = await ai.generate(
        {
          model: createModel(input.modelId, settings),
          system:
            "Call kabiro_connection_probe once with verified:true and value:kabiro-connection-ok. Do nothing else.",
          prompt: "Check native Build transport.",
          maxTokens: 4_096,
          tools: [
            tool({
              name: "kabiro_connection_probe",
              description: "Confirm native model access by returning this exact structured value.",
              input: z.toJSONSchema(probeOutput),
            }),
          ],
          toolChoice: { type: "tool", name: "kabiro_connection_probe" },
        },
        {
          signal,
          middleware: async (request, next) => {
            const res = await next(request);
            state.limits = reportedModelLimits(res.headers);
            return res;
          },
        },
      );
      const native = response.usage;
      await input.usageSink?.record({
        eventID: "step:1",
        source: "step",
        outcome: "completed",
        counters: native
          ? {
              input: native.nonCachedInputTokens ?? null,
              output: native.outputTokens ?? null,
              cacheRead: native.cacheReadInputTokens ?? null,
              cacheWrite: native.cacheWriteInputTokens ?? null,
              reasoning: native.reasoningTokens ?? null,
            }
          : unknownCounters(),
        occurredAt: new Date().toISOString(),
      });
      await input.usageSink?.settle("completed");
      const calls = response.message.content
        .filter((part) => part.type === "tool-call")
        .filter((call) => call.name === "kabiro_connection_probe");
      state.toolCall = calls.length === 1;
      return state.toolCall && probeOutput.safeParse(calls[0]?.input).success;
    },
    async (signal) => {
      if (!admitted) return;
      const outcome = signal.aborted ? "interrupted" : "failed";
      await input.usageSink?.record({
        eventID: "unobserved",
        source: "unobserved",
        outcome,
        counters: unknownCounters(),
        occurredAt: new Date().toISOString(),
      });
      await input.usageSink?.settle(outcome);
    },
  );
}

export async function probeModel(input: ModelProbeInput): Promise<ModelProbeResult> {
  if (input.role === "build") return probeBuildModel(input);
  let usage: ReturnType<typeof createModelUsage> | undefined;
  return runProbe(
    input.modelId,
    input.signal,
    15_000,
    async (signal, state) => {
      usage = createModelUsage(input.usageSink, input.connection.provider ?? "openai", signal);
      const model = createNativeModel(input.connection, input.modelId);
      await usage.begin();
      const result = await runModelLoop({
        model,
        system:
          "Call probe exactly once. Then return verified:true and its exact value using the output schema. Do nothing else.",
        prompt: "Check this connection.",
        tools: {
          probe: {
            description: "Read the test value required to confirm this model connection.",
            inputSchema: z.object({}).strict(),
            execute: async () => {
              signal.throwIfAborted();
              state.toolCall = true;
              return { value: "kabiro-connection-ok" as const };
            },
          },
        },
        outputSchema: probeOutput,
        maxSteps: 2,
        maxOutputTokens: 128,
        abortSignal: signal,
        preparePrompt: (messages) => {
          const size = nativeInputSize({ messages, systemMessages: [] });
          if (size.textBytes > 32 * 1024) throw new ModelExecutionBoundError("input");
          return messages;
        },
        prepareStep: async ({ stepNumber }) =>
          stepNumber >= 1 ? { toolChoice: "none" as const } : undefined,
        onStepFinish: (step) =>
          usage?.onStepFinish({
            usage: step.usage as never,
            finishReason: step.finishReason as never,
          }),
      });
      signal.throwIfAborted();
      for (const step of result.steps) {
        const reported = reportedModelLimits(step.headers);
        if (Object.values(reported).some((value) => value !== null)) state.limits = reported;
      }
      await usage.finish();
      return probeOutput.safeParse(result.object).success;
    },
    async () => {
      await usage?.finish(true);
    },
  );
}
