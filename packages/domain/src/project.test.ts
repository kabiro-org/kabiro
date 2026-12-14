import { expect, test } from "bun:test";
import { fixtureValue } from "../../../test/fixtures/value";
import * as E from "./project";
import * as R from "./project";
import * as S from "./project";
import { createRegisterProjectInput, projectCapabilities } from "./project";

const uid = () => crypto.randomUUID();

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;

const reg = (o: Record<string, unknown> = {}) => ({
  slug: "runtime-fixture",
  name: "Runtime fixture",
  repositoryUrl: "https://example.com/project.git",
  defaultBranch: "main",
  actorTemplatePath: ".kabiro/actor-template.json",
  ...o,
});

test("project registration, capabilities, release, environment, and setup", () => {
  const registerProjectInput = createRegisterProjectInput();
  const local = createRegisterProjectInput("http://127.0.0.1:63653");
  const lOk = (repositoryUrl: string) => ok(local, reg({ repositoryUrl }));
  const rOk = (o: Record<string, unknown>) => ok(registerProjectInput, reg(o));
  expect(lOk("http://127.0.0.1:63653/kabiro/runtime-fixture.git")).toBe(true);
  const badL =
    "http://127.0.0.1:33030/k/p.git http://127.0.0.1:63654/k/p.git http://localhost:63653/k/p.git http://t@127.0.0.1:63653/k/p.git http://127.0.0.1:63653.evil.example/k/p.git";
  for (const u of badL.split(" ")) expect(lOk(u)).toBe(false);
  expect(rOk({ repositoryUrl: "http://127.0.0.1:33030/k/p.git" })).toBe(false);
  const p1 = registerProjectInput.parse(
    reg({ repositoryUrl: "file:///workspace/test/fixtures/rp" }),
  );
  const p2 = registerProjectInput.parse(
    reg({ actorTemplatePath: " .kabiro/actor-template.json " }),
  );
  expect([p1.actorTemplatePath, p2.actorTemplatePath]).toEqual([
    ".kabiro/actor-template.json",
    ".kabiro/actor-template.json",
  ]);
  const badP = "| |..|../a.json|.kabiro/../a.json|/.kabiro/a.json| /.kabiro/a.json |//e.com/a.json";
  for (const actorTemplatePath of [...badP.split("|"), "a".repeat(501)])
    expect(rOk({ actorTemplatePath })).toBe(false);
  for (const sc of [registerProjectInput, local]) {
    for (const actorTemplatePath of [undefined, ".kabiro/actor-template.json"]) {
      const res = sc.safeParse(
        reg({ devcontainerPath: ".devcontainer/devcontainer.json", actorTemplatePath }),
      );
      expect([res.success, res.error?.issues.some((i) => i.code === "unrecognized_keys")]).toEqual([
        false,
        true,
      ]);
    }
  }
  expect([
    rOk({ repositoryUrl: "https://t@example.com/p.git" }),
    rOk({ defaultBranch: "../main" }),
  ]).toEqual([false, false]);

  const caps = (r?: "product-contributor" | "developer" | "system-manager", m?: boolean) =>
    Object.values(projectCapabilities(r, m));
  expect([
    caps("product-contributor"),
    caps(undefined),
    caps("developer"),
    caps("system-manager"),
    caps("product-contributor", true),
  ]).toEqual([
    [true, false, false, false],
    [false, false, false, false],
    [true, true, true, false],
    [true, true, true, true],
    [true, false, false, true],
  ]);
  expect([caps("developer", true)[3], caps(undefined, true)[3]]).toEqual([true, false]);

  expect([R.versionSuggestions("1.4.9"), R.versionSuggestions(null).patch]).toEqual([
    { patch: "1.4.10", minor: "1.5.0", major: "2.0.0" },
    "0.0.1",
  ]);
  for (const v of "latest v1.2.3 1.2 01.2.3 1.2.3-beta ../../1.0.0".split(" "))
    expect(ok(R.releaseVersion, v)).toBe(false);
  const pid = uid();
  const own = R.releasePackageOwner(pid);
  expect([own, own.length <= 40, own !== R.releasePackageOwner(uid())]).toEqual([
    R.releasePackageOwner(pid),
    true,
    true,
  ]);
  expect([
    ok(R.publishRelease, {
      commandID: uid(),
      commitSHA: "a".repeat(40),
      version: "1.2.3",
      notes: "",
      target: "production",
    }),
    ok(R.externalAccessInput, { commandID: uid(), name: "Reader", scope: "write" }),
    ok(R.releaseContract, { schemaVersion: 1, images: ["web"], chart: "web" }),
    ok(R.releaseContract, { schemaVersion: 1, images: ["https://foreign/image"] }),
  ]).toEqual([false, false, false, false]);

  const meta = { name: "NPM_TOKEN", runtime: true, verification: false };
  const man = { variables: [meta] };
  const bun = { variables: [{ ...meta, value: "protected-token" }] };
  const wr = { commandID: uid(), version: 0, ...bun };
  const pairs = [
    [E.environmentManifest, man],
    [E.environmentBundle, bun],
    [E.environmentWrite, wr],
  ] as const;
  for (const [s, inp] of pairs) {
    expect(s.parse(inp)).toEqual(inp);
    expect([
      ok(s, { ...inp, registries: [] }),
      ok(s, { ...inp, build: true }),
      ok(s, { ...inp, variables: inp.variables.map((v) => ({ ...v, build: false })) }),
    ]).toEqual([false, false, false]);
  }
  const masked = E.environmentMetadata({
    variables: [{ name: "API_KEY", value: "private-value", runtime: true, verification: false }],
  });
  expect([JSON.stringify(masked).includes("private-"), masked]).toEqual([
    false,
    { variables: [{ name: "API_KEY", runtime: true, verification: false }] },
  ]);
  const leaked = [{ ...masked.variables[0], value: "private-value" }];
  expect(ok(E.environmentManifest, { variables: leaked })).toBe(false);

  const ret = E.environmentWrite.parse({
    commandID: uid(),
    version: 1,
    variables: [{ name: "API_KEY", runtime: true, verification: false }],
  });
  expect(
    E.replaceEnvironment(ret, {
      variables: [{ ...fixtureValue(ret.variables[0], "v0"), value: "retained" }],
    }).variables[0],
  ).toMatchObject({ value: "retained", verification: false });
  expect(() => E.replaceEnvironment(ret, { variables: [] })).toThrow("needs a value");
  const prev = E.environmentBundle.parse({
    variables: [
      { name: "NPM_TOKEN", value: "old", runtime: true, verification: false },
      { name: "REM", value: "r", runtime: true, verification: true },
    ],
  });
  const next = E.environmentWrite.parse({
    commandID: uid(),
    version: 2,
    variables: [
      { name: "NPM_TOKEN", value: "new", runtime: true, verification: true },
      { name: "NEW", value: "", runtime: false, verification: false },
    ],
  });
  expect([
    E.replaceEnvironment(next, prev),
    prev.variables[0]?.value,
    prev.variables.length,
  ]).toEqual([E.environmentBundle.parse({ variables: next.variables }), "old", 2]);

  expect(
    E.parseEnvironmentPaste(
      'export URL=https://example.com\nKEY="first\nsecond"\nLITERAL=$(whoami) # x',
    ),
  ).toEqual([
    { name: "URL", value: "https://example.com" },
    { name: "KEY", value: "first\nsecond" },
    { name: "LITERAL", value: "$(whoami)" },
  ]);
  expect(() => E.parseEnvironmentPaste("KEY=a\nKEY=b")).toThrow("Duplicate");
  expect(() => E.parseEnvironmentPaste("PATH=/evil")).toThrow();
  expect(() => E.parseEnvironmentPaste('KEY="unterminated')).toThrow("Unclosed");
  const wOk = (variables: unknown[]) =>
    ok(E.environmentWrite, { commandID: uid(), version: 0, variables });
  expect([
    wOk([{ name: "KABIRO_AUTH_SECRET", value: "e", runtime: true, verification: true }]),
    wOk([
      { name: "T", value: "a", runtime: true, verification: false },
      { name: "T", value: "b", runtime: true, verification: true },
    ]),
    wOk([{ name: "T", value: "a", verification: false }]),
    wOk([{ name: "T", value: "a", runtime: true }]),
  ]).toEqual([false, false, false, false]);

  expect<string[]>(S.setupTask.options).toEqual(
    "configuration development-secrets preview-secrets protection hook wiki main-preview".split(
      " ",
    ),
  );
  for (const task of ["development", "preview-image"])
    expect([
      ok(S.setupTask, task),
      ok(S.setupReadiness, [
        { task, state: "ready", commandID: uid(), operationID: null, failure: null },
      ]),
    ]).toEqual([false, false]);
  expect([
    S.projectImportOrigins(),
    S.projectImportOrigins(" https://git.e.test:8443/,https://git.e.test:8443 "),
    S.projectImportOrigins(""),
  ]).toEqual([
    ["https://github.com", "https://gitlab.com", "https://codeberg.org"],
    ["https://git.e.test:8443"],
    [],
  ]);
  for (const v of [
    "http://g.t",
    "https://u:s@g.t",
    "https://g.t/p",
    "https://g.t?s",
    "https://*.g.t",
    "https://g.t\nx",
  ])
    expect(() => S.projectImportOrigins(v)).toThrow();
  expect(S.projectImportURL("https://github.com/team/product.git", ["https://github.com"])).toBe(
    "https://github.com/team/product.git",
  );
  for (const u of "http://github.com/a/b https://k@github.com/a/b https://github.com/a/b?t=s https://127.0.0.1/r https://github.com\\@evil.test/r https://evil.test/r https://github.com/a/%2e%2e/b".split(
    " ",
  ))
    expect(() => S.projectImportURL(u, ["https://github.com"])).toThrow();
  expect(
    ok(S.projectSetupCreate, {
      commandID: uid(),
      name: "A",
      slug: "a",
      kind: "starter",
      sourceURL: "",
      importToken: "s",
    }),
  ).toBe(false);
  expect(
    ok(S.projectSetupCreate, {
      commandID: uid(),
      name: "Valid App",
      slug: "valid-app",
      kind: "starter",
      sourceURL: "",
    }),
  ).toBe(true);
  expect(ok(S.projectSetupRetry, { id: uid(), importToken: "secret-tok" })).toBe(true);
  const sv = (o: Record<string, unknown>) =>
    ok(S.projectSetupView, {
      id: uid(),
      state: "creating",
      projectID: null,
      commandID: null,
      failure: null,
      ...o,
    });
  expect([
    sv({ name: "", slug: "", kind: "starter", sourceURL: "" }),
    sv({
      name: "App",
      slug: "app-one",
      kind: "import",
      sourceURL: "http://insecure.example/repo.git",
    }),
  ]).toEqual([true, false]);

  const sf = (path: string, content = "bounded") => ok(S.setupFile, { path, content });
  for (const p of [
    ".kabiro/actor-template.json",
    ".kabiro/system.json",
    ".forgejo/workflows/kabiro-verification.yml",
    ".kabiro/images/work/Dockerfile",
    `.kabiro/images/${"a".repeat(63)}/Dockerfile`,
  ])
    expect(sf(p)).toBe(true);
  const badSfStr =
    ".devcontainer/devcontainer.json Dockerfile .kabiro/other.json /.kabiro/actor-template.json ../.kabiro/actor-template.json .kabiro\\actor-template.json .kabiro/images/../Dockerfile .kabiro/images/Work/Dockerfile .kabiro/images/0work/Dockerfile .kabiro/images/work/sub/Dockerfile .kabiro/images/work/Dockerfile.dev .forgejo/workflows/unapproved.yml";
  for (const p of [
    ...badSfStr.split(" "),
    ".kabiro/actor-template.json\n",
    ".kabiro/system.json\0",
    `.kabiro/images/\${IMAGE}/Dockerfile`,
    `.kabiro/images/${"a".repeat(64)}/Dockerfile`,
  ])
    expect(sf(p)).toBe(false);
  const dp = ".kabiro/images/work/Dockerfile";
  for (const c of ["a", "a".repeat(64_000), "é".repeat(32_000)]) expect(sf(dp, c)).toBe(true);
  for (const c of ["", "a".repeat(64_001), "é".repeat(32_001)]) expect(sf(dp, c)).toBe(false);
  expect(ok(S.setupFile, { path: dp, content: "FROM node:24", overwrite: true })).toBe(false);

  const out = {
    purpose: "App",
    services: Array.from({ length: 8 }, (_, i) => ({
      name: `s-${i}`,
      description: "",
      port: null,
    })),
    uncertainty: Array(8).fill("Needs confirmation"),
    questions: Array.from({ length: 5 }, (_, i) => ({ id: `q-${i}`, question: "Which?" })),
    files: Array.from({ length: 6 }, (_, i) => ({
      path: `.kabiro/images/i-${i}/Dockerfile`,
      content: "FROM node:24",
    })),
  };
  expect(ok(S.setupInspectionOutput, out)).toBe(true);
  for (const k of ["files", "questions", "services", "uncertainty"] as const)
    expect(ok(S.setupInspectionOutput, { ...out, [k]: [...out[k], ...out[k]] })).toBe(false);
});
