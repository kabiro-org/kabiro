import { expect, test } from "bun:test";
import { nativeInputSize } from "../models/execution-policy";
import { compactResearchPrompt, createResearchContextProcessor } from "./research-service";

type Prompt = Parameters<typeof compactResearchPrompt>[0];
type ReqParam = Parameters<
  NonNullable<ReturnType<typeof createResearchContextProcessor>["processLLMRequest"]>
>[0];
type ToolVal = Record<string, string | number | boolean | Record<string, string | number>>;

const commitSha = "a".repeat(40);
const toolStep = (
  id: string,
  toolName: string,
  input: Record<string, string | number>,
  value: ToolVal,
): Prompt => [
  { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName, input }] },
  {
    role: "tool",
    content: [{ type: "tool-result", toolCallId: id, toolName, output: { type: "json", value } }],
  },
];
const sourceStep = (id: string, body: string, toolName = "readCode"): Prompt =>
  toolStep(
    id,
    toolName,
    { commitSha, path: `src/${id}.astro`, startLine: 1, lineCount: 80 },
    {
      body,
      path: `src/${id}.astro`,
      commitSha,
      startLine: 1,
      lineCount: 80,
      citation: { id: "owned-project", source: "code", reference: 1 },
      truncated: false,
    },
  );

test("prompt compaction retains authority, paired calls, provenance, latest reads, and compacts readProject", () => {
  const sys = { role: "system" as const, content: "Binding read-only authority" };
  const usr = {
    role: "user" as const,
    content: [{ type: "text" as const, text: "Decisions intact" }],
  };
  const codePrompt: Prompt = [
    sys,
    usr,
    ...sourceStep("old", "old immutable source\n".repeat(14_000)),
    ...sourceStep("latest", "latest"),
  ];
  const before = JSON.stringify(codePrompt);
  const proj = compactResearchPrompt(codePrompt);
  expect(JSON.stringify(codePrompt)).toBe(before);
  expect([
    proj[0] === codePrompt[0],
    proj[1] === codePrompt[1],
    proj[2] === codePrompt[2],
    proj.at(-1) === codePrompt.at(-1),
  ]).toEqual([true, true, true, true]);
  const oldMsg = proj[3];
  if (oldMsg?.role !== "tool") throw new Error("Missing tool result");
  expect(oldMsg.content[0]).toMatchObject({
    toolCallId: "old",
    toolName: "readCode",
    output: {
      type: "json",
      value: {
        sourceTextOmittedFromPrompt: true,
        path: "src/old.astro",
        commitSha,
        citation: { id: "owned-project", source: "code", reference: 1 },
        reread: {
          tool: "readCode",
          arguments: { path: "src/old.astro", commitSha, startLine: 1, lineCount: 80 },
        },
      },
    },
  });
  expect(nativeInputSize({ messages: proj, systemMessages: [] }).textBytes).toBeLessThan(
    256 * 1024,
  );
  const short = sourceStep("small", "Small");
  expect(compactResearchPrompt(short)).toBe(short);

  const wikiPrompt: Prompt = [
    sys,
    usr,
    ...toolStep(
      "wiki-old",
      "readProject",
      { source: "knowledge", id: "page-1", offset: 0 },
      { id: "page-1", version: 2, body: "Long wiki prose\n".repeat(18_000) },
    ),
    ...sourceStep("latest", "latest"),
  ];
  const wProj = compactResearchPrompt(wikiPrompt);
  expect(nativeInputSize({ messages: wProj, systemMessages: [] }).textBytes).toBeLessThan(
    256 * 1024,
  );
  const wMsg = wProj[3];
  if (wMsg?.role !== "tool") throw new Error("Missing readProject result");
  expect(wMsg.content[0]).toMatchObject({
    toolCallId: "wiki-old",
    toolName: "readProject",
    output: {
      type: "json",
      value: {
        id: "page-1",
        version: 2,
        sourceTextOmittedFromPrompt: true,
        reread: {
          tool: "readProject",
          arguments: { source: "knowledge", id: "page-1", offset: 0 },
        },
      },
    },
  });
});

test("source compaction cannot bypass oversized authored input, latest results, mutations, or authority loss", async () => {
  const proc = createResearchContextProcessor({
    signal: AbortSignal.timeout(2_000),
    authorize: async () => {},
  });
  const run = (prompt: Prompt) => proc.processLLMRequest?.({ prompt } as ReqParam);
  const oversized: Prompt[] = [
    [
      { role: "user", content: [{ type: "text", text: "x".repeat(256 * 1024) }] },
      ...sourceStep("old", "old\n".repeat(25_000)),
      ...sourceStep("latest", "latest"),
    ],
    sourceStep("latest", "new source\n".repeat(30_000)),
    [
      ...sourceStep("mutation", "retained effectful result\n".repeat(12_000), "createTicket"),
      ...sourceStep("latest", "latest"),
    ],
  ];
  for (const p of oversized) await expect(run(p)).rejects.toThrow("Model input bound reached");
  const revoked = createResearchContextProcessor({
    signal: AbortSignal.timeout(2_000),
    authorize: async () => {
      throw new Error("Execution authority ended");
    },
  });
  await expect(
    revoked.processLLMRequest?.({ prompt: sourceStep("small", "small") } as ReqParam),
  ).rejects.toThrow("Execution authority ended");
});
