import { expect, test } from "bun:test";
import * as P from "./project";

const uid = () => crypto.randomUUID();
const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;

test("project capabilities, releases, environments, and setup validation", () => {
  const caps = (r?: "product-contributor" | "developer" | "system-manager", m?: boolean) =>
    Object.values(P.projectCapabilities(r, m));
  expect([
    caps("product-contributor"),
    caps(undefined),
    caps("developer"),
    caps("system-manager"),
    caps("product-contributor", true),
    caps("developer", true)[3],
    caps(undefined, true)[3],
  ]).toEqual([
    [true, false, false, false],
    [false, false, false, false],
    [true, true, true, false],
    [true, true, true, true],
    [true, false, false, true],
    true,
    false,
  ]);

  expect([P.versionSuggestions("1.4.9"), P.versionSuggestions(null).patch]).toEqual([
    { patch: "1.4.10", minor: "1.5.0", major: "2.0.0" },
    "0.0.1",
  ]);
  for (const v of "latest v1.2.3 1.2 01.2.3 1.2.3-beta ../../1.0.0".split(" "))
    expect(ok(P.releaseVersion, v)).toBe(false);
  const pid = uid();
  expect([
    P.releasePackageOwner(pid),
    P.releasePackageOwner(pid).length <= 40,
    P.releasePackageOwner(pid) !== P.releasePackageOwner(uid()),
  ]).toEqual([P.releasePackageOwner(pid), true, true]);
  expect([
    ok(P.publishRelease, {
      commandID: uid(),
      commitSHA: "a".repeat(40),
      version: "1.2.3",
      notes: "",
      target: "production",
    }),
    ok(P.externalAccessInput, { commandID: uid(), name: "Reader", scope: "write" }),
    ok(P.releaseContract, { schemaVersion: 1, images: ["web"], chart: "web" }),
    ok(P.releaseContract, { schemaVersion: 1, images: ["https://foreign/image"] }),
  ]).toEqual([false, false, false, false]);

  const meta = { name: "NPM_TOKEN", runtime: true, verification: false };
  const bun = { variables: [{ ...meta, value: "protected-token" }] };
  const envCases: Array<
    [
      { parse: (v: unknown) => unknown; safeParse: (v: unknown) => { success: boolean } },
      Record<string, unknown> & { variables: readonly Record<string, unknown>[] },
    ]
  > = [
    [P.environmentManifest, { variables: [meta] }],
    [P.environmentBundle, bun],
    [P.environmentWrite, { commandID: uid(), version: 0, ...bun }],
  ];
  for (const [s, inp] of envCases) {
    expect(s.parse(inp)).toEqual(inp);
    expect([
      ok(s, { ...inp, registries: [] }),
      ok(s, { ...inp, build: true }),
      ok(s, { ...inp, variables: inp.variables.map((v) => ({ ...v, build: false })) }),
    ]).toEqual([false, false, false]);
  }
  const masked = P.environmentMetadata({
    variables: [{ name: "API_KEY", value: "private-value", runtime: true, verification: false }],
  });
  expect([
    JSON.stringify(masked).includes("private-"),
    ok(P.environmentManifest, { variables: [{ ...masked.variables[0], value: "private-value" }] }),
  ]).toEqual([false, false]);

  const ret = P.environmentWrite.parse({
    commandID: uid(),
    version: 1,
    variables: [{ name: "API_KEY", runtime: true, verification: false }],
  });
  const firstVar = ret.variables[0];
  if (!firstVar) throw new Error("Missing variable");
  expect(
    P.replaceEnvironment(ret, { variables: [{ ...firstVar, value: "retained" }] }).variables[0],
  ).toMatchObject({ value: "retained", verification: false });
  expect(() => P.replaceEnvironment(ret, { variables: [] })).toThrow("needs a value");

  expect(
    P.parseEnvironmentPaste(
      'export URL=https://example.com\nKEY="first\nsecond"\nLITERAL=$(whoami) # x',
    ),
  ).toEqual([
    { name: "URL", value: "https://example.com" },
    { name: "KEY", value: "first\nsecond" },
    { name: "LITERAL", value: "$(whoami)" },
  ]);
  for (const bad of ["KEY=a\nKEY=b", "PATH=/evil", 'KEY="unterminated'])
    expect(() => P.parseEnvironmentPaste(bad)).toThrow();
  const wOk = (variables: unknown[]) =>
    ok(P.environmentWrite, { commandID: uid(), version: 0, variables });
  expect([
    wOk([{ name: "KABIRO_AUTH_SECRET", value: "e", runtime: true, verification: true }]),
    wOk([
      { name: "T", value: "a", runtime: true, verification: false },
      { name: "T", value: "b", runtime: true, verification: true },
    ]),
    wOk([{ name: "T", value: "a", verification: false }]),
  ]).toEqual([false, false, false]);

  expect<string[]>(P.setupTask.options).toEqual(
    "configuration development-secrets preview-secrets protection hook wiki main-preview".split(
      " ",
    ),
  );
  expect([
    P.projectImportOrigins(" https://git.e.test:8443/,https://git.e.test:8443 "),
    P.projectImportOrigins(""),
  ]).toEqual([["https://git.e.test:8443"], []]);
  for (const v of [
    "http://g.t",
    "https://u:s@g.t",
    "https://g.t/p",
    "https://g.t?s",
    "https://*.g.t",
    "https://g.t\nx",
  ])
    expect(() => P.projectImportOrigins(v)).toThrow();
  expect(P.projectImportURL("https://github.com/team/product.git", ["https://github.com"])).toBe(
    "https://github.com/team/product.git",
  );
  for (const u of "http://github.com/a/b https://k@github.com/a/b https://github.com/a/b?t=s https://127.0.0.1/r https://evil.test/r https://github.com/a/%2e%2e/b".split(
    " ",
  ))
    expect(() => P.projectImportURL(u, ["https://github.com"])).toThrow();
  expect([
    ok(P.projectSetupCreate, {
      commandID: uid(),
      name: "A",
      slug: "a",
      kind: "starter",
      sourceURL: "",
      importToken: "s",
    }),
    ok(P.projectSetupCreate, {
      commandID: uid(),
      name: "Valid App",
      slug: "valid-app",
      kind: "starter",
      sourceURL: "",
    }),
  ]).toEqual([false, true]);

  const sf = (path: string, content = "bounded") => ok(P.setupFile, { path, content });
  for (const p of [
    ".kabiro/actor-template.json",
    ".kabiro/system.json",
    ".forgejo/workflows/kabiro-verification.yml",
    ".kabiro/images/work/Dockerfile",
    `.kabiro/images/${"a".repeat(63)}/Dockerfile`,
  ])
    expect(sf(p)).toBe(true);
  for (const p of [
    ".devcontainer/devcontainer.json",
    "../.kabiro/actor-template.json",
    ".kabiro/images/Work/Dockerfile",
    ".forgejo/workflows/unapproved.yml",
    ".kabiro/system.json\0",
    `.kabiro/images/${"a".repeat(64)}/Dockerfile`,
  ])
    expect(sf(p)).toBe(false);
  expect([
    sf(".kabiro/images/work/Dockerfile", "é".repeat(32_000)),
    sf(".kabiro/images/work/Dockerfile", "é".repeat(32_001)),
  ]).toEqual([true, false]);
});
