import { expect, test } from "bun:test";
import { z } from "zod";
import { SystemContractError } from "#domain/system-contract";
import { createForgejoClient, ForgeAmbiguousWriteError, ForgeConflictError } from "#forge/forge";
import { SubstrateProjectTemplateError } from "#runtime-kubernetes/substrate-project-template";
import { getKabiroMastraRuntime } from "../../agents/mastra/api";
import {
  knownModelRejection,
  ModelExecutionBoundError,
  nativeAgentPolicy,
  nativeStepGuard,
} from "../../agents/models/execution-policy";
import { modelProviderOptions, nativeModel } from "../../agents/models/native";
import { readableCodePath } from "../../planning/knowledge/code-read";
import { CommandError } from "../../shared/command-error";
import {
  SetupConfigurationError,
  setupConfigurationFeedback,
  setupInspectionTimeoutMS,
  validateSetupProposal,
} from "./configuration";
import {
  createSetupInspection,
  formatInspectionFailure,
  prioritizeSetupPaths,
  readableSetupSource,
  type SetupInspectionRecord,
  setupPathPriority,
} from "./inspection";
import {
  inspectConfiguration as runInspectConfiguration,
  type SetupInspectionInput,
  type SetupInspectionModelRuntime,
} from "./inspection-agent";

const inspectionRuntime: SetupInspectionModelRuntime = {
  createHost: (agents) => getKabiroMastraRuntime().createHost(agents),
  nativeModel,
  modelProviderOptions,
  nativeAgentPolicy,
  nativeStepGuard,
};

const inspectConfiguration = (input: SetupInspectionInput) =>
  runInspectConfiguration({ ...input, runtime: inspectionRuntime });

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type AssistantMsg = { role: "assistant"; content?: string; tool_calls?: ToolCall[] };
type ChatBody = {
  stream?: boolean;
  tool_choice?: unknown;
  messages: { role: string; content: string | { text: string }[] }[];
};

function chatResponse(id: string, message: AssistantMsg, stream?: boolean) {
  const finish_reason = message.tool_calls ? "tool_calls" : "stop";
  const common = { id, created: 1, model: "owned-model" };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  if (!stream)
    return Response.json({
      ...common,
      object: "chat.completion",
      choices: [{ index: 0, message, finish_reason }],
      usage,
    });
  const delta = message.tool_calls
    ? { ...message, tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) }
    : message;
  const chunks = [
    {
      ...common,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: null }],
    },
    {
      ...common,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason }],
      usage,
    },
  ];
  return new Response(
    `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

const readCall = (id: string, path: string, offset?: number): ToolCall => ({
  id,
  type: "function",
  function: {
    name: "read",
    arguments: JSON.stringify({ path, ...(offset !== undefined ? { offset } : {}) }),
  },
});

const roleText = (msgs: ChatBody["messages"], role: string) =>
  msgs
    .filter((m) => m.role === role)
    .flatMap((m) => (typeof m.content === "string" ? [m.content] : m.content.map((p) => p.text)))
    .join("\n");

async function withMockProvider<T>(
  handler: (req: Request) => Response | Promise<Response>,
  fn: (baseURL: string) => Promise<T>,
) {
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  try {
    return await fn(`http://127.0.0.1:${provider.port}/v1`);
  } finally {
    await provider.stop(true);
  }
}

test("input bounds and caller Stop (pre-aborted and in-flight) fence setup inspection", async () => {
  let boundReqs = 0;
  await withMockProvider(
    () => {
      boundReqs++;
      return Response.json(
        { error: "Oversized input must not reach the provider" },
        { status: 500 },
      );
    },
    async (baseURL) => {
      const failure = await inspectConfiguration({
        modelID: "owned-model",
        connection: { baseURL, apiKey: "owned-input-bound" },
        signal: AbortSignal.timeout(5000),
        paths: ["package.json"],
        existingConfiguration: [],
        previousProposal: {
          purpose: "Oversized retained configuration",
          services: [],
          uncertainty: [],
          questions: [],
          files: [
            ".kabiro/actor-template.json",
            ".kabiro/images/work/Dockerfile",
            ".kabiro/images/postgres/Dockerfile",
            ".kabiro/images/tools/Dockerfile",
            ".kabiro/system.json",
            ".forgejo/workflows/kabiro-verification.yml",
          ].map((path) => ({ path, content: "x".repeat(64000) })),
        },
        read: async () => '{"name":"owned"}',
      }).catch((cause: unknown) => cause);
      expect(knownModelRejection(failure)).toBe(true);
      expect(boundReqs).toBe(0);
    },
  );

  const preAbort = new AbortController();
  preAbort.abort(new DOMException("Owned setup Stop", "AbortError"));
  let preReads = 0;
  await expect(
    inspectConfiguration({
      modelID: "owned-model",
      connection: { baseURL: "http://127.0.0.1:9/v1", apiKey: "owned-stop" },
      signal: preAbort.signal,
      paths: ["README.md"],
      existingConfiguration: [],
      read: async () => {
        preReads++;
        return "Owned source";
      },
    }),
  ).rejects.toThrow("Owned setup Stop");
  expect(preReads).toBe(0);

  const abort = new AbortController();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let inflightReqs = 0;
  let settled = "";
  try {
    await withMockProvider(
      async () => {
        inflightReqs++;
        entered.resolve();
        await release.promise;
        return Response.json({ error: "Owned request was interrupted" }, { status: 500 });
      },
      async (baseURL) => {
        const gen = inspectConfiguration({
          modelID: "owned-model",
          connection: { baseURL, apiKey: "owned-stop" },
          signal: abort.signal,
          paths: ["README.md"],
          existingConfiguration: [],
          usageSink: {
            begin: async () => {},
            record: async () => {},
            settle: async (outcome) => {
              settled = outcome;
            },
          },
          read: async () => "Owned source",
        });
        await entered.promise;
        abort.abort(new DOMException("Owned setup Stop", "AbortError"));
        await expect(gen).rejects.toThrow();
        expect(inflightReqs).toBe(1);
        expect(settled).toBe("interrupted");
      },
    );
  } finally {
    release.resolve();
  }
});

