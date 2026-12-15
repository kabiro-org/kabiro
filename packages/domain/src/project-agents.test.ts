import { describe, expect, test } from "bun:test";
import {
  AgentsContractError,
  isSafeRepoRelativePath,
  parseAgentsContract,
  upsertAgentsManifestEntry,
} from "./agents-contract";
import {
  discoverRepoTargetFolders,
  isAgentStudioRepoPath,
  projectAgentSuggestionBranch,
  slugifyAgentName,
} from "./project-agents";
import { generateStarterAgentScaffold, validateMastraRoot } from "./project-agents-files";
import { evaluateDeterministicChecks, parseEvalList, patchEvalsJson } from "./project-agents-evals";
import { parseStudioRepoFiles } from "./project-agents-repo";

describe("project agents domain contracts", () => {
  test("slugifyAgentName and suggestion branch normalize cleanly", () => {
    expect(slugifyAgentName("Customer Support (DE)!")).toBe("customer-support-de");
    expect(projectAgentSuggestionBranch("Support Helper!")).toBe("kabiro/agent-support-helper");
    expect(isAgentStudioRepoPath(".kabiro/agents.json")).toBe(true);
    expect(isAgentStudioRepoPath(".kabiro/system.json")).toBe(true);
    expect(isAgentStudioRepoPath("apps/api/src/mastra/agents/helper/config.ts")).toBe(true);
    expect(
      discoverRepoTargetFolders(["apps/api/package.json", "packages/ui/package.json"]),
    ).toEqual(["apps/api", "packages/ui"]);
  });

  test.each([
    ["clean relative", "apps/api/src/agents/a/instructions.md", true],
    ["dot kabiro", ".kabiro/agents.json", true],
    ["traversal", "../etc/passwd", false],
    ["nested traversal", "apps/../secret.txt", false],
    ["absolute", "/etc/passwd", false],
    ["backslash", "apps\\api\\file.md", false],
    ["reserved git", ".git/config", false],
    ["null byte", "apps/a\0b.md", false],
  ])("isSafeRepoRelativePath rejects unsafe paths: %s", (_label, path, expected) => {
    expect(isSafeRepoRelativePath(path)).toBe(expected);
  });

  test.each([
    ["root default", undefined, "src/mastra"],
    ["nested app", "apps/assistant-api/src/mastra", "apps/assistant-api/src/mastra"],
    ["reserved .kabiro", ".kabiro/agents", null],
    ["traversal", "src/../mastra", null],
    ["backslash", "src\\mastra", null],
  ])("validateMastraRoot enforces safe roots: %s", (_label, input, expected) => {
    if (expected === null) expect(() => validateMastraRoot(input)).toThrow();
    else expect(validateMastraRoot(input)).toBe(expected);
  });
});

