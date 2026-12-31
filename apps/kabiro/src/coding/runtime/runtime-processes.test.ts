import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { authUser, modelConnection, project, ticket, workspace } from "#db/schema";
import { runtimeProjectEntryToken } from "#domain/runtime";
import { defaultSystemRuntime } from "#domain/system-contract";
import {
  openCodeModelConfiguration,
  runtimeAgentProcess,
  runtimeVerificationProcess,
} from "./agent-process";
import { createRuntimeBootstrapEndpoint, workspaceAgentConfigIn } from "./substrate-bootstrap";
import {
  authorizedCompanionIn,
  readDefaultBranchCompanionSlugs,
  verificationSystemContract,
} from "./companion-repositories";
import { buildCompanionSourceURL } from "./substrate-template";
import { withEnv } from "../../../../../test/fixtures/integration-helpers";

test.each([
  { kind: "personal", authorized: true, branch: undefined, approved: false },
  { kind: "personal", authorized: false, branch: undefined, approved: false },
  { kind: "ticket", authorized: true, branch: "stable", approved: true },
  { kind: "verification", authorized: true, branch: undefined, approved: true },
  { kind: "ticket", authorized: true, branch: undefined, approved: false },
  { kind: "verification", authorized: true, branch: undefined, approved: false },
  { kind: "staging", authorized: false, branch: undefined, approved: false },
])(
  "bootstrap resolves companion branch heads and checks access: %j",
  async ({ kind, authorized, branch, approved }) => {
    const [projectID, actorUID, id] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];
    const revision = "b".repeat(40);
    let headReads = 0;
    const forge = Bun.serve({
      port: 0,
      fetch(request) {
        headReads++;
        expect(new URL(request.url).pathname).toBe(
          `/api/v1/repos/owner/library/branches/${branch ?? "main"}`,
        );
        return Response.json({ name: branch ?? "main", commit: { id: revision } });
      },
    });
    const row = {
      id,
      projectID,
      kind,
      ticketID: null,
      ownerUserId: "user",
      createdBy: "user",
      branch: "main",
      revision: "a".repeat(40),
      repository: `${forge.url.origin}/owner/primary`,
      spec: {
        approvedCompanionProjectSlugs: approved ? ["library"] : [],
        environment: { version: 0 },
        systemContract: {
          version: 1,
          runtime: defaultSystemRuntime(`registry.test/work@sha256:${"a".repeat(64)}`),
          companionRepos: [{ alias: "lib", projectSlug: "library", ...(branch ? { branch } : {}) }],
        },
      },
    };
    const tx = {
      select: () => {
        let table: unknown;
        const rows = () =>
          table === workspace
            ? [row]
            : table === project
              ? [
                  {
                    id: "companion",
                    repositoryUrl: `${forge.url.origin}/owner/library`,
                    defaultBranch: "main",
                  },
                ]
              : table === authUser
                ? authorized
                  ? [
                      {
                        projectId: "companion",
                        role: "developer",
                        disabledAt: null,
                        administratorSince: null,
                        manageProject: false,
                      },
                    ]
                  : []
                : kind === "verification"
                  ? [{ runnerUUID: "runner", runnerToken: "token", jobHandle: "job" }]
                  : [];
        const query = {
          from: (value: unknown) => {
            table = value;
            return query;
          },
          innerJoin: () => query,
          leftJoin: () => query,
          where: () => query,
          limit: async () => rows(),
          // biome-ignore lint/suspicious/noThenProperty: Drizzle bootstrap query fixture.
          then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows()).then(resolve),
        };
        return query;
      },
    };
    try {
      await withEnv(
        { KABIRO_FORGEJO_API_URL: `${forge.url.origin}/api/v1`, KABIRO_FORGEJO_TOKEN: "token" },
        async () => {
          const endpoint = createRuntimeBootstrapEndpoint(
            {
              db: { ...tx, transaction: async (run: (inner: unknown) => unknown) => run(tx) },
            } as never,
            {} as never,
            "secret",
            { connectorURL: "https://kabiro.test" } as never,
            {
              nativeModelCatalog: async () => ({
                models: [],
                connectionProviders: new Map(),
              }),
              resolveRole: async () => ({
                provider: "openai",
                modelConnection: null,
                reasoning: {},
              }),
            } as never,
          );
          const response = await endpoint(
            new Request("https://kabiro.test/internal/runtime-bootstrap", {
              headers: {
                authorization: `Bearer ${runtimeProjectEntryToken("secret", projectID, "work")}`,
                "X-Kabiro-Project-ID": projectID,
                "X-Kabiro-Runtime-Actor-UID": actorUID,
                "X-Kabiro-Runtime-Container": "work",
              },
            }),
          );
          const admitted = kind === "staging" || (authorized && (kind === "personal" || approved));
          expect(response.status).toBe(admitted ? 200 : 403);
          if (response.status === 200) {
            const payload = await response.json();
            if (kind === "staging") expect(payload.source).not.toHaveProperty("companions");
            else
              expect(payload.source.companions).toEqual([
                {
                  alias: "lib",
                  projectId: "companion",
                  revision,
                  branch: branch ?? "main",
                  repositoryUrl: buildCompanionSourceURL("https://kabiro.test", id, "lib"),
                  originUrl: `${forge.url.origin}/owner/library`,
                },
              ]);
            if (kind === "personal" || kind === "ticket")
              expect(
                JSON.parse(
                  payload.assignment.processes.find(
                    (process: { name: string }) => process.name === "agent",
                  ).env.KABIRO_COMPANION_REPOS,
                ),
              ).toEqual([{ alias: "lib", path: "/workspace/repos/lib", projectSlug: "library" }]);
          }
          expect(headReads).toBe(admitted && kind !== "staging" ? 1 : 0);
        },
      );
    } finally {
      await forge.stop(true);
    }
  },
);