test("inspection prompts, sequential reads, step reservation for final output, and answer continuation", async () => {
  const paths = ["package.json", "README.md", "src/server.ts", "src/database.ts"];
  const loaded: string[] = [];
  let requests = 0;
  let systemPrompt = "";
  const proposal = {
    purpose: "A source-grounded application requiring configuration",
    services: [{ name: "Web", description: "Web application", port: 3000 }],
    uncertainty: [],
    questions: [
      { id: "database", question: "Which database environment values should be configured?" },
    ],
    files: [],
  };

  await withMockProvider(
    async (request) => {
      const body = (await request.json()) as ChatBody;
      systemPrompt = roleText(body.messages, "system");
      const serialized = JSON.stringify(body.messages);
      const userText = roleText(body.messages, "user");
      for (const expected of [
        "pinned native JSON subset",
        "Do not generate, translate or retain Dev Containers or Compose",
      ])
        expect(systemPrompt).toContain(expected);
      expect(systemPrompt).not.toContain("--cap-drop=NET_RAW");
      for (const expected of [
        "source durableDir volume",
        "Kabiro starts Coding and System Contract App commands",
        "Setup readiness means a reproducible launch and Verification, not application/browser acceptance",
        "must never be claimed resolved",
        "write standard installation commands for already-established system tools and exact approved versions",
        "Use bounded retry/backoff only for idempotent upstream artifact GET downloads",
        "--retry 3 --retry-all-errors",
        "Never retry a whole build, lifecycle hook, installer or verification command",
      ])
        expect(serialized).toContain(expected);
      expect(serialized).not.toContain("postCreateCommand");
      expect(userText).toContain(
        '"missingConfiguration":[".kabiro/actor-template.json",".kabiro/system.json",".forgejo/workflows/kabiro-verification.yml"]',
      );
      expect(userText).toContain('"previousProposal":');
      expect(userText).toContain("preserve-this-retained-installer");

      const path = paths[requests++];
      const msg: AssistantMsg = path
        ? { role: "assistant", tool_calls: [readCall(`read-${requests}`, path)] }
        : { role: "assistant", content: JSON.stringify(proposal) };
      return chatResponse(`inspection-${requests}`, msg, body.stream);
    },
    async (baseURL) => {
      const result = await inspectConfiguration({
        modelID: "owned-model",
        connection: { baseURL, apiKey: "owned-inspection-test" },
        paths,
        existingConfiguration: [],
        previousProposal: {
          purpose: "Retained configuration under explicit review",
          services: [],
          uncertainty: [],
          questions: [],
          files: [
            {
              path: ".kabiro/images/work/Dockerfile",
              content: "FROM node:24\n# preserve-this-retained-installer\n",
            },
          ],
        },
        signal: AbortSignal.timeout(5000),
        read: async (path) => {
          loaded.push(path);
          return `Actual source for ${path}`;
        },
      });
      expect(result).toEqual(proposal);
      expect(loaded).toEqual(paths);
      expect(requests).toBe(5);
      expect(systemPrompt).not.toContain("/workspace/project");
      expect(systemPrompt).not.toContain(
        "Read at least one actual repository file before finalizing a correction",
      );
      for (const expected of [
        "<source-mount>/project, not the mount itself",
        "non-root UID/GID 1000",
        "Monorepo commands stay relative to the actual project checkout inside the declared source mount",
        "USER and WORKDIR belong to the OCI image",
        "Native containers share the Actor network",
        "Native template env values are literals",
        'run: test "$(git rev-parse HEAD)"',
        "run: REPLACE_WITH_EXISTING_CHECK_COMMAND",
        "Never add capabilities, privileged mode, host namespaces, infrastructure sockets or bind mounts outside the checkout",
        "agent, ide, terminal, verification",
        "autoStart?: boolean",
        "volumes[].image",
        "ImageVolumeSource",
        "/tmp/kabiro-cache",
        "prefetchedFiles",
      ])
        expect(systemPrompt).toContain(expected);
    },
  );

  const manyPaths = Array.from({ length: 8 }, (_, i) => `service-${i}/package.json`);
  const boundedLoaded: string[] = [];
  const choices: unknown[] = [];
  const boundedProposal = {
    purpose: "A multi-service application needing human configuration choices",
    services: [],
    uncertainty: ["The bounded inspection has not read every service."],
    questions: [{ id: "services", question: "Which application services should Kabiro start?" }],
    files: [],
  };
  await withMockProvider(
    async (request) => {
      const body = (await request.json()) as ChatBody;
      choices.push(body.tool_choice);
      const path = body.tool_choice === "none" ? undefined : manyPaths[choices.length - 1];
      const msg: AssistantMsg = path
        ? { role: "assistant", tool_calls: [readCall(`bounded-read-${choices.length}`, path)] }
        : { role: "assistant", content: JSON.stringify(boundedProposal) };
      return chatResponse(`bounded-inspection-${choices.length}`, msg, body.stream);
    },
    async (baseURL) => {
      expect(
        await inspectConfiguration({
          modelID: "owned-model",
          connection: { baseURL, apiKey: "owned-inspection-test" },
          paths: manyPaths,
          existingConfiguration: [],
          signal: AbortSignal.timeout(5000),
          read: async (path) => {
            boundedLoaded.push(path);
            return `Actual source for ${path}`;
          },
        }),
      ).toEqual(boundedProposal);
      expect(choices).toHaveLength(6);
      expect(choices.at(-1)).toBe("none");
      expect(boundedLoaded).toEqual(manyPaths.slice(0, 5));
    },
  );

  let contReqs = 0;
  let contReads = 0;
  const contProposal = {
    purpose: "Astro monorepo configured from confirmed answers",
    services: [{ name: "Astro Web App", description: "Astro web app", port: 4321 }],
    uncertainty: [],
    questions: [],
    files: [
      {
        path: ".kabiro/system.json" as const,
        content: '{"version":1,"primaryApp":"web","apps":[]}',
      },
    ],
  };
  await withMockProvider(
    async () =>
      chatResponse(`continuation-${++contReqs}`, {
        role: "assistant",
        content: JSON.stringify(contProposal),
      }),
    async (baseURL) => {
      expect(
        await inspectConfiguration({
          modelID: "owned-model",
          connection: { baseURL, apiKey: "owned-continuation-test" },
          paths: ["package.json", "astro.config.mjs"],
          existingConfiguration: [],
          answers: { "work-image": "localhost:5007/work@sha256:abc" },
          context: [{ question: "Work image digest?", answer: "localhost:5007/work@sha256:abc" }],
          signal: AbortSignal.timeout(5000),
          read: async () => {
            contReads++;
            return "{}";
          },
        }),
      ).toEqual(contProposal);
      expect(contReqs).toBe(1);
      expect(contReads).toBe(0);
    },
  );
});

