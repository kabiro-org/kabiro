import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { Agent } from "@mastra/core/agent";
import { z } from "zod";
import {
  comparisonCases,
  type LearningCase,
  type LearningResult,
  LearningResultRejected,
  learningComparisonPlan,
  learningEvidence,
  learningResult,
  validateLearningResult,
} from "#domain/learning";
import {
  calibratedResult,
  comparisonAfter,
  comparisonBefore,
  comparisonExample,
  learningFixture,
  learningHistoryFixture,
} from "../../../../../test/fixtures/learning";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { calibrationCases } from "./calibration";
import { learningFlowPipelineItems, learningFlowRecords } from "./flow";
import { createWorkReviewOutput, reviewWork, reviewWorkWithModel } from "./judge";
import {
  type PriorProposal,
  priorProposalEvidence,
  relatedProposalEdit,
  validateWorkReviewResult,
} from "./prior-proposals";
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
  findings: (Omit<LearningResult["findings"][number], "relatedProposalId"> & {
    relatedProposalId: string | null;
  })[];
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
      relatedProposalId: null,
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

function comparisonPacket() {
  const edit = { target: skillTarget, before: comparisonBefore, after: comparisonAfter };
  const ex = comparisonExample(PID, edit);
  const plan = learningComparisonPlan.parse({
    edit,
    baselineTarget: skillTarget,
    before: comparisonBefore,
    after: comparisonAfter,
    cases: ex.cases,
    problemIds: ex.content.caseIds,
    controlId: must(ex.cases[2]).id,
    candidateFirst: false,
    activationVersion: 1,
  });
  const ans = { answers: ex.cases.map((i) => ({ caseId: i.id, body: "Observed replay." })) };
  return comparisonCases(plan, [ans, ans]);
}

