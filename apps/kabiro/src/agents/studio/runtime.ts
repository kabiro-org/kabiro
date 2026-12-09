import { Agent } from "@mastra/core/agent";
import { createScorer } from "@mastra/core/evals";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type {
  ProjectAgentChatMessage,
  ProjectAgentKnowledgeDoc,
  ProjectAgentRunStep,
  ProjectAgentSkill,
} from "#domain/project-agents";
import { getKabiroMastraRuntime } from "../mastra/api";
import { nativeAgentPolicy } from "../models/execution-policy";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import { modelProviderOptions, nativeModel } from "../models/native";

export type RuntimeToolBinding = {
  id: string;
  description: string;
  execute: (args: Record<string, unknown>) => Promise<string>;
};

export type ProjectAgentChatExecutionInput = {
  agentId: string;
  name: string;
  instructions: string;
  skills: readonly ProjectAgentSkill[];
  knowledgeDocs: readonly ProjectAgentKnowledgeDoc[];
  modelId: string;
  temperature: number | null;
  memoryEnabled: boolean;
  connection: ResolvedModelConnection;
  message: string;
  history: readonly ProjectAgentChatMessage[];
  tools?: readonly RuntimeToolBinding[] | undefined;
  signal?: AbortSignal | undefined;
  onDelta?: ((text: string) => void) | undefined;
  onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
};

export type ProjectAgentChatExecutionResult = {
  outputText: string;
  modelId: string;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  steps: ProjectAgentRunStep[];
};

function composeAgentSystemInstructions(input: {
  name: string;
  instructions: string;
  skills: readonly ProjectAgentSkill[];
  knowledgeDocs: readonly ProjectAgentKnowledgeDoc[];
}): string {
  const sections: string[] = [
    input.instructions.trim() || `You are ${input.name}, a helpful project agent.`,
  ];

  if (input.skills.length > 0) {
    sections.push(
      [
        "## Attached Skills",
        ...input.skills.map((skill) => `### ${skill.name}\n${skill.content.trim()}`),
      ].join("\n\n"),
    );
  }

  if (input.knowledgeDocs.length > 0) {
    sections.push(
      [
        "## Attached Knowledge Documents",
        "Use the following uploaded reference documents to ground your answers. Cite document names when relevant. Do not invent facts that contradict these documents.",
        ...input.knowledgeDocs.map(
          (doc) => `### Document: ${doc.name}\n${doc.content.trim().slice(0, 32_000)}`,
        ),
      ].join("\n\n"),
    );
  }

  return sections.join("\n\n");
}

function timeoutSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function previewText(value: unknown, max = 500): string {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

async function runStructuredMastraAgent<S extends z.ZodType>(params: {
  id: string;
  name: string;
  instructions: string;
  payload: unknown;
  schema: S;
  maxOutputTokens: number;
  modelId: string;
  connection: ResolvedModelConnection;
  signal: AbortSignal;
}): Promise<z.output<S>> {
  const agent = new Agent({
    id: params.id,
    name: params.name,
    model: await nativeModel(params.connection, params.modelId),
    durable: false,
    ...nativeAgentPolicy,
    instructions: params.instructions,
  });
  const mastra = getKabiroMastraRuntime().createHost({ agents: { target: agent } });
  const providerOptions = modelProviderOptions(params.connection, params.modelId);
  const response = await mastra.getAgent("target").generate(JSON.stringify(params.payload), {
    abortSignal: params.signal,
    maxSteps: 1,
    modelSettings: { maxRetries: 0, maxOutputTokens: params.maxOutputTokens },
    ...(providerOptions ? { providerOptions } : {}),
    structuredOutput: { schema: params.schema, jsonPromptInjection: "auto" },
  });
  if (response.error) throw response.error;
  return params.schema.parse(response.object);
}

export async function executeProjectAgentChat(
  input: ProjectAgentChatExecutionInput,
): Promise<ProjectAgentChatExecutionResult> {
  const startedAt = Date.now();
  const signal = timeoutSignal(input.signal, 90_000);
  const steps: ProjectAgentRunStep[] = [];
  const pushStep = (step: ProjectAgentRunStep) => {
    steps.push(step);
    input.onStep?.(step);
  };

  const mastraTools: Record<string, ReturnType<typeof createTool>> = {};
  for (const binding of input.tools ?? []) {
    const safeKey = binding.id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60);
    const kind = binding.id.startsWith("subagent_") ? "sub-agent" : "tool";
    mastraTools[safeKey] = createTool({
      id: safeKey,
      description: binding.description.slice(0, 500),
      inputSchema: z.record(z.string(), z.unknown()).describe("JSON arguments for the tool"),
      outputSchema: z.object({ result: z.string() }),
      execute: async (toolArgs) => {
        const stepStart = Date.now();
        try {
          const payload =
            toolArgs && typeof toolArgs === "object" ? (toolArgs as Record<string, unknown>) : {};
          const output = await binding.execute(payload);
          pushStep({
            id: crypto.randomUUID(),
            kind,
            name: binding.id,
            status: "ok",
            durationMs: Math.max(1, Date.now() - stepStart),
            inputPreview: previewText(payload, 300),
            outputPreview: previewText(output, 500),
          });
          return { result: output };
        } catch (cause) {
          const errorMessage = cause instanceof Error ? cause.message : String(cause);
          pushStep({
            id: crypto.randomUUID(),
            kind,
            name: binding.id,
            status: "error",
            durationMs: Math.max(1, Date.now() - stepStart),
            error: errorMessage.slice(0, 400),
          });
          return { result: `Error: ${errorMessage}` };
        }
      },
    });
  }

  const hasTools = Object.keys(mastraTools).length > 0;
  const agent = new Agent({
    id: `kabiro-project-agent-${input.agentId}`,
    name: input.name,
    model: await nativeModel(input.connection, input.modelId),
    durable: false,
    ...nativeAgentPolicy,
    instructions: composeAgentSystemInstructions(input),
    ...(hasTools ? { tools: mastraTools } : {}),
  });

  const mastra = getKabiroMastraRuntime().createHost({ agents: { target: agent } });
  const messages: Array<
    { role: "user"; content: string } | { role: "assistant"; content: string }
  > = [
    ...(input.memoryEnabled
      ? input.history.slice(-20).map((m) => ({
          role: m.role === "user" ? ("user" as const) : ("assistant" as const),
          content: m.content,
        }))
      : []),
    { role: "user", content: input.message },
  ];

  const providerOptions = modelProviderOptions(input.connection, input.modelId);
  const modelStepStart = Date.now();
  const runOptions = {
    abortSignal: signal,
    maxSteps: hasTools ? 6 : 1,
    modelSettings: {
      maxRetries: 0,
      maxOutputTokens: 4_000,
      ...(input.temperature !== null ? { temperature: input.temperature } : {}),
    },
    ...(providerOptions ? { providerOptions } : {}),
  };

  let outputText = "";
  let usage:
    | {
        inputTokens?: number;
        outputTokens?: number;
        promptTokens?: number;
        completionTokens?: number;
      }
    | undefined;

  if (input.onDelta) {
    const stream = await mastra.getAgent("target").stream(messages, runOptions);
    for await (const chunk of stream.textStream) {
      if (chunk) {
        outputText += chunk;
        input.onDelta(chunk);
      }
    }
    outputText = outputText.trim();
    usage = (await Promise.resolve(stream.usage).catch(() => undefined)) as typeof usage;
  } else {
    const response = await mastra.getAgent("target").generate(messages, runOptions);
    if (response.error) throw response.error;
    outputText = (response.text ?? "").trim();
    usage = response.usage as typeof usage;
  }

  const pickToken = (a?: number, b?: number) =>
    typeof a === "number" ? a : typeof b === "number" ? b : null;

  steps.push({
    id: crypto.randomUUID(),
    kind: "model",
    name: input.modelId,
    status: "ok",
    durationMs: Math.max(1, Date.now() - modelStepStart),
    inputPreview: previewText(input.message, 300),
    outputPreview: previewText(outputText, 500),
  });

  return {
    outputText,
    modelId: input.modelId,
    durationMs: Math.max(1, Date.now() - startedAt),
    inputTokens: pickToken(usage?.inputTokens, usage?.promptTokens),
    outputTokens: pickToken(usage?.outputTokens, usage?.completionTokens),
    steps,
  };
}