test.each([
  { name: "known source", path: "tools/forms-dev.mjs", allowed: true, paged: false },
  { name: "truncated startup source", path: "tools/forms-dev.mjs", allowed: true, paged: true },
  {
    name: "UTF-8 startup continuation",
    path: "tools/forms-dev.mjs",
    allowed: true,
    paged: true,
    prefix: `${"x".repeat(11999)}界`,
    offset: 11999,
  },
  { name: "excluded environment file", path: ".env.local", allowed: false, paged: false },
])("the bounded setup index does not replace source authorization: $name", async (entry) => {
  const loaded: string[] = [];
  let requests = 0;
  let observedTail = false;
  const proposal = {
    purpose: "An application with a referenced setup script",
    services: [],
    uncertainty: [],
    questions: [{ id: "services", question: "Which application services should be exposed?" }],
    files: [],
  };
  await withMockProvider(
    async (request) => {
      const body = (await request.json()) as ChatBody;
      requests++;
      const serialized = JSON.stringify(body.messages);
      observedTail ||= serialized.includes("actual-exported-startup-tail");
      if (requests === 1) expect(serialized).not.toContain(entry.path);
      const reading = requests === 1 || (entry.paged && requests === 2);
      const msg: AssistantMsg = reading
        ? {
            role: "assistant",
            tool_calls: [
              readCall(
                `referenced-source-${requests}`,
                entry.path,
                requests === 2 ? (entry.offset ?? 12000) : undefined,
              ),
            ],
          }
        : { role: "assistant", content: JSON.stringify(proposal) };
      return chatResponse(`source-index-${requests}`, msg, body.stream);
    },
    async (baseURL) => {
      const output = inspectConfiguration({
        modelID: "owned-model",
        connection: { baseURL, apiKey: "owned-index-test" },
        signal: AbortSignal.timeout(5000),
        paths: ["README.md"],
        availablePaths: ["README.md", "tools/forms-dev.mjs"],
        existingConfiguration: [],
        read: async (path) => {
          loaded.push(path);
          return entry.paged
            ? `${entry.prefix ?? "x".repeat(12000)}actual-exported-startup-tail`
            : "Actual existing setup script";
        },
      });
      if (entry.allowed) {
        expect(await output).toEqual(proposal);
        expect(loaded).toEqual([entry.path]);
        expect(requests).toBe(entry.paged ? 3 : 2);
        expect(observedTail).toBe(entry.paged);
      } else {
        await expect(output).rejects.toThrow();
        expect(loaded).toEqual([]);
      }
    },
  );
});

test.each([
  { name: "parallel small files", batches: [12], source: "Small source", unicode: 0 },
  { name: "sequential small batches", batches: [4, 4, 4], source: "Small source", unicode: 0 },
  { name: "UTF-8 byte limit", batches: [7], source: "界".repeat(9000), unicode: 28000 },
  { name: "file count remains bounded", batches: [12, 1], source: "Small source", blocked: 12 },
  {
    name: "total bytes remain bounded",
    batches: [9, 1],
    source: "§".repeat(20000),
    blocked: 9,
    unicode: 50000,
    marker: "§",
  },
])("source byte accounting: $name", async (entry) => {
  const paths = Array.from({ length: 13 }, (_, i) => `source-${i}.ts`);
  const loaded: string[] = [];
  let requests = 0;
  let cursor = 0;
  let observedUnicode = 0;
  let sourceBoundReached = false;
  const proposal = {
    purpose: "An application inspected within the original source limits",
    services: [],
    uncertainty: [],
    questions: [{ id: "services", question: "Which services should be exposed?" }],
    files: [],
  };
  await withMockProvider(
    async (request) => {
      const body = (await request.json()) as ChatBody;
      const observed = JSON.stringify(body.messages);
      observedUnicode = observed.split(entry.marker ?? "界").length - 1;
      sourceBoundReached ||= observed.includes("Inspection source bound reached");
      const count = entry.batches[requests++];
      const selected = paths.slice(cursor, cursor + (count ?? 0));
      cursor += count ?? 0;
      const msg: AssistantMsg = selected.length
        ? { role: "assistant", tool_calls: selected.map((p) => readCall(`source-bytes-${p}`, p)) }
        : { role: "assistant", content: JSON.stringify(proposal) };
      return chatResponse(`source-bytes-${requests}`, msg, body.stream);
    },
    async (baseURL) => {
      expect(
        await inspectConfiguration({
          modelID: "owned-model",
          connection: { baseURL, apiKey: "owned-byte-bound" },
          signal: AbortSignal.timeout(5000),
          paths,
          existingConfiguration: [],
          read: async (path) => {
            loaded.push(path);
            return entry.source;
          },
        }),
      ).toEqual(proposal);
      if (entry.blocked !== undefined) {
        expect(loaded).toHaveLength(entry.blocked);
        expect(sourceBoundReached).toBe(true);
        if (entry.unicode !== undefined) expect(observedUnicode).toBe(entry.unicode);
      } else {
        expect(loaded).toHaveLength(entry.batches.reduce((sum, count) => sum + count, 0));
        expect(observedUnicode).toBe(entry.unicode);
        expect(requests).toBe(entry.batches.length + 1);
      }
    },
  );
});