describe(".kabiro/agents.json manifest contract", () => {
  test("parses framework-agnostic manifest with HTTP/command adapters and workflows", () => {
    const raw = JSON.stringify({
      version: 1,
      agents: [
        {
          id: "support-assistant",
          name: "Support Assistant",
          description: "Handles live customer queries",
          model: "google/gemini-3.5-flash-lite",
          reasoningEffort: "minimal",
          instructionsPath: "apps/api/agents/support/instructions.md",
          knowledgeDir: "apps/api/agents/support/knowledge",
          evalsPath: "apps/api/agents/support/evals.json",
          subAgents: ["travel-specialist"],
          capabilities: {
            tools: ["knowledge-search", "live-pricing"],
            guardrails: ["pii-redaction", "prompt-injection"],
            scorers: ["grounding"],
            voice: { enabled: true, speaker: "Aoede", language: "de-DE" },
            channels: ["web"],
            workflows: ["router-flow"],
          },
          runtime: {
            kind: "http",
            app: "api",
            chatPath: "/api/studio/chat",
            voiceWsPath: "/voice/live",
            authHeaderEnv: "API_STUDIO_KEY",
          },
          evalCommand: ["pnpm", "--filter", "@app/api", "eval:live", "--json"],
        },
        {
          id: "travel-specialist",
          name: "Travel Specialist",
          runtime: { kind: "command", command: ["uv", "run", "python", "travel_cli.py"] },
        },
      ],
      workflows: [{ id: "router-flow", name: "Router Flow", path: "apps/api/workflows/router.ts" }],
    });
    const parsed = parseAgentsContract(raw);
    expect(parsed.agents).toHaveLength(2);
    expect(parsed.agents[0]?.reasoningEffort).toBe("minimal");
    expect(parsed.agents[0]?.runtime?.kind).toBe("http");
    expect(parsed.agents[1]?.runtime?.kind).toBe("command");
    expect(parsed.workflows[0]?.id).toBe("router-flow");
  });

  test.each([
    ["invalid json", "{bad"],
    ["wrong version", JSON.stringify({ version: 2, agents: [] })],
    [
      "duplicate agent ids",
      JSON.stringify({
        version: 1,
        agents: [
          { id: "alpha", name: "A" },
          { id: "alpha", name: "B" },
        ],
      }),
    ],
    [
      "shell -c forbidden",
      JSON.stringify({
        version: 1,
        agents: [
          { id: "alpha", name: "A", runtime: { kind: "command", command: ["sh", "-c", "echo 1"] } },
        ],
      }),
    ],
    [
      "traversal path",
      JSON.stringify({
        version: 1,
        agents: [{ id: "alpha", name: "A", instructionsPath: "../secret.md" }],
      }),
    ],
    [
      "shell -lc flag",
      JSON.stringify({
        version: 1,
        agents: [
          { id: "a", name: "A", runtime: { kind: "command", command: ["bash", "-lc", "id"] } },
        ],
      }),
    ],
    [
      "env sh -c bypass",
      JSON.stringify({
        version: 1,
        agents: [
          { id: "a", name: "A", runtime: { kind: "command", command: ["env", "sh", "-c", "id"] } },
        ],
      }),
    ],
    [
      "content path targeting .kabiro manifest",
      JSON.stringify({
        version: 1,
        agents: [{ id: "a", name: "A", instructionsPath: ".kabiro/system.json" }],
      }),
    ],
    [
      "unsafe authHeaderName cookie",
      JSON.stringify({
        version: 1,
        agents: [
          {
            id: "a",
            name: "A",
            runtime: { kind: "http", app: "api", chatPath: "/chat", authHeaderName: "Cookie" },
          },
        ],
      }),
    ],
  ])("parseAgentsContract rejects invalid manifest: %s", (_label, raw) => {
    expect(() => parseAgentsContract(raw)).toThrow(AgentsContractError);
  });

  test("upsertAgentsManifestEntry preserves existing capabilities and rejects malformed JSON", () => {
    const first = upsertAgentsManifestEntry(undefined, {
      id: "alpha",
      name: "Alpha",
      instructionsPath: "src/mastra/agents/alpha/instructions.md",
      capabilities: { tools: ["search"], guardrails: ["pii"], memory: false },
    });
    const second = upsertAgentsManifestEntry(first, {
      id: "beta",
      name: "Beta",
      instructionsPath: "src/mastra/agents/beta/instructions.md",
    });
    const parsed = parseAgentsContract(second);
    expect(parsed.agents.map((a) => a.id)).toEqual(["alpha", "beta"]);
    expect(parsed.agents[0]?.capabilities.tools).toEqual(["search"]);
    expect(parsed.agents[0]?.capabilities.guardrails).toEqual(["pii"]);
    expect(parsed.agents[0]?.capabilities.memory).toBe(false);
    expect(() => upsertAgentsManifestEntry("{broken", { id: "c", name: "C" })).toThrow(
      AgentsContractError,
    );
  });
});

