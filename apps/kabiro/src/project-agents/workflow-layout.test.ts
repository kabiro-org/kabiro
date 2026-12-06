import { describe, expect, test } from "bun:test";
import type { RepoWorkflowNode } from "#domain/project/agents";
import { type EvalImportParseResult, estimateCostPer1kRuns, parseEvalImportText } from "./format";
import {
  cubicPoint,
  layoutWorkflowHorizontalDAG,
  NODE_HEIGHT,
  NODE_WIDTH,
} from "./workflow-layout";
import { parseWorkspaceStepStdout } from "./workflow-workspace-exec";

describe("workflow horizontal DAG layout", () => {
  test("returns default empty bounds for an empty workflow", () => {
    const result = layoutWorkflowHorizontalDAG([]);
    expect(result.positioned).toEqual([]);
    expect(result.edges).toEqual([]);
    expect(result.width).toBeGreaterThan(0);
    expect(result.height).toBeGreaterThan(0);
  });

  test("places parallel fan-out and diamond merges in strictly advancing columns without overlap", () => {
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

    expect(byId.get("start")?.layer).toBe(0);
    expect(byId.get("a")?.layer).toBe(1);
    expect(byId.get("b")?.layer).toBe(1);
    expect(byId.get("branch")?.layer).toBe(2);
    expect(byId.get("approve")?.layer).toBe(3);
    expect(byId.get("reply")?.layer).toBe(3);
    expect(byId.get("end")?.layer).toBe(4);

    // Verify no two nodes overlap geometrically
    for (let i = 0; i < graph.positioned.length; i += 1) {
      for (let j = i + 1; j < graph.positioned.length; j += 1) {
        const p1 = graph.positioned[i];
        const p2 = graph.positioned[j];
        if (!p1 || !p2) continue;
        const overlapX = p1.x < p2.x + NODE_WIDTH && p2.x < p1.x + NODE_WIDTH;
        const overlapY = p1.y < p2.y + NODE_HEIGHT && p2.y < p1.y + NODE_HEIGHT;
        expect(overlapX && overlapY).toBe(false);
      }
    }

    // Verify branch edge labels are attached to outgoing edges
    const approveEdge = graph.edges.find((e) => e.id === "branch->approve");
    const replyEdge = graph.edges.find((e) => e.id === "branch->reply");
    expect(approveEdge?.label).toBe("> 500 EUR");
    expect(replyEdge?.label).toBe("Auto-resolve");
  });

  test("interpolates cubic Bezier endpoints and midpoint accurately", () => {
    expect(cubicPoint(0, 10, 40, 60, 90)).toBe(10);
    expect(cubicPoint(1, 10, 40, 60, 90)).toBe(90);
    expect(cubicPoint(0.5, 0, 50, 50, 100)).toBe(50);
  });

  test.each([
    {
      name: "parses structured object output from workspace stdout",
      stdout:
        'some debug line\n__KABIRO_WF_STEP_RESULT__:{"found":true,"ok":true,"output":{"amount":740,"eligible":true}}\n',
      expected: {
        executed: true,
        status: "ok",
        outputPreview: 'Workspace: {"amount":740,"eligible":true}',
        outputData: { amount: 740, eligible: true },
      },
    },
    {
      name: "parses runtime step error cleanly",
      stdout: '__KABIRO_WF_STEP_RESULT__:{"found":true,"ok":false,"error":"Order not found"}\n',
      expected: {
        executed: true,
        status: "error",
        outputPreview: "Order not found",
      },
    },
    {
      name: "returns executed:false when step export is not found",
      stdout: '__KABIRO_WF_STEP_RESULT__:{"found":false}\n',
      expected: { executed: false },
    },
    {
      name: "returns executed:false when stdout has no marker",
      stdout: "unstructured output only\n",
      expected: { executed: false },
    },
  ])("parseWorkspaceStepStdout: $name", ({ stdout, expected }) => {
    expect(parseWorkspaceStepStdout(stdout)).toEqual(expected);
  });

  test.each<{ name: string; raw: string; expected: EvalImportParseResult }>([
    {
      name: "parses JSON array of eval cases",
      raw: JSON.stringify([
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
      expected: {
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
    },
    {
      name: "parses wrapped JSON object with cases array",
      raw: JSON.stringify({
        cases: [{ name: "Greeting", prompt: "Hi", expected: "Friendly greeting" }],
      }),
      expected: {
        ok: true,
        cases: [{ name: "Greeting", prompt: "Hi", expected: "Friendly greeting" }],
      },
    },
    {
      name: "parses CSV with header, quoted commas, and escaped quotes",
      raw: 'name,prompt,expected\nRefund,"Hello, can I return ""damaged"" goods?","Explains 30-day window, asks for order ID"\r\nShipping,How fast is shipping?,2 business days\n',
      expected: {
        ok: true,
        cases: [
          {
            name: "Refund",
            prompt: 'Hello, can I return "damaged" goods?',
            expected: "Explains 30-day window, asks for order ID",
          },
          {
            name: "Shipping",
            prompt: "How fast is shipping?",
            expected: "2 business days",
          },
        ],
      },
    },
    {
      name: "parses CSV with reordered header columns",
      raw: "expected,name,prompt\nMentions SLA,Response SLA,What is your response time?",
      expected: {
        ok: true,
        cases: [
          {
            name: "Response SLA",
            prompt: "What is your response time?",
            expected: "Mentions SLA",
          },
        ],
      },
    },
    {
      name: "parses headerless CSV using positional columns",
      raw: 'Cancel order,"Please cancel #123","Confirms cancellation steps"',
      expected: {
        ok: true,
        cases: [
          {
            name: "Cancel order",
            prompt: "Please cancel #123",
            expected: "Confirms cancellation steps",
          },
        ],
      },
    },
    {
      name: "rejects empty input",
      raw: "   \n  ",
      expected: { ok: false, error: "Paste JSON or CSV rows to import." },
    },
    {
      name: "rejects malformed JSON",
      raw: '[{"name":"Broken"',
      expected: { ok: false, error: "Invalid JSON: check brackets and quotes." },
    },
    {
      name: "rejects CSV row missing required column",
      raw: "name,prompt,expected\nOnlyName,OnlyPrompt",
      expected: { ok: false, error: "Row 2 must include name, prompt, and expected columns." },
    },
  ])("parseEvalImportText: $name", ({ raw, expected }) => {
    expect(parseEvalImportText(raw)).toEqual(expected);
  });

  test.each([
    {
      name: "estimates standard model tier cost per 1k runs",
      input: { avgInputTokens: 210, avgOutputTokens: 95, modelId: "gpt-6.1-sol" },
      expectedLabel: "~$1.77 / 1k",
    },
    {
      name: "estimates mini/flash tier cost per 1k runs",
      input: { avgInputTokens: 500, avgOutputTokens: 200, modelId: "gpt-4o-mini" },
      expectedLabel: "~$0.52 / 1k",
    },
    {
      name: "estimates opus/pro tier cost per 1k runs",
      input: { avgInputTokens: 200, avgOutputTokens: 100, modelId: "claude-opus-4" },
      expectedLabel: "~$5.00 / 1k",
    },
    {
      name: "formats sub-cent cost cleanly",
      input: { avgInputTokens: 5, avgOutputTokens: 2, modelId: "gemini-flash" },
      expectedLabel: "<$0.01 / 1k",
    },
    {
      name: "returns null when token data is absent",
      input: { avgInputTokens: null, avgOutputTokens: null, modelId: "gpt-6.1-sol" },
      expectedLabel: null,
    },
    {
      name: "returns null when both token counts are zero",
      input: { avgInputTokens: 0, avgOutputTokens: 0, modelId: "gpt-6.1-sol" },
      expectedLabel: null,
    },
  ])("estimateCostPer1kRuns: $name", ({ input, expectedLabel }) => {
    const result = estimateCostPer1kRuns(input);
    expect(result?.label ?? null).toBe(expectedLabel);
  });
});
