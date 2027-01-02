import { describe, expect, test } from "bun:test";
import { parseSystemContract, SYSTEM_CONTRACT_PATH } from "#domain/system-contract";
import {
  requiredConfiguration,
  SetupConfigurationError,
  scanRepositoryAdoption,
  validateAdoptionFiles,
  validateConfiguration,
} from "./configuration";
import { createProjectSetupController } from "./controller";
import { probeSmartHttpRepository, readinessStageFor } from "./readiness";
import { nativeStarterImages, starterFiles } from "./starter";
import {
  createWebLookupLimiter,
  parsePublicImageReference,
  resolveImageDigest,
  searchWeb,
} from "./web-tools";
import {
  buildWorkImageDestination,
  createContextTarGz,
  extractDockerfileCopyPaths,
  kanikoBuildEgressHosts,
  MAX_WORKSPACE_CONTEXT_BYTES,
  pinWorkImageDigestInSystemContract,
  readForgejoOciDigest,
  renderKanikoBuildActorTemplate,
  sanitizeContextPath,
  WORK_IMAGE_DOCKERFILE_PATH,
} from "./work-image";

const wfPath = ".forgejo/workflows/kabiro-verification.yml";

test.each(["create", "revoke"])("setup close drains machine credential %s", async (stage) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let revoked = false;
  let created = 0;
  const projectID = crypto.randomUUID();
  const query = {
    from: () => query,
    where: () => query,
    limit: async () => [{ url: "https://forge.test/owner/repo", executionPolicy: {} }],
  };
  const setup = createProjectSetupController({
    database: { db: { select: () => query, execute: async () => {} } } as never,
    forge: {
      getDefaultBranch: async () => ({ name: "main", headSha: "a".repeat(40) }),
      getOptionalFile: async (_repo: unknown, path: string) =>
        path === WORK_IMAGE_DOCKERFILE_PATH ? "FROM scratch" : null,
      getBranch: async () => null,
    } as never,
    forgeOwner: "owner",
    forgeOrigin: "https://forge.test",
    forgePublicURL: "https://forge.test",
    importOrigins: [],
    kanikoImage: "kaniko",
    publication: {
      configuredAccess: true,
      ensureMachine: async () => {
        created++;
        if (stage === "create") {
          entered.resolve();
          await release.promise;
        }
      },
      packageGrant: async () => {},
      grantRepoRead: async () => {},
      revokeRepoRead: async () => {},
      revokeMachine: async () => {
        if (stage === "revoke") {
          entered.resolve();
          await release.promise;
        }
        revoked = true;
      },
    } as never,
    executeWorkImageBuild: async () => {
      throw new Error("build failed");
    },
  });
  const work = setup.reconcileWorkImage(projectID).catch((cause) => {
    if (!created) entered.reject(cause);
  });
  await entered.promise;
  let settled = false;
  const close = setup.close().then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  release.resolve();
  await Promise.all([work, close]);
  expect(revoked).toBe(true);
  await setup.reconcileWorkImage(projectID);
  expect(created).toBe(1);
});

test.each([
  { repos: [{ alias: "shared-lib", projectSlug: "shared-library" }], valid: true },
  { repos: [{ alias: "lib", projectSlug: "shared", branch: " main " }], valid: true },
  { repos: [{ alias: "../project", projectSlug: "shared" }], valid: false },
  { repos: [{ alias: "Lib", projectSlug: "shared" }], valid: false },
  { repos: [{ alias: "lib", projectSlug: "shared", readOnly: false }], valid: false },
  {
    repos: [
      { alias: "lib", projectSlug: "shared" },
      { alias: "lib", projectSlug: "other" },
    ],
    valid: false,
  },
  {
    repos: [
      { alias: "lib", projectSlug: "shared" },
      { alias: "other", projectSlug: "shared" },
    ],
    valid: false,
  },
  {
    repos: Array.from({ length: 8 }, (_, i) => ({ alias: `lib-${i}`, projectSlug: `shared-${i}` })),
    valid: true,
  },
  {
    repos: Array.from({ length: 9 }, (_, i) => ({ alias: `lib-${i}`, projectSlug: `shared-${i}` })),
    valid: false,
  },
])("companion repository declarations: %j", ({ repos, valid }) => {
  const parse = () => parseSystemContract(JSON.stringify({ version: 1, companionRepos: repos }));
  if (!valid) expect(parse).toThrow();
  else expect(parse().companionRepos?.every((repo) => repo.readOnly)).toBe(true);
});
const [dA, dB] = ["a".repeat(64), "b".repeat(64)];

