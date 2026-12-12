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
import { generateMastraAgentFiles, validateMastraRoot } from "./project-agents-files";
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
  reasoningEffort: null,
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
      reasoningEffort: "low",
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
  has(files[0]?.content, 'model: "openai/gpt-6.1-sol"', 'reasoningEffort: "low"');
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
    isMastraCandidatePath("apps/assistant-api/src/mastra/agents/clara/config.ts"),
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
      `${root}/agents/clara/config.ts`,
      'export default agentConfig({ id: "clara", name: "Clara", model: "google/gemini-3.1-flash-lite" });',
    ),
    rf(`${root}/agents/clara/instructions.md`, "Route."),
  ]);
  const a0 = nested.repoAgents[0];
  expect([nested.mastraRoots, a0?.mastraRoot]).toEqual([[root], root]);
  const g1 = generateMastraAgentFiles(
    mkAgent({
      mastraRoot: root,
      slug: "clara",
      name: "Clara",
      instructions: "Route.",
      modelId: "gemini-3.1-flash-lite",
    }),
  );
  expect(g1[0]?.path).toBe(`${root}/agents/clara/config.ts`);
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
      `${root}/agents/clara/config.ts`,
      'import { agentConfig } from "@mastra/core/agent"; export default agentConfig({ id: "clara", name: "Clara", model: "google/gemini-3.1-flash-lite", defaultOptions: { modelSettings: { reasoningEffort: "low" } } });',
    ),
    rf(`${root}/agents/clara/instructions.md`, "You are Clara."),
    rf(
      `${root}/tools/fuel-prices.ts`,
      'import { createTool } from "@mastra/core/tools"; export const fuelPricesTool = createTool({ id: "fuel-prices", description: "Live" });',
    ),
    rf(
      `${root}/processors/pii-guardrail.ts`,
      'export const piiGuardrailProcessor = { id: "pii-guardrail" as const, name: "PII", description: "Redacts", processInput({ messages }) { return messages; } };',
    ),
    rf(
      `${root}/scorers/citation-grounding.ts`,
      'import { createScorer } from "@mastra/core/evals"; export const citationGroundingScorer = createScorer({ id: "citation-grounding", description: "G" });',
    ),
    rf(
      `${root}/index.ts`,
      `import { GeminiLiveVoice } from "${gPkg}"; import { fuelPricesTool } from "./tools/fuel-prices"; import { piiGuardrailProcessor } from "./processors/pii-guardrail"; import { citationGroundingScorer } from "./scorers/citation-grounding"; export const agent = { tools: { fuelPricesTool }, inputProcessors: [piiGuardrailProcessor], scorers: { citationGroundingScorer }, voice: new GeminiLiveVoice() };`,
    ),
  ]);
  expect([
    p2.installedMastraPackages,
    p2.repoProcessors[0]?.id,
    p2.repoScorers[0]?.id,
    p2.repoAgents[0]?.reasoningEffort,
  ]).toEqual([["@mastra/core", gPkg], "pii-guardrail", "citation-grounding", "low"]);
  expect(p2.repoAgents[0]?.capabilities).toMatchObject({
    tools: ["fuel-prices"],
    voice: { mode: "realtime", provider: "google-gemini-live" },
    guardrails: { customProcessors: ["pii-guardrail"] },
    scorers: ["citation-grounding"],
  });

  const caps = normalizeProjectAgentCapabilities({
    tools: ["fuel-prices", "traffic-news"],
    mcpServers: [
      {
        id: "crm",
        name: "Customer CRM",
        url: "https://mcp.example.com/crm/sse",
        authEnvVar: "CRM_MCP_TOKEN",
        enabled: true,
      },
    ],
    voice: { mode: "realtime", provider: "google-gemini-live", speaker: "Puck", language: "de-DE" },
    channels: [{ kind: "slack", enabled: true }],
    guardrails: {
      pii: ["iban", "phone"],
      promptInjection: true,
      customProcessors: ["pii-guardrail"],
    },
    scorers: ["citation-grounding"],
    schedules: [{ id: "s1", cron: "0 9 * * 1-5", prompt: "Daily", enabled: true }],
    a2a: { enabled: true },
  });
  expect(requiredPackagesForVoice(caps.voice)).toEqual({ packages: [gPkg], envVars: [gKey] });
  expect(
    buildMastraWiringPrompt({
      kind: "voice",
      agentName: "Clara",
      agentSlug: "clara",
      mastraRoot: root,
      capabilities: caps,
    }),
  ).toContain(gPkg);
  const f2 = generateMastraAgentFiles(
    mkAgent({
      mastraRoot: root,
      slug: "clara",
      name: "Clara",
      description: "Mobility assistant",
      instructions: "You are Clara.",
      modelId: "google/gemini-3.1-flash-lite",
      reasoningEffort: "low",
      capabilities: caps,
      bootstrap: { includeIndex: true },
    }),
  );
  expect(f2.some((f) => f.path === `${root}/agents/clara/capabilities.json`)).toBe(true);
  const mcpFile = f2.find((f) => f.path === `${root}/mcp.ts`);
  has(
    mcpFile?.content,
    "@mastra/mcp",
    "new MCPClient",
    "https://mcp.example.com/crm/sse",
    "CRM_MCP_TOKEN",
  );
  expect(
    buildMastraWiringPrompt({
      kind: "mcp",
      agentName: "Clara",
      agentSlug: "clara",
      mastraRoot: root,
      capabilities: caps,
    }),
  ).toContain("@mastra/mcp");
  const repParsed = parseMastraRepoFiles(f2);
  expect(repParsed.repoAgents).toHaveLength(1);
  const rep = repParsed.repoAgents[0];
  if (!rep) throw new Error("expected reparsed agent");
  const loc = {
    instructions: "You are Clara.",
    description: "Mobility assistant",
    skills: [],
    knowledgeDocs: [],
  };
  expect([
    rep.capabilities,
    isAgentSyncedWithRepo({ ...loc, capabilities: caps }, rep),
    isAgentSyncedWithRepo({ ...loc, capabilities: { ...caps, tools: ["fuel-prices"] } }, rep),
  ]).toEqual([caps, true, false]);
});

