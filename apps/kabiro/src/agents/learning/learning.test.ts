import { describe, expect, spyOn, test } from "bun:test";
import { Agent } from "@mastra/core/agent";
import { z } from "zod";
import {
  type LearningCase,
  type LearningResult,
  LearningResultRejected,
  validateLearningResult,
} from "#domain/learning";
import {
  learningFixture,
  learningHistoryFixture,
  sampleWorkCases,
  sampleWorkResult,
} from "../../../../../test/fixtures/learning";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { learningFlowPipelineItems, learningFlowRecords } from "./flow";
import { createWorkReviewOutput, reviewWorkWithModel } from "./judge";
import { learningRejectionReason } from "./support";

const must = <T>(v: T | undefined) => fixtureValue(v, "fixture");
const PID = "10000000-0000-4000-8000-000000000001";
const skillTarget = {
  kind: "skill" as const,
  id: "10000000-0000-4000-8000-000000000002",
  revisionId: "10000000-0000-4000-8000-000000000003",
  version: 1,
  field: "instructions" as const,
};
const baseCases: LearningCase[] = ["alpha", "beta", "empty"].map((id) => ({
  id: `case:${id}`,
  projectId: PID,
  ownerId: null,
  developerOnly: false,
  activity: "research",
  outcome: "completed",
  settledAt: "2026-11-01T12:00:00Z",
  evidence:
    id === "empty"
      ? []
      : [
          {
            id: `outer:${id}`,
            kind: "artifact",
            body: `{"nested":"nested:${id}"}`,
            truncated: false,
          },
        ],
  targets: [],
}));

type Verdict = Omit<LearningResult["cases"][number], "caseId">;
type WireOutput = {
  cases: Record<string, Verdict>;
  findings: LearningResult["findings"];
  proposals: LearningResult["proposals"];
};
const unknown: Verdict = {
  fulfillment: "unknown",
  rework: "unknown",
  verification: "unknown",
  explanation: "No outcome.",
  evidenceIds: [],
};
const modelOut = (packet: LearningCase[] = baseCases): WireOutput => ({
  cases: Object.fromEntries(packet.map((_, i) => [`c${i}`, { ...unknown, evidenceIds: [] }])),
  findings: [],
  proposals: [],
});
const observedOut = (): WireOutput => ({
  cases: { ...modelOut().cases, c0: { ...unknown, fulfillment: "problem", evidenceIds: ["e0"] } },
  findings: [
    {
      caseIds: ["c0"],
      evidenceIds: ["e0"],
      dimension: "method",
      cause: "Unobserved value.",
      observation: "Artifact differs.",
    },
  ],
  proposals: [
    {
      title: "Use retained value",
      target: "kabiro-defect",
      caseIds: ["c0"],
      evidenceIds: ["e0"],
      change: "Read retained value.",
      expectedEffect: "Matches artifact.",
      validation: "Check failing and healthy.",
      edit: null,
    },
  ],
});

function makeEditable() {
  const packet = structuredClone(baseCases);
  const text = "Start\n  old rule\nEnd";
  must(packet[0]).evidence.push({
    id: "outer:cfg",
    kind: "configuration",
    body: text,
    truncated: false,
  });
  must(packet[0]).targets = [
    { target: skillTarget, evidenceId: "outer:cfg", text, truncated: false },
  ];
  const output = observedOut();
  const proposal = must(output.proposals[0]);
  const edit = {
    target: { ...skillTarget } as {
      kind: "skill";
      id: string;
      revisionId: string;
      version: number;
      field: "instructions";
    },
    before: "  old rule",
    after: "  new rule",
  };
  proposal.target = "skill";
  proposal.evidenceIds = ["e0", "e1"];
  proposal.edit = edit;
  return { packet, contract: createWorkReviewOutput(packet), output, proposal, edit };
}

