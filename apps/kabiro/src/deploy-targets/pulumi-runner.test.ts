import { describe, expect, test } from "bun:test";
import { createPublicKey, createVerify } from "node:crypto";
import type { DeployTargetView } from "#domain/project/deploy-targets";
import { createKabiroDeployOidcIssuer } from "./oidc";
import { buildLocalRunnerProcessEnv } from "./pulumi-local";
import { buildRunnerShellScript, shellQuote } from "./pulumi-output";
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
    stackConfig: { region: "eu-central-1" },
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
      label: "default Kabiro Garage HTTP S3 backend uses isolated profile (no AWS_* env collision)",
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
      expectStateProfileFile: true,
    },
    {
      label: "dedicated KABIRO_PULUMI_STATE_S3_* overrides general Garage bucket",
      target: sampleTarget(),
      env: {
        KABIRO_PULUMI_STATE_S3_BUCKET: "kabiro-pulumi-state",
        KABIRO_PULUMI_STATE_S3_ENDPOINT: "https://state.internal:9000",
        KABIRO_PULUMI_STATE_S3_ACCESS_KEY_ID: "STATE-key",
        KABIRO_PULUMI_STATE_S3_SECRET_ACCESS_KEY: "state-only-secret",
        KABIRO_OBJECT_S3_BUCKET: "kabiro-main",
        KABIRO_OBJECT_S3_ENDPOINT: "http://main:3900",
      },
      expectedUrlPart: "s3://kabiro-pulumi-state/pulumi-state/",
      expectedDisableSSL: "disableSSL=false",
      expectStateProfileFile: true,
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
      expectStateProfileFile: false,
    },
  ])(
    "resolvePulumiStateBackend handles $label",
    ({ target, env, expectedUrlPart, expectedDisableSSL, expectStateProfileFile }) => {
      const resolved = resolvePulumiStateBackend(
        { projectId: target.projectId, target, runtimeSecret: "test-runtime-secret" },
        env,
      );
      expect(resolved.backendUrl).toContain(expectedUrlPart);
      if (expectedDisableSSL) expect(resolved.backendUrl).toContain(expectedDisableSSL);
      expect(resolved.env["PULUMI_CONFIG_PASSPHRASE"]).toMatch(/^[a-f0-9]{64}$/);
      // Never leak Garage keys into AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY env vars
      expect(resolved.env["AWS_ACCESS_KEY_ID"]).toBeUndefined();
      expect(resolved.env["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
      expect(Boolean(resolved.files["state-aws-credentials"])).toBe(expectStateProfileFile);
      if (expectStateProfileFile) {
        expect(resolved.backendUrl).toContain("profile=kabiro-state");
        expect(resolved.env["AWS_SHARED_CREDENTIALS_FILE"]).toContain("state-aws-credentials");
      }
      expect(resolved.secretsToScrub).toContain(resolved.env["PULUMI_CONFIG_PASSPHRASE"] ?? "");
    },
  );

  test("AWS OIDC target with Garage S3 state backend never collides on AWS_ACCESS_KEY_ID", () => {
    const target = sampleTarget({
      provider: "aws",
      authMode: "oidc",
      oidcRoleArn: "arn:aws:iam::123456789012:role/kabiro-deploy",
      stateBackendMode: "garage",
    });
    const stateBackend = resolvePulumiStateBackend(
      { projectId: target.projectId, target, runtimeSecret: "sec" },
      {
        KABIRO_OBJECT_S3_BUCKET: "kabiro",
        KABIRO_OBJECT_S3_ENDPOINT: "http://garage:3900",
        KABIRO_OBJECT_S3_ACCESS_KEY_ID: "GK-garage-key",
        KABIRO_OBJECT_S3_SECRET_ACCESS_KEY: "GK-garage-secret",
      },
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
        credentials: undefined,
        otelEndpoint: null,
        otelToken: null,
        oidcToken: "header.payload.sig",
      },
      stateBackend,
      secretMountDir: "/run/kabiro-deploy",
    });

    expect(built.env["AWS_ROLE_ARN"]).toBe("arn:aws:iam::123456789012:role/kabiro-deploy");
    expect(built.env["AWS_WEB_IDENTITY_TOKEN_FILE"]).toBe("/run/kabiro-deploy/oidc-token");
    expect(built.env["AWS_ACCESS_KEY_ID"]).toBeUndefined();
    expect(built.env["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
    expect(built.files["state-aws-credentials"]).toContain("[kabiro-state]");
    expect(built.secretsToScrub).toContain("GK-garage-secret");
  });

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
          releaseArtifacts: [
            {
              kind: "image",
              name: "web",
              digest: `sha256:${"b".repeat(64)}`,
              imageRef: `forge.local/kabiro-shop/web@sha256:${"b".repeat(64)}`,
            },
          ],
          registryHost: "forge.local",
          packageOwner: "kabiro-proj",
          registryPullUsername: "fr-auto",
          registryPullToken: "pull-secret-token-999",
          repositoryCloneUrl: "http://forge:3000/kabiro/shop.git",
          credentials: {
            ...(providerToken ? { providerToken } : {}),
            runtimeSecrets: [
              { name: "STRIPE_KEY", value: "sk_live_secret_value" },
              { name: "PATH", value: "/evil/path" },
            ],
          },
          otelEndpoint: "https://kabiro.local/hooks/monitoring/h1/v1/traces",
          otelToken: "otel-secret-token-xyz",
        },
        stateBackend,
        secretMountDir: "/run/kabiro-deploy",
      });

      expect(built.env[expectEnvKey]).toBeTruthy();
      if (expectFile) expect(built.files[expectFile]).toBe(providerToken);
      expect(built.needsOidcProjection).toBe(expectOidc);
      expect(built.env["KABIRO_OTEL_ENDPOINT"]).toContain("/hooks/monitoring/h1/v1/traces");
      expect(built.env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]).toContain("/v1/traces");
      expect(built.env["OTEL_EXPORTER_OTLP_HEADERS"]).toBe(
        "Authorization=Bearer otel-secret-token-xyz",
      );
      expect(built.env["KABIRO_RELEASE_IMAGE"]).toContain("web@sha256:");
      expect(built.env["KABIRO_REGISTRY_HOST"]).toBe("forge.local");
      expect(built.env["REGISTRY_PULL_USERNAME"]).toBe("fr-auto");
      expect(built.env["REGISTRY_PULL_TOKEN"]).toBe("pull-secret-token-999");
      expect(built.secretsToScrub).toContain("pull-secret-token-999");
      expect(built.stackConfigEntries).toEqual([{ key: "region", envVar: "KABIRO_STACK_CFG_0" }]);
      expect(built.secretConfigEntries.some((s) => s.key === "stripe_key")).toBe(true);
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

  test.each([
    {
      label: "pulumi preview --refresh --json with drift and live stack URLs",
      rawLogs: [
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
      ].join("\n"),
      expectedDrift: true,
      expectedSummary: { create: 1, update: 1, replace: 0, delete: 0 },
      expectedNames: ["api", "support"],
      expectedUrls: ["https://shop.example.com"],
    },
    {
      label:
        "real pulumi up --yes --refresh --json (preview JSON followed by NDJSON engine events)",
      rawLogs: [
        "__KABIRO_PULUMI_JSON_BEGIN__",
        JSON.stringify(
          {
            steps: [
              { op: "create", urn: "urn:pulumi:dev::shop::pulumi:pulumi:Stack::shop-dev" },
              {
                op: "create",
                urn: "urn:pulumi:dev::shop::kubernetes:core/v1:ConfigMap::release-meta",
                type: "kubernetes:core/v1:ConfigMap",
              },
            ],
            changeSummary: { create: 2 },
          },
          null,
          2,
        ),
        JSON.stringify({ sequence: 0, preludeEvent: { config: {} } }),
        JSON.stringify({
          sequence: 1,
          resOutputsEvent: {
            metadata: {
              op: "create",
              urn: "urn:pulumi:dev::shop::kubernetes:core/v1:ConfigMap::release-meta",
              type: "kubernetes:core/v1:ConfigMap",
            },
          },
        }),
        JSON.stringify({ sequence: 2, summaryEvent: { result: "succeeded" } }),
        "__KABIRO_PULUMI_JSON_END__",
        "__KABIRO_PULUMI_OUTPUTS_BEGIN__",
        JSON.stringify({ serviceUrl: "https://live.shop.example.com" }),
        "__KABIRO_PULUMI_OUTPUTS_END__",
      ].join("\n"),
      expectedDrift: false,
      expectedSummary: { create: 1, update: 0, replace: 0, delete: 0 },
      expectedNames: ["release-meta"],
      expectedUrls: ["https://live.shop.example.com"],
    },
    {
      label: "pure NDJSON Pulumi engine events without top-level steps block",
      rawLogs: [
        "__KABIRO_PULUMI_JSON_BEGIN__",
        JSON.stringify({ sequence: 0, preludeEvent: {} }),
        JSON.stringify({
          sequence: 1,
          resOutputsEvent: {
            metadata: {
              op: "update",
              urn: "urn:pulumi:dev::shop::aws:ecs/service:Service::worker",
              type: "aws:ecs/service:Service",
              detailedDiff: { desiredCount: {} },
            },
          },
        }),
        "__KABIRO_PULUMI_JSON_END__",
        "__KABIRO_PULUMI_OUTPUTS_BEGIN__",
        "{}",
        "__KABIRO_PULUMI_OUTPUTS_END__",
      ].join("\n"),
      expectedDrift: false,
      expectedSummary: { create: 0, update: 1, replace: 0, delete: 0 },
      expectedNames: ["worker"],
      expectedUrls: [],
    },
  ])(
    "parsePulumiExecutionOutput extracts steps, drift flag, and live URLs from $label",
    ({ rawLogs, expectedDrift, expectedSummary, expectedNames, expectedUrls }) => {
      const parsed = parsePulumiExecutionOutput({ rawLogs });
      expect(parsed.plan.engine).toBe("pulumi");
      expect(parsed.plan.refreshed).toBe(true);
      expect(parsed.plan.driftDetected).toBe(expectedDrift);
      expect(parsed.plan.summary).toEqual(expectedSummary);
      expect(parsed.plan.resources.map((r) => r.name)).toEqual([...expectedNames]);
      expect(parsed.liveUrls).toEqual([...expectedUrls]);
    },
  );

  test("isolated Kubernetes runner uses read-only preview during plan, enforces zero-privilege Pod, and supports async start/poll + uncertain on pod loss", async () => {
    const target = sampleTarget();
    const planManifest = renderDeployRunnerPodResources({
      promotionId: "44444444-4444-4444-8444-444444444444",
      projectId: target.projectId,
      targetId: target.id,
      image:
        "pulumi/pulumi-nodejs:3@sha256:0000000000000000000000000000000000000000000000000000000000000000",
      mode: "plan",
      commitSha: "abcdef12",
      workingDir: "infra",
      stackName: target.stackName,
      repositoryCloneUrl: "http://forge/repo.git",
      env: { PULUMI_BACKEND_URL: "s3://kabiro/state" },
      files: { kubeconfig: "apiVersion: v1" },
      stackConfigEntries: [{ key: "region", envVar: "KABIRO_STACK_CFG_0" }],
      secretConfigEntries: [{ key: "database_url", envVar: "KABIRO_TARGET_SECRET_DATABASE_URL" }],
      needsOidcProjection: false,
    });

    const pod = planManifest.manifests.find((m) => m["kind"] === "Pod") as {
      spec: {
        automountServiceAccountToken: boolean;
        securityContext: { runAsNonRoot: boolean };
        containers: Array<{
          command: string[];
          env: Array<{ name: string; value?: string }>;
          securityContext: { readOnlyRootFilesystem: boolean; allowPrivilegeEscalation: boolean };
        }>;
      };
    };
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.securityContext.runAsNonRoot).toBe(true);
    expect(pod.spec.containers[0]?.securityContext.readOnlyRootFilesystem).toBe(true);
    expect(pod.spec.containers[0]?.securityContext.allowPrivilegeEscalation).toBe(false);
    expect(pod.spec.containers[0]?.env).toContainEqual({
      name: "PULUMI_HOME",
      value: "/home/pulumi/.pulumi",
    });
    const script = pod.spec.containers[0]?.command[2] ?? "";
    expect(script).toContain(`WORKDIR="\${KABIRO_PULUMI_WORKDIR:-/tmp/kabiro-repo}"`);
    expect(script).toContain("pulumi preview --refresh --json");
    expect(script).not.toContain("pulumi refresh --yes");
    expect(script).toContain("file://*) mkdir -p");
    expect(script).toContain("pulumi config set 'region' \"$KABIRO_STACK_CFG_0\"");
    expect(script).toContain(
      "printf '%s' \"$KABIRO_TARGET_SECRET_DATABASE_URL\" | pulumi config set --secret 'database_url'",
    );

    // Simulate async start -> poll (Running) -> poll (Succeeded + Namespace DELETE)
    const calls: Array<{ method: string; path: string }> = [];
    let pollCount = 0;
    const runner = createPulumiDeployRunner({
      runtimeSecret: "test-secret",
      env: {
        KABIRO_PULUMI_RUNNER_IMAGE: "pulumi/pulumi-nodejs:3",
      },
      k8sRequest: async (method, path) => {
        calls.push({ method, path });
        if (method === "POST") return { status: 201, body: "{}" };
        if (method === "GET" && path.includes("/log")) {
          if (pollCount === 1) {
            return {
              status: 200,
              body: "Installing dependencies...\nUsing kube-secret\nUpdating stack...",
            };
          }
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
        if (method === "GET") {
          pollCount += 1;
          return {
            status: 200,
            body: JSON.stringify({ status: { phase: pollCount === 1 ? "Running" : "Succeeded" } }),
          };
        }
        return { status: 200, body: "{}" };
      },
    });

    expect(runner.configured).toBe(true);
    expect(runner.mode).toBe("kubernetes-pod");
    if (!runner.start || !runner.poll) {
      throw new Error("Expected kubernetes-pod runner to implement start() and poll()");
    }

    const started = await runner.start({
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
    expect(started.status).toBe("started");
    if (started.status === "started") {
      const firstPoll = await runner.poll(started.handle, {
        target,
        projectId: target.projectId,
        releaseVersion: "1.5.0",
        secretsToScrub: ["kube-secret"],
      });
      expect(firstPoll.status).toBe("running");
      if (firstPoll.status === "running") {
        expect(firstPoll.phase).toBe("Running");
        expect(firstPoll.logs).toContain("Updating stack...");
        expect(firstPoll.logs).not.toContain("kube-secret");
      }

      const secondPoll = await runner.poll(started.handle, {
        target,
        projectId: target.projectId,
        releaseVersion: "1.5.0",
      });
      expect(secondPoll.status).toBe("ok");
      if (secondPoll.status === "ok") {
        expect(secondPoll.liveUrls).toEqual(["https://web.shop.example.com"]);
        expect(secondPoll.plan.summary.create).toBe(1);
      }
    }
    expect(
      calls.some(
        (c) => c.method === "DELETE" && c.path.startsWith("/api/v1/namespaces/kabiro-deploy-"),
      ),
    ).toBe(true);

    // Simulate vanished pod (404) during apply -> MUST return uncertain (never succeeded!)
    const vanishedRunner = createPulumiDeployRunner({
      runtimeSecret: "test-secret",
      env: { KABIRO_PULUMI_RUNNER_IMAGE: "pulumi/pulumi-nodejs:3" },
      k8sRequest: async (method) => {
        if (method === "POST") return { status: 201, body: "{}" };
        return { status: 404, body: "not found" };
      },
    });
    const vanishedResult = await vanishedRunner.execute({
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
    expect(vanishedResult.status).toBe("uncertain");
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

  test("Kabiro deploy OIDC persists RS256 keys across restarts and retains previous kid on rotation", async () => {
    const storeMap = new Map<string, unknown>();
    const keyStore = {
      configured: true,
      async read(key: string) {
        return storeMap.get(key) as never;
      },
      async create(key: string, value: unknown) {
        storeMap.set(key, value);
      },
    };
    const first = createKabiroDeployOidcIssuer({
      kabiroOrigin: "https://kabiro.example.com",
      keyStore,
    });
    await first.ensureInitialized();
    const firstKid = first.jwksDocument().keys[0]?.["kid"];
    expect(typeof firstKid).toBe("string");

    const restarted = createKabiroDeployOidcIssuer({
      kabiroOrigin: "https://kabiro.example.com",
      keyStore,
    });
    await restarted.ensureInitialized();
    expect(restarted.jwksDocument().keys[0]?.["kid"]).toBe(firstKid);

    const rotated = await restarted.rotateKeys();
    expect(rotated.kid).not.toBe(firstKid);
    const kids = restarted.jwksDocument().keys.map((k) => k["kid"]);
    expect(kids).toEqual([rotated.kid, firstKid]);
  });

  test("GCP Workload Identity Federation materializes external_account JSON referencing mounted OIDC token", () => {
    const envBuild = buildRunnerEnvironment({
      request: {
        mode: "plan",
        promotionId: "77777777-7777-4777-8777-777777777777",
        projectId: "p1",
        projectSlug: "shop",
        target: sampleTarget({
          provider: "gcp",
          authMode: "oidc",
          oidcRoleArn:
            "projects/123456/locations/global/workloadIdentityPools/kabiro/providers/oidc|deployer@shop.iam.gserviceaccount.com",
        }),
        commitSha: "abc1234",
        releaseVersion: "1.0.0",
        repositoryCloneUrl: "http://forge/repo.git",
        credentials: { runtimeSecrets: [] },
        oidcToken: "header.payload.sig",
        otelEndpoint: null,
        otelToken: null,
      },
      stateBackend: {
        backendUrl: "file:///tmp/state",
        env: {},
        files: {},
        secretsToScrub: [],
      },
      secretMountDir: "/run/secrets",
    });

    expect(envBuild.env["GOOGLE_APPLICATION_CREDENTIALS"]).toBe(
      "/run/secrets/gcp-wif-credentials.json",
    );
    expect(envBuild.env["GOOGLE_IMPERSONATE_SERVICE_ACCOUNT"]).toBe(
      "deployer@shop.iam.gserviceaccount.com",
    );
    expect(envBuild.oidcAudience).toBe(
      "//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/kabiro/providers/oidc",
    );
    const wifJson = JSON.parse(envBuild.files["gcp-wif-credentials.json"] ?? "{}") as {
      type: string;
      audience: string;
      credential_source: { file: string };
      service_account_impersonation_url: string;
    };
    expect(wifJson.type).toBe("external_account");
    expect(wifJson.credential_source.file).toBe("/run/secrets/oidc-token");
    expect(wifJson.service_account_impersonation_url).toContain(
      encodeURIComponent("deployer@shop.iam.gserviceaccount.com"),
    );
  });

  test.each([
    { raw: "infra", expected: "'infra'" },
    { raw: "it's-quoted", expected: "'it'\\''s-quoted'" },
    { raw: "$(id)`whoami`$HOME", expected: "'$(id)`whoami`$HOME'" },
    { raw: 'a"b\\c;d|e&f', expected: "'a\"b\\c;d|e&f'" },
  ])("shellQuote and buildRunnerShellScript safely POSIX-quote $raw", ({ raw, expected }) => {
    expect(shellQuote(raw)).toBe(expected);
    const script = buildRunnerShellScript({
      mode: "plan",
      commitSha: raw,
      workingDir: raw,
      stackName: raw,
      stackConfigEntries: [{ key: raw, envVar: "KABIRO_STACK_CFG_0" }],
      secretConfigEntries: [{ key: raw, envVar: "KABIRO_TARGET_SECRET_0" }],
    });
    expect(script).toContain(`WORKDIR="\${KABIRO_PULUMI_WORKDIR:-/tmp/kabiro-repo}"`);
    expect(script).toContain(`git -C "$WORKDIR" fetch --depth 1 -q origin ${expected}`);
    expect(script).toContain(`cd "$WORKDIR"/${expected}`);
    expect(script).toContain(`pulumi stack select ${expected} --create --non-interactive`);
    expect(script).toContain(`pulumi config set ${expected} "$KABIRO_STACK_CFG_0"`);
    expect(script).toContain(`pulumi config set --secret ${expected} --non-interactive`);
  });

  test.each([
    "DATABASE_URL",
    "KABIRO_AUTH_SECRET",
    "KABIRO_ADMIN_PASSWORD",
    "KABIRO_FORGEJO_TOKEN",
    "KABIRO_FORGEJO_ADMIN_TOKEN",
    "KABIRO_MODEL_API_KEY",
    "AWS_SECRET_ACCESS_KEY",
  ])("buildLocalRunnerProcessEnv strips control-plane secret %s from child env", (secretKey) => {
    const childEnv = buildLocalRunnerProcessEnv(
      {
        PATH: "/usr/bin:/bin",
        HOME: "/home/runner",
        TMPDIR: "/tmp/custom",
        HTTPS_PROXY: "http://proxy.internal:8080",
        [secretKey]: "super-secret-control-plane-value",
      },
      { PULUMI_BACKEND_URL: "file:///tmp/state" },
      {
        repositoryCloneUrl: "http://forge/repo.git",
        workdir: "/tmp/kabiro-pulumi-123/repo",
      },
    );
    expect(childEnv[secretKey]).toBeUndefined();
    expect(childEnv["PATH"]).toBe("/usr/bin:/bin");
    expect(childEnv["HOME"]).toBe("/home/runner");
    expect(childEnv["TMPDIR"]).toBe("/tmp/custom");
    expect(childEnv["HTTPS_PROXY"]).toBe("http://proxy.internal:8080");
    expect(childEnv["PULUMI_BACKEND_URL"]).toBe("file:///tmp/state");
    expect(childEnv["KABIRO_REPO_CLONE_URL"]).toBe("http://forge/repo.git");
    expect(childEnv["KABIRO_PULUMI_WORKDIR"]).toBe("/tmp/kabiro-pulumi-123/repo");
  });
});