test("OpenCode discovers read-only sibling repository locations", () => {
  const companionRepos = [{ alias: "shared-lib", projectSlug: "library", readOnly: true as const }];
  const process = runtimeAgentProcess({
    modelBaseURL: "https://models.test/v1",
    modelToken: "token",
    modelID: "model",
    modelIDs: ["model"],
    browserURL: "https://browser.test",
    browserToken: "browser",
    companionRepos,
  });
  expect(JSON.parse(process.env.KABIRO_COMPANION_REPOS ?? "null")).toEqual([
    { alias: "shared-lib", path: "/workspace/repos/shared-lib", projectSlug: "library" },
  ]);
  expect(buildCompanionSourceURL("https://kabiro.test", "attempt", "shared-lib")).toMatch(
    /\/internal\/runtime-source\/attempt\/[0-9a-f]{64}\/companion\/shared-lib$/,
  );
});

test.each([
  "unknown-project",
  "primary-project",
  "missing-personal-owner",
  "missing-ticket-creator",
])("companion resolution rejects %s without admitting a repository", async (failure) => {
  const repo = {
    id: failure === "primary-project" ? "primary" : "companion",
    repositoryUrl: "https://forge.test/owner/library",
    defaultBranch: "main",
  };
  const query = {
    from: () => query,
    where: () => query,
    limit: async () => (failure === "unknown-project" ? [] : [repo]),
  };
  await expect(
    authorizedCompanionIn(
      { select: () => query } as never,
      {
        projectID: "primary",
        kind: failure === "missing-ticket-creator" ? "ticket" : "personal",
        ownerUserId: null,
        ticketID: null,
      },
      { alias: "lib", projectSlug: "library", readOnly: true },
    ),
  ).rejects.toThrow(
    failure === "unknown-project" || failure === "primary-project"
      ? "unavailable or is the primary Project"
      : "require an explicit Developer workspace owner or initiator",
  );
});

test("OpenCode companion paths follow a custom native Source mount", () => {
  const process = runtimeAgentProcess({
    modelBaseURL: "https://models.test/v1",
    modelToken: "token",
    modelID: "model",
    modelIDs: ["model"],
    browserURL: "https://browser.test",
    browserToken: "browser",
    companionRoot: "/workspaces/product",
    companionRepos: [{ alias: "lib", projectSlug: "library", readOnly: true }],
  });
  expect(JSON.parse(process.env.KABIRO_COMPANION_REPOS ?? "null")[0].path).toBe(
    "/workspaces/product/repos/lib",
  );
});