const sysJson = (envVal?: string) =>
  JSON.stringify({
    version: 1,
    runtime: {
      containers: [
        {
          name: "work",
          image: `registry.example.test/work@sha256:${dA}`,
          env: [
            envVal !== undefined
              ? { name: "APP_VALUE", value: envVal }
              : { name: "DATABASE_URL", value: "postgres://postgres/project" },
          ],
          volumeMounts: [{ name: "source", mountPath: "/workspaces/project" }],
        },
        {
          name: "postgres",
          image: `registry.example.test/postgres@sha256:${dB}`,
          command: ["/usr/local/bin/docker-entrypoint.sh", "postgres"],
          env: [{ name: "PGDATA", value: "/data/pgdata" }],
          volumeMounts: [{ name: "database", mountPath: "/data" }],
        },
      ],
      volumes: [
        { name: "source", durableDir: {} },
        { name: "database", durableDir: {} },
      ],
    },
    primaryApp: "web",
    apps: [
      {
        id: "web",
        label: "Web",
        command: ["bun", "run", "dev"],
        port: 3000,
        healthPath: "/health",
      },
    ],
  });
const wfYaml =
  "on: pull_request\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps:\n      - run: bun test\n";
const validFiles = () => [
  { path: SYSTEM_CONTRACT_PATH, content: sysJson() },
  { path: wfPath, content: wfYaml },
];

