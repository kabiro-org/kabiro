import { afterEach, expect, test } from "bun:test";
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import {
  knownModelRejection,
  ModelExecutionBoundError,
  modelExecutionBound,
  nativeAgentPolicy,
  nativeInputSize,
  nativeStepGuard,
} from "./execution-policy";
import { nativeModel } from "./native";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()?.stop(true);
});

const sig = () => AbortSignal.timeout(2000);
const serveChat = (model: string, msg: Record<string, unknown>, finish = "stop") => {
  let reqs = 0;
  const s = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      reqs++;
      return Response.json({
        id: model,
        object: "chat.completion",
        created: 1,
        model,
        choices: [{ index: 0, message: msg, finish_reason: finish }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    },
  });
  servers.push(s);
  return { baseURL: `http://127.0.0.1:${s.port}/v1`, reqs: () => reqs };
};

test.each([
  [6000, true],
  [9000, false],
] as const)("native step input counts provider prompt once (%i bytes)", async (len, ok) => {
  const srv = serveChat("owned-input-bound", { role: "assistant", content: "Known" });
  const model = await nativeModel({ baseURL: srv.baseURL, apiKey: "k" }, "owned-input-bound");
  const agent = new Agent({
    id: "i",
    name: "i",
    ...nativeAgentPolicy,
    instructions: "Known.",
    model,
  });
  const run = agent.generate("x".repeat(len), {
    maxSteps: 1,
    modelSettings: { maxRetries: 0 },
    prepareStep: nativeStepGuard({ signal: sig(), maxInputBytes: 8192 }),
  });
  if (ok) expect((await run).text).toBe("Known");
  else await expect(run).rejects.toThrow("Model input bound reached");
  expect(srv.reqs()).toBe(ok ? 1 : 0);
});

test("multimodal bounds, policy tool-loop budget, and rejection classification", async () => {
  const guard = nativeStepGuard({ signal: sig(), maxInputBytes: 1024, maxMediaBytes: 2048 });
  const img = (n: number) => ({
    type: "image-data",
    mediaType: "image/jpeg",
    data: Buffer.alloc(n, 1).toString("base64"),
  });
  const png = (n: number) => [
    { role: "user", content: [{ type: "file", mediaType: "image/png", data: Buffer.alloc(n, 1) }] },
  ];
  const okImg = img(1200);
  await guard({ messages: [{ role: "tool", content: [okImg] }], systemMessages: [] });
  expect(okImg.data.length).toBeGreaterThan(1024);
  const okPng = png(1200);
  const rawBuf = okPng[0]?.content[0]?.data;
  expect(
    nativeInputSize({ messages: okPng, systemMessages: [], maxMediaBytes: 2048 }),
  ).toMatchObject({ mediaBytes: 1200 });
  await guard({ messages: okPng, systemMessages: [] });
  expect(okPng[0]?.content[0]?.data).toBe(rawBuf);
  for (const messages of [
    [{ role: "user", content: "x".repeat(1025) }],
    [{ role: "tool", content: [img(3000)] }],
    png(3000),
  ])
    await expect(guard({ messages, systemMessages: [] })).rejects.toBeInstanceOf(
      ModelExecutionBoundError,
    );

  const tc = { id: "c1", type: "function", function: { name: "read", arguments: "{}" } };
  const srv = serveChat("owned-policy", { role: "assistant", tool_calls: [tc] }, "tool_calls");
  const agent = new Agent({
    id: "p",
    name: "p",
    ...nativeAgentPolicy,
    model: await nativeModel({ baseURL: srv.baseURL, apiKey: "k" }, "owned-policy"),
    instructions: "Read",
    tools: {
      read: createTool({
        id: "r",
        description: "Read",
        inputSchema: z.object({}),
        execute: async () => "Known",
      }),
    },
  });
  expect(await agent.listErrorProcessors()).toEqual([]);
  const requests = { remaining: 1 };
  const stepGuard = nativeStepGuard({ signal: sig(), requests, maxInputBytes: 8192 });
  await expect(
    agent.generate("Read", {
      maxSteps: 4,
      modelSettings: { maxRetries: 0 },
      prepareStep: stepGuard,
    }),
  ).rejects.toThrow("Model requests bound reached");
  expect([srv.reqs(), requests.remaining]).toEqual([1, 0]);

  const reqMsg = "Model requests bound reached. No additional provider request was started.";
  for (const [v, exp] of [
    [new ModelExecutionBoundError("input"), "input"],
    [{ cause: { name: "ModelExecutionBoundError", message: reqMsg } }, "requests"],
    [{ name: "Error", message: "private provider failure" }, undefined],
    [{ name: "ModelExecutionBoundError", message: "Unrecognized detail" }, undefined],
  ] as const)
    expect(modelExecutionBound(v)).toBe(exp);
  for (const [v, exp] of [
    [{ cause: { statusCode: 429 } }, true],
    [{ cause: { statusCode: 401 } }, true],
    [{ statusCode: 503 }, false],
    [new DOMException("Timeout", "TimeoutError"), false],
  ] as const)
    expect(knownModelRejection(v)).toBe(exp);
  await expect(
    nativeStepGuard({ signal: sig(), maxInputBytes: 10 })({
      messages: ["large input"],
      systemMessages: [],
    }),
  ).rejects.toBeInstanceOf(ModelExecutionBoundError);
});
