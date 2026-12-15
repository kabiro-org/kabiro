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
import {
  evaluateDeterministicChecks,
  isSafeRegexPattern,
  parseEvalList,
  patchEvalsJson,
} from "./project-agents-evals";
import { generateStarterAgentScaffold, validateMastraRoot } from "./project-agents-files";
import { parseStudioRepoFiles } from "./project-agents-repo";

const cmdManifest = (command: string[]) =>
  JSON.stringify({
    version: 1,
    agents: [{ id: "a", name: "A", runtime: { kind: "command", command } }],
  });

describe("project agents domain contracts", () => {
  test("slugify, repo path detection, target discovery, path safety, and mastra root validation", () => {
    expect(slugifyAgentName("Customer Support (DE)!")).toBe("customer-support-de");
    expect(projectAgentSuggestionBranch("Support Helper!")).toBe("kabiro/agent-support-helper");
    expect(
      [
        ".kabiro/agents.json",
        ".kabiro/system.json",
        "apps/api/src/mastra/agents/helper/config.ts",
      ].every(isAgentStudioRepoPath),
    ).toBe(true);
    expect(
      discoverRepoTargetFolders(["apps/api/package.json", "packages/ui/package.json"]),
    ).toEqual(["apps/api", "packages/ui"]);
    for (const p of ["apps/api/src/agents/a/instructions.md", ".kabiro/agents.json"])
      expect(isSafeRepoRelativePath(p)).toBe(true);
    for (const p of [
      "../etc/passwd",
      "apps/../secret.txt",
      "/etc/passwd",
      "apps\\api\\file.md",
      ".git/config",
      "apps/a\0b.md",
    ])
      expect(isSafeRepoRelativePath(p)).toBe(false);
    expect(validateMastraRoot(undefined)).toBe("src/mastra");
    expect(validateMastraRoot("apps/assistant-api/src/mastra")).toBe(
      "apps/assistant-api/src/mastra",
    );
    for (const bad of [".kabiro/agents", "src/../mastra", "src\\mastra"])
      expect(() => validateMastraRoot(bad)).toThrow();
  });

  test("manifest parsing, upsert, unsafe command rejection, and safe script allowlist", () => {
    const parsed = parseAgentsContract(
      JSON.stringify({
        version: 1,
        agents: [
          {
            id: "support-assistant",
            name: "Support Assistant",
            model: "google/gemini-3.5-flash-lite",
            reasoningEffort: "minimal",
            instructionsPath: "apps/api/agents/support/instructions.md",
            knowledgeDir: "apps/api/agents/support/knowledge",
            evalsPath: "apps/api/agents/support/evals.json",
            subAgents: ["travel-specialist"],
            capabilities: {
              tools: ["knowledge-search"],
              guardrails: ["pii-redaction"],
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
        workflows: [
          { id: "router-flow", name: "Router Flow", path: "apps/api/workflows/router.ts" },
        ],
      }),
    );
    expect(parsed.agents).toHaveLength(2);
    expect(parsed.agents[0]).toMatchObject({
      reasoningEffort: "minimal",
      runtime: { kind: "http" },
    });
    expect(parsed.agents[1]?.runtime?.kind).toBe("command");
    expect(parsed.workflows[0]?.id).toBe("router-flow");

    const first = upsertAgentsManifestEntry(undefined, {
      id: "alpha",
      name: "Alpha",
      instructionsPath: "src/mastra/agents/alpha/instructions.md",
      capabilities: { tools: ["search"], guardrails: ["pii"], memory: false },
    });
    const second = parseAgentsContract(
      upsertAgentsManifestEntry(first, {
        id: "beta",
        name: "Beta",
        instructionsPath: "src/mastra/agents/beta/instructions.md",
      }),
    );
    expect(second.agents.map((a) => a.id)).toEqual(["alpha", "beta"]);
    expect(second.agents[0]?.capabilities).toMatchObject({
      tools: ["search"],
      guardrails: ["pii"],
      memory: false,
    });
    expect(() => upsertAgentsManifestEntry("{broken", { id: "c", name: "C" })).toThrow(
      AgentsContractError,
    );

    const badCmds =
      "sh -c echo1|bash -lc id|env sh -c id|env -S sh|zsh -c id|dash -c id|ash -c id|ksh -c id|busybox sh -c id|node -e 1|node --eval=1|bun -p 1|deno eval 1|python3 -c 1|uv run python -c 1|ruby -e 1|perl -e 1"
        .split("|")
        .map((s) => cmdManifest(s.split(" ")));
    const badManifests = [
      "{bad",
      '{"version":2,"agents":[]}',
      '{"version":1,"agents":[{"id":"a","name":"A"},{"id":"a","name":"B"}]}',
      '{"version":1,"agents":[{"id":"a","name":"A","instructionsPath":"../secret.md"}]}',
      '{"version":1,"agents":[{"id":"a","name":"A","instructionsPath":".kabiro/system.json"}]}',
      '{"version":1,"agents":[{"id":"a","name":"A","runtime":{"kind":"http","app":"api","chatPath":"/chat","authHeaderName":"Cookie"}}]}',
      ...badCmds,
    ];
    for (const raw of badManifests)
      expect(() => parseAgentsContract(raw)).toThrow(AgentsContractError);
    for (const cmd of "python3 travel_cli.py -c cfg.json|node scripts/a.mjs -p 3000|bun run evals/run.ts -e dev"
      .split("|")
      .map((s) => s.split(" ")))
      expect(parseAgentsContract(cmdManifest(cmd)).agents[0]?.runtime).toEqual({
        kind: "command",
        command: cmd,
      });
  });

  test("discovers Mastra configs, sub-agents, workflow graphs, and surfaces manifest errors cleanly", () => {
    const parsed = parseStudioRepoFiles(
      [
        {
          path: "apps/api/src/mastra/agents/anna/config.ts",
          content:
            'export default agentConfig({ id: "anna", name: "Anna", model: "google/gemini-3.5-flash-lite", defaultOptions: { providerOptions: { google: { thinkingConfig: { thinkingLevel: "minimal" } } } } });',
        },
        { path: "apps/api/src/mastra/agents/anna/instructions.md", content: "You are Anna." },
        {
          path: "apps/api/src/mastra/agents/anna/capabilities.json",
          content:
            '{"memory":true,"tools":["search","pricing"],"guardrails":{"pii":["email"],"promptInjection":true,"customProcessors":["pii-guard"]},"scorers":["grounding"]}',
        },
        {
          path: "apps/api/src/mastra/agents/sub/config.ts",
          content:
            'export default agentConfig({ id: "sub", name: "Sub", model: "google/gemini-3.5-flash-lite" });',
        },
        {
          path: "apps/api/src/mastra/agents/sub/capabilities.json",
          content: '{"tools":["search"]}',
        },
        {
          path: "apps/api/src/mastra/index.ts",
          content:
            "export const annaAgent = new Agent({ ...annaConfig, agents: { sub: subAgent } });",
        },
        {
          path: "apps/api/src/mastra/tools/search.ts",
          content:
            'export const searchTool = createTool({ id: "search", description: "Search docs" });',
        },
        {
          path: "apps/api/src/mastra/workflows/router.ts",
          content:
            'const check = createStep({ id: "check" }); const route = createStep({ id: "route", execute: async ({ mastra }) => mastra.getAgent("anna") }); const fast = createStep({ id: "fast" }); export const routerWf = createWorkflow({ id: "router" }).then(check).then(route).branch([[async ({ inputData }) => inputData.fast, fast]]).commit();',
        },
      ],
      ["apps/api/src/mastra/agents/anna/instructions.md"],
    );
    expect(parsed.repoAgents.find((a) => a.slug === "anna")).toMatchObject({
      model: "google/gemini-3.5-flash-lite",
      reasoningEffort: "minimal",
      subAgents: ["sub"],
      hasWorkspaceChanges: true,
    });
    expect(parsed.repoAgents.find((a) => a.slug === "sub")?.capabilities.tools).toEqual(["search"]);
    expect(parsed.repoWorkflows[0]?.nodes.some((n) => n.referencedAgentId === "anna")).toBe(true);
    expect(parsed.repoWorkflows[0]?.nodes.some((n) => n.kind === "branch")).toBe(true);
    expect(parsed.manifestError).toBeNull();

    const bad = parseStudioRepoFiles([
      { path: ".kabiro/agents.json", content: "{bad" },
      {
        path: "src/mastra/agents/helper/config.ts",
        content: 'export default agentConfig({ id: "helper", name: "Helper" });',
      },
    ]);
    expect(bad.hasAgentsManifest).toBe(false);
    expect(bad.manifestError).toContain(".kabiro/agents.json");
    expect(bad.repoAgents.map((a) => a.slug)).toEqual(["helper"]);
  });

  test("patchEvalsJson, isSafeRegexPattern, evaluateDeterministicChecks, and starter scaffold enforce contracts", () => {
    const rich = JSON.stringify([
      {
        id: "ins-1",
        category: "Insurance",
        name: "Coverage",
        prompt: "What?",
        followUps: ["Abroad?"],
        expected: "Yes",
        initialChecks: { expectedTools: ["search"] },
        checks: { expectedTools: ["search"], minSources: 1, expectedCardKinds: ["info"] },
        customFlag: true,
      },
    ]);
    expect(parseEvalList(rich)[0]).toMatchObject({
      id: "ins-1",
      category: "Insurance",
      followUps: ["Abroad?"],
      checks: { expectedTools: ["search"], minSources: 1 },
    });

    const added = patchEvalsJson(rich, {
      kind: "upsert",
      entry: { category: "Billing", name: "Refunds", prompt: "Refund?", expected: "30 days" },
    });
    expect(
      (JSON.parse(added.content) as Array<Record<string, unknown>>)[0]?.["initialChecks"],
    ).toEqual({ expectedTools: ["search"] });
    const removed = patchEvalsJson(added.content, { kind: "delete", evalKey: "refunds" });
    const diffId = patchEvalsJson(removed.content, {
      kind: "upsert",
      entry: { id: "ins-2", name: "Coverage", prompt: "Annual?", expected: "Pro" },
    });
    expect(
      (JSON.parse(diffId.content) as Array<Record<string, unknown>>).map((i) => i["id"]),
    ).toEqual(["ins-1", "ins-2"]);

    const cleared = patchEvalsJson(diffId.content, {
      kind: "upsert",
      entry: {
        id: "ins-1",
        category: undefined,
        name: "Coverage",
        prompt: "What?",
        followUps: [],
        expected: "Yes",
        checks: undefined,
      },
    });
    const updated = (JSON.parse(cleared.content) as Array<Record<string, unknown>>).find(
      (i) => i["id"] === "ins-1",
    );
    expect(updated?.["customFlag"]).toBe(true);
    expect(["category", "followUps", "checks"].some((k) => k in (updated ?? {}))).toBe(false);

    expect(
      JSON.parse(
        patchEvalsJson(removed.content, {
          kind: "upsertBatch",
          entries: [
            { name: "A", prompt: "P1", expected: "E1" },
            { name: "B", prompt: "P2", expected: "E2" },
          ],
        }).content,
      ),
    ).toHaveLength(3);
    const dup =
      '[{"name":"Same","prompt":"P1","expected":"E1"},{"name":"Same","prompt":"P2","expected":"E2"}]';
    expect(parseEvalList(dup).map((e) => e.id)).toEqual(["same", "same-2"]);
    expect(
      parseEvalList(patchEvalsJson(dup, { kind: "delete", evalKey: "same-2" }).content),
    ).toHaveLength(1);
    expect(() => patchEvalsJson("{broken", { kind: "delete", evalKey: "x" })).toThrow();

    for (const bad of [
      "(a|aa)+",
      "((a)+)+",
      "(a+)+",
      ".*.*.*.*x",
      ".*.*.*",
      "(.*a){2,}",
      "(\\w+)\\1+",
      "a".repeat(201),
    ])
      expect(isSafeRegexPattern(bad)).toBe(false);
    for (const ok of ["30 days", "\\b(refund|return)\\b", "^\\s*\\d+", "foo.*bar", "[a-z+*(]+"])
      expect(isSafeRegexPattern(ok)).toBe(true);

    expect(
      evaluateDeterministicChecks(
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
      ),
    ).toEqual([]);
    expect(
      evaluateDeterministicChecks(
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
      ).length,
    ).toBeGreaterThanOrEqual(6);

    const { slug, files } = generateStarterAgentScaffold({
      name: "Billing Helper",
      description: "Billing",
      instructions: "Help.",
      model: "google/gemini-3.5-flash-lite",
      includeIndex: true,
      includeTelemetry: true,
    });
    expect(slug).toBe("billing-helper");
    expect(files.map((f) => f.path)).toContain(".kabiro/agents.json");
    expect(files.find((f) => f.path.endsWith("config.ts"))?.content).toContain(
      '"google/gemini-3.5-flash-lite"',
    );
  });
});