describe("deterministic setup configuration and starter templates", () => {
  test.each(["product-contributor", "developer"] as const)(
    "repository scan requires Developer access: %s",
    async (role) => {
      let sourceReads = 0;
      const authority = {
        projectId: "project",
        role,
        disabledAt: null,
        administratorSince: null,
        manageProject: true,
      };
      const query = {
        from: () => query,
        leftJoin: () => query,
        where: () => query,
        // biome-ignore lint/suspicious/noThenProperty: Drizzle authorization query fixture.
        then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([authority]).then(resolve),
        limit: async () => [{ url: "https://forge.test/owner/repo" }],
      };
      const controller = createProjectSetupController({
        database: { db: { select: () => query } } as never,
        forge: {
          getDefaultBranch: async () => {
            sourceReads++;
            return { headSha: "a".repeat(40) };
          },
          listFiles: async () => [{ path: "main.go" }],
        } as never,
        forgeOwner: "owner",
        forgeOrigin: "https://forge.test",
        importOrigins: [],
      });
      if (role === "product-contributor") {
        await expect(controller.listRepoPaths("user", "project")).rejects.toThrow(
          "Developer access required",
        );
        expect(sourceReads).toBe(0);
      } else {
        expect(await controller.listRepoPaths("user", "project")).toEqual(["main.go"]);
        expect(sourceReads).toBe(1);
      }
    },
  );
  test.each([
    ["src/main.tsx", "typescript", "bundled"],
    ["pyproject.toml", "python", "bundled"],
    ["go.mod", "go", "work-image"],
    ["Cargo.toml", "rust", "work-image"],
    ["main.java", "java", "work-image"],
    ["app.csproj", "csharp", "work-image"],
    ["src/main.cpp", "cpp", "work-image"],
    ["build.gradle.kts", "kotlin", "work-image"],
    ["main.tf", "terraform", "work-image"],
    ["config.yaml", "yaml", "bundled"],
    ["app.jsonc", "json", "bundled"],
    ["index.html", "html", "bundled"],
    ["style.scss", "css", "bundled"],
    ["build.sh", "shell", "bundled"],
    ["App.vue", "vue", "bundled"],
    ["App.svelte", "svelte", "bundled"],
    ["astro.config.mjs", "astro", "bundled"],
    ["composer.json", "php", "work-image"],
    ["Gemfile", "ruby", "work-image"],
    ["schema.sql", "sql", "work-image"],
  ] as const)("detects %s and recommends %s", (path, language, source) => {
    const report = scanRepositoryAdoption([path, path]);
    expect(report.detectedLanguages).toContain(language);
    expect(report.recommendedLanguageServers).toContainEqual(
      expect.objectContaining({ language, source }),
    );
    expect(report.recommendations.join(" ")).toContain(
      source === "bundled" ? "bundled" : "Pre-bake",
    );
  });
  test.each([
    [{ custom: { command: ["custom-ls", "--stdio"], extensions: [".custom"] } }, true],
    [{ python: { disabled: true } }, true],
    [{ Custom: { command: ["server"] } }, false],
    [{ custom: { command: [] } }, false],
    [{ custom: { command: ["server"], extensions: ["bad"] } }, false],
    [{ custom: { disabled: true, command: ["server"] } }, false],
  ])("validates language server overrides %j", (languageServers, valid) => {
    const result = validateAdoptionFiles([
      { path: SYSTEM_CONTRACT_PATH, content: JSON.stringify({ version: 1, languageServers }) },
    ]);
    expect(result.valid).toBe(valid);
  });
  test("validates factory files, system runtime bounds, adoption batch, and repo scan", async () => {
    expect(() => validateConfiguration(validFiles())).not.toThrow();
    expect(() =>
      validateConfiguration([{ path: SYSTEM_CONTRACT_PATH, content: sysJson(`$\u007BSECRET}`) }]),
    ).toThrow("interpolation is not supported");
    expect(() => validateConfiguration([{ path: SYSTEM_CONTRACT_PATH, content: "{}" }])).toThrow();
    expect(() =>
      validateConfiguration([{ path: wfPath, content: wfYaml.replace("pull_request", "push") }]),
    ).toThrow(SetupConfigurationError);
    expect(() =>
      validateConfiguration([
        {
          path: wfPath,
          content: `${wfYaml}  b:\n    runs-on: kabiro-verification\n    steps:\n      - run: echo b\n`,
        },
      ]),
    ).toThrow("one assigned runner job");

    const files = validFiles();
    expect(validateAdoptionFiles(files)).toEqual({ valid: true, errors: [] });
    const first = files[0];
    if (!first) throw new Error("Expected first fixture file");
    const badBatch = validateAdoptionFiles([
      first,
      first,
      { path: wfPath, content: "on: push\njobs: {}\n" },
    ]);
    expect([badBatch.valid, badBatch.errors.map((e) => e.path)]).toEqual([
      false,
      [SYSTEM_CONTRACT_PATH, wfPath],
    ]);

    const scan = scanRepositoryAdoption([
      "./package.json",
      "bun.lock",
      ".github/workflows/ci.yml",
      "infra/main.tf",
      ".env.example",
    ]);
    expect([scan.ready, scan.factoryFiles.missing, scan.runtimes, scan.envTemplates]).toEqual([
      false,
      requiredConfiguration,
      ["bun", "node"],
      [".env.example"],
    ]);
    expect(scan.recommendations.some((r) => r.includes("Orchestrator"))).toBe(true);
    expect(scanRepositoryAdoption(requiredConfiguration).ready).toBe(true);
  });

  test("validates starter images and parses generated system contract with runtime", async () => {
    const images = {
      platform: "linux/arm64" as const,
      development: `r/dev@sha256:${dA}`,
      postgres: `r/pg@sha256:${dB}`,
    };
    expect(nativeStarterImages("linux/arm64", images)).toEqual(images);
    expect(() => nativeStarterImages("linux/amd64", images)).toThrow("do not match");
    expect(() => nativeStarterImages("linux/arm64", undefined)).toThrow("KABIRO_STARTER_IMAGES");
    const sFiles = await starterFiles({ platform: "linux/arm64", images });
    const sysFile = sFiles.find((f) => f.path === SYSTEM_CONTRACT_PATH);
    if (!sysFile) throw new Error("Expected starter .kabiro/system.json");
    const parsed = parseSystemContract(sysFile.content);
    expect(parsed.runtime?.containers.map((c) => c.name)).toEqual(["work", "postgres"]);
    const work = parsed.runtime?.containers.find((c) => c.name === "work");
    expect(work?.command?.join(" ")).toContain("/opt/kabiro-starter-deps/node_modules");
    for (const forbidden of ["npm ci", "db:wait", "db:migrate"])
      expect(work?.command?.join(" ")).not.toContain(forbidden);
    const appCommand = parsed.apps[0]?.command.join(" ");
    expect(appCommand).toContain("npm run db:wait && npm run db:migrate && exec npm run dev");
    expect(sFiles.find((f) => f.path === "vite.config.ts")?.content).toContain('cacheDir: "/tmp/');
  });

  test.each([
    {
      name: "public GitHub repo with symref",
      url: "https://github.com/acme/shop",
      allowed: ["https://github.com"],
      httpStatus: 200,
      body: "001e# service=git-upload-pack\n00000080abc HEAD\0symref=HEAD:refs/heads/main agent=git/2.45\n",
      expectedStatus: "public",
      expectedBranch: "main",
      expectedProvider: "github",
    },
    {
      name: "private Azure DevOps repo without token (401)",
      url: "https://dev.azure.com/contoso/Web/_git/portal",
      allowed: ["https://dev.azure.com"],
      httpStatus: 401,
      body: "",
      expectedStatus: "auth-required",
      expectedBranch: undefined,
      expectedProvider: "azure-devops",
    },
    {
      name: "private GitHub repo without token returns 404 → auth-required",
      url: "https://github.com/acme/secret-app",
      allowed: ["https://github.com"],
      httpStatus: 404,
      body: "",
      expectedStatus: "auth-required",
      expectedBranch: undefined,
      expectedProvider: "github",
    },
    {
      name: "private GitLab repo authenticated with token",
      url: "https://gitlab.com/team/billing-api.git",
      token: "glpat-secret",
      allowed: ["https://gitlab.com"],
      httpStatus: 200,
      contentType: "application/x-git-upload-pack-advertisement",
      body: "001e# service=git-upload-pack\n00000080abc HEAD\0symref=HEAD:refs/heads/develop\n",
      expectedStatus: "authenticated",
      expectedBranch: "develop",
      expectedProvider: "gitlab",
      expectedAuthUser: "git",
    },
    {
      name: "Bitbucket repo uses x-token-auth Basic username",
      url: "https://bitbucket.org/acme-ws/mobile-app.git",
      token: "bb-repo-token",
      allowed: ["https://bitbucket.org"],
      httpStatus: 200,
      contentType: "application/x-git-upload-pack-advertisement",
      body: "001e# service=git-upload-pack\n00000080abc HEAD\0symref=HEAD:refs/heads/main\n",
      expectedStatus: "authenticated",
      expectedBranch: "main",
      expectedProvider: "bitbucket",
      expectedAuthUser: "x-token-auth",
    },
    {
      name: "HTML login page with HTTP 200 without token is auth-required, not public",
      url: "https://gitlab.com/team/private-app",
      allowed: ["https://gitlab.com"],
      httpStatus: 200,
      contentType: "text/html; charset=utf-8",
      body: "<html><body>Sign in</body></html>",
      expectedStatus: "auth-required",
      expectedBranch: undefined,
      expectedProvider: "gitlab",
    },
    {
      name: "HTML page with HTTP 200 and token is rejected as unreachable, not authenticated",
      url: "https://gitlab.com/team/private-app",
      token: "fake-token",
      allowed: ["https://gitlab.com"],
      httpStatus: 200,
      contentType: "text/html; charset=utf-8",
      body: "<html><body>Sign in</body></html>",
      expectedStatus: "unreachable",
      expectedBranch: undefined,
      expectedProvider: "gitlab",
      expectedAuthUser: "git",
    },
    {
      name: "missing repo with token returns not-found",
      url: "https://github.com/acme/missing",
      token: "ghp-token",
      allowed: ["https://github.com"],
      httpStatus: 404,
      body: "",
      expectedStatus: "not-found",
      expectedBranch: undefined,
      expectedProvider: "github",
      expectedAuthUser: "git",
    },
    {
      name: "unapproved self-hosted origin blocked without network call",
      url: "https://git.internal.corp/team/service",
      allowed: ["https://github.com"],
      httpStatus: 200,
      body: "",
      expectedStatus: "host-not-allowed",
      expectedBranch: undefined,
      expectedProvider: "git",
      expectNoFetch: true,
    },
  ] as const)("probes Smart-HTTP import repository: $name", async (c) => {
    let calls = 0;
    let authHeader: string | undefined;
    const result = await probeSmartHttpRepository(
      c.url,
      c.allowed,
      "token" in c ? c.token : undefined,
      (async (_input: string | URL | Request, init?: RequestInit) => {
        calls += 1;
        const headers = init?.headers as Record<string, string> | undefined;
        authHeader = headers?.["Authorization"];
        return new Response(c.body, {
          status: c.httpStatus,
          ...("contentType" in c ? { headers: { "content-type": c.contentType } } : {}),
        });
      }) as typeof fetch,
    );
    expect(result.status).toBe(c.expectedStatus);
    expect(result.provider).toBe(c.expectedProvider);
    expect(result.defaultBranch).toBe(c.expectedBranch);
    if ("expectNoFetch" in c && c.expectNoFetch) expect(calls).toBe(0);
    else expect(calls).toBe(1);
    if ("token" in c && c.token) {
      const expectedUser = "expectedAuthUser" in c ? c.expectedAuthUser : "git";
      expect(authHeader).toBe(
        `Basic ${Buffer.from(`${expectedUser}:${c.token}`).toString("base64")}`,
      );
    } else expect(authHeader).toBeUndefined();
  });

  test("cancels oversized Smart-HTTP probe streams at the 4 KiB cap", async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled === 1) {
          controller.enqueue(
            new TextEncoder().encode(
              "001e# service=git-upload-pack\n00000080abc HEAD\0symref=HEAD:refs/heads/main\n",
            ),
          );
          return;
        }
        controller.enqueue(new Uint8Array(16_384));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = await probeSmartHttpRepository(
      "https://github.com/acme/huge-repo",
      ["https://github.com"],
      undefined,
      (async () =>
        new Response(stream, {
          status: 200,
          headers: { "content-type": "application/x-git-upload-pack-advertisement" },
        })) as unknown as typeof fetch,
    );
    expect(res.status).toBe("public");
    expect(res.defaultBranch).toBe("main");
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(6);
  });

  test.each([
    { files: [], errors: [], stage: "planning" },
    { files: [".forgejo/workflows/kabiro-verification.yml"], errors: [], stage: "configured" },
    {
      files: [".forgejo/workflows/kabiro-verification.yml"],
      errors: [{ path: ".forgejo/workflows/kabiro-verification.yml", message: "bad yaml" }],
      stage: "planning",
    },
    { files: requiredConfiguration, errors: [], stage: "factory-native" },
    {
      files: requiredConfiguration,
      errors: [{ path: SYSTEM_CONTRACT_PATH, message: "invalid json" }],
      stage: "configured",
    },
  ] as const)(
    "computes Factory Readiness stage with validation errors: %j",
    ({ files, errors, stage }) => {
      expect(readinessStageFor(scanRepositoryAdoption(files), errors)).toBe(stage);
    },
  );

  test("builds Kaniko work-image Actor template, reads Forgejo OCI digest, and pins .kabiro/system.json", async () => {
    const projectID = "01994a7d-0000-7000-8000-000000000099";
    const dest = buildWorkImageDestination(
      "https://git.factory.example",
      projectID,
      "deadbeef1234567890",
    );
    expect(dest.tag).toBe("work-deadbeef1234");
    expect(dest.repository).toBe(`git.factory.example/${dest.owner}/work`);
    expect(() =>
      buildWorkImageDestination("http://git.factory.example", projectID, "deadbeef1234"),
    ).toThrow("HTTPS");

    const kanikoImage = `gcr.io/kaniko-project/executor@sha256:${dA}`;
    const archiveURL =
      "https://git.factory.example/api/v1/repos/kabiro/app/archive/deadbeef.tar.gz";
    expect(() =>
      renderKanikoBuildActorTemplate({
        atespace: "kabiro",
        buildID: "build-1",
        kanikoImage: "gcr.io/kaniko-project/executor:latest",
        workerSelector: { role: "runtime" },
        destination: dest,
        archiveURL,
        registryUsername: "wi-user",
        registryPassword: "wi-password",
      }),
    ).toThrow("@sha256");

    const actor = renderKanikoBuildActorTemplate({
      atespace: "kabiro",
      buildID: "build-1",
      kanikoImage,
      workerSelector: { role: "runtime" },
      destination: dest,
      archiveURL,
      registryUsername: "wi-user",
      registryPassword: "wi-password",
    });
    expect(actor.containers[0]?.command?.join(" ")).toContain(`--destination="${dest.taggedRef}"`);
    expect(actor.containers[0]?.command?.join(" ")).toContain("--cache-dir=/kaniko/.work/cache");
    expect(kanikoBuildEgressHosts(["npm.corp.example"])).toContain("npm.corp.example");

    const digest = `sha256:${dB}`;
    const readback = await readForgejoOciDigest(
      dest,
      { username: "wi-user", password: "wi-password" },
      (async (input: string | URL | Request) => {
        const u = String(input);
        if (u.includes("/v2/token")) return Response.json({ token: "oci-bearer" });
        return new Response(null, {
          status: 200,
          headers: { "docker-content-digest": digest },
        });
      }) as unknown as typeof fetch,
    );
    expect(readback).toBe(digest);

    // Pinning updates existing work container while preserving apps, postgres sidecar & snapshotConfig.
    const withSnapshot = JSON.stringify({
      ...JSON.parse(sysJson()),
      runtime: {
        ...JSON.parse(sysJson()).runtime,
        snapshotConfig: {
          preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS",
          goldenSnapshotMode: "GOLDEN_SNAPSHOT_MODE_ENABLED",
        },
      },
    });
    const pinnedExisting = parseSystemContract(
      pinWorkImageDigestInSystemContract(withSnapshot, dest.repository, digest),
    );
    expect(pinnedExisting.runtime?.containers.find((c) => c.name === "work")?.image).toBe(
      `${dest.repository}@${digest}`,
    );
    expect(pinnedExisting.runtime?.containers.some((c) => c.name === "postgres")).toBe(true);
    expect(pinnedExisting.runtime?.snapshotConfig).toEqual({
      preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS",
      goldenSnapshotMode: "GOLDEN_SNAPSHOT_MODE_ENABLED",
    });
    expect(pinnedExisting.apps[0]?.id).toBe("web");

    // Pinning onto an empty repo creates a valid runtime with work + source volume.
    const pinnedFresh = parseSystemContract(
      pinWorkImageDigestInSystemContract(null, dest.repository, digest),
    );
    expect(pinnedFresh.runtime?.containers[0]?.image).toBe(`${dest.repository}@${digest}`);
    expect(pinnedFresh.runtime?.volumes[0]?.name).toBe("source");
  });

  test.each([
    ["valid dockerfile", ".kabiro/images/work/Dockerfile", ".kabiro/images/work/Dockerfile"],
    ["strips leading dot-slash", "./package.json", "package.json"],
    ["rejects parent traversal", "../etc/passwd", null],
    ["rejects nested traversal", "a/../../secret", null],
    ["rejects shell metachars", "file;rm -rf /", null],
    ["rejects empty", "", null],
  ] as const)("sanitizeContextPath %s", (_label, input, expected) => {
    expect(sanitizeContextPath(input)).toBe(expected);
  });

  test("extractDockerfileCopyPaths, createContextTarGz & universal Unix Kaniko defaults", async () => {
    const df = [
      "FROM docker.io/library/python:3.13-slim",
      "COPY --chown=1000:1000 pyproject.toml uv.lock ./",
      "ADD .kabiro/install.sh /tmp/install.sh",
      "COPY ../escape /tmp/nope",
    ].join("\n");
    expect(extractDockerfileCopyPaths(df)).toEqual([
      "pyproject.toml",
      "uv.lock",
      ".kabiro/install.sh",
    ]);

    const gz = await createContextTarGz([
      { path: ".kabiro/images/work/Dockerfile", content: new TextEncoder().encode(df) },
      { path: "pyproject.toml", content: new TextEncoder().encode("[project]\nname='demo'\n") },
    ]);
    const rawTar = new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(gz)));
    expect(rawTar).toContain("ctx/.kabiro/images/work/Dockerfile");
    expect(rawTar).toContain("ctx/pyproject.toml");

    await expect(
      createContextTarGz([{ path: "../etc/passwd", content: new Uint8Array([1]) }]),
    ).rejects.toThrow("Invalid work-image context path");
    await expect(
      createContextTarGz([
        { path: "huge.bin", content: new Uint8Array(MAX_WORKSPACE_CONTEXT_BYTES + 1) },
      ]),
    ).rejects.toThrow("8 MiB");

    const egress = kanikoBuildEgressHosts();
    for (const host of [
      "index.docker.io",
      "dl-cdn.alpinelinux.org",
      "pypi.org",
      "files.pythonhosted.org",
      "proxy.golang.org",
      "index.crates.io",
      "sh.rustup.rs",
      "archive.ubuntu.com",
      "bun.sh",
    ]) {
      expect(egress).toContain(host);
    }

    const dest = buildWorkImageDestination(
      "https://kabiro-git-edge.kabiro-local.svc.cluster.local",
      "01994a7d-0000-7000-8000-000000000001",
      "abcdef1234567890",
    );
    const tpl = renderKanikoBuildActorTemplate({
      atespace: "proj-test",
      buildID: "01994a7d-0000-7000-8000-000000000002",
      kanikoImage: `gcr.io/kaniko-project/executor@sha256:${"a".repeat(64)}`,
      workerSelector: { pool: "default" },
      destination: dest,
      archiveURL: "https://kabiro-edge/internal/work-image-context/id",
      registryUsername: "wi-u",
      registryPassword: "wi-p",
      callbackURL: "https://kabiro-edge/internal/work-image-result/id",
      callbackToken: "tok",
    });
    expect(Number(tpl.resources.limits.cpuMillicores)).toBeGreaterThanOrEqual(2_000);
    expect(Number(tpl.resources.limits.memoryBytes)).toBeGreaterThanOrEqual(3_072 * 1024 ** 2);
    const cmd = tpl.containers[0]?.command?.join(" ") ?? "";
    expect(cmd).toContain("--compressed-caching=false");
    expect(cmd).not.toContain("--cleanup");
    expect(cmd).toContain("/kaniko/.work/busybox wget");
    expect(cmd).toContain("unset KABIRO_KANIKO_DOCKER_CONFIG");
    expect(cmd).toContain("KABIRO_CALLBACK_TOKEN");
    expect(cmd).toContain("X-Kabiro-Exit-Code");
  });

  test("parsePublicImageReference, resolveImageDigest & searchWeb enforce allowlists and handle errors cleanly", async () => {
    expect(parsePublicImageReference("redis:7-alpine")).toEqual({
      canonical: "docker.io",
      apiHost: "registry-1.docker.io",
      repository: "library/redis",
      tag: "7-alpine",
    });
    expect(parsePublicImageReference("ghcr.io/org/tool:2.1")).toEqual({
      canonical: "ghcr.io",
      apiHost: "ghcr.io",
      repository: "org/tool",
      tag: "2.1",
    });
    expect(() => parsePublicImageReference("127.0.0.1:5000/internal:latest")).toThrow(
      "Unsupported",
    );
    expect(() => parsePublicImageReference("evil.example/app:latest")).toThrow("Unsupported");
    expect(() => parsePublicImageReference("redis@sha256:abc")).toThrow("without @sha256");

    // Rejects non-allowlisted Bearer token realm (SSRF guard)
    const ssrfFetch = (async () =>
      new Response(null, {
        status: 401,
        headers: {
          "www-authenticate": 'Bearer realm="https://169.254.169.254/token",service="evil"',
        },
      })) as unknown as typeof fetch;
    await expect(resolveImageDigest("redis:7-alpine", { fetchImpl: ssrfFetch })).rejects.toThrow(
      "allowlist",
    );

    // Happy path 401 Bearer token exchange -> immutable @sha256 digest
    const digest = `sha256:${"d".repeat(64)}`;
    let calls = 0;
    const okFetch = (async (url: string | URL) => {
      calls += 1;
      const s = String(url);
      if (s.includes("/v2/library/redis/manifests/7-alpine") && calls === 1) {
        return new Response(null, {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/redis:pull"',
          },
        });
      }
      if (s.startsWith("https://auth.docker.io/token")) {
        return new Response(JSON.stringify({ token: "anon-tok" }), { status: 200 });
      }
      return new Response(null, {
        status: 200,
        headers: { "docker-content-digest": digest },
      });
    }) as unknown as typeof fetch;
    const resolved = await resolveImageDigest("redis:7-alpine", { fetchImpl: okFetch });
    expect(resolved.image).toBe(`docker.io/library/redis:7-alpine@${digest}`);
    expect(resolved.digest).toBe(digest);

    // searchWeb parses SSE data line cleanly and degrades gracefully on HTTP failure
    const sseFetch = (async () =>
      new Response(
        `event: message\ndata: ${JSON.stringify({ result: { content: [{ text: "Result: Hono v4" }] } })}\n\n`,
        { status: 200 },
      )) as unknown as typeof fetch;
    expect(await searchWeb("hono framework", { fetchImpl: sseFetch })).toEqual({
      ok: true,
      query: "hono framework",
      results: "Result: Hono v4",
    });

    const errFetch = (async () =>
      new Response("rate limited", { status: 429 })) as unknown as typeof fetch;
    const failed = await searchWeb("hono", { fetchImpl: errFetch });
    expect(failed.ok).toBe(false);

    // Concurrency cap: per-user limit of 2 blocks 3rd concurrent lookup cleanly
    const limiter = createWebLookupLimiter();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slowFetch = (async () => {
      await gate;
      return new Response(JSON.stringify({ result: { content: [{ text: "ok" }] } }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const p1 = limiter.searchWeb("q1", { userID: "u1", fetchImpl: slowFetch });
    const p2 = limiter.searchWeb("q2", { userID: "u1", fetchImpl: slowFetch });
    await expect(limiter.searchWeb("q3", { userID: "u1", fetchImpl: slowFetch })).rejects.toThrow(
      "Too many concurrent",
    );
    release();
    expect((await Promise.all([p1, p2])).every((r) => r.ok)).toBe(true);
  });
});
