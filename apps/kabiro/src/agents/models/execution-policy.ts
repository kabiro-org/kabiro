import {
  AIError,
  ai,
  type LanguageModel,
  Message,
  type StreamEvent,
  type ToolInput,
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

function walkCause<T>(
  cause: unknown,
  match: (node: unknown, rec: Record<string, unknown>) => T | undefined,
): T | undefined {
  for (let i = 0, cur = cause; i < 8 && cur && typeof cur === "object"; i++) {
    const hit = match(cur, cur as Record<string, unknown>);
    if (hit !== undefined) return hit;
    cur = (cur as Record<string, unknown>)["cause"];
  }
  return undefined;
}

export const modelExecutionBound = (cause: unknown) =>
  walkCause<"input" | "requests">(cause, (_n, r) => {
    if (r["name"] !== "ModelExecutionBoundError" || typeof r["message"] !== "string") return;
    if (r["message"].startsWith("Model input bound reached.")) return "input";
    if (r["message"].startsWith("Model requests bound reached.")) return "requests";
  });

export type ModelPrompt = Array<Message | Message.Input>;
export type ModelToolDef = {
  description: string;
  inputSchema: z.ZodType;
  execute: (args: unknown) => Promise<unknown>;
  toModelOutput?: (
    raw: unknown,
  ) => readonly ({ type: "text"; text: string } | { type: "file"; uri: string; mime: string })[];
};
export type ModelStepSummary = {
  usage: Usage | { raw?: unknown; inputTokens?: unknown; outputTokens?: unknown };
  finishReason: string;
  toolCalls: Array<{ toolCallId: string; toolName: string; args: unknown }>;
  toolResults: Array<{ toolCallId: string; toolName: string; isError: boolean }>;
};

type StepCfg = {
  prepared: ModelPrompt;
  activeTools?: string[] | undefined;
  key: string;
  toolChoice: "auto" | "none" | "required";
};
type LoopOptions = {
  model: LanguageModel;
  system: string;
  prompt?: string;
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
};

const toNativeTools = (defs: Record<string, ModelToolDef> | undefined, active?: Set<string>) =>
  Object.entries(defs ?? {})
    .filter(([name]) => !active || active.has(name))
    .map(([name, def]) => {
      const base = {
        name,
        description: def.description,
        input: def.inputSchema as ToolInput,
        execute: (args: unknown) => def.execute(args),
      };
      const map = def.toModelOutput;
      return map ? tool({ ...base, toModelOutput: ({ output }) => map(output) }) : tool(base);
    });

function parseStructured(text: string, schema: z.ZodType, truncated: boolean) {
  const s = text.trim();
  const fail = (id: string, cause: unknown) =>
    Object.assign(
      new Error(
        id === "STRUCTURED_OUTPUT_TRUNCATED"
          ? "Structured output truncated"
          : "Structured output is not valid JSON",
        { cause },
      ),
      { id },
    );
  let parsed: unknown;
  try {
    const fenced = /```(?:json)?\s*\n([\s\S]*?)\n?```/i.exec(s)?.[1]?.trim();
    const [a, b] = [s.indexOf("{"), s.lastIndexOf("}")];
    parsed = JSON.parse(
      s.startsWith("{") ? s : (fenced ?? (a >= 0 && b > a ? s.slice(a, b + 1) : s)),
    );
  } catch (cause) {
    throw fail(
      truncated ? "STRUCTURED_OUTPUT_TRUNCATED" : "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
      cause,
    );
  }
  const checked = schema.safeParse(parsed);
  if (checked.success) return checked.data;
  if (truncated) throw fail("STRUCTURED_OUTPUT_TRUNCATED", checked.error);
  throw checked.error;
}

function createStepFold(
  messages: ModelPrompt,
  steps: ModelStepSummary[],
  onStepFinish?: LoopOptions["onStepFinish"],
  onDelta?: LoopOptions["onDelta"],
) {
  let [text, reason, finalText] = ["", "unknown", ""];
  let [expected, flushed, finished] = [0, false, false];
  let usage: Usage | undefined;
  let calls: Array<{ type: "tool-call"; id: string; name: string; input: unknown }> = [];
  let results: ModelStepSummary["toolResults"] = [];
  let toolMsgs: Message[] = [];
  let finishMsg: Message | undefined;

  const flush = async () => {
    if (flushed) return;
    flushed = true;
    const asst =
      finishMsg ??
      (text || calls.length
        ? Message.assistant([...(text ? [{ type: "text" as const, text }] : []), ...calls])
        : undefined);
    if (asst) messages.push(asst);
    messages.push(...toolMsgs);
    const summary: ModelStepSummary = {
      usage: usage ?? {},
      finishReason: reason,
      toolCalls: calls.map((c) => ({ toolCallId: c.id, toolName: c.name, args: c.input })),
      toolResults: results,
    };
    steps.push(summary);
    await onStepFinish?.(summary);
  };

  return {
    done: () => finished,
    text: () => finalText,
    async onEvent(ev: StreamEvent) {
      switch (ev.type) {
        case "step-start":
          [text, reason, usage, finishMsg] = ["", "unknown", undefined, undefined];
          [calls, results, toolMsgs, expected, flushed] = [[], [], [], 0, false];
          return;
        case "text-delta":
          if (ev.text) {
            text += ev.text;
            onDelta?.(ev.text);
          }
          return;
        case "tool-call":
        case "tool-input-error":
          calls.push({
            type: "tool-call",
            id: ev.id,
            name: ev.name,
            input: ev.type === "tool-call" ? (ev.input ?? {}) : {},
          });
          return;
        case "step-finish":
          [usage, reason, expected] = [
            ev.usage,
            ev.reason,
            ev.reason === "length" ? 0 : calls.length,
          ];
          return;
        case "tool-result":
          results.push({
            toolCallId: ev.id,
            toolName: ev.name,
            isError: ev.result.type === "error",
          });
          toolMsgs.push(Message.tool({ id: ev.id, name: ev.name, result: ev.result }));
          if (expected > 0 && results.length >= expected) await flush();
          return;
        case "finish":
          finishMsg = ev.message;
          finalText = text || (ev.message ? Message.text(ev.message) : "");
          await flush();
          finished = true;
      }
    },
  };
}

async function resolveStructured(
  options: LoopOptions,
  system: string,
  messages: ModelPrompt,
  steps: ModelStepSummary[],
  finalText: string,
) {
  const schema = options.outputSchema;
  if (!schema) return { text: finalText, object: undefined, steps };
  const truncated = steps.at(-1)?.finishReason === "length";
  try {
    return { text: finalText, object: parseStructured(finalText, schema, truncated), steps };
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
    messages.push(
      Message.user(
        `Your previous response did not match the required JSON schema (${issue.slice(0, 400)}). Return ONLY a single valid JSON object matching the schema, with no prose or markdown fences.`,
      ),
    );
    const rep = await ai.generate(
      {
        model: options.model,
        system,
        messages: options.preparePrompt ? await options.preparePrompt(messages) : messages,
        ...(options.maxOutputTokens !== undefined ? { maxTokens: options.maxOutputTokens } : {}),
        ...(options.affinity ? { affinity: options.affinity } : {}),
      },
      { signal: options.abortSignal },
    );
    const step: ModelStepSummary = {
      usage: rep.usage ?? {},
      finishReason: rep.finish.reason,
      toolCalls: [],
      toolResults: [],
    };
    steps.push(step);
    await options.onStepFinish?.(step);
    const text = Message.text(rep.message);
    return { text, object: parseStructured(text, schema, step.finishReason === "length"), steps };
  }
}

export async function runModelLoop(
  options: LoopOptions,
): Promise<{ text: string; object: unknown; steps: ModelStepSummary[] }> {
  const schemaObj = options.outputSchema
    ? (({ $schema: _, ...rest }) => rest)(
        z.toJSONSchema(options.outputSchema) as Record<string, unknown>,
      )
    : undefined;
  const systemText = schemaObj
    ? `${options.system}\n\nRespond with a single valid JSON object matching this schema:\n${JSON.stringify(schemaObj)}`
    : options.system;
  const messages: ModelPrompt = [Message.user(options.prompt ?? "")];
  const steps: ModelStepSummary[] = [];
  let finalText = "";

  const prepareForStep = async (stepNumber: number): Promise<StepCfg> => {
    options.abortSignal.throwIfAborted();
    const prepared = options.preparePrompt ? await options.preparePrompt(messages) : messages;
    const cfg = await options.prepareStep?.({
      stepNumber,
      messages: prepared,
      systemMessages: [systemText],
    });
    return {
      prepared,
      activeTools: cfg?.activeTools,
      key: cfg?.activeTools ? [...cfg.activeTools].sort().join(",") : "*",
      toolChoice: cfg?.toolChoice ?? "auto",
    };
  };

  let nextCfg: StepCfg | undefined;
  while (steps.length < options.maxSteps) {
    const cfg = nextCfg ?? (await prepareForStep(steps.length));
    nextCfg = undefined;
    const activeTools = toNativeTools(
      options.tools,
      cfg.activeTools ? new Set(cfg.activeTools) : undefined,
    );
    const baseStep = steps.length;
    const fold = createStepFold(messages, steps, options.onStepFinish, options.onDelta);
    let [reqIndex, mwError]: [number, unknown] = [0, undefined];
    const events = ai.loop(
      {
        model: options.model,
        system: systemText,
        messages: cfg.prepared,
        tools: activeTools,
        ...(activeTools.length ? { toolChoice: cfg.toolChoice } : {}),
        ...(options.maxOutputTokens !== undefined ? { maxTokens: options.maxOutputTokens } : {}),
        ...(options.affinity ? { affinity: options.affinity } : {}),
        until: ({ steps: done }) => baseStep + done.length >= options.maxSteps,
      },
      {
        signal: options.abortSignal,
        middleware: async (req, next) => {
          if (reqIndex++ > 0 && (options.preparePrompt || options.prepareStep)) {
            const up = await prepareForStep(steps.length).catch((err) => {
              mwError = err;
              throw err;
            });
            const loopChoice = cfg.toolChoice === "required" ? "auto" : cfg.toolChoice;
            if (up.prepared !== messages || up.key !== cfg.key || up.toolChoice !== loopChoice) {
              nextCfg = up;
              throw new Error("segment-pause");
            }
          }
          return next(req);
        },
      },
    );
    try {
      for await (const ev of events) {
        options.abortSignal.throwIfAborted();
        await fold.onEvent(ev);
      }
    } catch (err) {
      if (nextCfg) continue;
      if (mwError !== undefined) throw mwError;
      throw err;
    }
    finalText = fold.text();
    if (fold.done()) break;
  }

  return resolveStructured(options, systemText, messages, steps, finalText);
}

const isImageField = (p: Record<string, unknown>, k: string, raw: unknown) =>
  (p["type"] === "file" &&
    String(p["mime"]).startsWith("image/") &&
    k === "uri" &&
    typeof raw === "string" &&
    raw.startsWith("data:")) ||
  ((k === "data" || k === "image") &&
    (p["type"] === "image-data" ||
      p["type"] === "image" ||
      (p["type"] === "file" && String(p["mediaType"]).startsWith("image/"))));

export function nativeInputSize(input: {
  messages: readonly unknown[];
  systemMessages: readonly unknown[];
  maxMediaBytes?: number;
}) {
  let [mediaBytes, extraBytes] = [0, 0];
  const serialized = JSON.stringify([input.systemMessages, input.messages], function (key, value) {
    const raw = this && typeof this === "object" ? (this as Record<string, unknown>)[key] : value;
    if (
      input.maxMediaBytes &&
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
  "InvalidRequest",
  "Authentication",
  "RateLimit",
  "QuotaExceeded",
  "ContentPolicy",
];

export const knownModelRejection = (cause: unknown) =>
  Boolean(
    walkCause<boolean>(cause, (node, rec) => {
      if (
        node instanceof AIError &&
        ((typeof node.status === "number" && REJECT_STATUSES.includes(node.status)) ||
          REJECT_TAGS.includes(node.reason._tag))
      )
        return true;
      if (rec["name"] === "ModelExecutionBoundError") return true;
      const st = rec["statusCode"] ?? rec["status"];
      return typeof st === "number" && REJECT_STATUSES.includes(st) ? true : undefined;
    }),
  );
