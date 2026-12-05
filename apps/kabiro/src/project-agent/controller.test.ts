import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { installationPlanningConnection } from "../models/resolver";
import { projectAgentStructuredOutput } from "./controller";

test("reports an unconfigured model instead of inventing an interview response", async () => {
  const previousKey = process.env["KABIRO_MODEL_API_KEY"];
  const previousPlanningKey = process.env["KABIRO_PLANNING_MODEL_API_KEY"];
  delete process.env["KABIRO_MODEL_API_KEY"];
  delete process.env["KABIRO_PLANNING_MODEL_API_KEY"];
  try {
    expect(installationPlanningConnection).toThrow("The Planning model is not configured");
    try {
      installationPlanningConnection();
    } catch (cause) {
      expect(cause).toMatchObject({ code: "unavailable", status: 503 });
    }
  } finally {
    if (previousKey === undefined) delete process.env["KABIRO_MODEL_API_KEY"];
    else process.env["KABIRO_MODEL_API_KEY"] = previousKey;
    if (previousPlanningKey === undefined) delete process.env["KABIRO_PLANNING_MODEL_API_KEY"];
    else process.env["KABIRO_PLANNING_MODEL_API_KEY"] = previousPlanningKey;
  }
});

describe("Project Agent structured output", () => {
  test("uses an object at the top level for OpenAI-compatible response formats", () => {
    const schema = z.toJSONSchema(projectAgentStructuredOutput);

    expect(schema.type).toBe("object");
    expect(schema.properties).toHaveProperty("output");
  });

  test("preserves planning output in Plan mode", () => {
    const output = {
      kind: "question" as const,
      message: "I need one decision.",
      citations: [],
      question: {
        type: "free-text" as const,
        prompt: "What should change?",
        placeholder: "Describe the change",
      },
    };

    expect(projectAgentStructuredOutput.parse({ output }).output).toEqual(output);
  });
});
