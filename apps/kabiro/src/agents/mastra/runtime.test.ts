import { expect, test } from "bun:test";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";
import { shutdownMastraRuntime } from "./api";
import { createMastraRuntime, getKabiroMastraRuntime } from "./runtime";

test("createMastraRuntime runs workflows in-memory when storage is disabled and shuts down cleanly", async () => {
  const runtime = createMastraRuntime({ connectionString: null, cleanupTimeoutMs: 1_000 });
  try {
    expect(await runtime.getStorage()).toBeUndefined();
    const step = createStep({
      id: "echo",
      inputSchema: z.object({ value: z.string() }),
      outputSchema: z.object({ echoed: z.string() }),
      execute: async ({ inputData }) => ({ echoed: inputData.value.toUpperCase() }),
    });
    const workflow = createWorkflow({
      id: "test-echo",
      inputSchema: z.object({ value: z.string() }),
      outputSchema: z.object({ echoed: z.string() }),
    })
      .then(step)
      .commit();
    const mastra = runtime.createHost({ workflows: { echo: workflow } });
    const run = await mastra.getWorkflow("echo").createRun();
    const result = await run.start({ inputData: { value: "kabiro" } });
    expect(result.status).toBe("success");
    if (result.status === "success") expect(result.result).toEqual({ echoed: "KABIRO" });
  } finally {
    await runtime.shutdown();
  }
});

test("shared runtime singleton registers and resets cleanly on shutdownMastraRuntime", async () => {
  const first = getKabiroMastraRuntime();
  expect(getKabiroMastraRuntime()).toBe(first);
  await shutdownMastraRuntime();
  const second = getKabiroMastraRuntime();
  expect(second).not.toBe(first);
  await shutdownMastraRuntime();
});
