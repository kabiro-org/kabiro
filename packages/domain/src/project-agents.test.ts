import {
  buildMastraWiringPrompt,
  discoverRepoTargetFolders,
  evaluateMastraIntegrationStatus,
  isAgentSyncedWithRepo,
  isMastraCandidatePath,
  isMastraPackageManifestPath,
  normalizeProjectAgentCapabilities,
  projectAgentPublishBranch,
  requiredPackagesForVoice,
  slugifyAgentName,
} from "./project-agents";
import { generateMastraAgentFiles } from "./project-agents-files";
import { evaluateWorkflowBranchLabel, parseMastraRepoFiles } from "./project-agents-repo";
import { expect, test } from "bun:test";

type AgentIn = Parameters<typeof generateMastraAgentFiles>[0];

const mkAgent = (o: Partial<AgentIn> = {}): AgentIn => ({
  slug: "support-agent",
  name: "Support Agent",
  description: "",
  instructions: "Be helpful.",
  modelId: "gpt-6.1-sol",
  defaultModelId: null,
  temperature: null,
  memoryEnabled: true,
  skills: [],
  knowledgeDocs: [],
  evals: [],
  ...o,
});

const rf = (path: string, content: string) => ({ path, content });

const has = (t: string | undefined, ...ps: string[]) => {
  for (const s of ps) expect(t).toContain(s);
};

