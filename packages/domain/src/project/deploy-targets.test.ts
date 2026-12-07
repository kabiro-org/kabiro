import { describe, expect, test } from "bun:test";
import {
  buildProviderSetupSnippet,
  buildReleaseArtifactEnv,
  canApplyPromotion,
  canApproveDeployTarget,
  canonicalDeployPlanPayload,
  deployPromotionState,
  deployTargetSaveInput,
  generatePulumiStarterFiles,
  isDryRunPromotion,
  PROVIDER_CONFIG_FIELDS,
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

  test("validates target input and rejects traversal paths, invalid state URLs, and unsupported OIDC", () => {
    const valid = deployTargetSaveInput.parse({
      name: "Production EU",
      provider: "kubernetes",
      environment: "production",
      authMode: "token",
      runtimeSecrets: [{ name: "SLACK_BOT_TOKEN", value: "xoxb-test" }],
      removeSecretKeys: ["OLD_KEY"],
    });
    expect(valid.workingDir).toBe("infra");
    expect(valid.removeSecretKeys).toEqual(["OLD_KEY"]);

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

    for (const provider of ["hetzner", "cloudflare", "kubernetes"] as const) {
      expect(() =>
        deployTargetSaveInput.parse({
          name: "Invalid OIDC",
          provider,
          environment: "staging",
          authMode: "oidc",
        }),
      ).toThrow();
    }

    expect(deployPromotionState.parse("cancelled")).toBe("cancelled");
  });

  test.each([
    { workingDir: "../escape", valid: false },
    { workingDir: "infra/../secret", valid: false },
    { workingDir: "/etc/passwd", valid: false },
    { workingDir: "", valid: false },
    { workingDir: "infra;rm -rf /", valid: false },
    { workingDir: "infra$(id)", valid: false },
    { workingDir: "infra`id`", valid: false },
    { workingDir: 'infra" && id', valid: false },
    { workingDir: "infra' && id", valid: false },
    { workingDir: "infra | cat", valid: false },
    { workingDir: "infra\nid", valid: false },
    { workingDir: "infra with space", valid: false },
    { workingDir: "infra", valid: true },
    { workingDir: "infra/prod-eu", valid: true },
    { workingDir: "deploy_v1.2/k8s", valid: true },
    { workingDir: ".", valid: true },
  ])("workingDir validation for $workingDir -> valid=$valid", ({ workingDir, valid }) => {
    const result = deployTargetSaveInput.safeParse({
      name: "Target",
      provider: "aws",
      environment: "staging",
      workingDir,
    });
    expect(result.success).toBe(valid);
  });

  test.each([
    {
      label: "synthesized preview is dry-run and never applicable",
      promo: {
        state: "plan_ready" as const,
        executionMode: "preview" as const,
        planHash: "a".repeat(64),
        plan: {
          engine: "synthesized" as const,
          refreshed: false,
          driftDetected: false,
          resources: [],
          summary: { create: 1, update: 0, replace: 0, delete: 0 },
          outputs: {},
          urls: [],
        },
      },
      runnerConfigured: true,
      expectedDryRun: true,
      expectedApplicable: false,
    },
    {
      label: "live Pulumi plan without configured runner is not applicable",
      promo: {
        state: "plan_ready" as const,
        executionMode: "kubernetes-pod" as const,
        planHash: "b".repeat(64),
        plan: {
          engine: "pulumi" as const,
          refreshed: true,
          driftDetected: false,
          resources: [],
          summary: { create: 1, update: 0, replace: 0, delete: 0 },
          outputs: {},
          urls: [],
        },
      },
      runnerConfigured: false,
      expectedDryRun: false,
      expectedApplicable: false,
    },
    {
      label: "live Pulumi plan with configured runner is applicable",
      promo: {
        state: "plan_ready" as const,
        executionMode: "kubernetes-pod" as const,
        planHash: "c".repeat(64),
        plan: {
          engine: "pulumi" as const,
          refreshed: true,
          driftDetected: false,
          resources: [],
          summary: { create: 1, update: 0, replace: 0, delete: 0 },
          outputs: {},
          urls: [],
        },
      },
      runnerConfigured: true,
      expectedDryRun: false,
      expectedApplicable: true,
    },
  ])(
    "promotion applicability guard: $label",
    ({ promo, runnerConfigured, expectedDryRun, expectedApplicable }) => {
      expect(isDryRunPromotion(promo)).toBe(expectedDryRun);
      expect(canApplyPromotion(promo, runnerConfigured)).toBe(expectedApplicable);
    },
  );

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

  test("generatePulumiStarterFiles pins dependencies and uses KABIRO_ENVIRONMENT + OTLP", () => {
    const files = generatePulumiStarterFiles({
      projectSlug: "billing-portal",
      provider: "cloudflare",
    });
    expect(files.map((f) => f.path)).toEqual([
      "infra/Pulumi.yaml",
      "infra/package.json",
      "infra/index.ts",
    ]);
    expect(files[1]?.content).toContain("@pulumi/cloudflare");
    expect(files[1]?.content).not.toContain('"latest"');
    expect(files[2]?.content).toContain("KABIRO_OTEL_ENDPOINT");
    expect(files[2]?.content).toContain("KABIRO_ENVIRONMENT");
    expect(files[2]?.content).toContain("KABIRO_RELEASE_IMAGE");
    expect(files[2]?.content).toContain("OTEL_EXPORTER_OTLP_HEADERS");
    expect(files[2]?.content).not.toContain("KABIRO_DEPLOY_ENV");

    const artifactEnv = buildReleaseArtifactEnv([
      {
        kind: "image",
        name: "web-api",
        digest: `sha256:${"a".repeat(64)}`,
        imageRef: `forge.example.com/kabiro-shop/web-api@sha256:${"a".repeat(64)}`,
      },
    ]);
    expect(artifactEnv["KABIRO_RELEASE_IMAGE"]).toContain("web-api@sha256:");
    expect(artifactEnv["KABIRO_RELEASE_IMAGE_WEB_API"]).toBe(artifactEnv["KABIRO_RELEASE_IMAGE"]);
    expect(artifactEnv["KABIRO_RELEASE_ARTIFACTS_JSON"]).toContain("web-api");
  });

  test.each([
    {
      provider: "aws" as const,
      authMode: "oidc" as const,
      oidc: true,
      expectedSnippet: "sts:AssumeRoleWithWebIdentity",
    },
    {
      provider: "aws" as const,
      authMode: "token" as const,
      oidc: true,
      expectedSnippet: "aws iam create-access-key",
    },
    {
      provider: "gcp" as const,
      authMode: "oidc" as const,
      oidc: true,
      expectedSnippet: "workload-identity-pools",
    },
    {
      provider: "gcp" as const,
      authMode: "token" as const,
      oidc: true,
      expectedSnippet: "gcloud iam service-accounts keys create",
    },
    {
      provider: "azure" as const,
      authMode: "oidc" as const,
      oidc: true,
      expectedSnippet: "api://AzureADTokenExchange",
    },
    {
      provider: "azure" as const,
      authMode: "token" as const,
      oidc: true,
      expectedSnippet: "az ad sp create-for-rbac",
    },
    {
      provider: "kubernetes" as const,
      authMode: "token" as const,
      oidc: false,
      expectedSnippet: "kubectl -n <app-namespace> create sa kabiro-deployer",
    },
    {
      provider: "cloudflare" as const,
      authMode: "token" as const,
      oidc: false,
      expectedSnippet: undefined,
    },
    {
      provider: "hetzner" as const,
      authMode: "token" as const,
      oidc: false,
      expectedSnippet: undefined,
    },
  ])(
    "providerSupportsOidc & buildProviderSetupSnippet for $provider ($authMode)",
    ({ provider, authMode, oidc, expectedSnippet }) => {
      expect(providerSupportsOidc(provider)).toBe(oidc);
      const guide = buildProviderSetupSnippet({
        provider,
        authMode,
        issuerUrl: "https://kabiro.example.com/api/deploy-oidc",
        subject: "project:demo:target:prod:env:production",
      });
      expect(guide.steps.length).toBeGreaterThanOrEqual(2);
      if (expectedSnippet) {
        expect(guide.snippet).toContain(expectedSnippet);
      } else {
        expect(guide.snippet).toBeUndefined();
        expect(guide.consoleUrl).toMatch(/^https:\/\//);
      }
      expect(Array.isArray(PROVIDER_CONFIG_FIELDS[provider])).toBe(true);
    },
  );
});
