import { describe, expect, test } from "bun:test";
import type { RepoWorkflowNode } from "#domain/project/agents";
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
});