test.each([
  [undefined, "src/mastra"],
  ["", "src/mastra"],
  ["   ", "src/mastra"],
  ["src/mastra", "src/mastra"],
  ["apps/assistant-api/src/mastra", "apps/assistant-api/src/mastra"],
  ["packages/agent_core/v1.0", "packages/agent_core/v1.0"],
])("validateMastraRoot accepts valid root %p", (input, expected) => {
  expect(validateMastraRoot(input)).toBe(expected);
  const files = generateMastraAgentFiles(mkAgent({ mastraRoot: input }));
  expect(files[0]?.path).toBe(`${expected}/agents/support-agent/config.ts`);
});

test.each([
  ["double-dot bypass ..../", "..../"],
  ["quad-dot prefix", "..../src/mastra"],
  ["nested dot bypass ..././", "..././evil"],
  ["parent traversal", "../evil"],
  ["mid-path traversal", "src/../etc"],
  ["current dir segment", "./src/mastra"],
  ["leading slash", "/src/mastra"],
  ["trailing slash", "src/mastra/"],
  ["empty segment", "src//mastra"],
  ["backslash", "src\\mastra"],
  ["null byte", "src/mastra\0.ts"],
  ["spaces in path", "src/my mastra"],
  ["shell metacharacters", "src/mastra;rm"],
  ["reserved .git root", ".git"],
  ["reserved .git nested", ".git/hooks"],
  ["reserved .GIT uppercase", ".GIT/config"],
  ["reserved .forgejo root", ".forgejo"],
  ["reserved .forgejo workflows", ".forgejo/workflows"],
  ["reserved .kabiro root", ".kabiro"],
  ["reserved .kabiro nested", ".kabiro/actor-template.json"],
  ["nested reserved .git", "apps/.git/hooks"],
  ["nested reserved .forgejo", "apps/.forgejo/workflows"],
])("validateMastraRoot and generateMastraAgentFiles reject unsafe root (%s)", (_label, unsafe) => {
  expect(() => validateMastraRoot(unsafe)).toThrow(/Invalid Mastra root path/i);
  expect(() => generateMastraAgentFiles(mkAgent({ mastraRoot: unsafe }))).toThrow(
    /Invalid Mastra root path/i,
  );
});
