import { describe, expect, test } from "bun:test";
import {
  buildProviderSetupSnippet,
  canApproveDeployTarget,
  canonicalDeployPlanPayload,
  deployTargetSaveInput,
  generatePulumiStarterFiles,
  providerSupportsOidc,
  summarizeDeployPlan,
} from "./deploy-targets";

describe("deploy targets domain contract", () => {
  test.each([
    { env: "production" as const, develop: true, manage: false, expected: false },
    { env: "production" as const, develop: false, manage: true, expected: true },
    { env: "staging" as const, develop: true, manage: false, expected: true },
    { env: "development" as const, develop: true, manage: false, expected: true },
    { env: "staging" as const, develop: false, manage: false, expected: false },
  ])(
    "canApproveDeployTarget($env, dev=$develop, pm=$manage) -> $expected",
    ({ env, develop, manage, expected }) => {
      expect(canApproveDeployTarget(env, { develop, manage })).toBe(expected);
    },
  );

  test("validates target input and rejects traversal paths or invalid state URLs", () => {
    const valid = deployTargetSaveInput.parse({
      name: "Production EU",
      provider: "kubernetes",
      environment: "production",
      authMode: "token",
      runtimeSecrets: [{ name: "SLACK_BOT_TOKEN", value: "xoxb-test" }],
    });
    expect(valid.workingDir).toBe("infra");

    expect(() =>
      deployTargetSaveInput.parse({
        name: "Bad",
        provider: "aws",
        environment: "staging",
        workingDir: "../escape",
      }),
    ).toThrow();

    expect(() =>
      deployTargetSaveInput.parse({
        name: "Bad URL",
        provider: "aws",
        environment: "staging",
        stateBackendUrl: "ftp://invalid",
      }),
    ).toThrow();
  });

  test("computes deterministic plan hashes and plan summaries", () => {
    const resources = [
      { urn: "urn:a", type: "k8s:Deployment", name: "api", action: "update" as const },
      { urn: "urn:b", type: "mastra:Agent", name: "support", action: "create" as const },
    ];
    const summary = summarizeDeployPlan(resources);
    expect(summary).toEqual({ create: 1, update: 1, replace: 0, delete: 0 });
    const plan = {
      engine: "pulumi" as const,
      refreshed: true,
      driftDetected: false,
      resources,
      summary,
      outputs: {},
      urls: [],
    };
    const h1 = canonicalDeployPlanPayload({
      targetId: "t1",
      releaseVersion: "1.2.0",
      commitSha: "abc1234",
      plan,
    });
    const h2 = canonicalDeployPlanPayload({
      targetId: "t1",
      releaseVersion: "1.2.0",
      commitSha: "abc1234",
      plan,
    });
    expect(h1).toBe(h2);
    expect(h1).toContain("k8s:Deployment");
  });

  test("generatePulumiStarterFiles wires OTLP endpoint and release version automatically", () => {
    const files = generatePulumiStarterFiles({
      projectSlug: "billing-portal",
      provider: "cloudflare",
    });
    expect(files.map((f) => f.path)).toEqual(["infra/Pulumi.yaml", "infra/index.ts"]);
    expect(files[1]?.content).toContain("KABIRO_OTEL_ENDPOINT");
    expect(files[1]?.content).toContain("@pulumi/cloudflare");
  });

  test.each([
    { provider: "aws" as const, oidc: true, expectedSnippet: "sts:AssumeRoleWithWebIdentity" },
    { provider: "gcp" as const, oidc: true, expectedSnippet: "workload-identity-pools" },
    { provider: "azure" as const, oidc: true, expectedSnippet: "api://AzureADTokenExchange" },
    { provider: "kubernetes" as const, oidc: false, expectedSnippet: "kabiro-deployer" },
    { provider: "cloudflare" as const, oidc: false, expectedSnippet: "Cloudflare Dashboard" },
    { provider: "hetzner" as const, oidc: false, expectedSnippet: "Hetzner Cloud Console" },
  ])(
    "providerSupportsOidc & buildProviderSetupSnippet for $provider",
    ({ provider, oidc, expectedSnippet }) => {
      expect(providerSupportsOidc(provider)).toBe(oidc);
      const guide = buildProviderSetupSnippet({
        provider,
        issuerUrl: "https://kabiro.example.com/api/deploy-oidc",
        subject: "project:demo:target:prod:env:production",
      });
      expect(guide.snippet).toContain(expectedSnippet);
    },
  );
});