describe("judge-output wire contract", () => {
  test.each(
    "omitted substituted extra array conflicting-caseId nested-id cross-case raw-id".split(" "),
  )("rejects invalid wire output: %s", (kind) => {
    const contract = createWorkReviewOutput(baseCases);
    const out = modelOut();
    const raw: Record<string, unknown> = out;
    if (kind === "omitted") delete out.cases["c1"];
    if (kind === "substituted") {
      delete out.cases["c1"];
      out.cases["other"] = unknown;
    }
    if (kind === "extra") out.cases["c3"] = unknown;
    if (kind === "array") raw["cases"] = baseCases.map(() => ({ caseId: "c0", ...unknown }));
    if (kind === "conflicting-caseId")
      raw["cases"] = { ...out.cases, c0: { ...unknown, caseId: "c1" } };
    if (kind === "nested-id") out.cases["c0"] = { ...unknown, evidenceIds: ["nested:alpha"] };
    if (kind === "cross-case") out.cases["c0"] = { ...unknown, evidenceIds: ["e1"] };
    if (kind === "raw-id") out.cases["c0"] = { ...unknown, evidenceIds: ["outer:alpha"] };
    expect(contract.schema.safeParse(raw).success).toBe(false);
    expect(() => contract.parse(raw)).toThrow();
  });

  test("validates empty packets, alias mapping, cross-case & task-only checks", () => {
    const contract = createWorkReviewOutput(baseCases);
    const emptyPkt = [must(baseCases[2])];
    const emptyC = createWorkReviewOutput(emptyPkt);
    expect(JSON.stringify(z.toJSONSchema(emptyC.schema))).not.toContain('"not":');
    expect(validateLearningResult(emptyC.parse(modelOut(emptyPkt)), emptyPkt).cases).toHaveLength(
      1,
    );
    expect(
      emptyC.schema.safeParse({ ...modelOut(emptyPkt), findings: observedOut().findings }).success,
    ).toBe(false);

    const mapped = validateLearningResult(contract.parse(observedOut()), baseCases);
    expect(mapped.cases.map((i) => i.caseId)).toEqual(baseCases.map((i) => i.id));
    expect(mapped.cases[0]?.evidenceIds).toEqual(["outer:alpha"]);

    const cross = observedOut();
    must(cross.findings[0]).evidenceIds = ["e1"];
    expect(() => validateLearningResult(contract.parse(cross), baseCases)).toThrow(
      "unobserved evidence",
    );

    const taskOnly = structuredClone(baseCases);
    must(taskOnly[0]?.evidence[0]).kind = "task";
    const taskOut = modelOut();
    taskOut.cases["c0"] = { ...unknown, fulfillment: "supported", evidenceIds: ["e0"] };
    expect(() =>
      validateLearningResult(createWorkReviewOutput(taskOnly).parse(taskOut), taskOnly),
    ).toThrow("Missing work evidence");
  });

  test.each("kind id revisionId version field before unchanged target evidence".split(" "))(
    "rejects invalid edit mutation: %s",
    (field) => {
      const e = makeEditable();
      if (field === "kind") Object.assign(e.edit.target, { kind: "input" });
      if (field === "id") e.edit.target.id = "10000000-0000-4000-8000-000000000004";
      if (field === "revisionId") e.edit.target.revisionId = "10000000-0000-4000-8000-000000000005";
      if (field === "version") e.edit.target.version = 2;
      if (field === "field") Object.assign(e.edit.target, { field: "description" });
      if (field === "before") e.edit.before = "unobserved";
      if (field === "unchanged") e.edit.after = e.edit.before;
      if (field === "target") e.proposal.target = "input";
      if (field === "evidence") e.proposal.evidenceIds = ["e0"];
      expect(() => validateLearningResult(e.contract.parse(e.output), e.packet)).toThrow(
        /observed exact revision|declared target/,
      );
    },
  );

  test("preserves valid edit aliasing and maximal JSON Schema bounds", () => {
    const valid = makeEditable();
    expect(valid.contract.cases[0]?.targets[0]?.evidenceId).toBe("e1");
    expect(
      validateLearningResult(valid.contract.parse(valid.output), valid.packet).proposals[0]?.edit,
    ).toEqual(valid.edit);

    const max: LearningCase[] = Array.from({ length: 8 }, (_, i) => ({
      ...must(baseCases[0]),
      id: `case:${i}:`.padEnd(400, "c"),
      evidence: Array.from({ length: 24 }, (_, s) => ({
        id: `outer:${i}:${s}:`.padEnd(400, "e"),
        kind: "artifact",
        body: "Observed.",
        truncated: false,
      })),
    }));
    const json = z.toJSONSchema(createWorkReviewOutput(max).schema);
    let enums = 0;
    let chars = 0;
    const walk = (v: unknown) => {
      if (!v || typeof v !== "object") return;
      const n = v as Record<string, unknown>;
      for (const k of ["properties", "$defs"])
        if (n[k] && typeof n[k] === "object")
          for (const name of Object.keys(n[k] as object)) chars += name.length;
      if (Array.isArray(n["enum"])) {
        enums += n["enum"].length;
        for (const item of n["enum"]) if (typeof item === "string") chars += item.length;
      }
      if (typeof n["const"] === "string") chars += n["const"].length;
      if (n["type"] === "object") {
        expect(n["additionalProperties"]).toBe(false);
        expect(n["required"]).toEqual(Object.keys(n["properties"] as object));
      }
      for (const child of Object.values(n)) walk(child);
    };
    walk(json);
    expect(enums).toBeLessThanOrEqual(1_000);
    expect(chars).toBeLessThanOrEqual(120_000);
    expect(JSON.stringify(json)).not.toContain('"prefixItems":');
  });

  test("model generation receives crisp contract and maps cases in input order", async () => {
    const rev = modelOut();
    rev.cases = Object.fromEntries(Object.entries(rev.cases).reverse());
    let resp: unknown = rev;
    let auths = 0;
    const settled: string[] = [];
    const spy = spyOn(Agent.prototype, "generate").mockImplementation(async function (
      this: Agent,
      prompt: unknown,
      opts?: {
        maxSteps?: number;
        modelSettings?: { maxRetries?: number };
        prepareStep?: (a: unknown) => Promise<unknown>;
      },
    ) {
      const instr = String(await this.getInstructions()).replace(/\s+/g, " ");
      expect(instr).toContain("every proposal goes to a human to apply or dismiss");
      expect(instr).not.toContain("calibration:");
      expect(
        (JSON.parse(String(prompt)) as { cases: Array<{ id: string }> }).cases.map((i) => i.id),
      ).toEqual(["c0", "c1", "c2"]);
      expect([opts?.maxSteps, opts?.modelSettings?.maxRetries]).toEqual([1, 0]);
      await opts?.prepareStep?.({ messages: [], systemMessages: [] });
      return { object: resp };
    } as never);
    try {
      const input = {
        cases: baseCases,
        modelId: "test-model",
        connection: { provider: "openai" as const, apiKey: "unused-test-key" },
        signal: new AbortController().signal,
        authorize: async () => void auths++,
        usage: {
          begin: async () => {},
          record: async () => {},
          settle: async (o: string) => void settled.push(o),
        },
      };
      expect((await reviewWorkWithModel(input)).cases).toEqual(
        baseCases.map((i) => ({ caseId: i.id, ...unknown })),
      );
      expect([auths, settled]).toEqual([3, ["completed"]]);

      const broken = structuredClone(rev);
      delete broken.cases["c1"];
      resp = broken;
      await expect(reviewWorkWithModel(input)).rejects.toThrow();
      expect(settled).toEqual(["completed", "failed"]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("learning flow records and pipeline anchors", () => {
  test("merges proposal lifecycles deterministically and handles applied/reverted/missing-app views", () => {
    const view = learningHistoryFixture();
    const records = learningFlowRecords(view);
    expect(records.map((r) => [r.status, r.dateLabel])).toEqual([
      ["Ticket created", "Source review"],
      ["Dismissed", "Source review"],
      ["Proposed", "Source review"],
      ["Applied v4", "Applied"],
    ]);
    expect(records.at(-1)?.description).toContain("not causal proof");

    const reversed = structuredClone(view);
    reversed.proposals.reverse();
    reversed.reviews.reverse();
    expect(learningFlowRecords(reversed)).toEqual(records);
    expect(learningFlowRecords(learningFixture(true))).toEqual([]);

    const revertedView = learningHistoryFixture();
    const app0 = must(revertedView.applications[0]);
    app0.state = "reverted";
    app0.revertedAt = "2026-10-27T12:00:00Z";
    expect(learningFlowRecords(revertedView).at(-1)).toMatchObject({
      status: "Reverted",
      dateLabel: "Reverted",
      mark: "square",
    });

    const missingApps = learningHistoryFixture();
    missingApps.applications = [];
    expect(learningFlowRecords(missingApps).at(-1)?.status).toBe("Revision unavailable");
  });

  test.each([
    [{ waiting: 0, enabled: true, canManage: false }, "Listening", "0 / 6 queued", undefined],
    [
      { waiting: 3, enabled: true, canManage: true },
      "Next review batch",
      "3 / 6 waiting",
      "review-now",
    ],
    [{ waiting: 0, enabled: false, canManage: true }, "Learning paused", "Paused", "resume"],
  ] as const)("frames live pipeline anchor for %o", (patch, title, status, action) => {
    const pipe = learningFlowPipelineItems({ ...learningFixture(true), ...patch }, []);
    expect(pipe[0]?.kind === "anchor" && pipe[0].id).toBe("anchor:observed");
    expect(pipe[1]).toMatchObject({ kind: "anchor", id: "anchor:live", title, status });
    expect(pipe[1]?.kind === "anchor" ? pipe[1].action : null).toBe(action);
  });
});

describe("learningRejectionReason", () => {
  const generic =
    "The model's review did not match the evidence it was given, so it was discarded.";

  test.each([
    "Work review must account for every admitted case exactly once",
    "Unknown work review case",
    "Work review cited unobserved evidence",
    "Missing work evidence cannot establish a review verdict",
    "A learning finding needs observed work",
    "An improvement edit must change its declared target",
    "An improvement edit must name an observed exact revision and text",
  ])("retains allowed predicate: %s", (msg) => {
    const cause = new LearningResultRejected(msg, { cause: new Error("PRIVATE-CAUSE") });
    cause.stack = "PRIVATE-STACK";
    expect(learningRejectionReason(cause, generic)).toBe(`${generic} Diagnostic: ${msg}.`);
  });

  test.each([
    new LearningResultRejected("PRIVATE"),
    new LearningResultRejected("Work review cited unobserved evidence PRIVATE"),
    new Error("Work review cited unobserved evidence"),
    { name: "LearningResultRejected", message: "Work review cited unobserved evidence" },
    null,
  ])("suppresses unapproved cause: %o", (cause) => {
    expect(learningRejectionReason(cause, generic)).toBe(generic);
  });

  test("wraps validateLearningResult rejection cleanly", () => {
    const cases = sampleWorkCases();
    const val = sampleWorkResult(cases);
    must(val.cases[0]).evidenceIds = ["PRIVATE-UNOBSERVED"];
    let rejected: unknown;
    try {
      validateLearningResult(val, cases);
    } catch (cause) {
      rejected = cause;
    }
    expect(rejected).toBeInstanceOf(LearningResultRejected);
    expect(learningRejectionReason(rejected, generic)).toBe(
      `${generic} Diagnostic: Work review cited unobserved evidence.`,
    );
  });
});
