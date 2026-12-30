import { expect, test } from "bun:test";
import * as P from "./project";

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
    ok(P.releaseContract, { schemaVersion: 1, images: ["web"], chart: "web" }),
    ok(P.releaseContract, { schemaVersion: 1, images: ["https://foreign/image"] }),
  ]).toEqual([false, false]);

  const masked = P.environmentMetadata({
    variables: [{ name: "API_KEY", value: "private-value", runtime: true, verification: false }],
  });
  expect(JSON.stringify(masked).includes("private-")).toBe(false);
  expect(
    ok(P.environmentManifest, { variables: [{ ...masked.variables[0], value: "private-value" }] }),
  ).toBe(false);

  const ret = P.environmentWrite.parse({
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

test.each([
  {
    url: "https://github.com/acme/my-shop.git",
    provider: "github",
    tokenURL: "https://github.com/settings/personal-access-tokens/new",
    suggestedName: "My Shop",
    suggestedSlug: "my-shop",
  },
  {
    url: "https://github.com/acme/my-shop/tree/main",
    provider: "github",
    tokenURL: "https://github.com/settings/personal-access-tokens/new",
    suggestedName: "My Shop",
    suggestedSlug: "my-shop",
  },
  {
    url: "https://gitlab.com/team/sub/billing-api.git",
    provider: "gitlab",
    tokenURL: "https://gitlab.com/team/sub/billing-api/-/settings/access_tokens",
    suggestedName: "Billing Api",
    suggestedSlug: "billing-api",
  },
  {
    url: "https://gitlab.company.internal/core/web/-/blob/main/README.md",
    provider: "gitlab",
    tokenURL: "https://gitlab.company.internal/core/web/-/settings/access_tokens",
    suggestedName: "Web",
    suggestedSlug: "web",
  },
  {
    url: "https://dev.azure.com/contoso/WebPortal/_git/shop-frontend",
    provider: "azure-devops",
    tokenURL: "https://dev.azure.com/contoso/_usersSettings/tokens",
    suggestedName: "Shop Frontend",
    suggestedSlug: "shop-frontend",
  },
  {
    url: "https://contoso.visualstudio.com/WebPortal/_git/shop-api",
    provider: "azure-devops",
    tokenURL: "https://contoso.visualstudio.com/_usersSettings/tokens",
    suggestedName: "Shop Api",
    suggestedSlug: "shop-api",
  },
  {
    url: "https://bitbucket.org/acme-ws/mobile_app.git",
    provider: "bitbucket",
    tokenURL: "https://bitbucket.org/acme-ws/mobile_app/admin/access-tokens",
    suggestedName: "Mobile App",
    suggestedSlug: "mobile-app",
  },
  {
    url: "https://git.internal.corp/platform/123service.git",
    provider: "git",
    tokenURL: null,
    suggestedName: "123service",
    suggestedSlug: "p-123service",
  },
  {
    url: "git@github.com:maxcodefaster/byt.git",
    provider: "github",
    tokenURL: "https://github.com/settings/personal-access-tokens/new",
    suggestedName: "Byt",
    suggestedSlug: "byt",
  },
  {
    url: "git@ssh.dev.azure.com:v3/contoso/WebPortal/shop-api",
    provider: "azure-devops",
    tokenURL: "https://dev.azure.com/contoso/_usersSettings/tokens",
    suggestedName: "Shop Api",
    suggestedSlug: "shop-api",
  },
  {
    url: "https://codeberg.org/maxcodefaster/teammind",
    provider: "git",
    tokenURL: "https://codeberg.org/user/settings/applications",
    suggestedName: "Teammind",
    suggestedSlug: "teammind",
  },
] as const)("parses Git hosting provider and deterministic token deep-link: %j", (c) => {
  const parsed = P.parseGitRepositoryURL(c.url);
  expect(parsed).not.toBeNull();
  expect(parsed?.provider).toBe(c.provider);
  expect(parsed?.tokenURL).toBe(c.tokenURL);
  expect(parsed?.suggestedName).toBe(c.suggestedName);
  expect(parsed?.suggestedSlug).toBe(c.suggestedSlug);
});

test.each([
  "",
  "http://github.com/acme/shop",
  "https://user:pass@github.com/acme/shop",
  "https://github.com/",
  "https://github.com/acme/shop?token=abc",
  "https://github.com/acme/%2e%2e/shop",
])("rejects invalid repository URLs in parseGitRepositoryURL: %s", (bad) => {
  expect(P.parseGitRepositoryURL(bad)).toBeNull();
});
