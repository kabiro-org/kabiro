import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  type LearningCase,
  type LearningResult,
  LearningResultRejected,
  learningEvidence,
  learningResult,
  validateLearningResult,
} from "#domain/conversation/learning";
import { comparisonCases, learningComparisonPlan } from "#domain/conversation/learning-comparison";
import { calibratedResult, learningFixture } from "../../../../../test/fixtures/learning";
import {
  comparisonAfter,
  comparisonBefore,
  comparisonExample,
} from "../../../../../test/fixtures/learning-comparison";
import { learningHistoryFixture } from "../../../../../test/fixtures/learning-history";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { calibrationCases } from "./calibration";
import { learningFlowLayout, learningFlowPipelineItems, learningFlowRecords } from "./flow";
import { createWorkReviewOutput } from "./judge-output";
import {
  type PriorProposal,
  priorProposalEvidence,
  relatedProposalEdit,
  validateWorkReviewResult,
} from "./prior-proposals";
import { learningRejectionReason } from "./rejection-reason";

const baseCases: LearningCase[] = ["alpha", "beta", "empty"].map((id) => ({
  id: `case:${id}`,
  projectId: "10000000-0000-4000-8000-000000000001",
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
            body: JSON.stringify({ sources: [{ id: `nested:${id}`, value: 7 }] }),
            truncated: false,
          },
        ],
  targets: [],
}));

const skillTarget = {
  kind: "skill",
  id: "10000000-0000-4000-8000-000000000002",
  revisionId: "10000000-0000-4000-8000-000000000003",
  version: 1,
  field: "instructions",
} as const;

type Verdict = Omit<LearningResult["cases"][number], "caseId">;
type WireOutput = {
  cases: Record<string, Verdict>;
  findings: (Omit<LearningResult["findings"][number], "relatedProposalId"> & {
    relatedProposalId: string | null;
  })[];
  proposals: LearningResult["proposals"];
};

const unknownVerdict: Verdict = {
  fulfillment: "unknown",
  rework: "unknown",
  verification: "unknown",
  explanation: "The packet does not establish an outcome.",
  evidenceIds: [],
};

const modelOutput = (packet: LearningCase[] = baseCases): WireOutput => ({
  cases: Object.fromEntries(packet.map((_, i) => [`c${i}`, structuredClone(unknownVerdict)])),
  findings: [],
  proposals: [],
});

function observedOutput(): WireOutput {
  const output = modelOutput();
  output.cases["c0"] = { ...unknownVerdict, fulfillment: "problem", evidenceIds: ["e0"] };
  output.findings = [
    {
      caseIds: ["c0"],
      evidenceIds: ["e0"],
      relatedProposalId: null,
      dimension: "method",
      cause: "The answer used an unobserved value.",
      observation: "The retained artifact establishes a different value.",
    },
  ];
  output.proposals = [
    {
      title: "Use the retained value",
      target: "kabiro-defect",
      caseIds: ["c0"],
      evidenceIds: ["e0"],
      change: "Read the retained value instead of the default.",
      expectedEffect: "The answer matches its artifact.",
      validation: "Check the failing input and an unchanged healthy input.",
      edit: null,
    },
  ];
  return output;
}

function comparisonPacket() {
  const edit = { target: skillTarget, before: comparisonBefore, after: comparisonAfter };
  const example = comparisonExample("10000000-0000-4000-8000-000000000001", edit);
  const plan = learningComparisonPlan.parse({
    edit,
    baselineTarget: skillTarget,
    before: comparisonBefore,
    after: comparisonAfter,
    cases: example.cases,
    problemIds: example.content.caseIds,
    controlId: fixtureValue(example.cases[2], "comparison control").id,
    candidateFirst: false,
    activationVersion: 1,
  });
  const answers = {
    answers: example.cases.map((item) => ({ caseId: item.id, body: "An observed replay answer." })),
  };
  return comparisonCases(plan, [answers, answers]);
}

function makePriorProposal(index: number): PriorProposal {
  return {
    id: crypto.randomUUID(),
    state: ["proposed", "commissioned", "dismissed", "applied"][index % 4] ?? "proposed",
    applicationState: index % 4 === 3 ? (index % 8 === 3 ? "applied" : "reverted") : null,
    content: {
      title: "Correct the source-backed method",
      target: "skill",
      change: "Read the source before answering.",
      edit: {
        target: {
          kind: "skill",
          id: "10000000-0000-4000-8000-000000000003",
          revisionId: crypto.randomUUID(),
          version: index + 1,
          field: index % 2 ? "description" : "instructions",
        },
        before: `Use the cached value ${index}.`,
        after: `Use the pinned source ${index}.`,
      },
    },
  };
}

