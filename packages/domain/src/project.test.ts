import { expect, test } from "bun:test";
import * as P from "./project";

const uid = () => crypto.randomUUID();
const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;

test("project capability matrix, secret masking/retention, paste/import URL security, and setup file bounds", () => {
  expect([
    P.projectCapabilities("product-contributor").develop,
    P.projectCapabilities("developer").deliver,
    P.projectCapabilities("system-manager").manage,
    P.projectCapabilities("product-contributor", true).manage,
    P.projectCapabilities(undefined, true).manage,
  ]).toEqual([false, true, true, true, false]);

  for (const v of "latest v1.2.3 1.2 01.2.3 1.2.3-beta ../../1.0.0".split(" "))
    expect(ok(P.releaseVersion, v)).toBe(false);
  expect([
    ok(P.externalAccessInput, { commandID: uid(), name: "Reader", scope: "write" }),
    ok(P.releaseContract, { schemaVersion: 1, images: ["web"], chart: "web" }),
    ok(P.releaseContract, { schemaVersion: 1, images: ["https://foreign/image"] }),
  ]).toEqual([false, false, false]);

  const masked = P.environmentMetadata({
    variables: [{ name: "API_KEY", value: "private-value", runtime: true, verification: false }],
  });
  expect(JSON.stringify(masked).includes("private-")).toBe(false);
  expect(
    ok(P.environmentManifest, { variables: [{ ...masked.variables[0], value: "private-value" }] }),
  ).toBe(false);

  const ret = P.environmentWrite.parse({
    commandID: uid(),
    version: 1,
    variables: [{ name: "API_KEY", runtime: true, verification: false }],
  });
  const firstVar = ret.variables[0];
  if (!firstVar) throw new Error("Missing variable");
  expect(
    P.replaceEnvironment(ret, { variables: [{ ...firstVar, value: "retained" }] }).variables[0]
      ?.value,
  ).toBe("retained");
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
  for (const bad of ["KEY=a\nKEY=b", "PATH=/evil", "KABIRO_SECRET=x", 'KEY="unterminated'])
    expect(() => P.parseEnvironmentPaste(bad)).toThrow();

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

  const sf = (path: string, content = "bounded") => ok(P.setupFile, { path, content });
  expect([
    sf(".kabiro/images/work/Dockerfile", "é".repeat(32_000)),
    sf(".kabiro/images/work/Dockerfile", "é".repeat(32_001)),
  ]).toEqual([true, false]);
  for (const p of [
    "../.kabiro/actor-template.json",
    ".kabiro/images/Work/Dockerfile",
    ".forgejo/workflows/unapproved.yml",
    ".kabiro/system.json\0",
  ])
    expect(sf(p)).toBe(false);
});
