import {
  AIError,
  ai,
  type LanguageModel,
  type Message,
  type ToolResultPart,
  tool,
  type Usage,
} from "@opencode/ai";
import { z } from "zod";

export class ModelExecutionBoundError extends Error {
  constructor(bound: "input" | "requests") {
    super(`Model ${bound} bound reached. No additional provider request was started.`);
    this.name = "ModelExecutionBoundError";
  }
}

function walkCauseChain<T>(
  cause: unknown,
  match: (node: unknown, rec: Record<string, unknown>) => T | undefined,
): T | undefined {
  for (let i = 0, cur = cause; i < 8 && cur && typeof cur === "object"; i++) {
    const rec = cur as Record<string, unknown>;
    const hit = match(cur, rec);
    if (hit !== undefined) return hit;
    cur = rec["cause"];
  }
  return undefined;
}

export const modelExecutionBound = (cause: unknown) =>
  walkCauseChain<"input" | "requests">(cause, (_n, r) => {
    if (r["name"] !== "ModelExecutionBoundError" || typeof r["message"] !== "string") return;
    if (r["message"].startsWith("Model input bound reached.")) return "input";
    if (r["message"].startsWith("Model requests bound reached.")) return "requests";
  });

export type ModelPrompt = Array<Message | Message.Input>;
export type ModelToolDef = {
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
export type ModelStepSummary = {
  usage: Usage | { raw?: unknown; inputTokens?: unknown; outputTokens?: unknown };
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

type ParsedCall = { toolCallId: string; toolName: string; args: unknown; parseError?: string };

const cleanSchema = (schema: z.ZodType, io?: "input") => {
  const out = z.toJSONSchema(schema, io ? { io } : undefined) as Record<string, unknown>;
  delete out["$schema"];
  return out;
};

const toResultValue = (
  raw: unknown,
  map: ModelToolDef["toModelOutput"],
): ToolResultPart["result"] =>
  map
    ? {
        type: "content",
        value: map(raw).value.map((p) =>
          p.type === "image-data"
            ? {
                type: "file" as const,
                uri: `data:${p.mediaType};base64,${p.data}`,
                mime: p.mediaType,
              }
            : { type: "text" as const, text: p.text },
        ),
      }
    : typeof raw === "string"
      ? { type: "text", value: raw }
      : { type: "json", value: raw ?? null };

async function runToolCalls(
  calls: readonly ParsedCall[],
  tools: Record<string, ModelToolDef> | undefined,
  signal: AbortSignal,
) {
  const results: ModelStepSummary["toolResults"] = [];
  const fail = (tc: ParsedCall, msg: string): ToolResultPart => {
    results.push({ ...tc, result: msg, isError: true });
    return {
      type: "tool-result",
      id: tc.toolCallId,
      name: tc.toolName,
      result: { type: "error", value: msg },
    };
  };
  const parts = await Promise.all(
    calls.map(async (tc): Promise<ToolResultPart> => {
      const def = tools?.[tc.toolName];
      if (!def) return fail(tc, `Unknown tool: ${tc.toolName}`);
      if (tc.parseError) return fail(tc, tc.parseError);
      try {
        const args = def.inputSchema.parse(tc.args);
        const raw = await def.execute(args);
        results.push({
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          args,
          result: raw,
          isError: false,
        });
        return {
          type: "tool-result",
          id: tc.toolCallId,
          name: tc.toolName,
          result: toResultValue(raw, def.toModelOutput),
        };
      } catch (cause) {
        if (signal.aborted) throw cause;
        return fail(tc, cause instanceof Error ? cause.message : String(cause));
      }
    }),
  );
  return { parts, results };
}

function parseStructured(text: string, schema: z.ZodType, truncated: boolean) {
  const s = text.trim();
  const tagged = (msg: string, id: string, cause: unknown) =>
    Object.assign(new Error(msg, { cause }), { id });
  let parsed: unknown;
  try {
    try {
      parsed = JSON.parse(s);
    } catch {
      const fenced = /```(?:json)?\s*\n([\s\S]*?)\n?```/i.exec(s)?.[1]?.trim();
      const [a, b] = [s.indexOf("{"), s.lastIndexOf("}")];
      const raw = fenced ?? (a >= 0 && b > a ? s.slice(a, b + 1) : null);
      if (!raw) throw new SyntaxError("Structured output is not valid JSON");
      parsed = JSON.parse(raw);
    }
  } catch (cause) {
    throw tagged(
      truncated ? "Structured output truncated" : "Structured output is not valid JSON",
      truncated ? "STRUCTURED_OUTPUT_TRUNCATED" : "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
      cause,
    );
  }
  const checked = schema.safeParse(parsed);
  if (checked.success) return checked.data;
  if (truncated)
    throw tagged("Structured output truncated", "STRUCTURED_OUTPUT_TRUNCATED", checked.error);
  throw checked.error;
}

async function streamStep(p: {
  model: LanguageModel;
  system: string;
  messages: ModelPrompt;
  tools: ReturnType<typeof tool>[];
  toolChoice?: "auto" | "none" | "required" | undefined;
  maxOutputTokens?: number | undefined;
  affinity?: string | undefined;
  signal: AbortSignal;
  onDelta?: ((chunk: string) => void) | undefined;
}) {
  let stepText = "";
  let finishReason = "unknown";
  let usage: Usage | undefined;
  let assistantMessage: Message | undefined;
  let headers: Record<string, string> | undefined;
  const toolCalls: ParsedCall[] = [];
  const seen = new Set<string>();
  const events = ai.stream(
    {
      model: p.model,
      system: p.system,
      messages: p.messages,
      ...(p.tools.length ? { tools: p.tools, toolChoice: p.toolChoice ?? "auto" } : {}),
      ...(p.maxOutputTokens !== undefined ? { maxTokens: p.maxOutputTokens } : {}),
      ...(p.affinity ? { affinity: p.affinity } : {}),
    },
    {
      signal: p.signal,
      middleware: async (req, next) => {
        const res = await next(req);
        headers = Object.fromEntries(res.headers.entries());
        return res;
      },
    },
  );
  for await (const ev of events) {
    p.signal.throwIfAborted();
    if (ev.type === "text-delta" && ev.text) {
      stepText += ev.text;
      p.onDelta?.(ev.text);
    } else if (ev.type === "tool-input-error") {
      seen.add(ev.id);
      toolCalls.push({
        toolCallId: ev.id,
        toolName: ev.name,
        args: {},
        parseError: `Invalid JSON arguments for tool call: ${ev.raw.slice(0, 200)}`,
      });
    } else if (ev.type === "tool-call" && !seen.has(ev.id)) {
      seen.add(ev.id);
      toolCalls.push({ toolCallId: ev.id, toolName: ev.name, args: ev.input ?? {} });
    } else if (ev.type === "finish") {
      usage = ev.usage;
      finishReason = ev.reason;
      assistantMessage = ev.message;
    }
  }
  if (assistantMessage && !stepText)
    stepText = assistantMessage.content
      .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("");
  return { stepText, toolCalls, usage, finishReason, assistantMessage, headers };
}

function recordAssistantMessage(
  messages: ModelPrompt,
  step: Awaited<ReturnType<typeof streamStep>>,
  toolParts: ToolResultPart[],
) {
  if (step.assistantMessage) messages.push(step.assistantMessage);
  else if (step.stepText || step.toolCalls.length)
    messages.push({
      role: "assistant",
      content: [
        ...(step.stepText ? [{ type: "text" as const, text: step.stepText }] : []),
        ...step.toolCalls.map((tc) => ({
          type: "tool-call" as const,
          id: tc.toolCallId,
          name: tc.toolName,
          input: tc.args,
        })),
      ],
    });
  if (toolParts.length) messages.push({ role: "tool", content: toolParts });
}

export async function runModelLoop(options: {
  model: LanguageModel;
  system: string;
  prompt?: string;
  messages?: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  tools?: Record<string, ModelToolDef>;
  outputSchema?: z.ZodType;
  repairStructuredOutput?: boolean;
  maxSteps: number;
  maxOutputTokens?: number;
  affinity?: string;
  abortSignal: AbortSignal;
  preparePrompt?: (messages: ModelPrompt) => Promise<ModelPrompt> | ModelPrompt;
  prepareStep?: (args: {
    stepNumber: number;
    messages: ModelPrompt;
    systemMessages: readonly unknown[];
  }) => Promise<{ activeTools?: string[]; toolChoice?: "auto" | "none" | "required" } | undefined>;
  onStepFinish?: (step: ModelStepSummary) => Promise<void> | void;
  onDelta?: (chunk: string) => void;
}): Promise<{ text: string; object: unknown; steps: ModelStepSummary[] }> {
  const toolEntries = Object.entries(options.tools ?? {});
  const systemText = options.outputSchema
    ? `${options.system}\n\nRespond with a single valid JSON object matching this schema:\n${JSON.stringify(cleanSchema(options.outputSchema))}`
    : options.system;
  const messages: ModelPrompt = options.messages
    ? options.messages.map((m) => ({ role: m.role, content: [{ type: "text", text: m.content }] }))
    : [{ role: "user", content: [{ type: "text", text: options.prompt ?? "" }] }];
  const steps: ModelStepSummary[] = [];
  let finalText = "";

  async function executeStep(stepNumber: number, allowTools: boolean) {
    const prepared = options.preparePrompt ? await options.preparePrompt(messages) : messages;
    const cfg = await options.prepareStep?.({
      stepNumber,
      messages: prepared,
      systemMessages: [systemText],
    });
    const active = cfg?.activeTools ? new Set(cfg.activeTools) : undefined;
    const activeTools = allowTools
      ? toolEntries
          .filter(([name]) => !active || active.has(name))
          .map(([name, def]) =>
            tool({
              name,
              description: def.description,
              input: cleanSchema(def.inputSchema, "input"),
            }),
          )
      : [];
    const step = await streamStep({
      model: options.model,
      system: systemText,
      messages: prepared,
      tools: activeTools,
      toolChoice: allowTools ? cfg?.toolChoice : "none",
      maxOutputTokens: options.maxOutputTokens,
      affinity: options.affinity,
      signal: options.abortSignal,
      onDelta: options.onDelta,
    });
    const { parts, results } =
      allowTools && step.toolCalls.length
        ? await runToolCalls(step.toolCalls, options.tools, options.abortSignal)
        : { parts: [], results: [] };
    if (allowTools) recordAssistantMessage(messages, step, parts);
    const summary: ModelStepSummary = {
      usage: step.usage ?? {},
      finishReason: step.finishReason,
      headers: step.headers,
      toolCalls: allowTools
        ? step.toolCalls.map(({ toolCallId, toolName, args }) => ({ toolCallId, toolName, args }))
        : [],
      toolResults: results,
    };
    steps.push(summary);
    await options.onStepFinish?.(summary);
    return step;
  }

  for (let i = 0; i < options.maxSteps; i++) {
    options.abortSignal.throwIfAborted();
    const step = await executeStep(i, true);
    if (!step.toolCalls.length) {
      finalText = step.stepText;
      break;
    }
  }

  if (!options.outputSchema) return { text: finalText, object: undefined, steps };
  const truncated = steps.at(-1)?.finishReason === "length";
  try {
    return {
      text: finalText,
      object: parseStructured(finalText, options.outputSchema, truncated),
      steps,
    };
  } catch (err) {
    if (
      !options.repairStructuredOutput ||
      truncated ||
      options.abortSignal.aborted ||
      steps.length >= options.maxSteps
    )
      throw err;
    const issue =
      err instanceof z.ZodError
        ? err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
        : err instanceof Error
          ? err.message
          : "Invalid JSON";
    messages.push({
      role: "user",
      content: [
        {
          type: "text",
          text: `Your previous response did not match the required JSON schema (${issue.slice(0, 400)}). Return ONLY a single valid JSON object matching the schema, with no prose or markdown fences.`,
        },
      ],
    });
    const repair = await executeStep(steps.length, false);
    return {
      text: repair.stepText,
      object: parseStructured(
        repair.stepText,
        options.outputSchema,
        repair.finishReason === "length",
      ),
      steps,
    };
  }
}

const isImageField = (p: Record<string, unknown>, k: string, raw: unknown) =>
  (p["type"] === "file" &&
    typeof p["mime"] === "string" &&
    p["mime"].startsWith("image/") &&
    k === "uri" &&
    typeof raw === "string" &&
    raw.startsWith("data:")) ||
  ((k === "data" || k === "image") &&
    (p["type"] === "image-data" ||
      p["type"] === "image" ||
      (p["type"] === "file" &&
        typeof p["mediaType"] === "string" &&
        p["mediaType"].startsWith("image/"))));

export function nativeInputSize(input: {
  messages: readonly unknown[];
  systemMessages: readonly unknown[];
  maxMediaBytes?: number;
}) {
  let [mediaBytes, extraBytes] = [0, 0];
  const countMedia = Boolean(input.maxMediaBytes);
  const serialized = JSON.stringify([input.systemMessages, input.messages], function (key, value) {
    const raw = this && typeof this === "object" ? (this as Record<string, unknown>)[key] : value;
    if (
      countMedia &&
      this &&
      typeof this === "object" &&
      isImageField(this as Record<string, unknown>, key, raw)
    ) {
      if (raw instanceof Uint8Array) mediaBytes += raw.byteLength;
      else if (typeof raw === "string") {
        const comma = raw.startsWith("data:") ? raw.indexOf(",") : -1;
        mediaBytes += Math.ceil(((comma >= 0 ? raw.length - comma - 1 : raw.length) * 3) / 4);
      }
      return "";
    }
    if (raw instanceof Uint8Array) {
      extraBytes += raw.byteLength;
      return "";
    }
    return value;
  });
  return { textBytes: Buffer.byteLength(serialized ?? "") + extraBytes, mediaBytes };
}

const REJECT_STATUSES = [400, 401, 403, 404, 413, 422, 429];
const REJECT_TAGS = [
  "InvalidRequestError",
  "AuthenticationError",
  "RateLimitError",
  "QuotaExceededError",
  "ContentPolicyError",
];

export const knownModelRejection = (cause: unknown) =>
  Boolean(
    walkCauseChain<boolean>(cause, (node, rec) => {
      if (node instanceof AIError) {
        const st = "status" in node.reason ? node.reason.status : undefined;
        if (
          (typeof st === "number" && REJECT_STATUSES.includes(st)) ||
          REJECT_TAGS.includes(node.reason._tag)
        )
          return true;
      }
      if (rec["name"] === "ModelExecutionBoundError") return true;
      const st = rec["statusCode"] ?? rec["status"];
      return typeof st === "number" && REJECT_STATUSES.includes(st) ? true : undefined;
    }),
  );