describe("parseStudioRepoFiles discovery & Mastra zero-config fallback", () => {
  test("preserves provider prefix, minimal thinkingLevel, per-agent scoping, sub-agents, and workflow graph", () => {
    const files = [
      {
        path: "apps/api/src/mastra/agents/anna/config.ts",
        content: `import { agentConfig } from "@mastra/core/agent";
export default agentConfig({
  id: "anna",
  name: "Anna",
  description: "Primary assistant",
  model: "google/gemini-3.5-flash-lite",
  defaultOptions: { providerOptions: { google: { thinkingConfig: { thinkingLevel: "minimal" } } } },
});`,
      },
      { path: "apps/api/src/mastra/agents/anna/instructions.md", content: "You are Anna." },
      {
        path: "apps/api/src/mastra/agents/anna/capabilities.json",
        content: JSON.stringify({
          memory: true,
          tools: ["search", "pricing"],
          guardrails: { pii: ["email"], promptInjection: true, customProcessors: ["pii-guard"] },
          scorers: ["grounding"],
        }),
      },
      {
        path: "apps/api/src/mastra/agents/sub/config.ts",
        content: `export default agentConfig({ id: "sub", name: "Sub", model: "google/gemini-3.5-flash-lite" });`,
      },
      {
        path: "apps/api/src/mastra/agents/sub/capabilities.json",
        content: JSON.stringify({ tools: ["search"] }),
      },
      {
        path: "apps/api/src/mastra/index.ts",
        content: `export const annaAgent = new Agent({ ...annaConfig, agents: { sub: subAgent } });`,
      },
      {
        path: "apps/api/src/mastra/tools/search.ts",
        content: `export const searchTool = createTool({ id: "search", description: "Search docs" });`,
      },
      {
        path: "apps/api/src/mastra/workflows/router.ts",
        content: `import { createStep, createWorkflow } from "@mastra/core/workflows";
const check = createStep({ id: "check", description: "Guardrail" });
const route = createStep({ id: "route", execute: async ({ mastra }) => mastra.getAgent("anna") });
const fast = createStep({ id: "fast" });
export const routerWf = createWorkflow({ id: "router", description: "Main Router" })
  .then(check)
  .then(route)
  .branch([[async ({ inputData }) => inputData.fast, fast]])
  .commit();`,
      },
    ];

    const parsed = parseStudioRepoFiles(files, ["apps/api/src/mastra/agents/anna/instructions.md"]);
    const anna = parsed.repoAgents.find((a) => a.slug === "anna");
    const sub = parsed.repoAgents.find((a) => a.slug === "sub");
    expect(anna?.model).toBe("google/gemini-3.5-flash-lite");
    expect(anna?.reasoningEffort).toBe("minimal");
    expect(anna?.subAgents).toEqual(["sub"]);
    expect(anna?.hasWorkspaceChanges).toBe(true);
    expect(sub?.capabilities.tools).toEqual(["search"]);
    expect(sub?.hasWorkspaceChanges).toBe(false);
    expect(parsed.repoWorkflows[0]?.nodes.some((n) => n.referencedAgentId === "anna")).toBe(true);
    expect(parsed.repoWorkflows[0]?.nodes.some((n) => n.kind === "branch")).toBe(true);
  });
});

