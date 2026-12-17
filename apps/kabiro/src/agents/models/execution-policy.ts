import { z } from "zod";
import { ModelExecutionBoundError, modelExecutionBound } from "../../shared/model-execution-bound";
import type { createAiSdkModel } from "./native";

export { ModelExecutionBoundError, modelExecutionBound };

export type AiSdkLanguageModel = Awaited<ReturnType<typeof createAiSdkModel>>;
type AiSdkCallOptions = Parameters<AiSdkLanguageModel["doStream"]>[0];
export type AiSdkPrompt = AiSdkCallOptions["prompt"];
type AiSdkMessage = AiSdkPrompt[number];

export type AiSdkToolDef = {
  description: string;
  inputSchema: z.ZodType;
  execute: (args: unknown) => Promise<unknown>;
  toModelOutput?: (raw: unknown) => {
    type: "content";
    value: Array<
      { type: "text"; text: string } | { type: "image-data"; data: string; mediaType: string }
    >;
  };
};

export type AiSdkStepSummary = {
  usage: { raw?: unknown; inputTokens?: unknown; outputTokens?: unknown };
  finishReason: string;
  headers?: Record<string, string> | undefined;
  toolCalls: Array<{ toolCallId: string; toolName: string; args: unknown }>;
  toolResults: Array<{
    toolCallId: string;
    toolName: string;
    args: unknown;
    result: unknown;
    isError: boolean;
  }>;
};

type ParsedToolCall = { toolCallId: string; toolName: string; args: unknown; parseError?: string };

function parseToolCall(toolCallId: string, toolName: string, input: unknown): ParsedToolCall {
  if (typeof input !== "string") return { toolCallId, toolName, args: input ?? {} };
  if (!input.trim()) return { toolCallId, toolName, args: {} };
  try {
    return { toolCallId, toolName, args: JSON.parse(input) };
  } catch (cause) {
    if (cause instanceof SyntaxError)
      return {
        toolCallId,
        toolName,
        args: {},
        parseError: `Invalid JSON arguments for tool call: ${cause.message}`,
      };
    throw cause;
  }
}

const normalizeFinishReason = (reason: unknown) =>
  typeof reason === "string"
    ? reason
    : ((reason as { unified?: string } | undefined)?.unified ?? "other");

async function invokeStreamStep(
  model: AiSdkLanguageModel,
  callOptions: AiSdkCallOptions,
  signal: AbortSignal,
  onDelta?: (chunk: string) => void,
) {
  let stepText = "";
  const toolCalls: ParsedToolCall[] = [];
  let usage: AiSdkStepSummary["usage"] = {};
  let finishReason = "other";
  const res = await model.doStream(callOptions);
  const reader = res.stream.getReader();
  let completed = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (value.type === "error") throw value.error;
      if (value.type === "text-delta") {
        stepText += value.delta;
        if (value.delta) onDelta?.(value.delta);
      } else if (value.type === "tool-call")
        toolCalls.push(parseToolCall(value.toolCallId, value.toolName, value.input));
      else if (value.type === "finish") {
        usage = value.usage as AiSdkStepSummary["usage"];
        finishReason = normalizeFinishReason(value.finishReason);
      }
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return { stepText, toolCalls, usage, finishReason, headers: res.response?.headers };
}

async function invokeModelStep(
  model: AiSdkLanguageModel,
  callOptions: AiSdkCallOptions,
  stream: boolean,
  signal: AbortSignal,
  onDelta?: (chunk: string) => void,
) {
  if (stream) return invokeStreamStep(model, callOptions, signal, onDelta);
  let stepText = "";
  const toolCalls: ParsedToolCall[] = [];
  const res = await model.doGenerate(callOptions);
  for (const part of res.content) {
    if (part.type === "text") stepText += part.text;
    else if (part.type === "tool-call")
      toolCalls.push(parseToolCall(part.toolCallId, part.toolName, part.input));
  }
  if (res.structuredOutputText !== undefined) stepText = res.structuredOutputText;
  return {
    stepText,
    toolCalls,
    usage: res.usage as AiSdkStepSummary["usage"],
    finishReason: normalizeFinishReason(res.finishReason),
    headers: res.response?.headers,
  };
}

async function runToolCalls(
  toolCalls: readonly ParsedToolCall[],
  tools: Record<string, AiSdkToolDef> | undefined,
  signal: AbortSignal,
) {
  const results: AiSdkStepSummary["toolResults"] = [];
  const failCall = (tc: ParsedToolCall, msg: string) => {
    results.push({
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      args: tc.args,
      result: msg,
      isError: true,
    });
    return {
      type: "tool-result" as const,
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      output: { type: "error-text" as const, value: msg },
    };
  };
  const parts = await Promise.all(
    toolCalls.map(async (tc) => {
      const def = tools?.[tc.toolName];
      if (!def) return failCall(tc, `Unknown tool: ${tc.toolName}`);
      if (tc.parseError) return failCall(tc, tc.parseError);
      try {
        const parsedArgs = def.inputSchema.parse(tc.args);
        const rawResult = await def.execute(parsedArgs);
        results.push({
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          args: parsedArgs,
          result: rawResult,
          isError: false,
        });
        const output = def.toModelOutput
          ? def.toModelOutput(rawResult)
          : typeof rawResult === "string"
            ? { type: "text" as const, value: rawResult }
            : { type: "json" as const, value: (rawResult ?? null) as never };
        return {
          type: "tool-result" as const,
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          output: output as never,
        };
      } catch (cause) {
        if (signal.aborted) throw cause;
        return failCall(tc, cause instanceof Error ? cause.message : String(cause));
      }
    }),
  );
  return { parts, results };
}

