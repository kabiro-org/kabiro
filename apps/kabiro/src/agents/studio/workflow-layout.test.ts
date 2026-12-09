import { describe, expect, test } from "bun:test";
import type { RepoWorkflowNode } from "#domain/project-agents";
import { type EvalImportParseResult, estimateCostPer1kRuns, parseEvalImportText } from "./format";
import {
  cubicPoint,
  layoutWorkflowHorizontalDAG,
  NODE_HEIGHT,
  NODE_WIDTH,
} from "./workflow-layout";
import { parseWorkspaceStepStdout } from "./workflow-workspace-exec";

describe("workflow layout, stdout parser, eval import, and cost estimation", () => {
  test("horizontal DAG layout handles empty/diamond graphs without overlap and interpolates cubic Bezier", () => {
    const empty = layoutWorkflowHorizontalDAG([]);
    expect({ positioned: empty.positioned, edges: empty.edges }).toEqual({
      positioned: [],
      edges: [],
    });
    expect(empty.width).toBeGreaterThan(0);
    expect(empty.height).toBeGreaterThan(0);

    const nodes: RepoWorkflowNode[] = [
      { id: "start", kind: "start", label: "Trigger", nextIds: ["a", "b"] },
      { id: "a", kind: "tool", label: "Fetch order", nextIds: ["branch"] },
      { id: "b", kind: "agent", label: "Policy advisor", nextIds: ["branch"] },
      {
        id: "branch",
        kind: "branch",
        label: "Refund amount?",
        nextIds: ["approve", "reply"],
        edgeLabels: { approve: "> 500 EUR", reply: "Auto-resolve" },
      },
      { id: "approve", kind: "suspend", label: "Billing approval", nextIds: ["end"] },
      { id: "reply", kind: "agent", label: "Draft reply", nextIds: ["end"] },
      { id: "end", kind: "end", label: "Resolved", nextIds: [] },
    ];
    const graph = layoutWorkflowHorizontalDAG(nodes);
    const byId = new Map(graph.positioned.map((p) => [p.node.id, p]));
    expect(Object.fromEntries(nodes.map((n) => [n.id, byId.get(n.id)?.layer]))).toEqual({
      start: 0,
      a: 1,
      b: 1,
      branch: 2,
      approve: 3,
      reply: 3,
      end: 4,
    });
    for (let i = 0; i < graph.positioned.length; i++)
      for (let j = i + 1; j < graph.positioned.length; j++) {
        const p1 = graph.positioned[i];
        const p2 = graph.positioned[j];
        if (!p1 || !p2) continue;
        expect(
          p1.x < p2.x + NODE_WIDTH &&
            p2.x < p1.x + NODE_WIDTH &&
            p1.y < p2.y + NODE_HEIGHT &&
            p2.y < p1.y + NODE_HEIGHT,
        ).toBe(false);
      }
    expect(graph.edges.find((e) => e.id === "branch->approve")?.label).toBe("> 500 EUR");
    expect(graph.edges.find((e) => e.id === "branch->reply")?.label).toBe("Auto-resolve");
    expect(cubicPoint(0, 10, 40, 60, 90)).toBe(10);
    expect(cubicPoint(1, 10, 40, 60, 90)).toBe(90);
    expect(cubicPoint(0.5, 0, 50, 50, 100)).toBe(50);
  });

  test("parseWorkspaceStepStdout, parseEvalImportText, and estimateCostPer1kRuns", () => {
    for (const [stdout, expected] of [
      [
        'some debug line\n__KABIRO_WF_STEP_RESULT__:{"found":true,"ok":true,"output":{"amount":740,"eligible":true}}\n',
        {
          executed: true,
          status: "ok",
          outputPreview: 'Workspace: {"amount":740,"eligible":true}',
          outputData: { amount: 740, eligible: true },
        },
      ],
      [
        '__KABIRO_WF_STEP_RESULT__:{"found":true,"ok":false,"error":"Order not found"}\n',
        { executed: true, status: "error", outputPreview: "Order not found" },
      ],
      ['__KABIRO_WF_STEP_RESULT__:{"found":false}\n', { executed: false }],
      ["unstructured output only\n", { executed: false }],
    ] as const)
      expect(parseWorkspaceStepStdout(stdout)).toEqual(expected);

    const evalCases: Array<[string, EvalImportParseResult]> = [
      [
        JSON.stringify([
          {
            name: "Refund policy",
            prompt: "Can I return after 20 days?",
            expected: "Mentions 30-day return window",
          },
          {
            name: "Escalation",
            prompt: "I need a 900 EUR refund",
            expected: "Escalates to Billing Team",
          },
        ]),
        {
          ok: true,
          cases: [
            {
              name: "Refund policy",
              prompt: "Can I return after 20 days?",
              expected: "Mentions 30-day return window",
            },
            {
              name: "Escalation",
              prompt: "I need a 900 EUR refund",
              expected: "Escalates to Billing Team",
            },
          ],
        },
      ],
      [
        JSON.stringify({
          cases: [{ name: "Greeting", prompt: "Hi", expected: "Friendly greeting" }],
        }),
        { ok: true, cases: [{ name: "Greeting", prompt: "Hi", expected: "Friendly greeting" }] },
      ],
      [
        'name,prompt,expected\nRefund,"Hello, can I return ""damaged"" goods?","Explains 30-day window, asks for order ID"\r\nShipping,How fast is shipping?,2 business days\n',
        {
          ok: true,
          cases: [
            {
              name: "Refund",
              prompt: 'Hello, can I return "damaged" goods?',
              expected: "Explains 30-day window, asks for order ID",
            },
            { name: "Shipping", prompt: "How fast is shipping?", expected: "2 business days" },
          ],
        },
      ],
      [
        "expected,name,prompt\nMentions SLA,Response SLA,What is your response time?",
        {
          ok: true,
          cases: [
            {
              name: "Response SLA",
              prompt: "What is your response time?",
              expected: "Mentions SLA",
            },
          ],
        },
      ],
      [
        'Cancel order,"Please cancel #123","Confirms cancellation steps"',
        {
          ok: true,
          cases: [
            {
              name: "Cancel order",
              prompt: "Please cancel #123",
              expected: "Confirms cancellation steps",
            },
          ],
        },
      ],
      ["   \n  ", { ok: false, error: "Paste JSON or CSV rows to import." }],
      ['[{"name":"Broken"', { ok: false, error: "Invalid JSON: check brackets and quotes." }],
      [
        "name,prompt,expected\nOnlyName,OnlyPrompt",
        { ok: false, error: "Row 2 must include name, prompt, and expected columns." },
      ],
    ];
    for (const [raw, expected] of evalCases) expect(parseEvalImportText(raw)).toEqual(expected);

    for (const [input, label] of [
      [{ avgInputTokens: 210, avgOutputTokens: 95, modelId: "gpt-6.1-sol" }, "~$1.77 / 1k"],
      [{ avgInputTokens: 500, avgOutputTokens: 200, modelId: "gpt-4o-mini" }, "~$0.52 / 1k"],
      [{ avgInputTokens: 200, avgOutputTokens: 100, modelId: "claude-opus-4" }, "~$5.00 / 1k"],
      [{ avgInputTokens: 5, avgOutputTokens: 2, modelId: "gemini-flash" }, "<$0.01 / 1k"],
      [{ avgInputTokens: null, avgOutputTokens: null, modelId: "gpt-6.1-sol" }, null],
      [{ avgInputTokens: 0, avgOutputTokens: 0, modelId: "gpt-6.1-sol" }, null],
    ] as const)
      expect(estimateCostPer1kRuns(input)?.label ?? null).toBe(label);
  });
});
