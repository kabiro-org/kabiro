import { describe, expect, test } from "bun:test";
import { createPublicKey, createVerify } from "node:crypto";
import type { DeployTargetView } from "#domain/project/deploy-targets";
import { createKabiroDeployOidcIssuer } from "./oidc";
import {
  buildRunnerEnvironment,
  createPulumiDeployRunner,
  parsePulumiExecutionOutput,
  renderDeployRunnerPodResources,
  resolvePulumiStateBackend,
  scrubRunnerLogs,
} from "./pulumi-runner";

function sampleTarget(overrides: Partial<DeployTargetView> = {}): DeployTargetView {
  const now = new Date().toISOString();
  return {
    id: "11111111-1111-4111-8111-111111111111",
    projectId: "22222222-2222-4222-8222-222222222222",
    name: "Production EU",
    slug: "production-eu",
    provider: "kubernetes",
    environment: "production",
    stackName: "production-eu-production",
    workingDir: "infra",
    authMode: "token",
    oidcRoleArn: null,
    hasProviderSecret: true,
    secretKeys: ["DATABASE_URL"],
    stateBackendMode: "garage",
    stateBackendUrl: null,
    externalSecretRefs: [],
    lastReleaseVersion: null,
    lastCommitSha: null,
    lastDeployedAt: null,
    liveUrls: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("Pulumi deploy runner", () => {
  test.each([
    {
      label: "default Kabiro Garage HTTP S3 backend",
      target: sampleTarget(),
      env: {
        KABIRO_OBJECT_S3_BUCKET: "kabiro",
        KABIRO_OBJECT_S3_ENDPOINT: "http://kabiro-objects.kabiro-local.svc:3900",
        KABIRO_OBJECT_S3_REGION: "garage",
        KABIRO_OBJECT_S3_ACCESS_KEY_ID: "GK-test-key",
        KABIRO_OBJECT_S3_SECRET_ACCESS_KEY: "super-secret-garage-key",
      },
      expectedUrlPart: "s3://kabiro/pulumi-state/22222222-2222-4222-8222-222222222222/",
      expectedDisableSSL: "disableSSL=true",
      expectGarageKeyInEnv: true,
    },
    {
      label: "external S3 backend under Advanced",
      target: sampleTarget({
        stateBackendMode: "external",
        stateBackendUrl: "s3://corp-infra-state/kabiro",
      }),
      env: {
        KABIRO_OBJECT_S3_BUCKET: "kabiro",
        KABIRO_OBJECT_S3_ENDPOINT: "http://kabiro-objects.kabiro-local.svc:3900",
        KABIRO_OBJECT_S3_ACCESS_KEY_ID: "GK-test-key",
        KABIRO_OBJECT_S3_SECRET_ACCESS_KEY: "super-secret-garage-key",
      },
      expectedUrlPart: "s3://corp-infra-state/kabiro",
      expectedDisableSSL: "",
      expectGarageKeyInEnv: false,
    },
  ])(
    "resolvePulumiStateBackend handles $label",
    ({ target, env, expectedUrlPart, expectedDisableSSL, expectGarageKeyInEnv }) => {
      const resolved = resolvePulumiStateBackend(
        { projectId: target.projectId, target, runtimeSecret: "test-runtime-secret" },
        env,
      );
      expect(resolved.backendUrl).toContain(expectedUrlPart);
      if (expectedDisableSSL) expect(resolved.backendUrl).toContain(expectedDisableSSL);
      expect(resolved.env["PULUMI_CONFIG_PASSPHRASE"]).toMatch(/^[a-f0-9]{64}$/);
      expect(Boolean(resolved.env["AWS_SECRET_ACCESS_KEY"])).toBe(expectGarageKeyInEnv);
      expect(resolved.secretsToScrub).toContain(resolved.env["PULUMI_CONFIG_PASSPHRASE"] ?? "");
    },
  );

  test.each([
    {
      label: "kubernetes kubeconfig mounted as file",
      target: sampleTarget({ provider: "kubernetes", authMode: "token" }),
      providerToken: "apiVersion: v1\nkind: Config",
      expectFile: "kubeconfig",
      expectEnvKey: "KUBECONFIG",
      expectOidc: false,
    },
    {
      label: "cloudflare API token env var",
      target: sampleTarget({ provider: "cloudflare", authMode: "token" }),
      providerToken: "cf-token-secret-12345",
      expectFile: null,
      expectEnvKey: "CLOUDFLARE_API_TOKEN",
      expectOidc: false,
    },
    {
      label: "aws OIDC projected token",
      target: sampleTarget({
        provider: "aws",
        authMode: "oidc",
        oidcRoleArn: "arn:aws:iam::123456789012:role/kabiro-deploy",
      }),
      providerToken: undefined,
      expectFile: null,
      expectEnvKey: "AWS_ROLE_ARN",
      expectOidc: true,
    },
    {
      label: "gcp credentials JSON file",
      target: sampleTarget({ provider: "gcp", authMode: "token" }),
      providerToken: '{"type":"service_account","project_id":"demo"}',
      expectFile: "gcp-credentials.json",
      expectEnvKey: "GOOGLE_APPLICATION_CREDENTIALS",
      expectOidc: false,
    },
  ])(
    "buildRunnerEnvironment materializes $label and protects reserved env keys",
    ({ target, providerToken, expectFile, expectEnvKey, expectOidc }) => {
      const stateBackend = resolvePulumiStateBackend(
        { projectId: target.projectId, target, runtimeSecret: "sec" },
        {},
      );
      const built = buildRunnerEnvironment({
        request: {
          mode: "plan",
          promotionId: "33333333-3333-4333-8333-333333333333",
          projectId: target.projectId,
          projectSlug: "shop",
          target,
          commitSha: "abcdef123456",
          releaseVersion: "1.4.0",
          repositoryCloneUrl: "http://forge:3000/kabiro/shop.git",
          credentials: {
            ...(providerToken ? { providerToken } : {}),
            runtimeSecrets: [
              { name: "STRIPE_KEY", value: "sk_live_secret_value" },
              { name: "PATH", value: "/evil/path" },
            ],
          },
          otelEndpoint: "https://kabiro.local/api/monitoring/hooks/h1/otlp/v1/traces",
          otelToken: "otel-secret-token-xyz",
        },
        stateBackend,
        secretMountDir: "/run/kabiro-deploy",
      });

      expect(built.env[expectEnvKey]).toBeTruthy();
      if (expectFile) expect(built.files[expectFile]).toBe(providerToken);
      expect(built.needsOidcProjection).toBe(expectOidc);
      expect(built.env["KABIRO_OTEL_ENDPOINT"]).toContain("/otlp/v1/traces");
      expect(built.env["KABIRO_TARGET_SECRET_STRIPE_KEY"]).toBe("sk_live_secret_value");
      expect(built.env["PATH"]).toBeUndefined();
      expect(built.secretsToScrub).toContain("sk_live_secret_value");
      expect(built.secretsToScrub).toContain("otel-secret-token-xyz");
    },
  );

  test("scrubRunnerLogs redacts embedded URL creds, bearer tokens, and raw secrets", () => {
    const raw =
      "Cloning https://kabiro:forge-pass-99@forge.local/app.git\nAuthorization: Bearer eyJhbGciOi.secret.token\nUsing sk_live_9876543210";
    const scrubbed = scrubRunnerLogs(raw, ["sk_live_9876543210"]);
    expect(scrubbed).not.toContain("forge-pass-99");
    expect(scrubbed).not.toContain("eyJhbGciOi.secret.token");
    expect(scrubbed).not.toContain("sk_live_9876543210");
    expect(scrubbed).toContain("[redacted]");
  });

  test("parsePulumiExecutionOutput extracts steps, drift flag, and live stack URLs", () => {
    const rawLogs = [
      "__KABIRO_PULUMI_REFRESH_BEGIN__",
      JSON.stringify({ changeSummary: { update: 1, same: 2 } }),
      "__KABIRO_PULUMI_REFRESH_END__",
      "__KABIRO_PULUMI_JSON_BEGIN__",
      JSON.stringify({
        steps: [
          { op: "same", urn: "urn:pulumi:prod::shop::pulumi:pulumi:Stack::shop-prod" },
          {
            op: "create",
            urn: "urn:pulumi:prod::shop::kubernetes:apps/v1:Deployment::api",
            type: "kubernetes:apps/v1:Deployment",
          },
          {
            op: "update",
            urn: "urn:pulumi:prod::shop::mastra:Agent::support",
            type: "mastra:Agent",
            diffReasons: ["instructions"],
          },
        ],
      }),
      "__KABIRO_PULUMI_JSON_END__",
      "__KABIRO_PULUMI_OUTPUTS_BEGIN__",
      JSON.stringify({ liveUrl: "https://shop.example.com", replicas: 2 }),
      "__KABIRO_PULUMI_OUTPUTS_END__",
    ].join("\n");

    const parsed = parsePulumiExecutionOutput({ rawLogs });
    expect(parsed.plan.engine).toBe("pulumi");
    expect(parsed.plan.driftDetected).toBe(true);
    expect(parsed.plan.summary).toEqual({ create: 1, update: 1, replace: 0, delete: 0 });
    expect(parsed.plan.resources.map((r) => r.name)).toEqual(["api", "support"]);
    expect(parsed.liveUrls).toEqual(["https://shop.example.com"]);
  });

  test("isolated Kubernetes runner enforces zero-privilege Pod, cleans up namespace, and marks apply timeout as uncertain", async () => {
    const target = sampleTarget();
    const manifest = renderDeployRunnerPodResources({
      promotionId: "44444444-4444-4444-8444-444444444444",
      projectId: target.projectId,
      targetId: target.id,
      image:
        "pulumi/pulumi-nodejs:3@sha256:0000000000000000000000000000000000000000000000000000000000000000",
      mode: "apply",
      commitSha: "abcdef12",
      workingDir: "infra",
      stackName: target.stackName,
      repositoryCloneUrl: "http://forge/repo.git",
      env: { PULUMI_BACKEND_URL: "s3://kabiro/state" },
      files: { kubeconfig: "apiVersion: v1" },
      needsOidcProjection: false,
    });

    const pod = manifest.manifests.find((m) => m["kind"] === "Pod") as {
      spec: {
        automountServiceAccountToken: boolean;
        securityContext: { runAsNonRoot: boolean };
        containers: Array<{
          securityContext: { readOnlyRootFilesystem: boolean; allowPrivilegeEscalation: boolean };
        }>;
      };
    };
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.securityContext.runAsNonRoot).toBe(true);
    expect(pod.spec.containers[0]?.securityContext.readOnlyRootFilesystem).toBe(true);
    expect(pod.spec.containers[0]?.securityContext.allowPrivilegeEscalation).toBe(false);

    // Simulate a successful isolated Pod run + verify Namespace DELETE cleanup
    const calls: Array<{ method: string; path: string }> = [];
    const runner = createPulumiDeployRunner({
      runtimeSecret: "test-secret",
      env: {
        KABIRO_PULUMI_RUNNER_IMAGE: "pulumi/pulumi-nodejs:3",
      },
      k8sRequest: async (method, path) => {
        calls.push({ method, path });
        if (method === "POST") return { status: 201, body: "{}" };
        if (method === "GET" && path.endsWith("/log")) {
          return {
            status: 200,
            body: [
              "__KABIRO_PULUMI_JSON_BEGIN__",
              JSON.stringify({
                steps: [
                  {
                    op: "create",
                    urn: "urn:pulumi:prod::shop::kubernetes:apps/v1:Deployment::web",
                    type: "kubernetes:apps/v1:Deployment",
                  },
                ],
              }),
              "__KABIRO_PULUMI_JSON_END__",
              "__KABIRO_PULUMI_OUTPUTS_BEGIN__",
              JSON.stringify({ url: "https://web.shop.example.com" }),
              "__KABIRO_PULUMI_OUTPUTS_END__",
            ].join("\n"),
          };
        }
        if (method === "GET")
          return { status: 200, body: JSON.stringify({ status: { phase: "Succeeded" } }) };
        return { status: 200, body: "{}" };
      },
    });

    expect(runner.configured).toBe(true);
    expect(runner.mode).toBe("kubernetes-pod");

    const okResult = await runner.execute({
      mode: "apply",
      promotionId: "55555555-5555-4555-8555-555555555555",
      projectId: target.projectId,
      projectSlug: "shop",
      target,
      commitSha: "abcdef12",
      releaseVersion: "1.5.0",
      repositoryCloneUrl: "http://forge/repo.git",
      credentials: { providerToken: "kube-secret", runtimeSecrets: [] },
      otelEndpoint: null,
      otelToken: null,
    });
    expect(okResult.status).toBe("ok");
    if (okResult.status === "ok") {
      expect(okResult.liveUrls).toEqual(["https://web.shop.example.com"]);
      expect(okResult.plan.summary.create).toBe(1);
    }
    expect(
      calls.some(
        (c) => c.method === "DELETE" && c.path.startsWith("/api/v1/namespaces/kabiro-deploy-"),
      ),
    ).toBe(true);

    // Simulate lost Kubernetes contact during apply -> MUST return uncertain (never succeeded!)
    const uncertainRunner = createPulumiDeployRunner({
      runtimeSecret: "test-secret",
      env: { KABIRO_PULUMI_RUNNER_IMAGE: "pulumi/pulumi-nodejs:3" },
      k8sRequest: async (method, path) => {
        if (method === "POST") return { status: 201, body: "{}" };
        if (method === "DELETE") return { status: 200, body: "{}" };
        throw new Error(`network lost on ${path}`);
      },
    });
    const uncertainResult = await uncertainRunner.execute({
      mode: "apply",
      promotionId: "66666666-6666-4666-8666-666666666666",
      projectId: target.projectId,
      projectSlug: "shop",
      target,
      commitSha: "abcdef12",
      releaseVersion: "1.5.0",
      repositoryCloneUrl: "http://forge/repo.git",
      credentials: undefined,
      otelEndpoint: null,
      otelToken: null,
    });
    expect(uncertainResult.status).toBe("uncertain");
  });

  test("Kabiro deploy OIDC issuer publishes valid discovery + JWKS and mints verifiable RS256 runner JWTs", () => {
    const issuer = createKabiroDeployOidcIssuer({ kabiroOrigin: "https://kabiro.example.com" });
    expect(issuer.publicHttpsReady).toBe(true);
    const discovery = issuer.discoveryDocument();
    expect(discovery.issuer).toBe("https://kabiro.example.com/api/deploy-oidc");
    expect(discovery.jwks_uri).toBe("https://kabiro.example.com/api/deploy-oidc/jwks.json");

    const jwks = issuer.jwksDocument();
    const jwk = jwks.keys[0];
    expect(jwk?.["alg"]).toBe("RS256");

    const subject = issuer.subjectForTarget({
      projectSlug: "shop",
      targetSlug: "prod-eu",
      environment: "production",
    });
    const jwt = issuer.mintRunnerToken({
      subject,
      audience: "sts.amazonaws.com",
      projectId: "p1",
      targetId: "t1",
      environment: "production",
    });
    const [headB64, bodyB64, sigB64] = jwt.split(".");
    expect(headB64 && bodyB64 && sigB64).toBeTruthy();

    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${headB64}.${bodyB64}`);
    verifier.end();
    const pubKey = createPublicKey({ key: jwk as unknown as JsonWebKey, format: "jwk" });
    expect(verifier.verify(pubKey, Buffer.from(sigB64 ?? "", "base64url"))).toBe(true);

    const claims = JSON.parse(Buffer.from(bodyB64 ?? "", "base64url").toString("utf8")) as {
      sub: string;
      aud: string;
      iss: string;
    };
    expect(claims.sub).toBe("project:shop:target:prod-eu:env:production");
    expect(claims.aud).toBe("sts.amazonaws.com");
    expect(claims.iss).toBe("https://kabiro.example.com/api/deploy-oidc");
  });
});
