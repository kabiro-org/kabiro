import * as D from "./deploy-targets";
import { expect, test } from "bun:test";

const mkPromo = (
  engine: "synthesized" | "pulumi",
  executionMode: "preview" | "kubernetes-pod",
) => ({
  state: "plan_ready" as const,
  executionMode,
  planHash: "a".repeat(64),
  plan: {
    engine,
    refreshed: engine === "pulumi",
    driftDetected: false,
    resources: [],
    summary: { create: 1, update: 0, replace: 0, delete: 0 },
    outputs: {},
    urls: [],
  },
});

test("deploy targets approval, validation, promotions, plans, starter files, and guides", () => {
  const app = [
    ["production", true, false, false],
    ["production", false, true, true],
    ["staging", true, false, true],
    ["development", true, false, true],
    ["staging", false, false, false],
  ] as const;
  for (const [e, develop, manage, want] of app)
    expect(D.canApproveDeployTarget(e, { develop, manage })).toBe(want);

  const valid = D.deployTargetSaveInput.parse({
    name: "Prod EU",
    provider: "kubernetes",
    environment: "production",
    authMode: "token",
    runtimeSecrets: [{ name: "SLACK_BOT_TOKEN", value: "xoxb" }],
    removeSecretKeys: ["OLD_KEY"],
  });
  expect([valid.workingDir, valid.removeSecretKeys]).toEqual(["infra", ["OLD_KEY"]]);
  expect(D.deployPromotionState.parse("cancelled")).toBe("cancelled");

  const ok = (o: Record<string, unknown>) =>
    D.deployTargetSaveInput.safeParse({ name: "T", provider: "aws", environment: "staging", ...o })
      .success;
  expect(ok({ stateBackendUrl: "ftp://invalid" })).toBe(false);
  for (const provider of ["hetzner", "cloudflare", "kubernetes"])
    expect(ok({ provider, authMode: "oidc" })).toBe(false);
  for (const workingDir of ["infra", "infra/prod-eu", "deploy_v1.2/k8s", "."])
    expect(ok({ workingDir })).toBe(true);
  const badDirs = [
    "../escape",
    "infra/../secret",
    "/etc/passwd",
    "",
    "infra;rm -rf /",
    "infra$(id)",
    "infra`id`",
    'infra" && id',
    "infra' && id",
    "infra | cat",
    "infra\nid",
    "infra with space",
  ];
  for (const workingDir of badDirs) expect(ok({ workingDir })).toBe(false);

  const promos = [
    ["synthesized", "preview", true, true, false],
    ["pulumi", "kubernetes-pod", false, false, false],
    ["pulumi", "kubernetes-pod", true, false, true],
  ] as const;
  for (const [eng, mode, runner, dry, can] of promos) {
    const p = mkPromo(eng, mode);
    expect([D.isDryRunPromotion(p), D.canApplyPromotion(p, runner)]).toEqual([dry, can]);
  }

  const res = [
    { urn: "urn:a", type: "k8s:Deployment", name: "api", action: "update" as const },
    { urn: "urn:b", type: "mastra:Agent", name: "support", action: "create" as const },
  ];
  const sum = D.summarizeDeployPlan(res);
  expect(sum).toEqual({ create: 1, update: 1, replace: 0, delete: 0 });
  const pay = {
    targetId: "t1",
    releaseVersion: "1.2.0",
    commitSha: "abc1234",
    plan: {
      engine: "pulumi" as const,
      refreshed: true,
      driftDetected: false,
      resources: res,
      summary: sum,
      outputs: {},
      urls: [],
    },
  };
  const h = D.canonicalDeployPlanPayload(pay);
  expect([h === D.canonicalDeployPlanPayload(pay), h.includes("k8s:Deployment")]).toEqual([
    true,
    true,
  ]);

  const files = D.generatePulumiStarterFiles({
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
  const idx = files[2]?.content ?? "";
  for (const k of "KABIRO_OTEL_ENDPOINT KABIRO_ENVIRONMENT KABIRO_RELEASE_IMAGE OTEL_EXPORTER_OTLP_HEADERS".split(
    " ",
  ))
    expect(idx).toContain(k);
  expect(idx).not.toContain("KABIRO_DEPLOY_ENV");

  const sha = "a".repeat(64);
  const env = D.buildReleaseArtifactEnv([
    {
      kind: "image",
      name: "web-api",
      digest: `sha256:${sha}`,
      imageRef: `forge.example.com/s/web-api@sha256:${sha}`,
    },
  ]);
  expect(env["KABIRO_RELEASE_IMAGE"]).toContain("web-api@sha256:");
  expect(env["KABIRO_RELEASE_IMAGE_WEB_API"]).toBe(env["KABIRO_RELEASE_IMAGE"]);
  expect(env["KABIRO_RELEASE_ARTIFACTS_JSON"]).toContain("web-api");

  const guides = [
    ["aws", "oidc", true, "sts:AssumeRoleWithWebIdentity"],
    ["aws", "token", true, "aws iam create-access-key"],
    ["gcp", "oidc", true, "workload-identity-pools"],
    ["gcp", "token", true, "gcloud iam service-accounts keys create"],
    ["azure", "oidc", true, "api://AzureADTokenExchange"],
    ["azure", "token", true, "az ad sp create-for-rbac"],
    ["kubernetes", "token", false, "kubectl -n <app-namespace> create sa kabiro-deployer"],
    ["cloudflare", "token", false, undefined],
    ["hetzner", "token", false, undefined],
  ] as const;
  for (const [provider, authMode, oidc, snip] of guides) {
    expect(D.providerSupportsOidc(provider)).toBe(oidc);
    const g = D.buildProviderSetupSnippet({
      provider,
      authMode,
      issuerUrl: "https://kabiro.example.com/api/deploy-oidc",
      subject: "project:d:target:p:env:prod",
    });
    expect(g.steps.length).toBeGreaterThanOrEqual(2);
    if (snip) expect(g.snippet).toContain(snip);
    else expect([g.snippet, /^https:\/\//.test(g.consoleUrl ?? "")]).toEqual([undefined, true]);
    expect(Array.isArray(D.PROVIDER_CONFIG_FIELDS[provider])).toBe(true);
  }
});