test.each([
  { path: ".env.example", allowed: true },
  { path: ".env.sample", allowed: true },
  { path: ".env.template", allowed: true },
  { path: "apps/web/.env.example", allowed: true },
  { path: "services/api/.env.TEMPLATE", allowed: true },
  { path: "packages/auth/.env.Sample", allowed: true },
  { path: ".env", allowed: false },
  { path: ".env.local", allowed: false },
  { path: ".env.production", allowed: false },
  { path: ".env.development", allowed: false },
  { path: "apps/web/.env", allowed: false },
  { path: "apps/web/.env.local", allowed: false },
  { path: ".env.example.local", allowed: false },
  { path: ".env.d/.env.example", allowed: false },
  { path: "node_modules/pkg/.env.example", allowed: false },
  { path: "secrets/.env.example", allowed: false },
  { path: "../.env.example", allowed: false },
  { path: ".kabiro/.env.example", allowed: false },
  { path: "Dockerfile.pem", allowed: false },
  { path: "infra/Dockerfile.key", allowed: false },
])(
  "readableSetupSource allows safe env templates and blocks secrets: $path",
  ({ path, allowed }) => {
    expect(readableSetupSource(path, readableCodePath)).toBe(allowed);
  },
);

test("prioritizeSetupPaths keeps high-signal manifests ahead of deep source files", () => {
  const deepFiles = Array.from({ length: 2100 }, (_, i) => `src/features/mod-${i}/index.ts`);
  const highSignal = [
    "apps/web/package.json",
    ".github/workflows/ci.yml",
    ".env.example",
    "Dockerfile",
    "README.md",
    "Cargo.toml",
    "go.mod",
    "pyproject.toml",
    "pnpm-workspace.yaml",
    "package.json",
    ".kabiro/system.json",
  ];
  const prioritized = prioritizeSetupPaths([...deepFiles, ...highSignal]);
  const indexSlice = prioritized.slice(0, 2000);
  expect(prioritized[0]).toBe(".kabiro/system.json");
  expect([
    setupPathPriority(".kabiro/system.json"),
    setupPathPriority("package.json"),
    setupPathPriority("README.md"),
    setupPathPriority(".github/workflows/ci.yml"),
    setupPathPriority("apps/web/package.json"),
    setupPathPriority("src/features/mod-0/index.ts"),
  ]).toEqual([0, 1, 2, 3, 4, 6]);
  for (const path of highSignal) {
    expect(indexSlice).toContain(path);
    expect(prioritized.indexOf(path)).toBeLessThan(
      prioritized.indexOf("src/features/mod-0/index.ts"),
    );
  }
});

test("prefetchedFiles settles discovery in one step and avoids duplicate reads", async () => {
  let requests = 0;
  let diskReads = 0;
  let sawPrefetched = false;
  const proposal = {
    purpose: "Fast single-step app from prefetched manifests",
    services: [{ name: "Web", description: "Node web app", port: 3000 }],
    uncertainty: [],
    questions: [{ id: "image", question: "Which prepared work image digest should Kabiro use?" }],
    files: [],
  };
  await withMockProvider(
    async (request) => {
      const body = (await request.json()) as ChatBody;
      requests++;
      const userText = roleText(body.messages, "user");
      sawPrefetched ||=
        userText.includes('"prefetchedFiles"') && userText.includes("node index.js");
      return chatResponse(
        `prefetch-${requests}`,
        { role: "assistant", content: JSON.stringify(proposal) },
        body.stream,
      );
    },
    async (baseURL) => {
      const result = await inspectConfiguration({
        modelID: "owned-model",
        connection: { baseURL, apiKey: "owned-prefetch-test" },
        signal: AbortSignal.timeout(5000),
        paths: ["package.json", "README.md"],
        existingConfiguration: [],
        prefetchedFiles: [
          { path: "package.json", content: '{"scripts":{"start":"node index.js"}}' },
        ],
        read: async () => {
          diskReads++;
          return "{}";
        },
      });
      expect(result).toEqual(proposal);
      expect(requests).toBe(1);
      expect(diskReads).toBe(0);
      expect(sawPrefetched).toBe(true);
    },
  );
});

