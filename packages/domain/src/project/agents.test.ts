import { describe, expect, test } from "bun:test";
import {
  buildMastraWiringPrompt,
  discoverRepoTargetFolders,
  evaluateMastraIntegrationStatus,
  evaluateWorkflowBranchLabel,
  generateMastraAgentFiles,
  isAgentSyncedWithRepo,
  isMastraCandidatePath,
  isMastraPackageManifestPath,
  normalizeProjectAgentCapabilities,
  parseMastraRepoFiles,
  projectAgentPublishBranch,
  requiredPackagesForVoice,
  slugifyAgentName,
} from "./agents";

describe("project agents domain contracts", () => {
  test("slugifyAgentName and projectAgentPublishBranch produce clean ASCII slugs and branch names", () => {
    expect(slugifyAgentName("Kunden-Support Assistent (DE)")).toBe("kunden-support-assistent-de");
    expect(slugifyAgentName("Tages-Update für Teams!")).toBe("tages-update-fur-teams");
    expect(slugifyAgentName("   ")).toBe("agent");
    expect(projectAgentPublishBranch("Support Helper!")).toBe("kabiro/agent-support-helper");
  });

  test("generateMastraAgentFiles outputs standard Mastra file-based agent structure", () => {
    const files = generateMastraAgentFiles({
      slug: "support-agent",
      name: "Support Agent",
      description: "Answers customer questions with clear escalation.",
      instructions: "Always stay concise and polite.",
      modelId: "gpt-6.1-sol",
      defaultModelId: null,
      temperature: 0.2,
      memoryEnabled: true,
      skills: [{ id: "s1", name: "Escalation Guide", content: "Hand off billing disputes." }],
      knowledgeDocs: [
        {
          id: "k1",
          name: "Refund Policy.pdf",
          mediaType: "application/pdf",
          content: "Refunds are allowed within 30 days.",
          bytes: 36,
          addedAt: "2026-12-04T00:00:00.000Z",
        },
      ],
      evals: [{ name: "Refund window", prompt: "Can I get a refund?", expected: "30 days" }],
    });

    const paths = files.map((f) => f.path);
    expect(paths).toEqual([
      "src/mastra/agents/support-agent/config.ts",
      "src/mastra/agents/support-agent/instructions.md",
      "src/mastra/agents/support-agent/skills/escalation-guide/SKILL.md",
      "src/mastra/agents/support-agent/knowledge/refund-policy.md",
      "src/mastra/agents/support-agent/evals.json",
    ]);
    expect(files[0]?.content).toContain('model: "openai/gpt-6.1-sol"');
    expect(files[0]?.content).toContain("temperature: 0.2");
    expect(files[1]?.content).toContain("Always stay concise and polite.");
    expect(files[3]?.content).toContain("Refunds are allowed within 30 days.");
  });

  test.each([
    {
      name: "scaffolds both telemetry.ts and index.ts on first publish",
      bootstrap: { includeTelemetry: true, includeIndex: true, promptVersion: "v3" },
      expectedExtraPaths: ["src/mastra/telemetry.ts", "src/mastra/index.ts"],
    },
    {
      name: "scaffolds only telemetry.ts when index.ts already exists",
      bootstrap: { includeTelemetry: true, includeIndex: false, promptVersion: "v2" },
      expectedExtraPaths: ["src/mastra/telemetry.ts"],
    },
    {
      name: "skips bootstrap files when repo already defines them",
      bootstrap: { includeTelemetry: false, includeIndex: false },
      expectedExtraPaths: [],
    },
  ])("generateMastraAgentFiles bootstrap: $name", ({ bootstrap, expectedExtraPaths }) => {
    const files = generateMastraAgentFiles({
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
      bootstrap,
    });
    const paths = files.map((f) => f.path);
    expect(paths).toEqual([
      "src/mastra/agents/support-agent/config.ts",
      "src/mastra/agents/support-agent/instructions.md",
      ...expectedExtraPaths,
    ]);
    const telemetry = files.find((f) => f.path === "src/mastra/telemetry.ts");
    if (bootstrap.includeTelemetry) {
      expect(telemetry?.content).toContain("KABIRO_OTEL_ENDPOINT");
      expect(telemetry?.content).toContain("/v1/traces");
      expect(telemetry?.content).toContain(bootstrap.promptVersion ?? "v1");
    }
    const index = files.find((f) => f.path === "src/mastra/index.ts");
    if (bootstrap.includeIndex) {
      expect(index?.content).toContain("new Mastra");
      expect(index?.content).toContain("supportAgentAgent");
      expect(index?.content).toContain("./telemetry");
    }
  });

  test("parseMastraRepoFiles extracts file-based agents, tools, and workflow DAGs", () => {
    const parsed = parseMastraRepoFiles([
      {
        path: "src/mastra/agents/triage/config.ts",
        content: `import { agentConfig } from "@mastra/core/agent";
export default agentConfig({ id: "triage", name: "Triage Agent", model: "openai/gpt-6.1-sol" });`,
      },
      {
        path: "src/mastra/agents/triage/instructions.md",
        content: "Classify incoming tickets by urgency.",
      },
      {
        path: "src/mastra/tools/lookup-order.ts",
        content: `import { createTool } from "@mastra/core/tools";
export const lookupOrderTool = createTool({
  id: "lookup-order",
  description: "Fetch order status from ERP",
  execute: async () => ({ status: "shipped" }),
});`,
      },
      {
        path: "src/mastra/workflows/onboarding.ts",
        content: `import { createStep, createWorkflow } from "@mastra/core/workflows";
const classifyStep = createStep({
  id: "classify-request",
  execute: async ({ mastra }) => mastra.getAgent("triage").generate("hi"),
});
const approveStep = createStep({
  id: "manager-approval",
  execute: async ({ suspend }) => suspend({ reason: "Needs manager sign-off" }),
});
const notifyStep = createStep({
  id: "send-notification",
  execute: async () => fetch("https://example.com/hook"),
});
export const onboardingWorkflow = createWorkflow({
  id: "customer-onboarding",
  description: "Customer Onboarding Pipeline",
})
  .then(classifyStep)
  .branch([
    [async () => true, approveStep],
    [async () => false, notifyStep],
  ])
  .commit();`,
      },
    ]);

    expect(parsed.repoAgents).toHaveLength(1);
    expect(parsed.repoAgents[0]).toMatchObject({
      id: "triage",
      name: "Triage Agent",
      model: "openai/gpt-6.1-sol",
    });

    expect(parsed.repoTools).toHaveLength(1);
    expect(parsed.repoTools[0]).toMatchObject({
      id: "lookup-order",
      description: "Fetch order status from ERP",
    });

    expect(parsed.repoWorkflows).toHaveLength(1);
    const wf = parsed.repoWorkflows[0];
    expect(wf).toBeDefined();
    if (!wf) throw new Error("Expected parsed workflow");
    expect(wf.id).toBe("customer-onboarding");
    expect(wf.nodes.map((n) => `${n.id}:${n.kind}`)).toEqual([
      "__start__:start",
      "classify-request:agent",
      "branch-2:branch",
      "manager-approval:suspend",
      "send-notification:tool",
      "__end__:end",
    ]);
    const branchNode = wf.nodes.find((n) => n.id === "branch-2");
    expect(branchNode?.nextIds).toEqual(["manager-approval", "send-notification"]);
  });

  test("discovers nested monorepo mastra folders and respects custom mastraRoot when publishing", () => {
    expect(isMastraCandidatePath("apps/assistant-api/src/mastra/agents/anna/config.ts")).toBe(true);
    expect(isMastraCandidatePath("node_modules/@mastra/core/src/mastra/index.ts")).toBe(false);
    expect(isMastraCandidatePath("dist/src/mastra/index.js")).toBe(false);

    expect(
      discoverRepoTargetFolders([
        "package.json",
        "apps/assistant-api/package.json",
        "apps/web/package.json",
        "packages/agent-core/package.json",
        "node_modules/foo/package.json",
      ]),
    ).toEqual(["apps/assistant-api", "apps/web", "packages/agent-core"]);

    const parsed = parseMastraRepoFiles([
      {
        path: "apps/assistant-api/src/mastra/agents/anna/config.ts",
        content: `export default agentConfig({ id: "anna", name: "Anna", model: "google/gemini-3.1-flash-lite" });`,
      },
      {
        path: "apps/assistant-api/src/mastra/agents/anna/instructions.md",
        content: "Route ADAC member questions.",
      },
    ]);
    expect(parsed.mastraRoots).toEqual(["apps/assistant-api/src/mastra"]);
    expect(parsed.repoAgents[0]?.mastraRoot).toBe("apps/assistant-api/src/mastra");

    const generated = generateMastraAgentFiles({
      mastraRoot: "apps/assistant-api/src/mastra",
      slug: "anna",
      name: "Anna",
      description: "",
      instructions: "Route ADAC member questions.",
      modelId: "gemini-3.1-flash-lite",
      defaultModelId: null,
      temperature: null,
      memoryEnabled: true,
      skills: [],
      knowledgeDocs: [],
      evals: [],
    });
    expect(generated[0]?.path).toBe("apps/assistant-api/src/mastra/agents/anna/config.ts");

    const firstAgent = parsed.repoAgents[0];
    expect(firstAgent).toBeDefined();
    if (firstAgent) {
      expect(
        isAgentSyncedWithRepo(
          {
            instructions: "Route ADAC member questions.\n",
            description: "",
            skills: [],
            knowledgeDocs: [],
          },
          firstAgent,
        ),
      ).toBe(true);
      expect(
        isAgentSyncedWithRepo(
          {
            instructions: "Changed instructions",
            description: "",
            skills: [],
            knowledgeDocs: [],
          },
          firstAgent,
        ),
      ).toBe(false);
    }
  });

  test("extracts branch condition labels from Mastra workflow .branch() calls", () => {
    const parsed = parseMastraRepoFiles([
      {
        path: "src/mastra/workflows/refund-triage.ts",
        content: [
          'import { createStep, createWorkflow } from "@mastra/core/workflows";',
          'const approveStep = createStep({ id: "billing-approval", execute: async ({ suspend }) => suspend({}) });',
          'const replyStep = createStep({ id: "draft-reply", execute: async ({ mastra }) => mastra.getAgent("support").generate("hi") });',
          'export const refundWorkflow = createWorkflow({ id: "refund-triage", description: "Refund Triage" })',
          "  .branch([[async ({ inputData }) => inputData.amountEur > 500, approveStep], [async () => true, replyStep]])",
          "  .commit();",
        ].join("\n"),
      },
    ]);
    const branchNode = parsed.repoWorkflows[0]?.nodes.find((n) => n.kind === "branch");
    expect(branchNode?.edgeLabels).toEqual({
      "billing-approval": "amountEur > 500",
      "draft-reply": "Default",
    });
  });

  test.each([
    ["> 500 EUR", { amountEur: 780 }, true],
    ["> 500 EUR", { amountEur: 120 }, false],
    ["amountEur <= 500", { amountEur: 500 }, true],
    ["category === 'refund'", { category: "refund" }, true],
    ["category === 'refund'", { category: "billing" }, false],
    ["Auto-resolve", { amountEur: 100 }, null],
    ["Default", {}, null],
  ] as const)("evaluates workflow branch label %s", (label, payload, expected) => {
    expect(evaluateWorkflowBranchLabel(label, payload)).toBe(expected);
  });

  test.each([
    {
      name: "ready when package and env vars are configured",
      installedPackages: ["@mastra/core", "@mastra/voice-google-gemini-live"],
      configuredEnvKeys: ["GOOGLE_GENERATIVE_AI_API_KEY"],
      requiredPackages: ["@mastra/voice-google-gemini-live"],
      requiredEnvVars: ["GOOGLE_GENERATIVE_AI_API_KEY"],
      expectedStatus: "ready" as const,
      expectedMissingPkgs: [],
      expectedMissingEnv: [],
    },
    {
      name: "needs-package when Mastra integration package is absent",
      installedPackages: ["@mastra/core"],
      configuredEnvKeys: ["GOOGLE_GENERATIVE_AI_API_KEY"],
      requiredPackages: ["@mastra/voice-google-gemini-live"],
      requiredEnvVars: ["GOOGLE_GENERATIVE_AI_API_KEY"],
      expectedStatus: "needs-package" as const,
      expectedMissingPkgs: ["@mastra/voice-google-gemini-live"],
      expectedMissingEnv: [],
    },
    {
      name: "needs-env when package is installed but secret is missing",
      installedPackages: ["@mastra/core", "@chat-adapter/slack"],
      configuredEnvKeys: ["SLACK_BOT_TOKEN"],
      requiredPackages: ["@chat-adapter/slack"],
      requiredEnvVars: ["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET"],
      expectedStatus: "needs-env" as const,
      expectedMissingPkgs: [],
      expectedMissingEnv: ["SLACK_SIGNING_SECRET"],
    },
  ])(
    "evaluateMastraIntegrationStatus: $name",
    ({
      installedPackages,
      configuredEnvKeys,
      requiredPackages,
      requiredEnvVars,
      expectedStatus,
      expectedMissingPkgs,
      expectedMissingEnv,
    }) => {
      const result = evaluateMastraIntegrationStatus({
        installedPackages,
        configuredEnvKeys,
        requiredPackages,
        requiredEnvVars,
      });
      expect(result).toEqual({
        status: expectedStatus,
        missingPackages: [...expectedMissingPkgs],
        missingEnvVars: [...expectedMissingEnv],
      });
    },
  );

  test("discovers processors, scorers, package.json Mastra deps, and auto-infers wired capabilities", () => {
    expect(isMastraPackageManifestPath("package.json")).toBe(true);
    expect(isMastraPackageManifestPath("apps/assistant-api/package.json")).toBe(true);
    expect(isMastraPackageManifestPath("node_modules/@mastra/core/package.json")).toBe(false);

    const parsed = parseMastraRepoFiles([
      {
        path: "apps/assistant-api/package.json",
        content: JSON.stringify({
          dependencies: {
            "@mastra/core": "^1.87.0",
            "@mastra/voice-google-gemini-live": "^1.0.0",
          },
        }),
      },
      {
        path: "apps/assistant-api/src/mastra/agents/anna/config.ts",
        content: `import { agentConfig } from "@mastra/core/agent";
export default agentConfig({
  id: "anna",
  name: "Anna",
  model: "google/gemini-3.1-flash-lite",
  defaultOptions: { modelSettings: { temperature: 0 } },
});`,
      },
      {
        path: "apps/assistant-api/src/mastra/agents/anna/instructions.md",
        content: "Du bist Anna.",
      },
      {
        path: "apps/assistant-api/src/mastra/tools/fuel-prices.ts",
        content: `import { createTool } from "@mastra/core/tools";
export const fuelPricesTool = createTool({ id: "fuel-prices", description: "Live fuel prices" });`,
      },
      {
        path: "apps/assistant-api/src/mastra/processors/pii-guardrail.ts",
        content: `export const piiGuardrailProcessor = {
  id: "pii-guardrail" as const,
  name: "PII Guardrail",
  description: "Redacts PII",
  processInput({ messages }) { return messages; },
};`,
      },
      {
        path: "apps/assistant-api/src/mastra/scorers/adac-grounding.ts",
        content: `import { createScorer } from "@mastra/core/evals";
export const adacGroundingScorer = createScorer({ id: "adac-grounding", description: "Domain grounding check" });`,
      },
      {
        path: "apps/assistant-api/src/mastra/index.ts",
        content: `import { GeminiLiveVoice } from "@mastra/voice-google-gemini-live";
import { fuelPricesTool } from "./tools/fuel-prices";
import { piiGuardrailProcessor } from "./processors/pii-guardrail";
import { adacGroundingScorer } from "./scorers/adac-grounding";
export const agent = { tools: { fuelPricesTool }, inputProcessors: [piiGuardrailProcessor], scorers: { adacGroundingScorer }, voice: new GeminiLiveVoice() };`,
      },
    ]);

    expect(parsed.installedMastraPackages).toEqual([
      "@mastra/core",
      "@mastra/voice-google-gemini-live",
    ]);
    expect(parsed.repoProcessors).toHaveLength(1);
    expect(parsed.repoProcessors[0]?.id).toBe("pii-guardrail");
    expect(parsed.repoScorers).toHaveLength(1);
    expect(parsed.repoScorers[0]?.id).toBe("adac-grounding");
    expect(parsed.repoAgents[0]?.temperature).toBe(0);
    expect(parsed.repoAgents[0]?.capabilities).toMatchObject({
      tools: ["fuel-prices"],
      voice: { mode: "realtime", provider: "google-gemini-live" },
      guardrails: { customProcessors: ["pii-guardrail"] },
      scorers: ["adac-grounding"],
    });
  });

  test("round-trips declarative capabilities.json via generateMastraAgentFiles and parseMastraRepoFiles", () => {
    const capabilities = normalizeProjectAgentCapabilities({
      tools: ["fuel-prices", "traffic-news"],
      voice: {
        mode: "realtime",
        provider: "google-gemini-live",
        speaker: "Puck",
        language: "de-DE",
      },
      channels: [{ kind: "slack", enabled: true }],
      guardrails: {
        pii: ["iban", "phone"],
        promptInjection: true,
        customProcessors: ["pii-guardrail"],
      },
      scorers: ["adac-grounding"],
      schedules: [{ id: "s1", cron: "0 9 * * 1-5", prompt: "Daily check", enabled: true }],
      a2a: { enabled: true },
    });

    const req = requiredPackagesForVoice(capabilities.voice);
    expect(req.packages).toEqual(["@mastra/voice-google-gemini-live"]);
    expect(req.envVars).toEqual(["GOOGLE_GENERATIVE_AI_API_KEY"]);
    expect(
      buildMastraWiringPrompt({
        kind: "voice",
        agentName: "Anna",
        agentSlug: "anna",
        mastraRoot: "apps/assistant-api/src/mastra",
        capabilities,
      }),
    ).toContain("@mastra/voice-google-gemini-live");

    const files = generateMastraAgentFiles({
      mastraRoot: "apps/assistant-api/src/mastra",
      slug: "anna",
      name: "Anna",
      description: "ADAC Assistant",
      instructions: "Du bist Anna.",
      modelId: "google/gemini-3.1-flash-lite",
      defaultModelId: null,
      temperature: 0,
      memoryEnabled: true,
      skills: [],
      knowledgeDocs: [],
      evals: [],
      capabilities,
    });

    expect(
      files.some((f) => f.path === "apps/assistant-api/src/mastra/agents/anna/capabilities.json"),
    ).toBe(true);

    const reparsed = parseMastraRepoFiles(files);
    const repoAgent = reparsed.repoAgents[0];
    expect(repoAgent).toBeDefined();
    if (!repoAgent) throw new Error("Expected reparsed agent");
    expect(repoAgent.capabilities).toEqual(capabilities);
    expect(
      isAgentSyncedWithRepo(
        {
          instructions: "Du bist Anna.",
          description: "ADAC Assistant",
          skills: [],
          knowledgeDocs: [],
          capabilities,
        },
        repoAgent,
      ),
    ).toBe(true);
    expect(
      isAgentSyncedWithRepo(
        {
          instructions: "Du bist Anna.",
          description: "ADAC Assistant",
          skills: [],
          knowledgeDocs: [],
          capabilities: { ...capabilities, tools: ["fuel-prices"] },
        },
        repoAgent,
      ),
    ).toBe(false);
  });
});
