import { expect, test } from "bun:test";
import type postgres from "postgres";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { installationPlanningConnection } from "../models/resolver";
import { createProjectAgentController, projectAgentStructuredOutput } from "./controller";

test("unconfigured planning model fails 503 and structured output wraps Plan mode output", () => {
  const keys = ["KABIRO_MODEL_API_KEY", "KABIRO_PLANNING_MODEL_API_KEY"] as const;
  const saved = keys.map((k) => [k, process.env[k]] as const);
  for (const k of keys) delete process.env[k];
  try {
    expect(installationPlanningConnection).toThrow("The Planning model is not configured");
    let err: unknown;
    try {
      installationPlanningConnection();
    } catch (c) {
      err = c;
    }
    expect(err).toMatchObject({ code: "unavailable", status: 503 });
  } finally {
    for (const [k, v] of saved)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
  const schema = z.toJSONSchema(projectAgentStructuredOutput);
  expect([schema.type, "output" in (schema.properties ?? {})]).toEqual(["object", true]);
  const output = {
    kind: "question" as const,
    message: "One decision.",
    citations: [],
    question: { type: "free-text" as const, prompt: "What?", placeholder: "Describe" },
  };
  expect(projectAgentStructuredOutput.parse({ output }).output).toEqual(output);
});

test("Project recovery joins its outstanding DB observation without dispatching replacement work", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let queries = 0;
  const client = Object.assign(
    async () => {
      throw new Error("Must use Drizzle driver");
    },
    {
      unsafe: () => ({
        values: async () => {
          if (++queries === 1) return [["owned-turn"]];
          entered.resolve();
          await finish.promise;
          return [];
        },
      }),
    },
  ) as unknown as postgres.Sql;
  const ctrl = createProjectAgentController({
    client,
    db: drizzleTransaction(client),
  } as unknown as ReturnType<typeof createDatabase>);
  await ctrl.recover();
  await entered.promise;
  let drained = false;
  const closing = ctrl.shutdown().then(() => {
    drained = true;
  });
  expect(ctrl.shutdown()).toBe(ctrl.shutdown());
  await Bun.sleep(5);
  expect(drained).toBe(false);
  finish.resolve();
  await closing;
  await ctrl.recover();
  expect([drained, queries]).toEqual([true, 2]);
});
