import { createTool } from "@mastra/core/tools";
import { ai, ToolChoice, tool } from "@opencode/ai";
import { model as anthropicModel } from "@opencode/ai/providers/anthropic";
import { model as deepseekModel } from "@opencode/ai/providers/deepseek";
import { model as googleModel } from "@opencode/ai/providers/google";
import { model as openaiModel } from "@opencode/ai/providers/openai/responses";
import { z } from "zod";
import { codingReasoningInput, type ModelProbeResult } from "#domain/models";
import { unknownCounters, usageCounters } from "#domain/usage";
import { openCodeModelConfiguration } from "#runtime-kubernetes/agent-process";
import { createMastraUsage } from "../../platform/usage/api";
import { createNativeAgent, nativeStepGuard } from "./execution-policy";
import type { ModelProbeInput } from "./inference-contracts";
import { modelProviderOptions, nativeModel } from "./native";
import { modelProbeFailure, reportedModelLimits } from "./probe-result";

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

export async function probeBuildModel(
  input: Omit<ModelProbeInput, "role">,
): Promise<ModelProbeResult> {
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
      const nativeFetch = globalThis.fetch;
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
          toolChoice: ToolChoice.named("kabiro_connection_probe"),
          fetch: Object.assign(
            async (request: string | URL | Request, init?: RequestInit) => {
              const res = await nativeFetch(request, init);
              state.limits = reportedModelLimits(res.headers);
              return res;
            },
            { preconnect: nativeFetch.preconnect },
          ),
        },
        { signal },
      );
      const native = response.usage;
      await input.usageSink?.record({
        eventID: "step:1",
        source: "step",
        outcome: "completed",
        counters: native
          ? usageCounters.parse({
              input: native.nonCachedInputTokens ?? null,
              output: native.outputTokens ?? null,
              cacheRead: native.cacheReadInputTokens ?? null,
              cacheWrite: native.cacheWriteInputTokens ?? null,
              reasoning: native.reasoningTokens ?? null,
            })
          : unknownCounters(),
        occurredAt: new Date().toISOString(),
      });
      await input.usageSink?.settle("completed");
      const calls = response.toolCalls.filter((call) => call.name === "kabiro_connection_probe");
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
  let usage: ReturnType<typeof createMastraUsage> | undefined;
  return runProbe(
    input.modelId,
    input.signal,
    15_000,
    async (signal, state) => {
      usage = createMastraUsage(input.usageSink, input.connection.provider ?? "openai", signal);
      const probeTool = createTool({
        id: "kabiro-connection-probe",
        description: "Read the test value required to confirm this model connection.",
        inputSchema: z.object({}).strict(),
        outputSchema: z.object({ value: z.literal("kabiro-connection-ok") }).strict(),
        execute: async () => {
          signal.throwIfAborted();
          state.toolCall = true;
          return { value: "kabiro-connection-ok" as const };
        },
      });
      const agent = createNativeAgent({
        id: "kabiro-model-probe",
        name: "Kabiro model connection check",
        model: await nativeModel(input.connection, input.modelId),
        tools: { probe: probeTool },
        instructions:
          "Call probe exactly once. Then return verified:true and its exact value using the output schema. Do nothing else.",
      });
      const options = modelProviderOptions(input.connection, input.modelId);
      await usage.begin();
      const result = await agent.generate("Check this connection.", {
        abortSignal: signal,
        maxSteps: 2,
        prepareStep: nativeStepGuard({ signal, maxInputBytes: 32 * 1024 }),
        modelSettings: { maxOutputTokens: 128, maxRetries: 0 },
        structuredOutput: { schema: probeOutput, jsonPromptInjection: "auto" },
        onStepFinish: (step) => usage?.onStepFinish(step),
        ...(options ? { providerOptions: options } : {}),
      });
      signal.throwIfAborted();
      if (result.error) throw result.error;
      for (const step of result.steps) {
        const reported = reportedModelLimits(step.response.headers);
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