test.each([
  { name: "repairs invalid proposal in one automatic turn", fixOnRepair: true },
  { name: "fails cleanly when repair also fails validation", fixOnRepair: false },
])("in-loop validation repair: $name", async ({ fixOnRepair }) => {
  const digest = "a".repeat(64);
  const validFiles = [
    {
      path: ".kabiro/actor-template.json",
      content: JSON.stringify({
        containers: [
          {
            name: "work",
            image: `registry.example.test/work@sha256:${digest}`,
            volumeMounts: [{ name: "source", mountPath: "/workspace" }],
          },
        ],
        volumes: [{ name: "source", durableDir: {} }],
      }),
    },
    {
      path: ".kabiro/system.json",
      content: JSON.stringify({
        version: 1,
        primaryApp: "web",
        apps: [
          { id: "web", label: "Web", command: ["bun", "run", "dev"], port: 3000, healthPath: "/" },
        ],
      }),
    },
    {
      path: ".forgejo/workflows/kabiro-verification.yml",
      content:
        "on: pull_request\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps:\n      - run: bun test\n",
    },
  ];
  const brokenProposal = {
    purpose: "App with reserved app ID",
    services: [{ name: "web", description: "Web", port: 3000 }],
    uncertainty: [],
    questions: [],
    files: validFiles.map((file) =>
      file.path === ".kabiro/system.json"
        ? {
            ...file,
            content: JSON.stringify({
              version: 1,
              primaryApp: "agent",
              apps: [
                {
                  id: "agent",
                  label: "Agent",
                  command: ["bun", "run", "dev"],
                  port: 3000,
                  healthPath: "/",
                },
              ],
            }),
          }
        : file,
    ),
  };
  const validProposal = { ...brokenProposal, files: validFiles };
  let requests = 0;
  let repairSawFeedback = false;

  await withMockProvider(
    async (request) => {
      const body = (await request.json()) as ChatBody;
      requests++;
      const userText = roleText(body.messages, "user");
      if (requests === 2) {
        repairSawFeedback =
          userText.includes("reserved by Kabiro") && userText.includes('"previousProposal"');
      }
      const out = requests === 1 ? brokenProposal : fixOnRepair ? validProposal : brokenProposal;
      return chatResponse(
        `repair-${requests}`,
        { role: "assistant", content: JSON.stringify(out) },
        body.stream,
      );
    },
    async (baseURL) => {
      const run = inspectConfiguration({
        modelID: "owned-model",
        connection: { baseURL, apiKey: "owned-repair-test" },
        signal: AbortSignal.timeout(5000),
        paths: ["package.json"],
        existingConfiguration: [],
        prefetchedFiles: [{ path: "package.json", content: '{"name":"demo"}' }],
        validateProposal: (output) => validateSetupProposal(output, []),
        read: async () => '{"name":"demo"}',
      });
      if (fixOnRepair) {
        expect(await run).toEqual(validProposal);
        expect(requests).toBe(2);
        expect(repairSawFeedback).toBe(true);
      } else {
        await expect(run).rejects.toThrow("reserved by Kabiro");
        expect(requests).toBe(2);
        expect(repairSawFeedback).toBe(true);
      }
    },
  );
});

test("transient read errors are evicted from cache and do not consume a file slot", async () => {
  let requests = 0;
  let readAttempts = 0;
  let observedContent = false;
  const proposal = {
    purpose: "Recovered after transient read error",
    services: [],
    uncertainty: [],
    questions: [{ id: "port", question: "Which port?" }],
    files: [],
  };
  await withMockProvider(
    async (request) => {
      const body = (await request.json()) as ChatBody;
      requests++;
      const serialized = JSON.stringify(body.messages);
      observedContent ||= serialized.includes("recovered-file-body");
      const msg: AssistantMsg =
        requests <= 2
          ? { role: "assistant", tool_calls: [readCall(`retry-read-${requests}`, "package.json")] }
          : { role: "assistant", content: JSON.stringify(proposal) };
      return chatResponse(`evict-${requests}`, msg, body.stream);
    },
    async (baseURL) => {
      const result = await inspectConfiguration({
        modelID: "owned-model",
        connection: { baseURL, apiKey: "owned-evict-test" },
        signal: AbortSignal.timeout(5000),
        paths: ["package.json"],
        existingConfiguration: [],
        read: async () => {
          readAttempts++;
          if (readAttempts === 1) throw new Error("Transient forge glitch");
          return "recovered-file-body";
        },
      });
      expect(result).toEqual(proposal);
      expect(readAttempts).toBe(2);
      expect(observedContent).toBe(true);
    },
  );
});

test.each([
  { status: 429, shouldRetry: true },
  { status: 502, shouldRetry: true },
  { status: 503, shouldRetry: true },
  { status: 400, shouldRetry: false },
])(
  "transient LLM HTTP $status retry behavior (shouldRetry=$shouldRetry)",
  async ({ status, shouldRetry }) => {
    let requests = 0;
    const proposal = {
      purpose: "Recovered after transient HTTP error",
      services: [],
      uncertainty: [],
      questions: [{ id: "port", question: "Which port?" }],
      files: [],
    };
    await withMockProvider(
      async (request) => {
        const body = (await request.json()) as ChatBody;
        requests++;
        if (requests === 1) {
          return Response.json({ error: { message: `HTTP ${status}` } }, { status });
        }
        return chatResponse(
          `transient-${requests}`,
          { role: "assistant", content: JSON.stringify(proposal) },
          body.stream,
        );
      },
      async (baseURL) => {
        const run = inspectConfiguration({
          modelID: "owned-model",
          connection: { baseURL, apiKey: "owned-transient-test" },
          signal: AbortSignal.timeout(5000),
          paths: ["package.json"],
          existingConfiguration: [],
          prefetchedFiles: [{ path: "package.json", content: '{"name":"demo"}' }],
          read: async () => '{"name":"demo"}',
        });
        if (shouldRetry) {
          expect(await run).toEqual(proposal);
          expect(requests).toBe(2);
        } else {
          await expect(run).rejects.toThrow();
          expect(requests).toBe(1);
        }
      },
    );
  },
);

