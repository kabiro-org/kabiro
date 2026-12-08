import { Agent } from "@mastra/core/agent";
import { createScorer } from "@mastra/core/evals";
import type { LearningResult } from "#domain/conversation/learning";
import { getKabiroMastraRuntime } from "../mastra/api";
import { nativeAgentPolicy, nativeStepGuard } from "../models/execution-policy";
import { modelProviderOptions, nativeModel } from "../models/native";
import { createMastraUsage } from "../../platform/usage/api";
import { type WorkReviewInput, workReviewInstructions } from "./judge-contract";
import { createWorkReviewOutput } from "./judge-output";

export function createWorkReviewScorer() {
  return createScorer<WorkReviewInput, LearningResult>({
    id: "kabiro-work-review-scorer",
    name: "Kabiro Work Review",
    description:
      "Grades admitted work cases against Kabiro's fulfillment, verification and rework rubric.",
  })
    .analyze(async ({ run }) => {
      const input = run.input;
      if (!input) throw new Error("Work review scorer requires input");
      const output = createWorkReviewOutput(input.cases);
      const signal = AbortSignal.any([input.signal, AbortSignal.timeout(90_000)]);
      const usage = createMastraUsage(input.usage, input.connection.provider ?? "openai", signal);
      const agent = new Agent({
        id: "kabiro-work-review",
        name: "Work review",
        model: await nativeModel(input.connection, input.modelId),
        durable: false,
        ...nativeAgentPolicy,
        instructions: workReviewInstructions,
      });
      const mastra = getKabiroMastraRuntime().createHost({ agents: { judge: agent } });
      await input.authorize();
      await usage.begin();
      let failed = true;
      try {
        const providerOptions = modelProviderOptions(input.connection, input.modelId);
        const response = await mastra
          .getAgent("judge")
          .generate(JSON.stringify({ cases: output.cases }), {
            abortSignal: signal,
            maxSteps: 1,
            prepareStep: nativeStepGuard({
              signal,
              authorize: input.authorize,
              maxInputBytes: 192 * 1024,
            }),
            modelSettings: { maxRetries: 0, maxOutputTokens: 6_000 },
            ...(providerOptions ? { providerOptions } : {}),
            structuredOutput: { schema: output.schema, jsonPromptInjection: "auto" },
            onStepFinish: (step) => usage.onStepFinish(step),
          });
        signal.throwIfAborted();
        if (response.error) throw response.error;
        const result = output.parse(response.object);
        await input.authorize();
        failed = false;
        return result;
      } finally {
        await usage.finish(failed);
      }
    })
    .generateScore(({ results }) => {
      const graded = results.analyzeStepResult.cases;
      if (!graded.length) return 1;
      const supported = graded.filter((item) => item.fulfillment === "supported").length;
      return supported / graded.length;
    });
}

export async function reviewWorkWithModel(input: WorkReviewInput): Promise<LearningResult> {
  const scorer = createWorkReviewScorer();
  getKabiroMastraRuntime().createHost({ scorers: { workReview: scorer } });
  const runResult = await scorer.run({ input, output: undefined as unknown as LearningResult });
  if (!runResult.analyzeStepResult)
    throw new Error("Work review scorer did not produce a structured verdict");
  return runResult.analyzeStepResult;
}