describe("non-destructive evals.json patching & deterministic checks", () => {
  test("patchEvalsJson preserves custom fields like initialChecks and turnChecks", () => {
    const rich = JSON.stringify([
      {
        id: "ins-1",
        category: "Insurance",
        name: "Coverage",
        prompt: "What is covered?",
        followUps: ["What about abroad?"],
        expected: "Explains coverage",
        initialChecks: { expectedTools: ["search"] },
        checks: { expectedTools: ["search"], minSources: 1, expectedCardKinds: ["info"] },
      },
    ]);

    const parsed = parseEvalList(rich);
    expect(parsed[0]).toMatchObject({
      id: "ins-1",
      category: "Insurance",
      followUps: ["What about abroad?"],
      checks: { expectedTools: ["search"], minSources: 1 },
    });

    const added = patchEvalsJson(rich, {
      kind: "upsert",
      entry: { category: "Billing", name: "Refunds", prompt: "Refund?", expected: "30 days" },
    });
    const rawAfterAdd = JSON.parse(added.content) as Array<Record<string, unknown>>;
    expect(rawAfterAdd).toHaveLength(2);
    // Untouched rich item must keep every custom field verbatim!
    expect(rawAfterAdd[0]?.["initialChecks"]).toEqual({ expectedTools: ["search"] });
    expect((rawAfterAdd[0]?.["checks"] as Record<string, unknown>)?.["expectedCardKinds"]).toEqual([
      "info",
    ]);

    const removed = patchEvalsJson(added.content, { kind: "delete", evalKey: "refunds" });
    const rawAfterDelete = JSON.parse(removed.content) as Array<Record<string, unknown>>;
    expect(rawAfterDelete).toHaveLength(1);
    expect(rawAfterDelete[0]?.["id"]).toBe("ins-1");

    const batched = patchEvalsJson(removed.content, {
      kind: "upsertBatch",
      entries: [
        { name: "Case A", prompt: "P1", expected: "E1" },
        { name: "Case B", prompt: "P2", expected: "E2" },
      ],
    });
    expect(JSON.parse(batched.content)).toHaveLength(3);

    const dupRaw = JSON.stringify([
      { name: "Same", prompt: "P1", expected: "E1" },
      { name: "Same", prompt: "P2", expected: "E2" },
    ]);
    expect(parseEvalList(dupRaw).map((e) => e.id)).toEqual(["same", "same-2"]);
    const delSecond = patchEvalsJson(dupRaw, { kind: "delete", evalKey: "same-2" });
    expect(parseEvalList(delSecond.content)).toHaveLength(1);
    expect(() => patchEvalsJson("{broken", { kind: "delete", evalKey: "x" })).toThrow();
  });

  test("evaluateDeterministicChecks enforces tools, sources, regex, latency, and blocks", () => {
    const ok = evaluateDeterministicChecks(
      {
        outputText: "Refunds take 30 days.",
        tools: ["policy-search"],
        sourcesCount: 2,
        durationMs: 400,
      },
      {
        expectedTools: ["policy-search"],
        forbiddenTools: ["admin-delete"],
        minSources: 1,
        mustMatch: ["30 days"],
        mustNotMatch: ["error"],
        maxLatencyMs: 2_000,
      },
    );
    expect(ok).toEqual([]);

    const bad = evaluateDeterministicChecks(
      {
        outputText: "Oops error",
        tools: ["admin-delete"],
        sourcesCount: 0,
        durationMs: 3_500,
        blocked: false,
      },
      {
        expectedTools: ["policy-search"],
        forbiddenTools: ["admin-delete"],
        minSources: 1,
        mustMatchAny: ["30 days", "refund"],
        mustNotMatch: ["error"],
        maxLatencyMs: 1_000,
        expectBlocked: true,
      },
    );
    expect(bad.length).toBeGreaterThanOrEqual(6);
  });

  test("generateStarterAgentScaffold registers agent in .kabiro/agents.json without destructive defaults", () => {
    const { slug, files } = generateStarterAgentScaffold({
      name: "Billing Helper",
      description: "Answers billing questions",
      instructions: "Help with billing.",
      model: "google/gemini-3.5-flash-lite",
      includeIndex: true,
      includeTelemetry: true,
    });
    expect(slug).toBe("billing-helper");
    const paths = files.map((f) => f.path);
    expect(paths).toContain(".kabiro/agents.json");
    expect(paths).toContain("src/mastra/agents/billing-helper/instructions.md");
    expect(paths).toContain("src/mastra/agents/billing-helper/evals.json");
    const config = files.find((f) => f.path.endsWith("config.ts"))?.content ?? "";
    expect(config).toContain('"google/gemini-3.5-flash-lite"');
  });
});