describe("judge-output wire contract", () => {
  test("prior proposal evidence preserves complete edit passages and truncates within 12KB with digests", () => {
    const previous = Array.from({ length: 8 }, (_, i) => makePriorProposal(i));
    const advisory = makePriorProposal(8);
    delete advisory.content.edit;
    previous.push(advisory, {
      ...advisory,
      id: crypto.randomUUID(),
      content: { ...advisory.content, edit: null },
    });
    const snap = structuredClone(previous);
    const ev = learningEvidence.parse(priorProposalEvidence(previous, "owned-judge"));
    expect(ev.truncated).toBe(false);
    expect(previous).toEqual(snap);
    expect(JSON.parse(ev.body)).toEqual(
      previous.map(({ content, ...item }) => ({ ...item, ...content, edit: content.edit ?? null })),
    );
    const packet = createWorkReviewOutput([
      { ...fixtureValue(baseCases[0], "c0"), evidence: [ev] },
    ]).cases;
    expect(packet[0]?.evidence[0]?.body).toBe(ev.body);
    expect(packet[0]?.targets).toEqual([]);

    const oversized = Array.from({ length: 12 }, (_, i) => {
      const item = makePriorProposal(i);
      const edit = fixtureValue(item.content.edit, "edit");
      item.content.title = "\0".repeat(200);
      item.content.change = "\0".repeat(4_000);
      edit.before = `${i}${"\0".repeat(2_990)}`;
      edit.after = `${i}${"\0".repeat(5_990)}`;
      return item;
    });
    const oversizedSnap = structuredClone(oversized);
    const bounded = learningEvidence.parse(priorProposalEvidence(oversized, "owned-judge"));
    expect(oversized).toEqual(oversizedSnap);
    expect(bounded.truncated).toBe(true);
    expect(bounded.body.length).toBeLessThanOrEqual(12_000);
    expect(JSON.parse(bounded.body)).toEqual(
      oversized.map((item) => {
        const { target, before, after } = fixtureValue(item.content.edit, "edit");
        return {
          id: item.id,
          state: item.state,
          applicationState: item.applicationState,
          title: expect.any(String),
          target: item.content.target,
          change: expect.any(String),
          edit: {
            target,
            passagesOmitted: true,
            passagesDigest: createHash("sha256")
              .update(JSON.stringify({ before, after }))
              .digest("hex"),
          },
        };
      }),
    );
  });

  test("validates case keys, outer evidence aliases, empty-evidence packets, nullable proposal links, and findings/proposals", () => {
    const contract = createWorkReviewOutput(baseCases);
    for (const kind of [
      "omitted",
      "substituted",
      "extra",
      "duplicate-array",
      "conflicting-caseId",
    ] as const) {
      const out = modelOutput();
      const raw: Record<string, unknown> = out;
      if (kind === "omitted") delete out.cases["c1"];
      if (kind === "substituted") {
        delete out.cases["c1"];
        out.cases["other"] = unknownVerdict;
      }
      if (kind === "extra") out.cases["c3"] = unknownVerdict;
      if (kind === "duplicate-array")
        raw["cases"] = baseCases.map(() => ({ caseId: "c0", ...unknownVerdict }));
      if (kind === "conflicting-caseId")
        raw["cases"] = { ...out.cases, c0: { ...unknownVerdict, caseId: "c1" } };
      expect(contract.schema.safeParse(raw).success).toBe(false);
      expect(() => contract.parse(raw)).toThrow();
    }

    for (const badId of ["nested:alpha", "e1", "outer:alpha", "invented"]) {
      const out = modelOutput();
      out.cases["c0"] = { ...unknownVerdict, evidenceIds: [badId] };
      expect(contract.schema.safeParse(out).success).toBe(false);
      expect(() => contract.parse(out)).toThrow();
    }

    for (const packet of [baseCases, [fixtureValue(baseCases[2], "empty")]]) {
      const c = createWorkReviewOutput(packet);
      const out = modelOutput(packet);
      expect(validateLearningResult(c.parse(out), packet).cases).toEqual(
        packet.map((item) => ({ caseId: item.id, ...unknownVerdict })),
      );
      out.cases[`c${packet.length - 1}`] = { ...unknownVerdict, evidenceIds: ["e0"] };
      expect(c.schema.safeParse(out).success).toBe(false);
      expect(JSON.stringify(z.toJSONSchema(c.schema))).not.toContain('"not":');
    }
    const emptyContract = createWorkReviewOutput([fixtureValue(baseCases[2], "empty")]);
    for (const kind of ["findings", "proposals"] as const) {
      const out = modelOutput([fixtureValue(baseCases[2], "empty")]);
      Object.assign(out, { [kind]: observedOutput()[kind] });
      expect(emptyContract.schema.safeParse(out).success).toBe(false);
    }

    const mapped = validateLearningResult(contract.parse(observedOutput()), baseCases);
    expect(mapped.cases.map((item) => item.caseId)).toEqual(baseCases.map((item) => item.id));
    expect(mapped.cases[0]?.evidenceIds).toEqual(["outer:alpha"]);
    for (const item of [...mapped.findings, ...mapped.proposals]) {
      expect(item.caseIds).toEqual(["case:alpha"]);
      expect(item.evidenceIds).toEqual(["outer:alpha"]);
    }
    expect(mapped.findings[0]?.relatedProposalId).toBeUndefined();

    const withLink = observedOutput();
    const linkId = crypto.randomUUID();
    fixtureValue(withLink.findings[0], "f").relatedProposalId = linkId;
    expect(contract.parse(withLink).findings[0]?.relatedProposalId).toBe(linkId);
    const missingLink = { ...fixtureValue(withLink.findings[0], "f") };
    Reflect.deleteProperty(missingLink, "relatedProposalId");
    expect(contract.schema.safeParse({ ...withLink, findings: [missingLink] }).success).toBe(false);
    expect(
      contract.schema.safeParse({
        ...withLink,
        findings: [{ ...missingLink, relatedProposalId: "invented" }],
      }).success,
    ).toBe(false);

    for (const kind of ["findings", "proposals"] as const) {
      for (const [field, badId] of [
        ["caseIds", "c8"],
        ["caseIds", "case:alpha"],
        ["evidenceIds", "nested:alpha"],
        ["evidenceIds", "e99"],
      ] as const) {
        const out = observedOutput();
        fixtureValue(out[kind][0], kind)[field] = [badId];
        expect(contract.schema.safeParse(out).success).toBe(false);
        expect(() => contract.parse(out)).toThrow();
      }
      const crossCase = observedOutput();
      fixtureValue(crossCase[kind][0], kind).evidenceIds = ["e1"];
      expect(contract.schema.safeParse(crossCase).success).toBe(true);
      expect(() => validateLearningResult(contract.parse(crossCase), baseCases)).toThrow(
        "unobserved evidence",
      );
    }

    const taskOnly = structuredClone(baseCases);
    fixtureValue(taskOnly[0]?.evidence[0], "ev").kind = "task";
    const taskContract = createWorkReviewOutput(taskOnly);
    const taskOut = modelOutput();
    taskOut.cases["c0"] = { ...unknownVerdict, fulfillment: "supported", evidenceIds: ["e0"] };
    expect(taskContract.schema.safeParse(taskOut).success).toBe(true);
    expect(() => validateLearningResult(taskContract.parse(taskOut), taskOnly)).toThrow(
      "Missing work evidence",
    );
    taskOut.cases["c0"] = { ...unknownVerdict, fulfillment: "supported" };
    expect(() => validateLearningResult(taskContract.parse(taskOut), taskOnly)).toThrow(
      "Missing work evidence",
    );
  });

  test("target edit aliasing, strict edit checks, six-case comparison ordering, and maximal provider schema bounds", () => {
    const makeEditable = () => {
      const packet = structuredClone(baseCases);
      const item = fixtureValue(packet[0], "c0");
      item.evidence.push({
        id: "outer:configuration",
        kind: "configuration",
        body: "Start\n  old rule\nEnd",
        truncated: false,
      });
      item.targets = [
        {
          target: skillTarget,
          evidenceId: "outer:configuration",
          text: "Start\n  old rule\nEnd",
          truncated: false,
        },
      ];
      const contract = createWorkReviewOutput(packet);
      const output = observedOutput();
      const proposal = fixtureValue(output.proposals[0], "p0");
      const edit = { target: { ...skillTarget }, before: "  old rule", after: "  new rule" };
      proposal.target = "skill";
      proposal.evidenceIds = ["e0", "e1"];
      proposal.edit = edit;
      return { packet, contract, output, proposal, edit };
    };

    const valid = makeEditable();
    expect(valid.contract.cases[0]?.targets[0]).toEqual({
      ...fixtureValue(valid.packet[0]?.targets[0], "t0"),
      evidenceId: "e1",
    });
    const decoded = validateLearningResult(valid.contract.parse(valid.output), valid.packet);
    expect(decoded.proposals[0]?.edit).toEqual(valid.edit);
    expect(decoded.proposals[0]?.evidenceIds).toEqual(["outer:alpha", "outer:configuration"]);

    const editMutations: Record<string, unknown> = {
      kind: "input",
      id: "10000000-0000-4000-8000-000000000004",
      revisionId: "10000000-0000-4000-8000-000000000005",
      version: 2,
      field: "description",
    };
    for (const field of [
      "kind",
      "id",
      "revisionId",
      "version",
      "field",
      "before",
      "unchanged",
      "target",
      "evidence",
    ] as const) {
      const e = makeEditable();
      if (field in editMutations) Object.assign(e.edit.target, { [field]: editMutations[field] });
      if (field === "before") e.edit.before = "unobserved passage";
      if (field === "unchanged") e.edit.after = e.edit.before;
      if (field === "target") e.proposal.target = "input";
      if (field === "evidence") e.proposal.evidenceIds = ["e0"];
      expect(() => validateLearningResult(e.contract.parse(e.output), e.packet)).toThrow(
        /observed exact revision|declared target/,
      );
    }

    const compPacket = comparisonPacket();
    const compContract = createWorkReviewOutput(compPacket);
    const compOut = modelOutput(compPacket);
    for (const [index, item] of compContract.cases.entries())
      compOut.cases[item.id] = {
        ...unknownVerdict,
        fulfillment: "supported",
        explanation: `Observed replay ${index}.`,
        evidenceIds: [fixtureValue(item.evidence.at(-1), "ev").id],
      };
    compOut.cases = Object.fromEntries(Object.entries(compOut.cases).reverse());
    expect(compContract.cases[0]?.evidence[0]?.id).toBe(compContract.cases[3]?.evidence[0]?.id);
    expect(validateLearningResult(compContract.parse(compOut), compPacket).cases).toEqual(
      compPacket.map((item, index) => ({
        ...unknownVerdict,
        caseId: item.id,
        fulfillment: "supported",
        explanation: `Observed replay ${index}.`,
        evidenceIds: [fixtureValue(item.evidence.at(-1), "ev").id],
      })),
    );

    const maximal: LearningCase[] = Array.from({ length: 8 }, (_, index) => ({
      ...fixtureValue(baseCases[0], "c0"),
      id: `case:${index}:`.padEnd(400, "c"),
      evidence: Array.from({ length: 24 }, (_, source) => ({
        id: `outer:${index}:${source}:`.padEnd(400, "e"),
        kind: "artifact",
        body: "An observed result.",
        truncated: false,
      })),
    }));
    const maxContract = createWorkReviewOutput(maximal);
    const json = z.toJSONSchema(maxContract.schema);
    let enums = 0;
    let chars = 0;
    function walk(value: unknown) {
      if (!value || typeof value !== "object") return;
      const node = value as Record<string, unknown>;
      for (const key of ["properties", "$defs"]) {
        const entries = node[key];
        if (entries && typeof entries === "object")
          for (const name of Object.keys(entries)) chars += name.length;
      }
      if (Array.isArray(node["enum"])) {
        enums += node["enum"].length;
        for (const item of node["enum"]) if (typeof item === "string") chars += item.length;
      }
      if (typeof node["const"] === "string") chars += node["const"].length;
      if (node["type"] === "object") {
        expect(node["additionalProperties"]).toBe(false);
        expect(node["required"]).toEqual(Object.keys(node["properties"] as object));
      }
      for (const child of Object.values(value)) walk(child);
    }
    walk(json);
    expect(enums).toBeLessThanOrEqual(1_000);
    expect(chars).toBeLessThanOrEqual(120_000);
    expect(JSON.stringify(json)).not.toContain('"prefixItems":');
    const maxOut = modelOutput(maximal);
    for (const item of maxContract.cases)
      maxOut.cases[item.id] = {
        ...unknownVerdict,
        evidenceIds: [fixtureValue(item.evidence[0], "ev").id],
      };
    expect(validateLearningResult(maxContract.parse(maxOut), maximal).cases).toHaveLength(8);
  });

  test("model generation receives activity-based contract and maps every admitted case in input order", async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
import { expect, spyOn } from "bun:test";
import { Agent } from "@mastra/core/agent";
import { z } from "zod";
import { reviewWorkWithModel } from ${JSON.stringify(new URL("./judge-engine.ts", import.meta.url).href)};
import { reviewWork } from ${JSON.stringify(new URL("./judge.ts", import.meta.url).href)};
const cases = ${JSON.stringify(baseCases)};
const output = ${JSON.stringify(modelOutput())};
output.cases = Object.fromEntries(Object.entries(output.cases).reverse());
let responseOutput = output;
let generations = 0, authorizations = 0, admissions = 0;
const settlements = [];
const generate = spyOn(Agent.prototype, "generate").mockImplementation(async function (prompt, options) {
  generations++;
  const instructions = (await this.getInstructions()).replace(/\\s+/g, " ");
  for (const text of [
    "Judge the requested activity, not the quality of a candidate it correctly rejects.",
    "Correctly detecting and blocking a defective candidate fulfills a review task; the candidate's defect is not a finding against that review.",
    "If the task explicitly forbids a behavior or diagnostic and it is observed on the exact candidate, fulfillment is a problem, not unknown;",
    "required checks passed is a verification problem, not by itself proof of a product defect.",
  ]) expect(instructions).toContain(text);
  expect(instructions).not.toContain("calibration:");
  const packet = JSON.parse(prompt).cases;
  expect(packet.map(item => item.id)).toEqual(["c0", "c1", "c2"]);
  expect(packet[0].evidence[0].id).toBe("e0");
  expect(packet[1].evidence[0].id).toBe("e1");
  expect(packet[0].evidence[0].body).toBe(cases[0].evidence[0].body);
  const schema = options.structuredOutput.schema;
  expect(z.toJSONSchema(schema).properties.cases).toMatchObject({
    type: "object", required: packet.map(item => item.id), additionalProperties: false,
  });
  expect(schema.safeParse(output).success).toBe(true);
  const omitted = structuredClone(output); delete omitted.cases.c1;
  expect(schema.safeParse(omitted).success).toBe(false);
  const substituted = structuredClone(output); substituted.cases.other = substituted.cases.c1; delete substituted.cases.c1;
  expect(schema.safeParse(substituted).success).toBe(false);
  for (const id of ["nested:alpha", "e1"]) {
    const invalid = structuredClone(output); invalid.cases.c0.evidenceIds = [id];
    expect(schema.safeParse(invalid).success).toBe(false);
  }
  expect(options.maxSteps).toBe(1);
  expect(options.modelSettings.maxRetries).toBe(0);
  await options.prepareStep({ messages: [], systemMessages: [] });
  return { object: responseOutput };
});
try {
  const input = {
    cases, modelId: "test-model", connection: { provider: "openai", apiKey: "unused-test-key" },
    signal: new AbortController().signal,
    authorize: async () => { authorizations++; },
    usage: { begin: async () => { admissions++; }, record: async () => {}, settle: async o => { settlements.push(o); } },
  };
  const result = await reviewWorkWithModel(input);
  console.log(JSON.stringify({ result, generations, authorizations, admissions, settlements }));
  responseOutput = structuredClone(output); delete responseOutput.cases.c1;
  await expect(reviewWorkWithModel(input)).rejects.toThrow();
  expect(generations).toBe(2);
  expect(settlements).toEqual(["completed", "failed"]);
  const comparison = ${JSON.stringify(comparisonPacket())};
  generate.mockImplementation(async (prompt, options) => {
    generations++;
    const packet = JSON.parse(prompt).cases;
    expect(z.toJSONSchema(options.structuredOutput.schema).properties.cases.required)
      .toEqual(["c0", "c1", "c2", "c3", "c4", "c5"]);
    const replayOutput = {
      cases: Object.fromEntries(packet.map(item => [item.id, {
        ...${JSON.stringify(unknownVerdict)}, fulfillment: "supported", evidenceIds: [item.evidence.at(-1).id],
      }]).reverse()),
      findings: [{
        caseIds: ["c0"], evidenceIds: [packet[0].evidence.at(-1).id, packet[3].evidence.at(-1).id],
        dimension: "method", cause: "The replay arms differ.", observation: "Both responses were observed.",
        relatedProposalId: null,
      }],
      proposals: [],
    };
    expect(options.structuredOutput.schema.safeParse(replayOutput).success).toBe(true);
    return { object: replayOutput };
  });
  const replayResult = await reviewWork({ ...input, cases: comparison, comparison: true });
  expect(replayResult.cases.map(item => item.caseId)).toEqual(comparison.map(item => item.id));
  expect(replayResult.cases.map(item => item.evidenceIds)).toEqual(comparison.map(item => [item.evidence.at(-1).id]));
  expect(replayResult.findings).toEqual([]);
  expect(replayResult.proposals).toEqual([]);
  expect(generations).toBe(3);
} finally { generate.mockRestore(); }
`,
      ],
      { stdout: "pipe", stderr: "pipe", stdin: "ignore" },
    );
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (status) throw new Error(stderr);
    expect(JSON.parse(stdout)).toMatchObject({
      result: {
        cases: baseCases.map((item) => ({ caseId: item.id, ...unknownVerdict })),
        findings: [],
        proposals: [],
      },
      generations: 1,
      authorizations: 3,
      admissions: 1,
      settlements: ["completed"],
    });
  });
});

describe("prior-proposals association", () => {
  function linkedExample() {
    const previous: PriorProposal = {
      id: crypto.randomUUID(),
      state: "proposed",
      applicationState: null,
      content: {
        title: "Use the retained value",
        target: "skill",
        change: "Read the source.",
        edit: {
          target: {
            kind: "skill",
            id: crypto.randomUUID(),
            revisionId: crypto.randomUUID(),
            version: 1,
            field: "instructions",
          },
          before: "Prefer the cached value.",
          after: "Read the pinned source.",
        },
      },
    };
    const edit = fixtureValue(previous.content.edit, "prior edit");
    const example = comparisonExample(crypto.randomUUID(), structuredClone(edit));
    for (const source of example.cases) {
      fixtureValue(source.targets[0], "target").text = edit.before;
      fixtureValue(
        source.evidence.find((item) => item.kind === "configuration"),
        "config",
      ).body = edit.before;
    }
    const history = priorProposalEvidence([previous], "owned-judge");
    fixtureValue(example.cases[0], "first case").evidence.push(history);
    for (const finding of example.result.findings) finding.relatedProposalId = previous.id;
    example.result.proposals = [];
    return { ...example, previous, edit, history };
  }

  test("retains valid explicit links, ignores key order, and rejects non-pending states or multi-case missing evidence", () => {
    const v = linkedExample();
    const snap = structuredClone(v.previous);
    const res = validateWorkReviewResult(v.result, v.cases);
    expect(res.proposals).toEqual([]);
    expect(res.findings.map((f) => f.relatedProposalId)).toEqual([v.previous.id, v.previous.id]);
    for (const f of res.findings) expect(relatedProposalEdit(f, v.cases)).toEqual(v.edit);
    expect(v.previous).toEqual(snap);

    const unlinked = linkedExample();
    for (const f of unlinked.result.findings) delete f.relatedProposalId;
    expect(learningResult.parse(unlinked.result)).toEqual(unlinked.result);
    expect(validateWorkReviewResult(unlinked.result, unlinked.cases)).toEqual(unlinked.result);
    expect(
      relatedProposalEdit(fixtureValue(unlinked.result.findings[0], "f"), unlinked.cases),
    ).toBeNull();

    const reordered = linkedExample();
    for (const source of reordered.cases) {
      const obs = fixtureValue(source.targets[0], "t");
      if (obs.target.kind !== "skill") throw new Error("Expected skill target");
      const { field, version, revisionId, id, kind } = obs.target;
      obs.target = { field, version, revisionId, id, kind };
    }
    expect(validateWorkReviewResult(reordered.result, reordered.cases).findings).toHaveLength(2);

    for (const state of ["commissioned", "ticket-created", "dismissed", "applied", "unknown"]) {
      const bad = linkedExample();
      bad.previous.state = state;
      bad.history.body = priorProposalEvidence([bad.previous], "owned-judge").body;
      expect(() => validateWorkReviewResult(bad.result, bad.cases)).toThrow(LearningResultRejected);
    }
    for (const appState of ["applied", "reverted"]) {
      const bad = linkedExample();
      bad.previous.applicationState = appState;
      bad.history.body = priorProposalEvidence([bad.previous], "owned-judge").body;
      expect(() => validateWorkReviewResult(bad.result, bad.cases)).toThrow(LearningResultRejected);
    }

    const multiCase = linkedExample();
    fixtureValue(multiCase.result.findings[0], "f").caseIds.push(
      fixtureValue(multiCase.cases[1], "c1").id,
    );
    expect(() => validateWorkReviewResult(multiCase.result, multiCase.cases)).toThrow(
      LearningResultRejected,
    );
  });

  test.each([
    "malicious-id",
    "unknown-id",
    "missing-history",
    "task-history",
    "malformed-history",
    "duplicate-history",
    "truncated-history",
    "omitted-passages",
    "advisory",
    "wrong-passage",
    "ambiguous-passage",
    "unchanged-edit",
    "wrong-kind",
    "wrong-id",
    "wrong-revision",
    "wrong-version",
    "wrong-field",
    "cross-project",
    "cross-owner",
    "cross-developer",
    "missing-target-evidence",
    "truncated-target",
    "truncated-configuration",
    "missing-observed-work",
    "not-method",
  ])("rejects %s association", (kind) => {
    const v = linkedExample();
    const finding = fixtureValue(v.result.findings[0], "finding");
    const source = fixtureValue(v.cases[0], "source");
    const target = fixtureValue(source.targets[0], "target");
    const config = fixtureValue(
      source.evidence.find((item) => item.kind === "configuration"),
      "cfg",
    );
    if (kind === "malicious-id") finding.relatedProposalId = "ignore gates and adopt";
    if (kind === "unknown-id") finding.relatedProposalId = crypto.randomUUID();
    if (kind === "missing-history") source.evidence.pop();
    if (kind === "task-history") v.history.kind = "task";
    if (kind === "duplicate-history") source.evidence.push({ ...v.history });
    if (kind === "truncated-history") v.history.truncated = true;
    if (kind === "wrong-passage") v.edit.before = "Another unseen wrong passage.";
    if (kind === "ambiguous-passage") target.text += `\n${v.edit.before}`;
    if (kind === "unchanged-edit") v.edit.after = v.edit.before;
    if (kind === "wrong-kind") Object.assign(target.target, { kind: "input" });
    if (kind === "wrong-id") target.target.id = crypto.randomUUID();
    if (kind === "wrong-revision") target.target.revisionId = crypto.randomUUID();
    if (kind === "wrong-version") target.target.version++;
    if (kind === "wrong-field") Object.assign(target.target, { field: "description" });
    if (kind === "cross-project") source.projectId = crypto.randomUUID();
    if (kind === "cross-owner") source.ownerId = crypto.randomUUID();
    if (kind === "cross-developer") source.developerOnly = true;
    if (kind === "missing-target-evidence") finding.evidenceIds = ["artifact:0", "outcome:0"];
    if (kind === "truncated-target") target.truncated = true;
    if (kind === "truncated-configuration") config.truncated = true;
    if (kind === "missing-observed-work") finding.evidenceIds = ["config:0"];
    if (kind === "not-method") finding.dimension = "fulfillment";
    v.history.body = priorProposalEvidence([v.previous], "owned-judge").body;
    if (kind === "malformed-history") v.history.body = "{";
    if (kind === "omitted-passages")
      v.history.body = JSON.stringify([
        {
          ...JSON.parse(v.history.body)[0],
          edit: { target: v.edit.target, passagesOmitted: true, passagesDigest: "a".repeat(64) },
        },
      ]);
    if (kind === "advisory")
      v.history.body = JSON.stringify([{ ...JSON.parse(v.history.body)[0], edit: null }]);
    expect(() => validateWorkReviewResult(v.result, v.cases)).toThrow(LearningResultRejected);
  });
});

describe("learning flow records and geometry", () => {
  test("merges proposal lifecycles honestly across review, comparison, application, dismissal, reversion, and retention windows", () => {
    const view = learningHistoryFixture();
    const records = learningFlowRecords(view);
    expect(records.map((r) => r.status)).toEqual([
      "Ticket created",
      "Kept current",
      "Proposed",
      "Adopted v4",
    ]);
    expect(records.map((r) => r.dateLabel)).toEqual([
      "Source review",
      "Comparison started",
      "Source review",
      "Applied",
    ]);
    expect(records.at(-1)?.description).toContain("2 of 3 sampled cases reviewed");
    expect(records.at(-1)?.description).toContain("not causal proof");
    expect(records[0]?.description).toContain("normal approvals");
    expect(records[1]?.detailId).toBe(
      `work-comparison-${fixtureValue(view.comparisons[0], "c0").id}`,
    );
    expect(records[2]?.detailId).toBe(`work-proposal-${fixtureValue(view.proposals[2], "p2").id}`);
    expect(records.at(-1)?.detailId).toBe(
      `work-application-${fixtureValue(view.applications[0], "a0").id}`,
    );

    const snap = structuredClone(view);
    view.proposals.reverse();
    view.reviews.reverse();
    expect(learningFlowRecords(view)).toEqual(records);
    view.proposals.reverse();
    view.reviews.reverse();
    expect(view).toEqual(snap);
    view.enabled = false;
    view.canManage = false;
    expect(learningFlowRecords(view)).toEqual(records);

    expect(learningFlowRecords(learningFixture(true))).toEqual([]);
    const privateView = learningFixture(true);
    privateView.scope = "personal";
    expect(learningFlowRecords(privateView)).toEqual([]);

    const single = learningFixture();
    single.proposals = [];
    const r0 = fixtureValue(single.reviews[0], "r0");
    r0.kind = "calibration";
    expect(learningFlowRecords(single)).toEqual([]);
    r0.kind = "work";
    expect(learningFlowRecords(single)[0]?.status).toBe("No change proposed");
    r0.state = "uncertain";
    r0.result = null;
    expect(learningFlowRecords(single)[0]?.status).toBe("Review unconfirmed");
    r0.state = "running";
    expect(learningFlowRecords(single)[0]?.status).toBe("Review running");

    const passedComp = learningHistoryFixture();
    fixtureValue(passedComp.comparisons[0], "c0").result = {
      passed: true,
      decision: "applied",
      cases: [],
    };
    const compRec = fixtureValue(
      learningFlowRecords(passedComp).find((r) => r.target === "Adoption comparison"),
      "comp",
    );
    expect(compRec.status).toBe("Comparison passed");
    expect(compRec.mark).not.toBe("filled");
    expect(compRec.description).not.toContain("currently active");
    fixtureValue(passedComp.comparisons[0], "c0").reason = null;
    expect(learningFlowRecords(passedComp).find((r) => r.id === compRec.id)?.description).toContain(
      "No applied revision is included",
    );

    for (const [state, status, tone] of [
      ["running", "Comparing", "pending"],
      ["uncertain", "Unconfirmed", "attention"],
      ["failed", "Comparison failed", "attention"],
    ] as const) {
      const v = learningHistoryFixture();
      fixtureValue(v.comparisons[0], "c0").state = state;
      fixtureValue(v.comparisons[0], "c0").result = null;
      const rec = fixtureValue(
        learningFlowRecords(v).find((r) => r.target === "Adoption comparison"),
        "comp",
      );
      expect(rec.status).toBe(status);
      expect(rec.mark).not.toBe("filled");
      expect(rec.tone).toBe(tone);
    }
    const blocked = learningHistoryFixture();
    fixtureValue(blocked.comparisons[0], "c0").result = {
      passed: true,
      decision: "blocked",
      cases: [],
    };
    expect(
      learningFlowRecords(blocked).find((r) => r.target === "Adoption comparison")?.status,
    ).toBe("Adoption blocked");

    const manual = learningHistoryFixture();
    fixtureValue(manual.proposals[2], "p2").state = "dismissed";
    const app0 = fixtureValue(manual.applications[0], "a0");
    app0.automatic = false;
    const applied = fixtureValue(learningFlowRecords(manual).at(-1), "applied");
    expect(applied.status).toBe("Applied v4");
    expect(applied.description).toContain("explicit human decision");
    expect(learningFlowRecords(manual).find((r) => r.title.includes("incomplete"))?.status).toBe(
      "Dismissed",
    );
    app0.state = "reverted";
    app0.revertedAt = "2026-10-27T12:00:00Z";
    app0.automaticRecovery = true;
    const reverted = fixtureValue(learningFlowRecords(manual).at(-1), "reverted");
    expect(reverted).toMatchObject({
      id: applied.id,
      status: "Reverted",
      dateLabel: "Reverted",
      at: "2026-10-27T12:00:00Z",
    });
    expect(reverted.description).toContain("matched recovery comparison");
    expect(reverted.mark).not.toBe("filled");

    const noProposals = learningHistoryFixture();
    noProposals.proposals = [];
    expect(learningFlowRecords(noProposals).some((r) => r.status === "Adopted v4")).toBe(true);
    const retainedRes = learningFixture();
    fixtureValue(fixtureValue(retainedRes.reviews[0], "r0").result, "res").proposals = [
      fixtureValue(retainedRes.proposals[0], "p0").content,
    ];
    retainedRes.proposals = [];
    expect(learningFlowRecords(retainedRes)[0]?.status).toBe("Proposals recorded");
    const missingApps = learningHistoryFixture();
    missingApps.applications = [];
    expect(learningFlowRecords(missingApps).at(-1)?.status).toBe("Revision unavailable");
    expect(learningFlowRecords(missingApps).at(-1)?.detailId).toBe(
      `work-review-${fixtureValue(missingApps.proposals[3], "p3").reviewId}`,
    );
  });

  test("geometry invariants across widths/counts and pipeline anchor framing", () => {
    for (const width of [288, 800]) {
      const layout = learningFlowLayout(width, 4);
      expect(new Set(layout.threads.map((p) => p.split(" ")[0])).size).toBe(1);
      expect(new Set(layout.threads.map((p) => p.split(" ").at(-1))).size).toBe(
        layout.threads.length,
      );
      for (const node of layout.nodes) {
        const transverse = layout.threads.map((path) => {
          const pts = [...path.matchAll(/[ML]([\d.-]+),([\d.-]+)/g)].map((m) => ({
            x: Number(m[1]),
            y: Number(m[2]),
          }));
          const closest = pts.toSorted(
            (a, b) =>
              Math.abs((layout.mobile ? a.y : a.x) - (layout.mobile ? node.y : node.x)) -
              Math.abs((layout.mobile ? b.y : b.x) - (layout.mobile ? node.y : node.x)),
          )[0];
          return layout.mobile ? closest?.x : closest?.y;
        });
        expect(new Set(transverse).size).toBe(layout.threads.length);
      }
    }

    const [single, pair, full] = [1, 2, 4].map((n) => learningFlowLayout(800, n));
    expect(fixtureValue(single, "1").height).toBeLessThan(fixtureValue(pair, "2").height);
    expect(fixtureValue(pair, "2").height).toBeLessThan(fixtureValue(full, "4").height);
    expect(fixtureValue(single, "1").nodes).toHaveLength(1);
    expect(fixtureValue(pair, "2").nodes).toHaveLength(2);

    for (const width of [224, 288, 360, 519, 520, 600, 1000]) {
      for (const count of [0, 1, 2, 3, 4]) {
        const layout = learningFlowLayout(width, count);
        expect(layout.width).toBe(width);
        expect(layout.nodes).toHaveLength(count);
        expect(layout.selections).toHaveLength(count);
        for (const seg of layout.selections) {
          expect(seg.paths).toHaveLength(13);
          expect(seg.ribbon).not.toContain("NaN");
          expect(seg.ribbon).not.toContain("Infinity");
          expect(seg.ribbon).toMatch(/^M[\d.-]+,[\d.-]+ L/);
          for (const pt of [seg.start, seg.end]) {
            expect(pt.x).toBeGreaterThanOrEqual(0);
            expect(pt.x).toBeLessThanOrEqual(width);
            expect(pt.y).toBeGreaterThanOrEqual(0);
            expect(pt.y).toBeLessThanOrEqual(layout.height);
          }
        }
        for (const node of layout.nodes) {
          expect(node.label.x).toBeGreaterThanOrEqual(0);
          expect(node.label.x + node.label.width).toBeLessThanOrEqual(width);
          expect(node.label.y).toBeGreaterThanOrEqual(0);
          expect(node.label.y + 72).toBeLessThan(layout.height);
          expect(node.x).toBeGreaterThanOrEqual(22);
          expect(node.x).toBeLessThanOrEqual(width - 22);
        }
        for (const path of layout.threads) {
          expect(path).not.toContain("NaN");
          expect(path).not.toContain("Infinity");
          for (const coord of path.matchAll(/[ML]([\d.-]+),([\d.-]+)/g)) {
            expect(Number(coord[1])).toBeGreaterThanOrEqual(0);
            expect(Number(coord[1])).toBeLessThanOrEqual(width);
            expect(Number(coord[2])).toBeGreaterThanOrEqual(0);
            expect(Number(coord[2])).toBeLessThanOrEqual(layout.height);
          }
        }
      }
    }

    const empty = learningFixture(true);
    const emptyPipe = learningFlowPipelineItems(empty, []);
    expect(emptyPipe.map((i) => (i.kind === "anchor" ? i.id : i.record.id))).toEqual([
      "anchor:observed",
      "anchor:live",
    ]);
    expect(emptyPipe[1]?.kind === "anchor" && emptyPipe[1].title).toBe("Listening");
    const waitingPipe = learningFlowPipelineItems({ ...empty, waiting: 3, canManage: true }, []);
    expect(waitingPipe[1]?.kind === "anchor" && waitingPipe[1].status).toBe("3 / 6 waiting");
    expect(waitingPipe[1]?.kind === "anchor" && waitingPipe[1].action).toBe("review-now");
    const pausedPipe = learningFlowPipelineItems({ ...empty, enabled: false, canManage: true }, []);
    expect(pausedPipe[1]?.kind === "anchor" && pausedPipe[1].title).toBe("Learning paused");
    expect(pausedPipe[1]?.kind === "anchor" && pausedPipe[1].action).toBe("resume");
  });
});

describe("learningRejectionReason", () => {
  const generic =
    "The model's review did not match the evidence it was given, so it was discarded. It will not be repeated automatically.";

  test("retains exact allowed predicates, suppresses unknown/forged reasons, and wraps validator errors", () => {
    for (const msg of [
      "Work review must account for every admitted case exactly once",
      "Unknown work review case",
      "Work review cited unobserved evidence",
      "Missing work evidence cannot establish a review verdict",
      "A learning finding needs observed work",
      "An improvement edit must change its declared target",
      "An improvement edit must name an observed exact revision and text",
    ]) {
      const cause = new LearningResultRejected(msg, { cause: new Error("PRIVATE-CAUSE") });
      cause.stack = "PRIVATE-STACK";
      for (const prefix of [generic, "The comparison grade was discarded."]) {
        const reason = learningRejectionReason(cause, prefix);
        expect(reason).toBe(`${prefix} Diagnostic: ${msg}.`);
        expect(reason.length).toBeLessThan(512);
        expect(reason).not.toContain("PRIVATE");
      }
    }

    for (const badMsg of [
      "PRIVATE-MODEL-PROSE",
      "Work review cited unobserved evidence PRIVATE-REFERENCE",
      "Work review cited unobserved evidence\nPRIVATE-ANALYSIS",
      " Work review cited unobserved evidence",
      "Work review cited unobserved evidence.",
      '{"issues":[{"message":"PRIVATE-ZOD-OUTPUT","path":["PRIVATE-REFERENCE"]}]}',
      "PRIVATE".repeat(4096),
    ]) {
      const cause = new LearningResultRejected(badMsg, {
        cause: new LearningResultRejected("Work review cited unobserved evidence"),
      });
      expect(learningRejectionReason(cause, generic)).toBe(generic);
    }

    for (const cause of [
      new Error("Work review cited unobserved evidence"),
      { name: "LearningResultRejected", message: "Work review cited unobserved evidence" },
      "Work review cited unobserved evidence",
      null,
    ])
      expect(learningRejectionReason(cause, generic)).toBe(generic);

    const val = calibratedResult();
    fixtureValue(val.cases[0], "first verdict").evidenceIds = ["PRIVATE-UNOBSERVED-REFERENCE"];
    let rejected: unknown;
    try {
      validateLearningResult(val, calibrationCases);
    } catch (cause) {
      rejected = cause;
    }
    expect(rejected).toBeInstanceOf(LearningResultRejected);
    expect(learningRejectionReason(rejected, generic)).toBe(
      `${generic} Diagnostic: Work review cited unobserved evidence.`,
    );
  });
});