test.each(["personal", "ticket", "verification"])(
  "companion access enforces the %s workspace owner's project membership",
  async (kind) => {
    const repo = {
      id: "companion",
      repositoryUrl: "https://forge.test/owner/library",
      defaultBranch: "main",
    };
    const companion = { alias: "lib", projectSlug: "library", readOnly: true as const };
    for (const role of [null, "product-contributor", "developer"]) {
      const authorized = role === "developer";
      let accessReads = 0;
      const query = {
        from: () => query,
        leftJoin: () => query,
        where: () => query,
        limit: async () => [repo],
        // biome-ignore lint/suspicious/noThenProperty: Drizzle authorization query fixture.
        then: (resolve: (rows: unknown[]) => unknown) => {
          accessReads++;
          return Promise.resolve(
            role
              ? [
                  {
                    projectId: "project",
                    role: accessReads === 1 ? "developer" : role,
                    disabledAt: null,
                    administratorSince: null,
                    manageProject: false,
                  },
                ]
              : [],
          ).then(resolve);
        },
      };
      const result = authorizedCompanionIn(
        { select: () => query } as never,
        {
          projectID: "primary",
          kind,
          ownerUserId: "user",
          ticketID: null,
          spec: { approvedCompanionProjectSlugs: ["library"] },
        },
        companion,
      );
      if (authorized) expect(await result).toEqual(repo);
      else await expect(result).rejects.toThrow();
      expect(accessReads).toBe(role ? 2 : 1);
    }
  },
);

test.each(["ticket", "verification"])(
  "%s companion authority must never fall back to the ticket creator",
  async (kind) => {
    const tables: unknown[] = [];
    const repo = {
      id: "companion",
      repositoryUrl: "https://forge.test/owner/library",
      defaultBranch: "main",
    };
    const tx = {
      select: () => {
        let table: unknown;
        const rows = () =>
          table === project
            ? [repo]
            : table === ticket
              ? [{ id: "creator" }]
              : [
                  {
                    projectId: "project",
                    role: "developer",
                    disabledAt: null,
                    administratorSince: null,
                    manageProject: false,
                  },
                ];
        const query = {
          from: (value: unknown) => {
            table = value;
            tables.push(value);
            return query;
          },
          leftJoin: () => query,
          where: () => query,
          limit: async () => rows(),
          // biome-ignore lint/suspicious/noThenProperty: Drizzle ticket creator authorization fixture.
          then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows()).then(resolve),
        };
        return query;
      },
    };
    await expect(
      authorizedCompanionIn(
        tx as never,
        { projectID: "primary", kind, ownerUserId: null, ticketID: "ticket" },
        { alias: "lib", projectSlug: "library", readOnly: true },
      ),
    ).rejects.toThrow();
    expect(tables).not.toContain(ticket);
  },
);

test.each([
  { approved: [] as string[] },
  { approved: ["library"] },
  { approved: ["library", "other"] },
])("Verification preserves only default-branch-approved companions: %j", ({ approved }) => {
  const runtime = defaultSystemRuntime(`registry.test/work@sha256:${"a".repeat(64)}`);
  const contract = verificationSystemContract(
    {
      version: 1,
      apps: [],
      runtime,
      companionRepos: [
        { alias: "lib", projectSlug: "library", readOnly: true },
        { alias: "private", projectSlug: "injected-on-pr", readOnly: true },
      ],
    },
    approved,
  );
  expect(contract?.runtime).toEqual(runtime);
  expect(contract?.companionRepos).toEqual(
    approved.includes("library") ? [{ alias: "lib", projectSlug: "library", readOnly: true }] : [],
  );
});