function parseStructuredLoopOutput(finalText: string, schema: z.ZodType, truncated: boolean) {
  const trimmed = finalText.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/i.exec(trimmed);
  let parsed: unknown;
  try {
    parsed = JSON.parse((fenced?.[1] ?? trimmed).trim());
  } catch (cause) {
    throw Object.assign(
      new Error(truncated ? "Structured output truncated" : "Structured output is not valid JSON", {
        cause,
      }),
      {
        id: truncated
          ? "STRUCTURED_OUTPUT_TRUNCATED"
          : "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
      },
    );
  }
  const checked = schema.safeParse(parsed);
  if (checked.success) return checked.data;
  if (truncated)
    throw Object.assign(new Error("Structured output truncated", { cause: checked.error }), {
      id: "STRUCTURED_OUTPUT_TRUNCATED",
    });
  throw checked.error;
}

function toCleanJsonSchema(schema: z.ZodType, io?: "input") {
  const out = z.toJSONSchema(schema, io ? { io } : undefined) as Record<string, unknown>;
  delete out["$schema"];
  return out;
}

function buildStepCallOptions(
  prompt: AiSdkPrompt,
  toolEntries: Array<[string, AiSdkToolDef]>,
  stepConfig: { activeTools?: string[]; toolChoice?: "auto" | "none" | "required" } | undefined,
  jsonOutputSchema: Record<string, unknown> | undefined,
  options: {
    maxOutputTokens?: number;
    providerOptions?: Record<string, Record<string, unknown>>;
    abortSignal: AbortSignal;
  },
): AiSdkCallOptions {
  const activeSet = stepConfig?.activeTools ? new Set(stepConfig.activeTools) : undefined;
  const activeToolDefs = toolEntries
    .filter(([name]) => !activeSet || activeSet.has(name))
    .map(([name, def]) => ({
      type: "function" as const,
      name,
      description: def.description,
      inputSchema: toCleanJsonSchema(def.inputSchema, "input") as never,
    }));
  return {
    prompt,
    ...(activeToolDefs.length
      ? { tools: activeToolDefs, toolChoice: { type: stepConfig?.toolChoice ?? "auto" } }
      : {}),
    ...(jsonOutputSchema && (stepConfig?.toolChoice === "none" || !activeToolDefs.length)
      ? {
          responseFormat: {
            type: "json" as const,
            schema: jsonOutputSchema as never,
            name: "response",
          },
        }
      : {}),
    ...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
    ...(options.providerOptions ? { providerOptions: options.providerOptions as never } : {}),
    abortSignal: options.abortSignal,
  };
}