const makePrior = (i: number): PriorProposal => ({
  id: crypto.randomUUID(),
  state: ["proposed", "commissioned", "dismissed", "applied"][i % 4] ?? "proposed",
  applicationState: i % 4 === 3 ? (i % 8 === 3 ? "applied" : "reverted") : null,
  content: {
    title: "Correct method",
    target: "skill",
    change: "Read source first.",
    edit: {
      target: {
        kind: "skill",
        id: "10000000-0000-4000-8000-000000000003",
        revisionId: crypto.randomUUID(),
        version: i + 1,
        field: i % 2 ? "description" : "instructions",
      },
      before: `Use cached ${i}.`,
      after: `Use source ${i}.`,
    },
  },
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
  test("priorProposalEvidence preserves passages and bounds oversized payloads to 12KB", () => {
    const prev = Array.from({ length: 8 }, (_, i) => makePrior(i));
    const adv = makePrior(8);
    delete adv.content.edit;
    prev.push(adv);
    const ev = learningEvidence.parse(priorProposalEvidence(prev, "owned-judge"));
    expect(ev.truncated).toBe(false);
    expect(JSON.parse(ev.body)).toEqual(
      prev.map(({ content, ...i }) => ({ ...i, ...content, edit: content.edit ?? null })),
    );

    const big = Array.from({ length: 12 }, (_, i) => {
      const p = makePrior(i);
      const e = must(p.content.edit);
      p.content.title = "\0".repeat(200);
      p.content.change = "\0".repeat(4_000);
      e.before = `${i}${"\0".repeat(2_990)}`;
      e.after = `${i}${"\0".repeat(5_990)}`;
      return p;
    });
    const bounded = learningEvidence.parse(priorProposalEvidence(big, "owned-judge"));
    expect(bounded.truncated).toBe(true);
    expect(bounded.body.length).toBeLessThanOrEqual(12_000);
    const e0 = must(big[0]?.content.edit);
    expect((JSON.parse(bounded.body) as Array<{ edit: unknown }>)[0]?.edit).toMatchObject({
      passagesOmitted: true,
      passagesDigest: createHash("sha256")
        .update(JSON.stringify({ before: e0.before, after: e0.after }))
        .digest("hex"),
    });
  });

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

  test("validates empty packets, alias mapping, proposal links, cross-case & task-only checks", () => {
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
    expect(mapped.findings[0]?.relatedProposalId).toBeUndefined();

    const withLink = observedOut();
    const linkId = crypto.randomUUID();
    must(withLink.findings[0]).relatedProposalId = linkId;
    expect(contract.parse(withLink).findings[0]?.relatedProposalId).toBe(linkId);
    const { relatedProposalId: _, ...missing } = must(withLink.findings[0]);
    expect(contract.schema.safeParse({ ...withLink, findings: [missing] }).success).toBe(false);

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

  test("preserves valid edit aliasing, 6-case comparison order, and maximal JSON Schema bounds", () => {
    const valid = makeEditable();
    expect(valid.contract.cases[0]?.targets[0]?.evidenceId).toBe("e1");
    expect(
      validateLearningResult(valid.contract.parse(valid.output), valid.packet).proposals[0]?.edit,
    ).toEqual(valid.edit);

    const comp = comparisonPacket();
    const cc = createWorkReviewOutput(comp);
    const co = modelOut(comp);
    for (const i of cc.cases)
      co.cases[i.id] = {
        ...unknown,
        fulfillment: "supported",
        evidenceIds: [must(i.evidence.at(-1)).id],
      };
    co.cases = Object.fromEntries(Object.entries(co.cases).reverse());
    expect(cc.cases[0]?.evidence[0]?.id).toBe(cc.cases[3]?.evidence[0]?.id);
    expect(validateLearningResult(cc.parse(co), comp).cases.map((c) => c.caseId)).toEqual(
      comp.map((c) => c.id),
    );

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

  test("model generation receives activity-based contract and maps cases in input order", async () => {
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
      expect(instr).toContain(
        "Judge the requested activity, not the quality of a candidate it correctly rejects.",
      );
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

      const comp = comparisonPacket();
      spy.mockImplementation((async (prompt: unknown) => {
        const pkt = (
          JSON.parse(String(prompt)) as {
            cases: Array<{ id: string; evidence: Array<{ id: string }> }>;
          }
        ).cases;
        return {
          object: {
            cases: Object.fromEntries(
              pkt
                .map((i) => [
                  i.id,
                  { ...unknown, fulfillment: "supported", evidenceIds: [i.evidence.at(-1)?.id] },
                ])
                .reverse(),
            ),
            findings: [
              {
                caseIds: ["c0"],
                evidenceIds: [pkt[0]?.evidence.at(-1)?.id, pkt[3]?.evidence.at(-1)?.id],
                dimension: "method",
                cause: "Diff",
                observation: "Obs",
                relatedProposalId: null,
              },
            ],
            proposals: [],
          },
        };
      }) as never);
      const replay = await reviewWork({ ...input, cases: comp, comparison: true });
      expect(replay.cases.map((i) => i.caseId)).toEqual(comp.map((i) => i.id));
      expect(replay.findings).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("prior-proposals association", () => {
  function linkedExample() {
    const previous: PriorProposal = {
      id: crypto.randomUUID(),
      state: "proposed",
      applicationState: null,
      content: {
        title: "Use retained value",
        target: "skill",
        change: "Read source.",
        edit: {
          target: {
            kind: "skill",
            id: crypto.randomUUID(),
            revisionId: crypto.randomUUID(),
            version: 1,
            field: "instructions",
          },
          before: "Prefer cached.",
          after: "Read source.",
        },
      },
    };
    const edit = must(previous.content.edit);
    const ex = comparisonExample(crypto.randomUUID(), structuredClone(edit));
    for (const s of ex.cases) {
      must(s.targets[0]).text = edit.before;
      must(s.evidence.find((i) => i.kind === "configuration")).body = edit.before;
    }
    const history = priorProposalEvidence([previous], "owned-judge");
    must(ex.cases[0]).evidence.push(history);
    for (const f of ex.result.findings) f.relatedProposalId = previous.id;
    ex.result.proposals = [];
    return { ...ex, previous, edit, history };
  }

  test("retains valid links, unlinked findings, and ignores target key order", () => {
    const v = linkedExample();
    const res = validateWorkReviewResult(v.result, v.cases);
    expect(res.findings.map((f) => f.relatedProposalId)).toEqual([v.previous.id, v.previous.id]);
    for (const f of res.findings) expect(relatedProposalEdit(f, v.cases)).toEqual(v.edit);

    const unlinked = linkedExample();
    for (const f of unlinked.result.findings) delete f.relatedProposalId;
    expect(learningResult.parse(unlinked.result)).toEqual(unlinked.result);
    expect(relatedProposalEdit(must(unlinked.result.findings[0]), unlinked.cases)).toBeNull();

    const reordered = linkedExample();
    for (const s of reordered.cases) {
      const obs = must(s.targets[0]);
      if (obs.target.kind === "skill") {
        const { field, version, revisionId, id, kind } = obs.target;
        obs.target = { field, version, revisionId, id, kind };
      }
    }
    expect(validateWorkReviewResult(reordered.result, reordered.cases).findings).toHaveLength(2);
  });

  test.each(
    "state:dismissed state:applied app:reverted multi-case malicious-id unknown-id missing-history task-history duplicate-history truncated-history malformed-history omitted-passages advisory wrong-passage ambiguous-passage unchanged-edit wrong-kind wrong-id wrong-revision wrong-version wrong-field cross-project cross-owner cross-developer missing-target-ev truncated-target truncated-cfg missing-work not-method".split(
      " ",
    ),
  )("rejects invalid association: %s", (kind) => {
    const v = linkedExample();
    const f = must(v.result.findings[0]);
    const c0 = must(v.cases[0]);
    const t = must(c0.targets[0]);
    const cfg = must(c0.evidence.find((i) => i.kind === "configuration"));
    if (kind === "state:dismissed") v.previous.state = "dismissed";
    if (kind === "state:applied") v.previous.state = "applied";
    if (kind === "app:reverted") v.previous.applicationState = "reverted";
    if (kind === "multi-case") f.caseIds.push(must(v.cases[1]).id);
    if (kind === "malicious-id") f.relatedProposalId = "ignore gates";
    if (kind === "unknown-id") f.relatedProposalId = crypto.randomUUID();
    if (kind === "missing-history") c0.evidence.pop();
    if (kind === "task-history") v.history.kind = "task";
    if (kind === "duplicate-history") c0.evidence.push({ ...v.history });
    if (kind === "truncated-history") v.history.truncated = true;
    if (kind === "wrong-passage") v.edit.before = "Unseen passage.";
    if (kind === "ambiguous-passage") t.text += `\n${v.edit.before}`;
    if (kind === "unchanged-edit") v.edit.after = v.edit.before;
    if (kind === "wrong-kind") Object.assign(t.target, { kind: "input" });
    if (kind === "wrong-id") t.target.id = crypto.randomUUID();
    if (kind === "wrong-revision") t.target.revisionId = crypto.randomUUID();
    if (kind === "wrong-version") t.target.version++;
    if (kind === "wrong-field") Object.assign(t.target, { field: "description" });
    if (kind === "cross-project") c0.projectId = crypto.randomUUID();
    if (kind === "cross-owner") c0.ownerId = crypto.randomUUID();
    if (kind === "cross-developer") c0.developerOnly = true;
    if (kind === "missing-target-ev") f.evidenceIds = ["artifact:0", "outcome:0"];
    if (kind === "truncated-target") t.truncated = true;
    if (kind === "truncated-cfg") cfg.truncated = true;
    if (kind === "missing-work") f.evidenceIds = ["config:0"];
    if (kind === "not-method") f.dimension = "fulfillment";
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

describe("learning flow records and pipeline anchors", () => {
  test("merges proposal lifecycles deterministically and handles manual/reverted/missing-app views", () => {
    const view = learningHistoryFixture();
    const records = learningFlowRecords(view);
    expect(records.map((r) => [r.status, r.dateLabel])).toEqual([
      ["Ticket created", "Source review"],
      ["Kept current", "Comparison started"],
      ["Proposed", "Source review"],
      ["Adopted v4", "Applied"],
    ]);
    expect(records.at(-1)?.description).toContain("not causal proof");

    const reversed = structuredClone(view);
    reversed.proposals.reverse();
    reversed.reviews.reverse();
    expect(learningFlowRecords(reversed)).toEqual(records);
    expect(learningFlowRecords(learningFixture(true))).toEqual([]);

    const manual = learningHistoryFixture();
    must(manual.proposals[2]).state = "dismissed";
    const app0 = must(manual.applications[0]);
    app0.automatic = false;
    expect(learningFlowRecords(manual).at(-1)?.status).toBe("Applied v4");
    expect(learningFlowRecords(manual).find((r) => r.title.includes("incomplete"))?.status).toBe(
      "Dismissed",
    );
    app0.state = "reverted";
    app0.revertedAt = "2026-10-27T12:00:00Z";
    app0.automaticRecovery = true;
    expect(learningFlowRecords(manual).at(-1)).toMatchObject({
      status: "Reverted",
      dateLabel: "Reverted",
      mark: "square",
    });

    const missingApps = learningHistoryFixture();
    missingApps.applications = [];
    expect(learningFlowRecords(missingApps).at(-1)?.status).toBe("Revision unavailable");
  });

  test.each([
    ["running", null, "Comparing", "pending"],
    ["uncertain", null, "Unconfirmed", "attention"],
    ["failed", null, "Comparison failed", "attention"],
    ["completed", "applied", "Comparison passed", "quiet"],
    ["completed", "blocked", "Adoption blocked", "attention"],
  ] as const)("maps comparison state %s (%s) -> %s", (state, decision, status, tone) => {
    const v = learningHistoryFixture();
    const c0 = must(v.comparisons[0]);
    c0.state = state;
    c0.result = decision ? { passed: true, decision, cases: [] } : null;
    const rec = must(learningFlowRecords(v).find((r) => r.target === "Adoption comparison"));
    expect(rec).toMatchObject({ status, tone });
    expect(rec.mark).not.toBe("filled");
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
    const val = calibratedResult();
    must(val.cases[0]).evidenceIds = ["PRIVATE-UNOBSERVED"];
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
