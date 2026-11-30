import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fixtureValue } from "../../test/fixtures/value";
import { runProcess } from "../owned-client-process";
import {
  appendOwnedTestCA,
  needsOIDCTestCA,
  needsStarterTestDependencies,
  needsTheiaTestBuild,
  prerequisiteFingerprint,
  productionBuildEnvironment,
  verificationEnvironment,
} from "./test-prerequisites";

test("the reused process owner retains output and failures and refuses cancelled admissions", async () => {
  const command = [
    "node",
    "--eval",
    "console.log('owned output'); console.error('owned diagnostic'); process.exit(7)",
  ];
  expect(await runProcess(command, { allowFailure: true })).toEqual({
    stdout: "owned output\n",
    stderr: "owned diagnostic\n",
    code: 7,
  });
  await expect(runProcess(command)).rejects.toThrow("failed (7)");
  await expect(runProcess([`missing-owned-command-${crypto.randomUUID()}`])).rejects.toMatchObject({
    code: "ENOENT",
  });
  const cancellation = new AbortController();
  cancellation.abort("SIGINT");
  await expect(runProcess(command, { signal: cancellation.signal })).rejects.toBe("SIGINT");
});

test("the Playwright Node host can use verification environments without initializing Bun-only build tools", async () => {
  const moduleURL = pathToFileURL(join(import.meta.dirname, "test-prerequisites.ts")).href;
  const child = Bun.spawn(
    [
      "node",
      "--input-type=module",
      "--eval",
      `const {verificationEnvironment, productionBuildEnvironment} = await import(${JSON.stringify(moduleURL)});
console.log(JSON.stringify(productionBuildEnvironment(verificationEnvironment({
  KABIRO_AGENT_QUALITY_LIVE: "1", KABIRO_BUILD_DIRECTORY: "/owned/browser", NODE_ENV: "test"
}))));`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(stderr).toBe("");
  expect(status).toBe(0);
  expect(JSON.parse(stdout)).toEqual({
    KABIRO_BUILD_DIRECTORY: "/owned/browser",
    NODE_ENV: "production",
  });
});

test("owned frontend builds cannot inherit development transport from Bun's test environment", () => {
  for (const nodeEnvironment of [undefined, "test", "development", "production"]) {
    const parent = {
      NODE_ENV: nodeEnvironment,
      PATH: "/pinned-tools",
      KABIRO_BUILD_DIRECTORY: "/owned/frontend",
    };
    expect(productionBuildEnvironment(parent)).toEqual({
      ...parent,
      NODE_ENV: "production",
    });
    expect(parent.NODE_ENV).toBe(nodeEnvironment);
  }
});

test("ordinary test lanes do not inherit the explicit formal fixture admission", () => {
  const environment = {
    KABIRO_WRITER_MODEL_CHECK: "1",
    KABIRO_WRITER_MODEL_EVIDENCE: "/owned/model-evidence.json",
    PATH: "/pinned-tools",
  };
  expect(verificationEnvironment(environment)).toEqual({ PATH: "/pinned-tools" });
  expect(environment.KABIRO_WRITER_MODEL_CHECK).toBe("1");
});

test("only the real local TLS IdP fixture adds its CA to the child process", async () => {
  expect(needsOIDCTestCA('import { oidcProviderFixture } from "../fixtures/oidc-provider";')).toBe(
    true,
  );
  expect(needsOIDCTestCA('const text = "fixtures/oidc-provider";')).toBe(false);
  const directory = await mkdtemp(join(tmpdir(), "factory-test-ca-"));
  const original = join(directory, "existing.pem");
  const certificate =
    "-----BEGIN CERTIFICATE-----\nowned-public-test-ca\n-----END CERTIFICATE-----";
  const env: Record<string, string | undefined> = {
    NODE_EXTRA_CA_CERTS: original,
    UNRELATED: "preserved",
  };
  try {
    await writeFile(original, "existing-public-ca\n");
    await appendOwnedTestCA(env, certificate, directory);
    const bundle = fixtureValue(env["NODE_EXTRA_CA_CERTS"], 'env["NODE_EXTRA_CA_CERTS"]');
    expect(bundle).not.toBe(original);
    expect(await readFile(original, "utf8")).toBe("existing-public-ca\n");
    expect(await readFile(bundle, "utf8")).toContain("existing-public-ca\n");
    expect(await readFile(bundle, "utf8")).toContain(certificate);
    expect(env["NODE_TLS_REJECT_UNAUTHORIZED"]).toBeUndefined();
    expect(env["UNRELATED"]).toBe("preserved");
    await appendOwnedTestCA(env, certificate, directory);
    expect(env["NODE_EXTRA_CA_CERTS"]).toBe(bundle);
    await expect(appendOwnedTestCA(env, "PRIVATE KEY", directory)).rejects.toThrow(
      "public certificates only",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("both Starter proof entrypoints prepare the template's locked dependencies", () => {
  expect(needsStarterTestDependencies(["test/integration/starter.test.ts"])).toBe(true);
  expect(needsStarterTestDependencies(["test/integration/starter-preview-auth.test.ts"])).toBe(
    true,
  );
  expect(needsStarterTestDependencies(["test/integration/agent-read.test.ts"])).toBe(false);
});

test("ordinary verification strips live model access without mutating the caller's environment", () => {
  const environment = {
    PATH: "/tools",
    KABIRO_MODEL_API_KEY: "synthetic-provider-key",
    KABIRO_PLANNING_MODEL_BASE_URL: "https://provider.example/v1",
    KABIRO_AGENT_QUALITY_LIVE: "1",
    KABIRO_RUN_INDEPENDENT_EDITOR_PROOF: "1",
    KABIRO_LOCAL_PORT: "3000",
  };
  expect(verificationEnvironment(environment)).toEqual({
    PATH: "/tools",
    KABIRO_LOCAL_PORT: "3000",
  });
  expect(environment.KABIRO_MODEL_API_KEY).toBe("synthetic-provider-key");
});

test("the unit lane preserves an owned credential probe while conversion workers isolate it", async () => {
  const credential = "owned-test-credential";
  const parent = {
    ...process.env,
    KABIRO_CONVERSION_TEST_CREDENTIAL: credential,
  };
  const environment = verificationEnvironment(parent);
  expect(environment["KABIRO_CONVERSION_TEST_CREDENTIAL"]).toBe(credential);
  expect(parent.KABIRO_CONVERSION_TEST_CREDENTIAL).toBe(credential);
  expect(environment).not.toBe(parent);
  const root = join(import.meta.dirname, "../..");
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "run",
      "test:unit",
      "apps/kabiro/src/attachments/process.test.ts",
    ],
    { cwd: root, env: environment, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(status, stderr.replaceAll(credential, "<REDACTED>")).toBe(0);
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
    engines: { bun: string };
  };
  expect(stdout).toContain(`bun test v${manifest.engines.bun} `);
});

test("the browser lane also re-enters the pinned runtime before creating its Factory fixture", async () => {
  const manifest = JSON.parse(
    await readFile(join(import.meta.dirname, "../../package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  expect(manifest.scripts["test:browser"]).toBe(
    "mise exec -- bun --no-env-file scripts/testing/browser.ts",
  );
});

test("only actual editor test imports require the separately locked Theia build", () => {
  expect(
    needsTheiaTestBuild(
      'import URI from "../../deploy/theia-ide/node_modules/@theia/core/lib/common/uri";',
    ),
  ).toBe(true);
  expect(
    needsTheiaTestBuild(
      'import { FactoryWorkspaceFiles } from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/factory-workspace-files";',
    ),
  ).toBe(true);
  expect(needsTheiaTestBuild('import { test } from "bun:test";')).toBe(false);
  expect(needsTheiaTestBuild("const identity = async <T>(value: T): Promise<T> => value;")).toBe(
    false,
  );
  expect(
    needsTheiaTestBuild(
      "const example = 'import URI from \"../../deploy/theia-ide/node_modules/example\";';",
    ),
  ).toBe(false);
});

test("test prerequisite fingerprints cover source content and names without depending on enumeration order", () => {
  const inputs = [
    { path: "package-lock.json", content: "locked" },
    { path: "adapter.ts", content: "source" },
  ];
  expect(prerequisiteFingerprint(inputs)).toBe(prerequisiteFingerprint([...inputs].reverse()));
  expect(prerequisiteFingerprint(inputs)).not.toBe(
    prerequisiteFingerprint([
      fixtureValue(inputs[0], "inputs[0]"),
      { path: "adapter.ts", content: "changed" },
    ]),
  );
  expect(prerequisiteFingerprint(inputs)).not.toBe(
    prerequisiteFingerprint([
      fixtureValue(inputs[0], "inputs[0]"),
      { path: "other.ts", content: "source" },
    ]),
  );
});