test("shared companion approval reads the primary default branch, not the PR revision", async () => {
  const trustedRevision = "d".repeat(40);
  const forge = Bun.serve({
    port: 0,
    fetch(request) {
      expect(new URL(request.url).pathname).toBe("/api/v1/repos/owner/primary/branches/main");
      return Response.json({ name: "main", commit: { id: trustedRevision } });
    },
  });
  try {
    await withEnv(
      { KABIRO_FORGEJO_API_URL: `${forge.url.origin}/api/v1`, KABIRO_FORGEJO_TOKEN: "token" },
      async () => {
        const approved = await readDefaultBranchCompanionSlugs(
          `${forge.url.origin}/owner/primary`,
          "main",
          async (repository, revision) => {
            expect(repository).toBe(`${forge.url.origin}/owner/primary`);
            expect(revision).toBe(trustedRevision);
            return {
              version: 1,
              apps: [],
              companionRepos: [{ alias: "lib", projectSlug: "library", readOnly: true }],
            };
          },
        );
        expect(approved).toEqual(["library"]);
        expect(
          verificationSystemContract(
            {
              version: 1,
              apps: [],
              companionRepos: [
                { alias: "lib", projectSlug: "library", readOnly: true },
                { alias: "secret", projectSlug: "pr-injected", readOnly: true },
              ],
            },
            approved,
          )?.companionRepos?.map((repo) => repo.projectSlug),
        ).toEqual(["library"]);
      },
    );
  } finally {
    await forge.stop(true);
  }
});

const UNTRUSTED_ENV = {
  BUN_OPTIONS: "--preload=/project/untrusted.mjs",
  BUN_INSPECT: "1",
  NODE_OPTIONS: "--require=/project/untrusted.cjs",
  LD_PRELOAD: "",
  LD_LIBRARY_PATH: "/project/untrusted-libraries",
} as const;

test.each([
  { python: { disabled: true as const } },
  { custom: { command: ["custom-ls", "--stdio"], extensions: [".custom"] } },
])("OpenCode receives project LSP overrides %j", (languageServers) => {
  const process = runtimeAgentProcess({
    modelBaseURL: "https://models.test/v1",
    modelToken: "token",
    modelID: "model",
    modelIDs: ["model"],
    browserURL: "https://browser.test",
    browserToken: "browser",
    languageServers: JSON.parse(JSON.stringify(languageServers)),
  });
  expect(JSON.parse(process.env.KABIRO_OPENCODE_CONFIG).lsp).toEqual(languageServers);
});

test.each([
  { python: { disabled: true as const } },
  { custom: { command: ["custom-ls", "--stdio"], extensions: [".custom"] } },
])(
  "bootstrap serializes LSP overrides only in the Go assignment %j",
  async (languageServers) => {
    const projectID = "01994a7d-0000-7000-8000-000000000001";
    const actorUID = "01994a7d-0000-7000-8000-000000000002";
    const row = {
      id: "01994a7d-0000-7000-8000-000000000003",
      projectID,
      kind: "staging",
      ticketID: null,
      branch: null,
      revision: "a".repeat(40),
      repository: "https://forge.test/owner/repo",
      spec: {
        environment: { version: 0 },
        systemContract: {
          version: 1,
          runtime: defaultSystemRuntime(`registry.test/work@sha256:${"a".repeat(64)}`),
          languageServers,
        },
      },
    };
    const query = {
      from: () => query,
      innerJoin: () => query,
      where: () => query,
      limit: async () => [row],
    };
    const database = {
      db: {
        select: () => query,
        transaction: async (run: (tx: unknown) => unknown) => run({ select: () => query }),
      },
    };
    const endpoint = createRuntimeBootstrapEndpoint(
      database as never,
      {} as never,
      "secret",
      { connectorURL: "https://kabiro.test" } as never,
      {} as never,
    );
    const response = await endpoint(
      new Request("https://kabiro.test/internal/bootstrap", {
        headers: {
          authorization: `Bearer ${runtimeProjectEntryToken("secret", projectID, "work")}`,
          "X-Kabiro-Project-ID": projectID,
          "X-Kabiro-Runtime-Actor-UID": actorUID,
          "X-Kabiro-Runtime-Container": "work",
        },
      }),
    );
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.assignment.languageServers).toEqual(languageServers);
    expect(payload.source).not.toHaveProperty("languageServers");
    const child = Bun.spawn(
      [
        "mise",
        "exec",
        "--",
        "go",
        "test",
        "./connector",
        "-run",
        "^TestBootstrapLanguageServersDecode$",
        "-count=1",
      ],
      {
        cwd: join(import.meta.dir, "../../../../../services/runtime-connector"),
        env: { ...process.env, KABIRO_BOOTSTRAP_TEST_JSON: JSON.stringify(payload) },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect([code, stderr]).toEqual([0, ""]);
    expect(stdout).toContain("ok");
  },
  30_000,
);

async function eventually<T>(read: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      return await read();
    } catch (e) {
      if (Date.now() >= deadline) throw e;
      await Bun.sleep(20);
    }
  }
}