test("agents generation, bootstrap, Mastra repo parsing, integration status, and capabilities", () => {
  expect([
    slugifyAgentName("Kunden-Support Assistent (DE)"),
    slugifyAgentName("Tages-Update für Teams!"),
    slugifyAgentName("   "),
    projectAgentPublishBranch("Support Helper!"),
  ]).toEqual([
    "kunden-support-assistent-de",
    "tages-update-fur-teams",
    "agent",
    "kabiro/agent-support-helper",
  ]);

  const doc = {
    id: "k1",
    name: "Refund Policy.pdf",
    mediaType: "application/pdf",
    content: "Refunds 30 days.",
    bytes: 16,
    addedAt: "2026-12-04T00:00:00.000Z",
  };
  const files = generateMastraAgentFiles(
    mkAgent({
      description: "Answers.",
      instructions: "Stay concise.",
      temperature: 0.2,
      skills: [{ id: "s1", name: "Escalation Guide", content: "Hand off." }],
      knowledgeDocs: [doc],
      evals: [{ name: "Refund", prompt: "Refund?", expected: "30 days" }],
    }),
  );
  const p = "src/mastra/agents/support-agent";
  expect(files.map((f) => f.path)).toEqual([
    `${p}/config.ts`,
    `${p}/instructions.md`,
    `${p}/skills/escalation-guide/SKILL.md`,
    `${p}/knowledge/refund-policy.md`,
    `${p}/evals.json`,
  ]);
  has(files[0]?.content, 'model: "openai/gpt-6.1-sol"', "temperature: 0.2");
  has(files[1]?.content, "Stay concise.");
  has(files[3]?.content, "Refunds 30 days.");

  const boots: [NonNullable<AgentIn["bootstrap"]>, string[]][] = [
    [
      { includeTelemetry: true, includeIndex: true, promptVersion: "v3" },
      ["src/mastra/telemetry.ts", "src/mastra/index.ts"],
    ],
    [
      { includeTelemetry: true, includeIndex: false, promptVersion: "v2" },
      ["src/mastra/telemetry.ts"],
    ],
    [{ includeTelemetry: false, includeIndex: false }, []],
  ];
  for (const [bootstrap, extra] of boots) {
    const out = generateMastraAgentFiles(mkAgent({ bootstrap }));
    expect(out.map((f) => f.path)).toEqual([`${p}/config.ts`, `${p}/instructions.md`, ...extra]);
    if (bootstrap.includeTelemetry)
      has(
        out.find((f) => f.path.endsWith("telemetry.ts"))?.content,
        "KABIRO_OTEL_ENDPOINT",
        "/v1/traces",
        bootstrap.promptVersion ?? "v1",
      );
    if (bootstrap.includeIndex)
      has(
        out.find((f) => f.path.endsWith("index.ts"))?.content,
        "new Mastra",
        "supportAgentAgent",
        "./telemetry",
      );
  }

  const wfSrc = [
    'import { createStep, createWorkflow } from "@mastra/core/workflows";',
    'const c = createStep({ id: "classify-request", execute: async ({ mastra }) => mastra.getAgent("triage").generate("hi") });',
    'const a = createStep({ id: "manager-approval", execute: async ({ suspend }) => suspend({ reason: "x" }) });',
    'const n = createStep({ id: "send-notification", execute: async () => fetch("https://example.com/hook") });',
    'export const wf = createWorkflow({ id: "customer-onboarding", description: "Onboarding" }).then(c).branch([[async ({ inputData }) => inputData.amountEur > 500, a], [async () => true, n]]).commit();',
  ].join("\n");
  const parsed = parseMastraRepoFiles([
    rf(
      "src/mastra/agents/triage/config.ts",
      'import { agentConfig } from "@mastra/core/agent"; export default agentConfig({ id: "triage", name: "Triage Agent", model: "openai/gpt-6.1-sol" });',
    ),
    rf("src/mastra/agents/triage/instructions.md", "Classify."),
    rf(
      "src/mastra/tools/lookup-order.ts",
      'import { createTool } from "@mastra/core/tools"; export const t = createTool({ id: "lookup-order", description: "Fetch order", execute: async () => ({}) });',
    ),
    rf("src/mastra/workflows/onboarding.ts", wfSrc),
  ]);
  expect(parsed.repoAgents[0]).toMatchObject({
    id: "triage",
    name: "Triage Agent",
    model: "openai/gpt-6.1-sol",
  });
  expect(parsed.repoTools[0]).toMatchObject({ id: "lookup-order", description: "Fetch order" });
  const wf = parsed.repoWorkflows[0];
  expect([wf?.id, wf?.nodes.map((n) => `${n.id}:${n.kind}`)]).toEqual([
    "customer-onboarding",
    "__start__:start classify-request:agent branch-2:branch manager-approval:suspend send-notification:tool __end__:end".split(
      " ",
    ),
  ]);
  const br = wf?.nodes.find((n) => n.kind === "branch");
  expect([br?.nextIds, br?.edgeLabels]).toEqual([
    ["manager-approval", "send-notification"],
    { "manager-approval": "amountEur > 500", "send-notification": "Default" },
  ]);

  expect([
    isMastraCandidatePath("apps/assistant-api/src/mastra/agents/anna/config.ts"),
    isMastraCandidatePath("node_modules/@mastra/core/src/mastra/index.ts"),
    isMastraCandidatePath("dist/src/mastra/index.js"),
    discoverRepoTargetFolders(
      "package.json apps/assistant-api/package.json apps/web/package.json packages/agent-core/package.json node_modules/foo/package.json".split(
        " ",
      ),
    ),
  ]).toEqual([true, false, false, ["apps/assistant-api", "apps/web", "packages/agent-core"]]);

  const root = "apps/assistant-api/src/mastra";
  const nested = parseMastraRepoFiles([
    rf(
      `${root}/agents/anna/config.ts`,
      'export default agentConfig({ id: "anna", name: "Anna", model: "google/gemini-3.1-flash-lite" });',
    ),
    rf(`${root}/agents/anna/instructions.md`, "Route."),
  ]);
  const a0 = nested.repoAgents[0];
  expect([nested.mastraRoots, a0?.mastraRoot]).toEqual([[root], root]);
  const g1 = generateMastraAgentFiles(
    mkAgent({
      mastraRoot: root,
      slug: "anna",
      name: "Anna",
      instructions: "Route.",
      modelId: "gemini-3.1-flash-lite",
    }),
  );
  expect(g1[0]?.path).toBe(`${root}/agents/anna/config.ts`);
  if (!a0) throw new Error("expected agent");
  const sb = { description: "", skills: [], knowledgeDocs: [] };
  expect([
    isAgentSyncedWithRepo({ ...sb, instructions: "Route.\n" }, a0),
    isAgentSyncedWithRepo({ ...sb, instructions: "X" }, a0),
  ]).toEqual([true, false]);

  const lbs: [string, Record<string, unknown>, boolean | null][] = [
    ["> 500 EUR", { amountEur: 780 }, true],
    ["> 500 EUR", { amountEur: 120 }, false],
    ["amountEur <= 500", { amountEur: 500 }, true],
    ["category === 'refund'", { category: "refund" }, true],
    ["category === 'refund'", { category: "billing" }, false],
    ["Auto-resolve", { amountEur: 100 }, null],
    ["Default", {}, null],
  ];
  for (const [lb, pay, want] of lbs) expect(evaluateWorkflowBranchLabel(lb, pay)).toBe(want);

  const gPkg = "@mastra/voice-google-gemini-live";
  const gKey = "GOOGLE_GENERATIVE_AI_API_KEY";
  const sPkg = "@chat-adapter/slack";
  const chkI = (inst: string[], env: string[], reqP: string[], reqE: string[], want: unknown) => {
    const r = evaluateMastraIntegrationStatus({
      installedPackages: inst,
      configuredEnvKeys: env,
      requiredPackages: reqP,
      requiredEnvVars: reqE,
    });
    expect<unknown>([r.status, r.missingPackages, r.missingEnvVars]).toEqual(want);
  };
  chkI(["@mastra/core", gPkg], [gKey], [gPkg], [gKey], ["ready", [], []]);
  chkI(["@mastra/core"], [gKey], [gPkg], [gKey], ["needs-package", [gPkg], []]);
  chkI(
    ["@mastra/core", sPkg],
    ["SLACK_BOT_TOKEN"],
    [sPkg],
    ["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET"],
    ["needs-env", [], ["SLACK_SIGNING_SECRET"]],
  );
  expect([
    isMastraPackageManifestPath("package.json"),
    isMastraPackageManifestPath("apps/a/package.json"),
    isMastraPackageManifestPath("node_modules/@mastra/core/package.json"),
  ]).toEqual([true, true, false]);

  const p2 = parseMastraRepoFiles([
    rf(
      "apps/assistant-api/package.json",
      JSON.stringify({ dependencies: { "@mastra/core": "^1.87.0", [gPkg]: "^1.0.0" } }),
    ),
    rf(
      `${root}/agents/anna/config.ts`,
      'import { agentConfig } from "@mastra/core/agent"; export default agentConfig({ id: "anna", name: "Anna", model: "google/gemini-3.1-flash-lite", defaultOptions: { modelSettings: { temperature: 0 } } });',
    ),
    rf(`${root}/agents/anna/instructions.md`, "Du bist Anna."),
    rf(
      `${root}/tools/fuel-prices.ts`,
      'import { createTool } from "@mastra/core/tools"; export const fuelPricesTool = createTool({ id: "fuel-prices", description: "Live" });',
    ),
    rf(
      `${root}/processors/pii-guardrail.ts`,
      'export const piiGuardrailProcessor = { id: "pii-guardrail" as const, name: "PII", description: "Redacts", processInput({ messages }) { return messages; } };',
    ),
    rf(
      `${root}/scorers/adac-grounding.ts`,
      'import { createScorer } from "@mastra/core/evals"; export const adacGroundingScorer = createScorer({ id: "adac-grounding", description: "G" });',
    ),
    rf(
      `${root}/index.ts`,
      `import { GeminiLiveVoice } from "${gPkg}"; import { fuelPricesTool } from "./tools/fuel-prices"; import { piiGuardrailProcessor } from "./processors/pii-guardrail"; import { adacGroundingScorer } from "./scorers/adac-grounding"; export const agent = { tools: { fuelPricesTool }, inputProcessors: [piiGuardrailProcessor], scorers: { adacGroundingScorer }, voice: new GeminiLiveVoice() };`,
    ),
  ]);
  expect([
    p2.installedMastraPackages,
    p2.repoProcessors[0]?.id,
    p2.repoScorers[0]?.id,
    p2.repoAgents[0]?.temperature,
  ]).toEqual([["@mastra/core", gPkg], "pii-guardrail", "adac-grounding", 0]);
  expect(p2.repoAgents[0]?.capabilities).toMatchObject({
    tools: ["fuel-prices"],
    voice: { mode: "realtime", provider: "google-gemini-live" },
    guardrails: { customProcessors: ["pii-guardrail"] },
    scorers: ["adac-grounding"],
  });

  const caps = normalizeProjectAgentCapabilities({
    tools: ["fuel-prices", "traffic-news"],
    voice: { mode: "realtime", provider: "google-gemini-live", speaker: "Puck", language: "de-DE" },
    channels: [{ kind: "slack", enabled: true }],
    guardrails: {
      pii: ["iban", "phone"],
      promptInjection: true,
      customProcessors: ["pii-guardrail"],
    },
    scorers: ["adac-grounding"],
    schedules: [{ id: "s1", cron: "0 9 * * 1-5", prompt: "Daily", enabled: true }],
    a2a: { enabled: true },
  });
  expect(requiredPackagesForVoice(caps.voice)).toEqual({ packages: [gPkg], envVars: [gKey] });
  expect(
    buildMastraWiringPrompt({
      kind: "voice",
      agentName: "Anna",
      agentSlug: "anna",
      mastraRoot: root,
      capabilities: caps,
    }),
  ).toContain(gPkg);
  const f2 = generateMastraAgentFiles(
    mkAgent({
      mastraRoot: root,
      slug: "anna",
      name: "Anna",
      description: "ADAC",
      instructions: "Du bist Anna.",
      modelId: "google/gemini-3.1-flash-lite",
      temperature: 0,
      capabilities: caps,
    }),
  );
  expect(f2.some((f) => f.path === `${root}/agents/anna/capabilities.json`)).toBe(true);
  const rep = parseMastraRepoFiles(f2).repoAgents[0];
  if (!rep) throw new Error("expected reparsed agent");
  const loc = { instructions: "Du bist Anna.", description: "ADAC", skills: [], knowledgeDocs: [] };
  expect([
    rep.capabilities,
    isAgentSyncedWithRepo({ ...loc, capabilities: caps }, rep),
    isAgentSyncedWithRepo({ ...loc, capabilities: { ...caps, tools: ["fuel-prices"] } }, rep),
  ]).toEqual([caps, true, false]);
});