const evalVerdictSchema = z.object({
  pass: z.boolean(),
  score: z.number().min(0).max(1),
  reason: z.string().min(1).max(600),
});

export async function gradeAgentEvalResponse(input: {
  prompt: string;
  expected: string;
  actualOutput: string;
  modelId: string;
  connection: ResolvedModelConnection;
  signal?: AbortSignal | undefined;
}): Promise<{ pass: boolean; score: number; reason: string }> {
  const signal = timeoutSignal(input.signal, 45_000);
  const scorer = createScorer<{ prompt: string; expected: string }, { actualOutput: string }>({
    id: "kabiro-agent-eval-judge",
    name: "Kabiro Agent Eval Judge",
    description: "Evaluates whether an agent output fulfills expected criteria.",
  })
    .analyze(({ run }) =>
      runStructuredMastraAgent({
        id: "kabiro-agent-eval-judge-model",
        name: "Eval Judge",
        instructions:
          "You are a strict, fair QA evaluator. Compare the actual agent answer against the expected criteria. Return pass=true only if the actual answer clearly satisfies the expected requirement, score between 0.0 and 1.0, and a short 1-sentence reason in the same language as the prompt/expected criteria.",
        payload: {
          prompt: run.input?.prompt ?? input.prompt,
          expected: run.input?.expected ?? input.expected,
          actualOutput: run.output?.actualOutput ?? input.actualOutput,
        },
        schema: evalVerdictSchema,
        maxOutputTokens: 600,
        modelId: input.modelId,
        connection: input.connection,
        signal,
      }),
    )
    .generateScore(({ results }) => results.analyzeStepResult.score);

  getKabiroMastraRuntime().createHost({ scorers: { evalJudge: scorer } });
  const runResult = await scorer.run({
    input: { prompt: input.prompt, expected: input.expected },
    output: { actualOutput: input.actualOutput },
  });
  if (!runResult.analyzeStepResult) {
    throw new Error("Evaluation judge did not produce a verdict.");
  }
  return runResult.analyzeStepResult;
}

const generatedEvalSuiteSchema = z.object({
  cases: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(120),
        prompt: z.string().trim().min(1).max(2000),
        expected: z.string().trim().min(1).max(2000),
      }),
    )
    .min(2)
    .max(5),
});

export async function generateAgentEvalsWithModel(input: {
  name: string;
  description: string;
  instructions: string;
  skills: readonly ProjectAgentSkill[];
  knowledgeDocs: readonly ProjectAgentKnowledgeDoc[];
  existingEvalNames: readonly string[];
  modelId: string;
  connection: ResolvedModelConnection;
  signal?: AbortSignal | undefined;
}): Promise<Array<{ name: string; prompt: string; expected: string }>> {
  const result = await runStructuredMastraAgent({
    id: "kabiro-agent-eval-generator",
    name: "Eval Suite Generator",
    instructions:
      "You create concise, realistic QA evaluation test cases for an AI agent. Write 4 distinct test cases covering: (1) core happy path, (2) concrete detail from attached knowledge/skills, (3) boundary or escalation case, and (4) refusal/guardrail against inventing facts. Match the exact language (e.g., German or English) used in the agent's instructions. Do not duplicate existing test names.",
    payload: {
      agentName: input.name,
      description: input.description,
      instructions: input.instructions.slice(0, 8_000),
      skills: input.skills.map((s) => ({ name: s.name, content: s.content.slice(0, 1_500) })),
      knowledgeDocs: input.knowledgeDocs.map((d) => ({
        name: d.name,
        excerpt: d.content.slice(0, 3_000),
      })),
      existingEvalNames: input.existingEvalNames,
    },
    schema: generatedEvalSuiteSchema,
    maxOutputTokens: 2_000,
    modelId: input.modelId,
    connection: input.connection,
    signal: timeoutSignal(input.signal, 45_000),
  });
  return result.cases;
}