async function writeFakeLibcBuns(
  tools: string,
  active: string,
  body: (c: string, ok: boolean) => string,
) {
  for (const c of ["glibc", "musl"]) {
    const dir = join(tools, "opt/kabiro/opencode", c);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "bun"), body(c, c === active), { mode: 0o555 });
  }
}

async function withVerification(
  opts: {
    libc?: "glibc" | "musl" | "unsupported";
    runner?: "success" | "failure" | "missing";
    publication?: boolean;
    handle?: string;
  },
  check: (f: {
    child: ReturnType<typeof Bun.spawn>;
    stderr: Promise<string>;
    obs: () => Promise<{
      argv: string[];
      cwd: string;
      config: string;
      env: Record<string, string>;
    }>;
  }) => Promise<void>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kabiro-native-verification-")));
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const bun = Bun.which("bun") ?? "bun";
    const [workspace, tools, home] = [
      join(root, "checkout/project"),
      join(root, "tools"),
      join(root, "home"),
    ];
    for (const d of [workspace, home, join(tools, "usr/local/bin")])
      await mkdir(d, { recursive: true });
    const guard = `test -z "${[...Object.keys(UNTRUSTED_ENV), "NODE_PATH"].map((k) => `\${${k}+x}`).join("")}" || exit 92`;
    await writeFakeLibcBuns(
      tools,
      opts.libc ?? "glibc",
      (c, ok) =>
        `#!/bin/sh\nif [ "$1" = --version ]; then ${guard}; exit ${ok ? 0 : 1}; fi\n${guard}\nexport OWNED_NATIVE_RUNTIME=${c}\nexec "$OWNED_HOST_BUN" "$@"\n`,
    );
    if (opts.runner !== "missing")
      await writeFile(
        join(tools, "usr/local/bin/forgejo-runner"),
        `#!${bun}\nconst fs=require("node:fs"),argv=process.argv.slice(2);\nfs.writeFileSync(process.env.OWNED_RUNNER_OBSERVATION,JSON.stringify({argv,cwd:process.cwd(),env:process.env,config:fs.readFileSync(argv.at(-1),"utf8")}));\nprocess.exit(process.env.OWNED_RUNNER_MODE==="failure"?17:0);\n`,
        { mode: 0o555 },
      );
    const proc = runtimeVerificationProcess({
      forgeURL: "https://forge.example",
      runnerUUID: "owned-runner-uuid",
      runnerToken: "owned-runner-token",
      runnerLabel: opts.publication ? "kabiro-publication" : "kabiro-verification",
      ...(opts.handle ? { handle: opts.handle } : {}),
      ...(opts.publication
        ? {
            publication: {
              id: "owned-release",
              version: "1.2.3",
              credentialURL: "https://kabiro.example/internal/releases/owned/credentials",
              credentialToken: "owned-publication-token",
              registryURL: "https://registry.example:444",
            },
          }
        : {}),
    });
    child = Bun.spawn(
      proc.command.map((p) => p.replaceAll("/opt/kabiro-tools", tools)),
      {
        cwd: workspace,
        env: {
          PATH: Bun.env["PATH"],
          HOME: home,
          ...proc.env,
          ...UNTRUSTED_ENV,
          NODE_PATH: root,
          OWNED_HOST_BUN: bun,
          OWNED_RUNNER_OBSERVATION: join(root, "runner.json"),
          OWNED_RUNNER_MODE: opts.runner ?? "success",
        },
        stdout: "ignore",
        stderr: "pipe",
        timeout: 5000,
      },
    );
    await check({
      child,
      stderr: new Response(child.stderr as ReadableStream<Uint8Array>).text(),
      obs: () => eventually(() => Bun.file(join(root, "runner.json")).json()),
    });
  } finally {
    child?.kill();
    await child?.exited;
    await rm(root, { recursive: true, force: true });
  }
}