test.each([
  {
    name: "ZodError",
    cause: new z.ZodError([
      {
        code: "custom",
        path: ["files", 0, "path"],
        message: "Invalid path",
      },
    ]),
    expectContains: "Proposed setup output was invalid at files.0.path: Invalid path",
    feedsRetry: true,
  },
  {
    name: "SetupConfigurationError (workflow)",
    cause: new SetupConfigurationError("workflow", "Configuration is invalid YAML"),
    expectContains: "Proposed verification workflow was invalid (Configuration is invalid YAML)",
    feedsRetry: true,
  },
  {
    name: "SetupConfigurationError (required)",
    cause: new SetupConfigurationError("required", "missing required files"),
    expectContains: "The proposal omitted required configuration.",
    feedsRetry: true,
  },
  {
    name: "SystemContractError",
    cause: new SystemContractError(
      ".kabiro/system.json is invalid at apps.0.id: App id is reserved by Kabiro",
    ),
    expectContains: "Proposed System Contract was invalid",
    feedsRetry: true,
  },
  {
    name: "SubstrateProjectTemplateError",
    cause: new SubstrateProjectTemplateError("Project ActorTemplate must be valid JSON"),
    expectContains: "Proposed ActorTemplate was invalid",
    feedsRetry: true,
  },
  {
    name: "ModelExecutionBoundError (input)",
    cause: new ModelExecutionBoundError("input"),
    expectContains: "exceeded the model input size limit",
    feedsRetry: false,
  },
  {
    name: "ModelExecutionBoundError (requests)",
    cause: new ModelExecutionBoundError("requests"),
    expectContains: "reached the model request limit",
    feedsRetry: false,
  },
  {
    name: "Wrapped TimeoutError",
    cause: new Error("outer", { cause: new DOMException("timed out", "TimeoutError") }),
    expectContains: "Inspection timed out.",
    feedsRetry: false,
  },
  {
    name: "CommandError",
    cause: new CommandError("conflict", "Source changed"),
    expectContains: "Source changed",
    feedsRetry: false,
  },
])(
  "formatInspectionFailure and setupConfigurationFeedback: $name",
  ({ cause, expectContains, feedsRetry }) => {
    expect(setupInspectionTimeoutMS).toBe(120_000);
    const formatted = formatInspectionFailure(cause, undefined);
    expect(formatted).toContain(expectContains);
    expect(setupConfigurationFeedback(formatted)).toBe(feedsRetry ? formatted : undefined);
  },
);

function createFakeInspectionDatabase(initial: {
  projectId: string;
  repositoryUrl: string;
  defaultBranch: string;
  inspections: SetupInspectionRecord[];
  setupReadiness?: Record<string, { state: string }>;
}) {
  let setupState: Record<string, unknown> = { inspections: initial.inspections };
  const setupReadiness = initial.setupReadiness ?? {};

  const db = {
    select(fields: Record<string, unknown>) {
      return {
        from() {
          const buildRow = () => {
            const row: Record<string, unknown> = {};
            if ("id" in fields) row["id"] = initial.projectId;
            if ("url" in fields) row["url"] = initial.repositoryUrl;
            if ("branch" in fields) row["branch"] = initial.defaultBranch;
            if ("setupState" in fields) row["setupState"] = setupState;
            if ("setupReadiness" in fields) row["setupReadiness"] = setupReadiness;
            return row;
          };
          const query = {
            where() {
              const rows = [buildRow()];
              const result = Promise.resolve(rows) as Promise<Record<string, unknown>[]> & {
                for: () => Promise<Record<string, unknown>[]>;
              };
              result.for = () => Promise.resolve(rows);
              return result;
            },
          };
          return query;
        },
      };
    },
    update() {
      return {
        set(values: { setupState?: Record<string, unknown> }) {
          if (values.setupState) setupState = values.setupState;
          return {
            where: () => Promise.resolve([]),
          };
        },
      };
    },
    execute: () => Promise.resolve([]),
  };

  const txClient = {
    unsafe: async (query: string, params: unknown[] = []) => {
      if (query.trimStart().startsWith("update ")) {
        const nextRaw = params[0];
        setupState =
          typeof nextRaw === "string"
            ? (JSON.parse(nextRaw) as Record<string, unknown>)
            : (nextRaw as Record<string, unknown>);
        return [];
      }
      return [];
    },
  };
  const unsafeWithValues = (query: string, params: unknown[] = []) => {
    const base = Object.assign(txClient.unsafe(query, params), {
      values: async () => {
        if (query.toLowerCase().includes("setup_state")) return [[setupState]];
        return [];
      },
    });
    return base;
  };
  const fakeSql = {
    begin: async <T>(fn: (tx: unknown) => Promise<T>) => fn({ unsafe: unsafeWithValues }),
  };

  return {
    database: { client: fakeSql, db } as unknown as Parameters<
      typeof createSetupInspection
    >[0]["database"],
    getInspections: () => (setupState["inspections"] as SetupInspectionRecord[]) ?? [],
  };
}

