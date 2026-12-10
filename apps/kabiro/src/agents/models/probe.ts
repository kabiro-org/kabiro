import { Agent } from "@mastra/core/agent";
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
import { getKabiroMastraRuntime } from "../mastra/api";
import { nativeAgentPolicy, nativeStepGuard } from "./execution-policy";
import type { ModelProbeInput } from "./inference-contracts";
import { modelProviderOptions, nativeModel } from "./native";
import { modelProbeFailure, reportedModelLimits } from "./probe-result";

const probeOutput = z
  .object({ verified: z.literal(true), value: z.literal("kabiro-connection-ok") })
  .strict();

// The exact native provider modules used by OpenCode 2, without starting compute
// or copying the provider protocol. One inference, no retries and no fallback.
export async function probeBuildModel(
  input: Omit<ModelProbeInput, "role">,
): Promise<ModelProbeResult> {
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(60_000)]);
  let limits = reportedModelLimits(undefined);
  let toolCall = false;
  let admitted = false;
  try {
    signal.throwIfAborted();
    const settings = {
      apiKey: input.connection.apiKey,
      ...(input.connection.baseURL ? { baseURL: input.connection.baseURL } : {}),
      ...openCodeModelConfiguration({
        ...input.connection,
        modelID: input.modelId,
        reasoningEffort: codingReasoningInput.parse(input.reasoningEffort ?? "medium"),
      }).settings,
    };
    const model =
      input.connection.provider === "anthropic"
        ? anthropicModel(input.modelId, settings)
        : input.connection.provider === "deepseek"
          ? deepseekModel(input.modelId, settings)
          : input.connection.provider === "google"
            ? googleModel(input.modelId, settings)
            : openaiModel(input.modelId, settings);
    const probeTool = tool({
      name: "kabiro_connection_probe",
      description: "Confirm native model access by returning this exact structured value.",
      input: z.toJSONSchema(probeOutput),
    });
    const nativeFetch = globalThis.fetch;
    await input.usageSink?.begin();
    admitted = true;
    const response = await ai.generate(
      {
        model,
        system:
          "Call kabiro_connection_probe once with verified:true and value:kabiro-connection-ok. Do nothing else.",
        prompt: "Check native Build transport.",
        maxTokens: 4_096,
        tools: [probeTool],
        toolChoice: ToolChoice.named("kabiro_connection_probe"),
        // Official per-request fetch override keeps the native executor's status,
        // transport and cancellation handling. Observe headers without reading,
        // cloning or replacing the body, including on definite provider refusals.
        fetch: Object.assign(
          async (request: string | URL | Request, init?: RequestInit) => {
            const response = await nativeFetch(request, init);
            limits = reportedModelLimits(response.headers);
            return response;
          },
          { preconnect: nativeFetch.preconnect },
        ),
      },
      { signal },
    );
    const calls = response.toolCalls.filter((call) => call.name === "kabiro_connection_probe");
    const native = response.usage;
    const counters = native
      ? usageCounters.parse({
          input: native.nonCachedInputTokens ?? null,
          output: native.outputTokens ?? null,
          cacheRead: native.cacheReadInputTokens ?? null,
          cacheWrite: native.cacheWriteInputTokens ?? null,
          reasoning: native.reasoningTokens ?? null,
        })
      : unknownCounters();
    await input.usageSink?.record({
      eventID: "step:1",
      source: "step",
      outcome: "completed",
      counters,
      occurredAt: new Date().toISOString(),
    });
    await input.usageSink?.settle("completed");
    toolCall = calls.length === 1;
    const structuredOutput = toolCall && probeOutput.safeParse(calls[0]?.input).success;
    return {
      status: structuredOutput ? "ready" : "unsupported",
      modelId: input.modelId,
      toolCall,
      structuredOutput,
      limits,
    };
  } catch (cause) {
    if (admitted) {
      const outcome = signal.aborted ? "interrupted" : "failed";
      await input.usageSink?.record({
        eventID: "unobserved",
        source: "unobserved",
        outcome,
        counters: unknownCounters(),
        occurredAt: new Date().toISOString(),
      });
      await input.usageSink?.settle(outcome);
    }
    return {
      // The Promise API preserves AIError.status and its native cause.
      status: modelProbeFailure(cause, signal),
      modelId: input.modelId,
      toolCall,
      structuredOutput: false,
      limits,
    };
  }
}

// One explicitly authorized probe, at most two model steps. No retries or fallback.
// It proves this request's access/capabilities, not sustained token-per-minute capacity.
export async function probeModel(input: ModelProbeInput): Promise<ModelProbeResult> {
  if (input.role === "build") return probeBuildModel(input);
  let toolCall = false;
  let limits = reportedModelLimits(undefined);
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(15_000)]);
  const usage = createMastraUsage(input.usageSink, input.connection.provider ?? "openai", signal);
  try {
    signal.throwIfAborted();
    const probeTool = createTool({
      id: "kabiro-connection-probe",
      description: "Read the test value required to confirm this model connection.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ value: z.literal("kabiro-connection-ok") }).strict(),
      execute: async () => {
        signal.throwIfAborted();
        toolCall = true;
        return { value: "kabiro-connection-ok" as const };
      },
    });
    const agent = new Agent({
      id: "kabiro-model-probe",
      name: "Kabiro model connection check",
      model: await nativeModel(input.connection, input.modelId),
      durable: false,
      ...nativeAgentPolicy,
      tools: { probe: probeTool },
      instructions:
        "Call probe exactly once. Then return verified:true and its exact value using the output schema. Do nothing else.",
    });
    const mastra = getKabiroMastraRuntime().createHost({ agents: { probe: agent } });
    const options = modelProviderOptions(input.connection, input.modelId);
    await usage.begin();
    const result = await mastra.getAgent("probe").generate("Check this connection.", {
      abortSignal: signal,
      maxSteps: 2,
      prepareStep: nativeStepGuard({ signal, maxInputBytes: 32 * 1024 }),
      modelSettings: { maxOutputTokens: 128, maxRetries: 0 },
      structuredOutput: { schema: probeOutput, jsonPromptInjection: "auto" },
      onStepFinish: (step) => usage.onStepFinish(step),
      ...(options ? { providerOptions: options } : {}),
    });
    signal.throwIfAborted();
    if (result.error) throw result.error;
    for (const step of result.steps) {
      const reported = reportedModelLimits(step.response.headers);
      if (Object.values(reported).some((value) => value !== null)) limits = reported;
    }
    const structuredOutput = probeOutput.safeParse(result.object).success;
    await usage.finish();
    return {
      status: toolCall && structuredOutput ? "ready" : "unsupported",
      modelId: input.modelId,
      toolCall,
      structuredOutput,
      limits,
    };
  } catch (cause) {
    await usage.finish(true);
    // Never return SDK errors, request bodies, response bodies, URLs or keys to the client.
    return {
      status: modelProbeFailure(cause, signal),
      modelId: input.modelId,
      toolCall,
      structuredOutput: false,
      limits,
    };
  }
}