export async function runAiSdkLoop(options: {
  model: AiSdkLanguageModel;
  system: string;
  prompt?: string;
  messages?: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  tools?: Record<string, AiSdkToolDef>;
  outputSchema?: z.ZodType;
  maxSteps: number;
  maxOutputTokens?: number;
  stream?: boolean;
  abortSignal: AbortSignal;
  providerOptions?: Record<string, Record<string, unknown>>;
  preparePrompt?: (messages: AiSdkPrompt) => Promise<AiSdkPrompt> | AiSdkPrompt;
  prepareStep?: (args: {
    stepNumber: number;
    messages: AiSdkPrompt;
    systemMessages: readonly unknown[];
  }) => Promise<{ activeTools?: string[]; toolChoice?: "auto" | "none" | "required" } | undefined>;
  onStepFinish?: (step: AiSdkStepSummary) => Promise<void> | void;
  onDelta?: (chunk: string) => void;
  onText?: (text: string) => Promise<void> | void;
}): Promise<{ text: string; object: unknown; steps: AiSdkStepSummary[] }> {
  const toolEntries = Object.entries(options.tools ?? {});
  const jsonOutputSchema = options.outputSchema
    ? toCleanJsonSchema(options.outputSchema)
    : undefined;
  const systemText = jsonOutputSchema
    ? `${options.system}\n\nRespond with a single valid JSON object matching this schema:\n${JSON.stringify(jsonOutputSchema)}`
    : options.system;
  const initialMessages: AiSdkMessage[] = options.messages
    ? options.messages.map((m) => ({
        role: m.role,
        content: [{ type: "text" as const, text: m.content }],
      }))
    : [{ role: "user", content: [{ type: "text", text: options.prompt ?? "" }] }];
  const messages: AiSdkMessage[] = [{ role: "system", content: systemText }, ...initialMessages];
  const steps: AiSdkStepSummary[] = [];
  let finalText = "";

  for (let stepNumber = 0; stepNumber < options.maxSteps; stepNumber++) {
    options.abortSignal.throwIfAborted();
    const preparedMessages = options.preparePrompt
      ? await options.preparePrompt(messages)
      : messages;
    const stepConfig =
      (await options.prepareStep?.({
        stepNumber,
        messages: preparedMessages,
        systemMessages: [],
      })) ?? undefined;
    const callOptions = buildStepCallOptions(
      preparedMessages,
      toolEntries,
      stepConfig,
      jsonOutputSchema,
      options,
    );
    const step = await invokeModelStep(
      options.model,
      callOptions,
      Boolean(options.stream || options.onDelta),
      options.abortSignal,
      options.onDelta,
    );
    const assistantParts = [
      ...(step.stepText ? [{ type: "text" as const, text: step.stepText }] : []),
      ...step.toolCalls.map((tc) => ({
        type: "tool-call" as const,
        toolCallId: tc.toolCallId,
        toolName: tc.toolName,
        input: tc.args,
      })),
    ];
    if (assistantParts.length)
      messages.push({ role: "assistant", content: assistantParts as never });
    const { parts: toolParts, results: toolResults } = step.toolCalls.length
      ? await runToolCalls(step.toolCalls, options.tools, options.abortSignal)
      : { parts: [], results: [] };
    if (toolParts.length) messages.push({ role: "tool", content: toolParts as never });

    const summary: AiSdkStepSummary = {
      usage: step.usage,
      finishReason: step.finishReason,
      headers: step.headers,
      toolCalls: step.toolCalls.map(({ toolCallId, toolName, args }) => ({
        toolCallId,
        toolName,
        args,
      })),
      toolResults,
    };
    steps.push(summary);
    await options.onStepFinish?.(summary);
    if (step.toolCalls.length === 0) {
      finalText = step.stepText;
      break;
    }
  }

  const object = options.outputSchema
    ? parseStructuredLoopOutput(
        finalText,
        options.outputSchema,
        steps.at(-1)?.finishReason === "length",
      )
    : undefined;
  if (options.onText && finalText) await options.onText(finalText);
  return { text: finalText, object, steps };
}

export function nativeInputSize(input: {
  messages: readonly unknown[];
  systemMessages: readonly unknown[];
  maxMediaBytes?: number;
}) {
  let mediaBytes = 0;
  const serialized = JSON.stringify(
    [input.systemMessages, input.messages],
    (_key, value: unknown) => {
      if (!value || typeof value !== "object" || !input.maxMediaBytes) return value;
      const part = value as Record<string, unknown>;
      const isImage =
        part["type"] === "image-data" ||
        part["type"] === "image" ||
        (part["type"] === "file" &&
          typeof part["mediaType"] === "string" &&
          part["mediaType"].startsWith("image/"));
      if (!isImage) return value;
      const media = part["data"] ?? part["image"];
      const bytes =
        typeof media === "string" &&
        /^(?:data:image\/[a-z+.-]+;base64,)?[A-Za-z0-9+/=\r\n]+$/.test(media)
          ? Math.ceil((media.replace(/^data:[^,]+,/, "").length * 3) / 4)
          : media instanceof Uint8Array
            ? media.byteLength
            : undefined;
      if (bytes === undefined) return value;
      mediaBytes += bytes;
      return {
        ...part,
        ...(part["data"] ? { data: "[bounded image]" } : { image: "[bounded image]" }),
      };
    },
  );
  return { textBytes: Buffer.byteLength(serialized), mediaBytes };
}

export function nativeStepGuard(input: {
  signal: AbortSignal;
  maxInputBytes: number;
  maxMediaBytes?: number;
  requests?: { remaining: number };
}) {
  return async (step: { messages: readonly unknown[]; systemMessages: readonly unknown[] }) => {
    input.signal.throwIfAborted();
    const size = nativeInputSize({
      messages: step.messages,
      systemMessages: step.systemMessages,
      ...(input.maxMediaBytes ? { maxMediaBytes: input.maxMediaBytes } : {}),
    });
    if (size.textBytes > input.maxInputBytes || size.mediaBytes > (input.maxMediaBytes ?? 0))
      throw new ModelExecutionBoundError("input");
    if (input.requests) {
      if (input.requests.remaining <= 0) throw new ModelExecutionBoundError("requests");
      input.requests.remaining--;
    }
  };
}

// A definite provider refusal proves no useful result was accepted. A 5xx,
// lost connection or timeout may have consumed inference and stays uncertain.
export function knownModelRejection(cause: unknown) {
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const record = current as Record<string, unknown>;
    if (record["name"] === "ModelExecutionBoundError") return true;
    const status = record["statusCode"] ?? record["status"];
    if (typeof status === "number" && [400, 401, 403, 404, 413, 422, 429].includes(status))
      return true;
    current = record["cause"];
  }
  return false;
}