test.each([
  {
    name: "ForgeConflictError with unmerged branch transitions confirming -> failed",
    throwError: () => new ForgeConflictError("Main branch changed before initial setup merge"),
    headAfterError: "1".repeat(40),
    expectedState: "failed" as const,
  },
  {
    name: "Non-ambiguous 422 HTTP error with unmerged branch transitions confirming -> failed",
    throwError: () => Object.assign(new Error("Unprocessable"), { status: 422 }),
    headAfterError: "1".repeat(40),
    expectedState: "failed" as const,
  },
  {
    name: "ForgeAmbiguousWriteError stays confirming for idempotent retry",
    throwError: () => new ForgeAmbiguousWriteError("Lost merge reply"),
    headAfterError: "1".repeat(40),
    expectedState: "confirming" as const,
  },
])("confirm() deadlock handling: $name", async ({ throwError, headAfterError, expectedState }) => {
  const projectId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const inspectionId = crypto.randomUUID();
  const sourceCommit = "1".repeat(40);
  const setupCommit = "2".repeat(40);
  const now = new Date().toISOString();
  const fakeDb = createFakeInspectionDatabase({
    projectId,
    repositoryUrl: "https://forge.test/owned/demo",
    defaultBranch: "main",
    inspections: [
      {
        id: inspectionId,
        projectId,
        sourceCommit,
        state: "proposal",
        output: {
          purpose: "Demo app",
          services: [],
          uncertainty: [],
          questions: [],
          files: [
            {
              path: ".forgejo/workflows/kabiro-verification.yml",
              content:
                "on: pull_request\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps:\n      - run: bun test\n",
            },
          ],
        },
        failure: null,
        modelId: "owned-model",
        connectionId: null,
        connectionVersion: null,
        parentId: null,
        answers: {},
        createdBy: userId,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
    ],
  });

  let defaultBranchCalls = 0;
  let branchHead = sourceCommit;
  const forge = createForgejoClient({
    apiURL: "https://forge.test/api/v1/",
    token: "unused",
    fetch: async () => {
      throw new Error("Unexpected raw fetch");
    },
  });
  forge.getDefaultBranch = async () => {
    defaultBranchCalls++;
    return { name: "main", headSha: branchHead };
  };
  forge.getBranch = async (_repo, branch) =>
    branch === "main"
      ? { name: "main", headSha: branchHead }
      : { name: branch, headSha: setupCommit };
  forge.ensureDefaultBranchProtection = async () => {};
  forge.protectSetupWorkflow = async () => {};
  forge.applySetupFiles = async () => setupCommit;
  forge.ensurePullRequest = async (i) => ({
    number: 1,
    url: "https://forge.test/owned/demo/pulls/1",
    state: "open",
    merged: false,
    baseBranch: i.baseBranch,
    baseSha: sourceCommit,
    headBranch: i.headBranch,
    headSha: setupCommit,
  });
  forge.mergeInitialSetupWorkflow = async () => {
    branchHead = headAfterError;
    throw throwError();
  };

  const inspection = createSetupInspection({
    database: fakeDb.database,
    forge,
    forgeURL: "https://forge.test",
    forgeOwner: "owned",
    isReadableCodePath: readableCodePath,
    resolveForgeSource: () => ({ owner: "owned", name: "demo" }),
    model: async () => ({ modelID: "owned-model", connectionID: null, connectionVersion: null }),
    connection: async () => ({ apiKey: "unused" }),
    ready: async () => {},
    generate: async () => {
      throw new Error("unused");
    },
    access: {
      requireProject: async () => ({ role: "developer", manageProject: true }),
    } as unknown as NonNullable<Parameters<typeof createSetupInspection>[0]["access"]>,
  });

  await expect(inspection.confirm(projectId, userId, inspectionId)).rejects.toThrow();
  expect(defaultBranchCalls).toBe(0);
  const updated = fakeDb.getInspections()[0];
  expect(updated?.state).toBe(expectedState);
  if (expectedState === "failed") {
    expect(updated?.failure).toBeTruthy();
  }
});

test("confirm() avoids duplicate protectSetupWorkflow and stop() unlocks confirming when unmerged", async () => {
  const projectId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const confirmId = crypto.randomUUID();
  const stopId = crypto.randomUUID();
  const sourceCommit = "1".repeat(40);
  const setupCommit = "2".repeat(40);
  const now = new Date().toISOString();

  // 1. Happy path with workflow: protectSetupWorkflow must not be called a second time.
  const happyDb = createFakeInspectionDatabase({
    projectId,
    repositoryUrl: "https://forge.test/owned/demo",
    defaultBranch: "main",
    inspections: [
      {
        id: confirmId,
        projectId,
        sourceCommit,
        state: "proposal",
        output: {
          purpose: "Demo app",
          services: [],
          uncertainty: [],
          questions: [],
          files: [
            {
              path: ".forgejo/workflows/kabiro-verification.yml",
              content:
                "on: pull_request\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps:\n      - run: bun test\n",
            },
          ],
        },
        failure: null,
        modelId: "owned-model",
        connectionId: null,
        connectionVersion: null,
        parentId: null,
        answers: {},
        createdBy: userId,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
    ],
  });
  let protectCalls = 0;
  let defaultBranchCalls = 0;
  let readyCalls = 0;
  const forge = createForgejoClient({
    apiURL: "https://forge.test/api/v1/",
    token: "unused",
    fetch: async () => {
      throw new Error("Unexpected raw fetch");
    },
  });
  forge.getDefaultBranch = async () => {
    defaultBranchCalls++;
    return { name: "main", headSha: sourceCommit };
  };
  forge.getBranch = async () => ({ name: "main", headSha: sourceCommit });
  forge.ensureDefaultBranchProtection = async () => {};
  forge.protectSetupWorkflow = async () => {
    protectCalls++;
  };
  forge.applySetupFiles = async () => setupCommit;
  forge.ensurePullRequest = async (i) => ({
    number: 1,
    url: "https://forge.test/owned/demo/pulls/1",
    state: "open",
    merged: false,
    baseBranch: i.baseBranch,
    baseSha: sourceCommit,
    headBranch: i.headBranch,
    headSha: setupCommit,
  });
  forge.mergeInitialSetupWorkflow = async (_r, _p, commit, branch) => ({
    name: branch,
    headSha: commit,
  });

  const happyInspection = createSetupInspection({
    database: happyDb.database,
    forge,
    forgeURL: "https://forge.test",
    forgeOwner: "owned",
    isReadableCodePath: readableCodePath,
    resolveForgeSource: () => ({ owner: "owned", name: "demo" }),
    model: async () => ({ modelID: "owned-model", connectionID: null, connectionVersion: null }),
    connection: async () => ({ apiKey: "unused" }),
    ready: async () => {
      readyCalls++;
    },
    generate: async () => {
      throw new Error("unused");
    },
    access: {
      requireProject: async () => ({ role: "developer", manageProject: true }),
    } as unknown as NonNullable<Parameters<typeof createSetupInspection>[0]["access"]>,
  });
  const confirmed = await happyInspection.confirm(projectId, userId, confirmId);
  expect(confirmed?.state).toBe("confirmed");
  expect(defaultBranchCalls).toBe(0);
  expect(protectCalls).toBe(0);
  expect(readyCalls).toBe(1);

  // 2. stop() on a confirming record: blocked when commit landed, allowed when unmerged.
  const stuckDb = createFakeInspectionDatabase({
    projectId,
    repositoryUrl: "https://forge.test/owned/demo",
    defaultBranch: "main",
    inspections: [
      {
        id: stopId,
        projectId,
        sourceCommit,
        state: "confirming",
        confirmCommit: setupCommit,
        output: null,
        failure: null,
        modelId: "owned-model",
        connectionId: null,
        connectionVersion: null,
        parentId: null,
        answers: {},
        createdBy: userId,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      },
    ],
  });
  let currentMainSha = setupCommit;
  forge.getBranch = async (_repo, branch) =>
    branch === "main"
      ? { name: "main", headSha: currentMainSha }
      : { name: branch, headSha: setupCommit };

  const stuckInspection = createSetupInspection({
    database: stuckDb.database,
    forge,
    forgeURL: "https://forge.test",
    forgeOwner: "owned",
    isReadableCodePath: readableCodePath,
    resolveForgeSource: () => ({ owner: "owned", name: "demo" }),
    model: async () => ({ modelID: "owned-model", connectionID: null, connectionVersion: null }),
    connection: async () => ({ apiKey: "unused" }),
    ready: async () => {},
    generate: async () => {
      throw new Error("unused");
    },
    access: {
      requireProject: async () => ({ role: "developer", manageProject: true }),
    } as unknown as NonNullable<Parameters<typeof createSetupInspection>[0]["access"]>,
  });
  await expect(stuckInspection.stop(projectId, userId, stopId)).rejects.toThrow(
    "Configuration was confirmed",
  );
  currentMainSha = sourceCommit;
  const stopped = await stuckInspection.stop(projectId, userId, stopId);
  expect(stopped?.state).toBe("superseded");
});

test.each([
  { configState: "ready", expectReadyCalls: 0 },
  { configState: "pending", expectReadyCalls: 1 },
])(
  "recover() skips ready() when configuration readiness is already $configState",
  async ({ configState, expectReadyCalls }) => {
    const projectId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const now = new Date().toISOString();
    const fakeDb = createFakeInspectionDatabase({
      projectId,
      repositoryUrl: "https://forge.test/owned/demo",
      defaultBranch: "main",
      setupReadiness: { configuration: { state: configState } },
      inspections: [
        {
          id: crypto.randomUUID(),
          projectId,
          sourceCommit: "1".repeat(40),
          state: "confirmed",
          output: null,
          failure: null,
          modelId: "owned-model",
          connectionId: null,
          connectionVersion: null,
          parentId: null,
          answers: {},
          createdBy: userId,
          createdAt: now,
          updatedAt: now,
          completedAt: now,
        },
        {
          id: crypto.randomUUID(),
          projectId,
          sourceCommit: "2".repeat(40),
          state: "complete",
          output: null,
          failure: null,
          modelId: null,
          connectionId: null,
          connectionVersion: null,
          parentId: null,
          answers: {},
          createdBy: userId,
          createdAt: now,
          updatedAt: now,
          completedAt: now,
        },
      ],
    });
    let readyCalls = 0;
    const forge = createForgejoClient({
      apiURL: "https://forge.test/api/v1/",
      token: "unused",
      fetch: async () => {
        throw new Error("Unexpected raw fetch");
      },
    });
    const inspection = createSetupInspection({
      database: fakeDb.database,
      forge,
      forgeURL: "https://forge.test",
      forgeOwner: "owned",
      isReadableCodePath: readableCodePath,
      resolveForgeSource: () => ({ owner: "owned", name: "demo" }),
      model: async () => ({ modelID: "owned-model", connectionID: null, connectionVersion: null }),
      connection: async () => ({ apiKey: "unused" }),
      ready: async () => {
        readyCalls++;
      },
      generate: async () => {
        throw new Error("unused");
      },
      access: {
        requireProject: async () => ({ role: "developer", manageProject: true }),
      } as unknown as NonNullable<Parameters<typeof createSetupInspection>[0]["access"]>,
    });
    await inspection.recover();
    expect(readyCalls).toBe(expectReadyCalls);
  },
);