describe("native Verification, Publication, and Agent processes", () => {
  test.each(["planning", "build", "subagent"] as const)(
    "native catalogue retains custom %s model without discovery",
    async (role) => {
      const modelID = `custom-${role}`;
      const db = {
        select: () => ({
          from: (table: unknown) => {
            const rows =
              table === modelConnection
                ? [{ id: "connection", provider: "anthropic", models: [] }]
                : [{ modelID, provider: "anthropic" }];
            const chain = {
              innerJoin: () => chain,
              where: () => chain,
              // biome-ignore lint/suspicious/noThenProperty: Drizzle query fixture.
              then: (resolve: (rows: unknown) => unknown) => Promise.resolve(rows).then(resolve),
            };
            return chain;
          },
        }),
      };
      const models = {
        nativeModelCatalog: async () => ({
          models: [{ id: modelID, provider: "anthropic" as const }],
          connectionProviders: new Map([["connection", "anthropic" as const]]),
        }),
        resolveRole: async (selected: string) => ({
          modelId: selected === "subagent" && role === "subagent" ? modelID : "primary",
          modelConnection: { connectionID: "connection" },
          provider: selected === "subagent" && role === "subagent" ? "anthropic" : "openai",
          reasoning: { build: "medium" },
        }),
      };
      const process = await workspaceAgentConfigIn(
        db as never,
        { id: "workspace", ticketID: null, spec: {} } as never,
        "secret",
        { connectorURL: "https://kabiro.test" } as never,
        models as never,
      );
      const config = JSON.parse(process.env.KABIRO_OPENCODE_CONFIG);
      expect(config.providers.kabiro.models[modelID].package).toBe(
        "@opencode/ai/providers/anthropic",
      );
      expect(config.providers.kabiro.models.primary).toBeDefined();
    },
  );
  test.each([undefined, "primary", "fast"])("subagent config %s", (subagentModelID) => {
    const process = runtimeAgentProcess({
      modelBaseURL: "https://kabiro.test/relay",
      modelToken: "token",
      modelID: "primary",
      modelIDs: ["primary", "fast"],
      browserURL: "https://kabiro.test/browser",
      browserToken: "browser",
      ...(subagentModelID ? { subagentModelID } : {}),
    });
    const config = JSON.parse(process.env.KABIRO_OPENCODE_CONFIG);
    expect(config.agents).toEqual(
      subagentModelID === "fast"
        ? {
            explore: { model: "kabiro/fast" },
            general: { model: "kabiro/fast" },
          }
        : undefined,
    );
  });
  test.each(["anthropic", "google", "deepseek"] as const)(
    "Personal %s models retain their native package behind the relay",
    (provider) => {
      const process = runtimeAgentProcess({
        modelBaseURL: "https://kabiro.test/internal/model/workspace/v1",
        modelToken: "relay-token",
        browserURL: "https://kabiro.test/browser",
        browserToken: "browser-token",
        modelID: "installation-openai",
        modelIDs: ["installation-openai"],
        provider: "openai",
        models: [
          { id: "installation-openai", provider: "openai" },
          { id: "personal-model", provider },
        ],
      });
      const config = JSON.parse(process.env.KABIRO_OPENCODE_CONFIG);
      expect(config.providers.kabiro.models["personal-model"].package).toBe(
        `@opencode/ai/providers/${provider}`,
      );
      expect(config.providers.kabiro.settings).toMatchObject({
        baseURL: "https://kabiro.test/internal/model/workspace/v1",
        apiKey: "relay-token",
      });
      expect(Object.keys(config.providers)).toEqual(["kabiro"]);
    },
  );

  test.each(["glibc", "musl"] as const)(
    "executes mounted %s Bun for publication directly without health shim",
    async (libc) => {
      await withVerification({ libc, handle: "job-1", publication: true }, async (f) => {
        const r = await f.obs();
        expect([r.argv.slice(0, 4), r.env["OWNED_NATIVE_RUNTIME"]]).toEqual([
          ["one-job", "--wait", "--handle", "job-1"],
          libc,
        ]);
        for (const k of [...Object.keys(UNTRUSTED_ENV), "NODE_PATH", "KABIRO_RUNNER_CONFIG"])
          expect(r.env).not.toHaveProperty(k);
        expect(parse(r.config).runner.envs).toMatchObject({
          KABIRO_RELEASE_ID: "owned-release",
          KABIRO_RELEASE_VERSION: "1.2.3",
          NODE_USE_ENV_PROXY: "1",
        });
        const cfgPath = r.argv.at(-1);
        if (!cfgPath) throw new Error("Missing config path");
        expect((await stat(cfgPath)).mode & 0o777).toBe(0o600);
        expect(await f.child.exited).toBe(0);
      });
    },
  );

  test.each([
    ["unsupported ABI", { libc: "unsupported" as const }, "supported glibc or musl"],
    [
      "runner failure",
      { runner: "failure" as const, handle: "job-2" },
      "Verification runner failed",
    ],
    [
      "missing runner",
      { runner: "missing" as const, handle: "job-3" },
      "Verification runner failed",
    ],
  ])("fails closed on %s", async (_l, opts, msg) => {
    await withVerification(opts, async (f) => {
      expect(await f.child.exited).toBe(1);
      expect(await f.stderr).toContain(msg);
    });
  });

  test("agent process runs from read-only tools mount with sanitized env and Git DB resolution", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "kabiro-native-agent-")));
    try {
      const [ws, tools] = [join(root, "project"), join(root, "tools")];
      await mkdir(ws);
      expect(
        await Bun.spawn(["git", "init", "--quiet", ws], { stdout: "ignore", stderr: "pipe" })
          .exited,
      ).toBe(0);
      await writeFakeLibcBuns(
        tools,
        "musl",
        (_c, ok) =>
          `#!/bin/sh\nif [ "$1" = --version ]; then exit ${ok ? 0 : 1}; fi\ntest -z "\${BUN_OPTIONS-}" && test -z "\${NODE_OPTIONS-}" || exit 9\nprintf '%s\\n' "$@" "$OPENCODE_DB" "$KABIRO_NATIVE_LIBC"\n`,
      );
      const proc = runtimeAgentProcess({
        modelBaseURL: "https://kabiro.test/model",
        modelToken: "tok",
        modelID: "gpt-6.1-sol",
        modelIDs: ["gpt-6.1-sol"],
        reasoningEffort: "high",
        browserURL: "https://kabiro.test/browser",
        browserToken: "btok",
      });
      const cmd = Bun.spawn(
        proc.command.map((p) => p.replaceAll("/opt/kabiro-tools", tools)),
        {
          cwd: ws,
          env: { ...process.env, ...proc.env, ...UNTRUSTED_ENV },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(await cmd.exited).toBe(0);
      expect((await new Response(cmd.stdout).text()).trim().split("\n").slice(-2)).toEqual([
        join(ws, ".git/kabiro-opencode.db"),
        "musl",
      ]);
      const cfg = JSON.parse(proc.env.KABIRO_OPENCODE_CONFIG);
      expect(cfg.providers.kabiro.models["gpt-6.1-sol"].limit.context).toBe(1_050_000);
      expect(cfg.providers.kabiro.package).toBe("@opencode/ai/providers/openai/responses");
      expect(JSON.stringify(proc)).not.toMatch(
        /KABIRO_AUTH_SECRET|KABIRO_MODEL_API_KEY|KABIRO_FORGEJO_TOKEN/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each<[Parameters<typeof openCodeModelConfiguration>[0], string, string | undefined]>([
    [
      { modelID: "gpt-6.1-sol", reasoningEffort: "high" },
      "@opencode/ai/providers/openai/responses",
      "high",
    ],
    [{ modelID: "gpt-5.6-terra" }, "@opencode/ai/providers/openai/chat", "none"],
    [
      { provider: "anthropic", modelID: "native", reasoningEffort: "high" },
      "@opencode/ai/providers/anthropic",
      undefined,
    ],
    [
      { provider: "google", modelID: "native", reasoningEffort: "high" },
      "@opencode/ai/providers/google",
      undefined,
    ],
  ])("openCodeModelConfiguration(%j)", (input, pkg, effort) => {
    const out = openCodeModelConfiguration(input);
    expect([out.package, (out.settings as Record<string, unknown>)["reasoningEffort"]]).toEqual([
      pkg,
      effort,
    ]);
  });
});
