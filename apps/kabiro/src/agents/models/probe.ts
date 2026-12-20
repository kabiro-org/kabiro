import { ai, tool } from "@opencode/ai";
import { z } from "zod";
import type { ModelProbeResult } from "#domain/models";
import { unknownCounters } from "#domain/usage";
import { openCodeModelConfiguration } from "#runtime-kubernetes/agent-process";
import type { ModelProbeInput } from "./inference-contracts";
import { createNativeModel, createProviderModel } from "./native";

export function reportedModelLimits(
  headers: Headers | Record<string, string> | undefined,
): ModelProbeResult["limits"] {
  const values = new Headers(headers);
  const count = (...names: string[]) => {
    for (const name of names) {
      const value = values.get(name);
      if (value !== null && /^\d{1,16}$/.test(value) && Number.isSafeInteger(Number(value)))
        return Number(value);
    }
    return null;
  };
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

const STATUS_MAP: Record<number, ModelProbeResult["status"]> = {
  400: "unsupported",
  401: "invalid-credentials",
  403: "model-denied",
  404: "model-denied",
  422: "unsupported",
  429: "rate-limited",
};

const extractStatus = (rec: Record<string, unknown>) =>
  typeof rec["statusCode"] === "number"
    ? rec["statusCode"]
    : typeof rec["status"] === "number"
      ? rec["status"]
      : rec["http"] &&
          typeof rec["http"] === "object" &&
          typeof (rec["http"] as Record<string, unknown>)["status"] === "number"
        ? ((rec["http"] as Record<string, unknown>)["status"] as number)
        : undefined;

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
    const mapped = STATUS_MAP[extractStatus(rec) ?? -1];
    if (mapped) return mapped;
    current = rec["reason"] ?? rec["cause"];
  }
  return cause instanceof z.ZodError ? "unsupported" : "unavailable";
}

const probeOutput = z
  .object({ verified: z.literal(true), value: z.literal("kabiro-connection-ok") })
  .strict();

export async function probeModel(input: ModelProbeInput): Promise<ModelProbeResult> {
  const signal = AbortSignal.any([
    input.signal,
    AbortSignal.timeout(input.role === "build" ? 60_000 : 15_000),
  ]);
  let limits = reportedModelLimits(undefined);
  let [toolCall, admitted] = [false, false];
  try {
    signal.throwIfAborted();
    await input.usageSink?.begin();
    admitted = true;
    const model =
      input.role === "build"
        ? createProviderModel(input.connection.provider ?? "openai", input.modelId, {
            apiKey: input.connection.apiKey,
            ...(input.connection.baseURL ? { baseURL: input.connection.baseURL } : {}),
            ...openCodeModelConfiguration({
              ...input.connection,
              modelID: input.modelId,
              reasoningEffort: input.reasoningEffort ?? "medium",
            }).settings,
          })
        : createNativeModel(input.connection, input.modelId);
    const response = await ai.generate(
      {
        model,
        system:
          "Call kabiro_connection_probe once with verified:true and value:kabiro-connection-ok. Do nothing else.",
        prompt: "Check model connection.",
        maxTokens: input.role === "build" ? 4_096 : 256,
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
          limits = reportedModelLimits(res.headers);
          return res;
        },
      },
    );
    const u = response.usage;
    await input.usageSink?.record({
      eventID: "step:1",
      source: "step",
      outcome: "completed",
      counters: u
        ? {
            input: u.nonCachedInputTokens ?? null,
            output: u.outputTokens ?? null,
            cacheRead: u.cacheReadInputTokens ?? null,
            cacheWrite: u.cacheWriteInputTokens ?? null,
            reasoning: u.reasoningTokens ?? null,
          }
        : unknownCounters(),
      occurredAt: new Date().toISOString(),
    });
    await input.usageSink?.settle("completed");
    const calls = response.message.content.filter(
      (part): part is Extract<typeof part, { type: "tool-call" }> =>
        part.type === "tool-call" && part.name === "kabiro_connection_probe",
    );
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
      status: modelProbeFailure(cause, signal),
      modelId: input.modelId,
      toolCall,
      structuredOutput: false,
      limits,
    };
  }
}
