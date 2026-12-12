import { describe, expect, test } from "bun:test";
import { createPublicKey, createVerify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { DeployTargetView } from "#domain/deploy-targets";
import { createOpenBaoKV } from "../../platform/secrets/openbao";
import {
  createKabiroDeployOidcIssuer,
  createOpenBaoDeployOidcKeyStore,
  createOpenBaoDeployTargetSecrets,
} from "./oidc";
import { buildRunnerShellScript, shellQuote } from "./pulumi-output";
import {
  buildLocalRunnerProcessEnv,
  buildRunnerEnvironment,
  createPulumiDeployRunner,
  parseDeployRunnerNodeSelector,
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

function makeDeployRequest(
  overrides: Partial<Parameters<typeof buildRunnerEnvironment>[0]["request"]> = {},
): Parameters<typeof buildRunnerEnvironment>[0]["request"] {
  const target = overrides.target ?? sampleTarget();
  return {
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
    ...overrides,
  };
}

describe("Pulumi deploy runner", () => {
  test.each([
    [
      "default Garage S3 backend",
      sampleTarget(),
      {
        KABIRO_OBJECT_S3_BUCKET: "kabiro",
        KABIRO_OBJECT_S3_ENDPOINT: "http://kabiro-objects.kabiro-local.svc:3900",
        KABIRO_OBJECT_S3_REGION: "garage",
        KABIRO_OBJECT_S3_ACCESS_KEY_ID: "GK-test-key",
        KABIRO_OBJECT_S3_SECRET_ACCESS_KEY: "super-secret-garage-key",
      },
      "s3://kabiro/pulumi-state/22222222-2222-4222-8222-222222222222/",
      "disableSSL=true",
      true,
    ],
    [
      "dedicated PULUMI_STATE_S3 override",
      sampleTarget(),
      {
        KABIRO_PULUMI_STATE_S3_BUCKET: "kabiro-pulumi-state",
        KABIRO_PULUMI_STATE_S3_ENDPOINT: "https://state.internal:9000",
        KABIRO_PULUMI_STATE_S3_ACCESS_KEY_ID: "STATE-key",
        KABIRO_PULUMI_STATE_S3_SECRET_ACCESS_KEY: "state-only-secret",
        KABIRO_OBJECT_S3_BUCKET: "kabiro-main",
        KABIRO_OBJECT_S3_ENDPOINT: "http://main:3900",
      },
      "s3://kabiro-pulumi-state/pulumi-state/",
      "disableSSL=false",
      true,
    ],
    [
      "external S3 backend",
      sampleTarget({
        stateBackendMode: "external",
        stateBackendUrl: "s3://corp-infra-state/kabiro",
      }),
      {
        KABIRO_OBJECT_S3_BUCKET: "kabiro",
        KABIRO_OBJECT_S3_ENDPOINT: "http://kabiro-objects.kabiro-local.svc:3900",
        KABIRO_OBJECT_S3_ACCESS_KEY_ID: "GK-test-key",
        KABIRO_OBJECT_S3_SECRET_ACCESS_KEY: "super-secret-garage-key",
      },
      "s3://corp-infra-state/kabiro",
      "",
      false,
    ],
  ] as const)(
    "resolvePulumiStateBackend: %s",
    (_label, target, env, expectedUrlPart, expectedDisableSSL, expectProfileFile) => {
      const resolved = resolvePulumiStateBackend(
        { projectId: target.projectId, target, runtimeSecret: "test-runtime-secret" },
        env,
      );
      expect(resolved.backendUrl).toContain(expectedUrlPart);
      if (expectedDisableSSL) expect(resolved.backendUrl).toContain(expectedDisableSSL);
      expect(resolved.env["PULUMI_CONFIG_PASSPHRASE"]).toMatch(/^[a-f0-9]{64}$/);
      expect(resolved.env["AWS_ACCESS_KEY_ID"]).toBeUndefined();
      expect(resolved.env["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
      expect(Boolean(resolved.files["state-aws-credentials"])).toBe(expectProfileFile);
      if (expectProfileFile) {
        expect(resolved.backendUrl).toContain("profile=kabiro-state");
        expect(resolved.env["AWS_SHARED_CREDENTIALS_FILE"]).toContain("state-aws-credentials");
      }
      expect(resolved.secretsToScrub).toContain(resolved.env["PULUMI_CONFIG_PASSPHRASE"] ?? "");
    },
  );

  test.each([
    [
      "kubernetes",
      "token",
      undefined,
      "apiVersion: v1\nkind: Config",
      "kubeconfig",
      "KUBECONFIG",
      false,
    ],
    [
      "cloudflare",
      "token",
      undefined,
      "cf-token-secret-12345",
      null,
      "CLOUDFLARE_API_TOKEN",
      false,
    ],
    [
      "aws",
      "oidc",
      "arn:aws:iam::123456789012:role/kabiro-deploy",
      undefined,
      null,
      "AWS_ROLE_ARN",
      true,
    ],
    [
      "gcp",
      "token",
      undefined,
      '{"type":"service_account","project_id":"demo"}',
      "gcp-credentials.json",
      "GOOGLE_APPLICATION_CREDENTIALS",
      false,
    ],
  ] as const)(
    "buildRunnerEnvironment materializes %s (%s) credentials and protects reserved keys",
    (provider, authMode, oidcRoleArn, providerToken, expectFile, expectEnvKey, expectOidc) => {
      const target = sampleTarget({ provider, authMode, oidcRoleArn: oidcRoleArn ?? null });
      const stateBackend = resolvePulumiStateBackend(
        { projectId: target.projectId, target, runtimeSecret: "sec" },
        {},
      );
      const built = buildRunnerEnvironment({
        request: makeDeployRequest({
          target,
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
          credentials: {
            ...(providerToken ? { providerToken } : {}),
            runtimeSecrets: [
              { name: "STRIPE_KEY", value: "sk_live_secret_value" },
              { name: "PATH", value: "/evil/path" },
            ],
          },
          otelEndpoint: "https://kabiro.local/hooks/monitoring/h1/v1/traces",
          otelToken: "otel-secret-token-xyz",
        }),
        stateBackend,
        secretMountDir: "/run/kabiro-deploy",
      });
      expect(built.env[expectEnvKey]).toBeTruthy();
      if (expectFile) expect(built.files[expectFile]).toBe(providerToken);
      expect(built.needsOidcProjection).toBe(expectOidc);
      expect(built.env).toMatchObject({
        OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer otel-secret-token-xyz",
        KABIRO_REGISTRY_HOST: "forge.local",
        REGISTRY_PULL_USERNAME: "fr-auto",
        REGISTRY_PULL_TOKEN: "pull-secret-token-999",
        KABIRO_TARGET_SECRET_STRIPE_KEY: "sk_live_secret_value",
      });
      expect(built.env["KABIRO_OTEL_ENDPOINT"]).toContain("/hooks/monitoring/h1/v1/traces");
      expect(built.env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]).toContain("/v1/traces");
      expect(built.env["KABIRO_RELEASE_IMAGE"]).toContain("web@sha256:");
      expect(built.env["PATH"]).toBeUndefined();
      expect(built.stackConfigEntries).toEqual([{ key: "region", envVar: "KABIRO_STACK_CFG_0" }]);
      expect(built.secretConfigEntries.some((s) => s.key === "stripe_key")).toBe(true);
      for (const secret of [
        "pull-secret-token-999",
        "sk_live_secret_value",
        "otel-secret-token-xyz",
      ])
        expect(built.secretsToScrub).toContain(secret);
    },
  );

  test("AWS OIDC + Garage S3 isolation, GCP WIF external_account, and log scrubbing", () => {
    const awsTarget = sampleTarget({
      provider: "aws",
      authMode: "oidc",
      oidcRoleArn: "arn:aws:iam::123456789012:role/kabiro-deploy",
    });
    const awsBuilt = buildRunnerEnvironment({
      request: makeDeployRequest({ target: awsTarget, oidcToken: "header.payload.sig" }),
      stateBackend: resolvePulumiStateBackend(
        { projectId: awsTarget.projectId, target: awsTarget, runtimeSecret: "sec" },
        {
          KABIRO_OBJECT_S3_BUCKET: "kabiro",
          KABIRO_OBJECT_S3_ENDPOINT: "http://garage:3900",
          KABIRO_OBJECT_S3_ACCESS_KEY_ID: "GK-garage-key",
          KABIRO_OBJECT_S3_SECRET_ACCESS_KEY: "GK-garage-secret",
        },
      ),
      secretMountDir: "/run/kabiro-deploy",
    });
    expect(awsBuilt.env["AWS_ROLE_ARN"]).toBe("arn:aws:iam::123456789012:role/kabiro-deploy");
    expect(awsBuilt.env["AWS_WEB_IDENTITY_TOKEN_FILE"]).toBe("/run/kabiro-deploy/oidc-token");
    expect(awsBuilt.env["AWS_ACCESS_KEY_ID"]).toBeUndefined();
    expect(awsBuilt.env["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
    expect(awsBuilt.files["state-aws-credentials"]).toContain("[kabiro-state]");
    expect(awsBuilt.secretsToScrub).toContain("GK-garage-secret");

    const gcpBuilt = buildRunnerEnvironment({
      request: makeDeployRequest({
        promotionId: "77777777-7777-4777-8777-777777777777",
        projectId: "p1",
        target: sampleTarget({
          provider: "gcp",
          authMode: "oidc",
          oidcRoleArn:
            "projects/123456/locations/global/workloadIdentityPools/kabiro/providers/oidc|deployer@shop.iam.gserviceaccount.com",
        }),
        credentials: { runtimeSecrets: [] },
        oidcToken: "header.payload.sig",
      }),
      stateBackend: { backendUrl: "file:///tmp/state", env: {}, files: {}, secretsToScrub: [] },
      secretMountDir: "/run/secrets",
    });
    expect(gcpBuilt.env["GOOGLE_APPLICATION_CREDENTIALS"]).toBe(
      "/run/secrets/gcp-wif-credentials.json",
    );
    expect(gcpBuilt.env["GOOGLE_IMPERSONATE_SERVICE_ACCOUNT"]).toBe(
      "deployer@shop.iam.gserviceaccount.com",
    );
    expect(gcpBuilt.oidcAudience).toBe(
      "//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/kabiro/providers/oidc",
    );
    const wif = JSON.parse(gcpBuilt.files["gcp-wif-credentials.json"] ?? "{}") as {
      type: string;
      credential_source: { file: string };
      service_account_impersonation_url: string;
    };
    expect(wif.type).toBe("external_account");
    expect(wif.credential_source.file).toBe("/run/secrets/oidc-token");
    expect(wif.service_account_impersonation_url).toContain(
      encodeURIComponent("deployer@shop.iam.gserviceaccount.com"),
    );

    const scrubbed = scrubRunnerLogs(
      "Cloning https://kabiro:forge-pass-99@forge.local/app.git\nAuthorization: Bearer eyJhbGciOi.secret.token\nUsing sk_live_9876543210",
      ["sk_live_9876543210"],
    );
    for (const secret of ["forge-pass-99", "eyJhbGciOi.secret.token", "sk_live_9876543210"])
      expect(scrubbed).not.toContain(secret);
    expect(scrubbed).toContain("[redacted]");
  });

  test.each([
    [
      "preview --refresh --json with drift & URLs",
      [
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
      true,
      { create: 1, update: 1, replace: 0, delete: 0 },
      ["api", "support"],
      ["https://shop.example.com"],
    ],
    [
      "up --yes --refresh --json with NDJSON events",
      [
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
      false,
      { create: 1, update: 0, replace: 0, delete: 0 },
      ["release-meta"],
      ["https://live.shop.example.com"],
    ],
    [
      "pure NDJSON engine events",
      [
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
      false,
      { create: 0, update: 1, replace: 0, delete: 0 },
      ["worker"],
      [],
    ],
  ] as const)(
    "parsePulumiExecutionOutput: %s",
    (_label, rawLogs, driftDetected, summary, names, liveUrls) => {
      const parsed = parsePulumiExecutionOutput({ rawLogs });
      expect(parsed.plan).toMatchObject({
        engine: "pulumi",
        refreshed: true,
        driftDetected,
        summary,
      });
      expect(parsed.plan.resources.map((r) => r.name)).toEqual([...names]);
      expect(parsed.liveUrls).toEqual([...liveUrls]);
    },
  );

  test("Kubernetes runner enforces zero-privilege Pod, async start/poll lifecycle, and uncertain on vanished pod", async () => {
    const target = sampleTarget();
    const manifest = renderDeployRunnerPodResources({
      promotionId: "44444444-4444-4444-8444-444444444444",
      projectId: target.projectId,
      targetId: target.id,
      image: `pulumi/pulumi-nodejs:3@sha256:${"0".repeat(64)}`,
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
      releaseNamespace: "kabiro-prod",
      releaseInstance: "portable",
    });
    const nsManifest = manifest.manifests.find((m) => m["kind"] === "Namespace") as {
      metadata: { labels: Record<string, string> };
    };
    expect(nsManifest.metadata.labels["app.kubernetes.io/managed-by"]).toBeUndefined();
    expect(nsManifest.metadata.labels["kabiro.dev/ephemeral-runner"]).toBe("pulumi");

    const netpolIndex = manifest.manifests.findIndex((m) => m["kind"] === "NetworkPolicy");
    const podIndex = manifest.manifests.findIndex((m) => m["kind"] === "Pod");
    expect(netpolIndex).toBeGreaterThan(0);
    expect(netpolIndex).toBeLessThan(podIndex);
    const netpol = manifest.manifests[netpolIndex] as {
      apiVersion: string;
      spec: {
        policyTypes: string[];
        ingress: unknown[];
        egress: Array<{
          ports?: Array<{ protocol: string; port: number }>;
          to?: Array<{
            ipBlock?: { cidr: string; except?: string[] };
            namespaceSelector?: { matchLabels?: Record<string, string> };
            podSelector?: { matchLabels?: Record<string, string> };
          }>;
        }>;
      };
    };
    expect(netpol.apiVersion).toBe("networking.k8s.io/v1");
    expect(netpol.spec.policyTypes).toEqual(["Ingress", "Egress"]);
    expect(netpol.spec.ingress).toEqual([]);
    expect(netpol.spec.egress).toHaveLength(4);
    expect(netpol.spec.egress[0]?.ports).toEqual([
      { protocol: "UDP", port: 53 },
      { protocol: "TCP", port: 53 },
    ]);
    expect(netpol.spec.egress[1]?.ports).toEqual([{ protocol: "TCP", port: 443 }]);
    expect(netpol.spec.egress[1]?.to).toEqual([
      {
        ipBlock: {
          cidr: "0.0.0.0/0",
          except: [
            "10.0.0.0/8",
            "172.16.0.0/12",
            "192.168.0.0/16",
            "169.254.0.0/16",
            "100.64.0.0/10",
            "127.0.0.0/8",
          ],
        },
      },
      {
        ipBlock: {
          cidr: "::/0",
          except: ["fc00::/7", "fe80::/10", "::1/128"],
        },
      },
    ]);
    expect(netpol.spec.egress[2]).toEqual({
      to: [
        {
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kabiro-prod" } },
          podSelector: {
            matchLabels: {
              "app.kubernetes.io/instance": "portable",
              "app.kubernetes.io/component": "forgejo",
            },
          },
        },
      ],
      ports: [{ protocol: "TCP", port: 3000 }],
    });
    expect(netpol.spec.egress[3]).toEqual({
      to: [
        {
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kabiro-prod" } },
          podSelector: {
            matchLabels: {
              "app.kubernetes.io/instance": "portable",
              "app.kubernetes.io/component": "objects",
            },
          },
        },
      ],
      ports: [{ protocol: "TCP", port: 3900 }],
    });
    expect(JSON.stringify(netpol.spec.egress)).not.toContain(
      '"app.kubernetes.io/component":"kabiro"',
    );
    expect(JSON.stringify(netpol.spec.egress)).not.toContain(
      '"app.kubernetes.io/component":"postgres"',
    );
    expect(JSON.stringify(netpol.spec.egress)).not.toContain(
      '"app.kubernetes.io/component":"openbao"',
    );

    const pod = manifest.manifests[podIndex] as {
      spec: {
        nodeSelector?: Record<string, string>;
        automountServiceAccountToken: boolean;
        securityContext: { runAsNonRoot: boolean };
        containers: Array<{
          command: string[];
          env: Array<{ name: string; value?: string }>;
          securityContext: { readOnlyRootFilesystem: boolean; allowPrivilegeEscalation: boolean };
        }>;
      };
    };
    expect(pod.spec.nodeSelector).toBeUndefined();
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.securityContext.runAsNonRoot).toBe(true);
    expect(pod.spec.containers[0]?.securityContext).toMatchObject({
      readOnlyRootFilesystem: true,
      allowPrivilegeEscalation: false,
    });
    expect(pod.spec.containers[0]?.env).toContainEqual({
      name: "PULUMI_HOME",
      value: "/home/pulumi/.pulumi",
    });
    const script = pod.spec.containers[0]?.command[2] ?? "";
    for (const expected of [
      `WORKDIR="\${KABIRO_PULUMI_WORKDIR:-/tmp/kabiro-repo}"`,
      "pulumi preview --refresh --json",
      "file://*) mkdir -p",
      "pulumi config set 'region' \"$KABIRO_STACK_CFG_0\"",
      "printf '%s' \"$KABIRO_TARGET_SECRET_DATABASE_URL\" | pulumi config set --secret 'database_url'",
    ])
      expect(script).toContain(expected);
    expect(script).not.toContain("pulumi refresh --yes");

    const calls: Array<{ method: string; path: string }> = [];
    let pollCount = 0;
    const runner = createPulumiDeployRunner({
      runtimeSecret: "test-secret",
      env: { KABIRO_PULUMI_RUNNER_IMAGE: "pulumi/pulumi-nodejs:3" },
      k8sRequest: async (method, path) => {
        calls.push({ method, path });
        if (method === "POST") return { status: 201, body: "{}" };
        if (method === "GET" && path.includes("/log")) {
          if (pollCount === 1)
            return {
              status: 200,
              body: "Installing dependencies...\nUsing kube-secret\nUpdating stack...",
            };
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
    expect({ configured: runner.configured, mode: runner.mode }).toEqual({
      configured: true,
      mode: "kubernetes-pod",
    });
    if (!runner.start || !runner.poll) throw new Error("Expected start/poll");
    const started = await runner.start(
      makeDeployRequest({
        mode: "apply",
        promotionId: "55555555-5555-4555-8555-555555555555",
        target,
        releaseVersion: "1.5.0",
        credentials: { providerToken: "kube-secret", runtimeSecrets: [] },
      }),
    );
    expect(started.status).toBe("started");
    if (started.status === "started") {
      const p1 = await runner.poll(started.handle, {
        target,
        projectId: target.projectId,
        releaseVersion: "1.5.0",
        secretsToScrub: ["kube-secret"],
      });
      expect(p1.status).toBe("running");
      if (p1.status === "running") {
        expect(p1.phase).toBe("Running");
        expect(p1.logs).toContain("Updating stack...");
        expect(p1.logs).not.toContain("kube-secret");
      }
      const p2 = await runner.poll(started.handle, {
        target,
        projectId: target.projectId,
        releaseVersion: "1.5.0",
      });
      expect(p2.status).toBe("ok");
      if (p2.status === "ok") {
        expect(p2.liveUrls).toEqual(["https://web.shop.example.com"]);
        expect(p2.plan.summary.create).toBe(1);
      }
    }
    expect(
      calls.some(
        (c) => c.method === "DELETE" && c.path.startsWith("/api/v1/namespaces/kabiro-deploy-"),
      ),
    ).toBe(true);
    const postPaths = calls.filter((c) => c.method === "POST").map((c) => c.path);
    const netpolPostIdx = postPaths.findIndex(
      (p) =>
        p.startsWith("/apis/networking.k8s.io/v1/namespaces/kabiro-deploy-") &&
        p.endsWith("/networkpolicies"),
    );
    const podPostIdx = postPaths.findIndex((p) => p.endsWith("/pods"));
    expect(netpolPostIdx).toBeGreaterThan(0);
    expect(netpolPostIdx).toBeLessThan(podPostIdx);

    // Optional nodeSelector parsing & propagation
    expect(parseDeployRunnerNodeSelector({})).toBeUndefined();
    expect(
      parseDeployRunnerNodeSelector({
        KABIRO_DEPLOY_RUNNER_NODE_SELECTOR: "kabiro.dev/pool=runner,kubernetes.io/os=linux",
      }),
    ).toEqual({ "kabiro.dev/pool": "runner", "kubernetes.io/os": "linux" });
    expect(
      parseDeployRunnerNodeSelector({
        KABIRO_DEPLOY_RUNNER_NODE_SELECTOR: '{"kabiro.dev/pool":"isolated-workers"}',
      }),
    ).toEqual({ "kabiro.dev/pool": "isolated-workers" });
    const postedBodies: Array<{ path: string; body: unknown }> = [];
    const selectorRunner = createPulumiDeployRunner({
      runtimeSecret: "test-secret",
      env: {
        KABIRO_PULUMI_RUNNER_IMAGE: "pulumi/pulumi-nodejs:3",
        KABIRO_DEPLOY_RUNNER_NODE_SELECTOR: "kabiro.dev/pool=deploy-workers",
        KABIRO_NAMESPACE: "kabiro-prod",
        KABIRO_HELM_RELEASE: "portable",
      },
      k8sRequest: async (method, path, body) => {
        if (method === "POST") postedBodies.push({ path, body });
        return { status: 201, body: "{}" };
      },
    });
    await selectorRunner.start?.(
      makeDeployRequest({
        mode: "plan",
        promotionId: "77777777-7777-4777-8777-777777777777",
        target,
      }),
    );
    const postedPod = postedBodies.find((b) => b.path.endsWith("/pods"))?.body as
      | { spec?: { nodeSelector?: Record<string, string> } }
      | undefined;
    expect(postedPod?.spec?.nodeSelector).toEqual({ "kabiro.dev/pool": "deploy-workers" });
    const postedNetpol = postedBodies.find((b) => b.path.endsWith("/networkpolicies"))?.body as
      | { spec?: { egress?: Array<{ ports?: Array<{ port: number }> }> } }
      | undefined;
    expect(postedNetpol?.spec?.egress?.flatMap((e) => e.ports?.map((p) => p.port) ?? [])).toEqual([
      53, 53, 443, 3000, 3900,
    ]);

    const vanished = createPulumiDeployRunner({
      runtimeSecret: "test-secret",
      env: { KABIRO_PULUMI_RUNNER_IMAGE: "pulumi/pulumi-nodejs:3" },
      k8sRequest: async (method) =>
        method === "POST" ? { status: 201, body: "{}" } : { status: 404, body: "not found" },
    });
    expect(
      (
        await vanished.execute(
          makeDeployRequest({
            mode: "apply",
            promotionId: "66666666-6666-4666-8666-666666666666",
            target,
            releaseVersion: "1.5.0",
          }),
        )
      ).status,
    ).toBe("uncertain");
  });

  test("OIDC issuer mints verifiable RS256 JWTs, persists keys across restarts, and retains prior kid on rotation", async () => {
    const issuer = createKabiroDeployOidcIssuer({ kabiroOrigin: "https://kabiro.example.com" });
    expect(issuer.publicHttpsReady).toBe(true);
    expect(issuer.discoveryDocument()).toMatchObject({
      issuer: "https://kabiro.example.com/api/deploy-oidc",
      jwks_uri: "https://kabiro.example.com/api/deploy-oidc/jwks.json",
    });
    const jwk = issuer.jwksDocument().keys[0];
    expect(jwk?.["alg"]).toBe("RS256");
    const jwt = issuer.mintRunnerToken({
      subject: issuer.subjectForTarget({
        projectSlug: "shop",
        targetSlug: "prod-eu",
        environment: "production",
      }),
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
    expect(
      verifier.verify(
        createPublicKey({ key: jwk as unknown as JsonWebKey, format: "jwk" }),
        Buffer.from(sigB64 ?? "", "base64url"),
      ),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(bodyB64 ?? "", "base64url").toString("utf8"))).toMatchObject({
      sub: "project:shop:target:prod-eu:env:production",
      aud: "sts.amazonaws.com",
      iss: "https://kabiro.example.com/api/deploy-oidc",
    });

    const storeMap = new Map<string, unknown>();
    let putCount = 0;
    let createCount = 0;
    const keyStore = {
      configured: true,
      read: async (k: string) => storeMap.get(k) as never,
      put: async (k: string, v: unknown) => {
        putCount += 1;
        storeMap.set(k, v);
      },
      create: async (k: string, v: unknown) => {
        createCount += 1;
        storeMap.set(k, v);
      },
    };
    const first = createKabiroDeployOidcIssuer({
      kabiroOrigin: "https://kabiro.example.com",
      keyStore,
    });
    expect(() => first.jwksDocument()).toThrow(/not been initialized/i);
    await first.ensureInitialized();
    expect(putCount).toBe(1);
    expect(createCount).toBe(0);
    const firstKid = first.jwksDocument().keys[0]?.["kid"];
    expect(typeof firstKid).toBe("string");
    const restarted = createKabiroDeployOidcIssuer({
      kabiroOrigin: "https://kabiro.example.com",
      keyStore,
    });
    await restarted.ensureInitialized();
    expect(restarted.jwksDocument().keys[0]?.["kid"]).toBe(firstKid);
    const rotated = await restarted.rotateKeys();
    expect(putCount).toBe(2);
    expect(createCount).toBe(0);
    expect(rotated.kid).not.toBe(firstKid);
    expect(restarted.jwksDocument().keys.map((k) => k["kid"])).toEqual([rotated.kid, firstKid]);

    // When configured, OpenBao persistence failures must propagate (never silent ephemeral fallback)
    const failingIssuer = createKabiroDeployOidcIssuer({
      kabiroOrigin: "https://kabiro.example.com",
      keyStore: {
        configured: true,
        read: async () => {
          throw new Error("OpenBao connection refused");
        },
        put: async () => {
          throw new Error("OpenBao write failed");
        },
      },
    });
    await expect(failingIssuer.ensureInitialized()).rejects.toThrow("OpenBao connection refused");
    expect(() => failingIssuer.jwksDocument()).toThrow(/not been initialized/i);

    const writeFailingIssuer = createKabiroDeployOidcIssuer({
      kabiroOrigin: "https://kabiro.example.com",
      keyStore: {
        configured: true,
        read: async () => undefined,
        put: async () => {
          throw new Error("OpenBao write denied");
        },
      },
    });
    await expect(writeFailingIssuer.ensureInitialized()).rejects.toThrow("OpenBao write denied");
    expect(() => writeFailingIssuer.jwksDocument()).toThrow(/not been initialized/i);
  });

  test("OpenBao KV allowlists deploy-targets, deploy-oidc/signing-key, and agent-runtimes and supports put upsert without cas:0", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kabiro-openbao-unit-"));
    const tokenFile = join(dir, "token");
    await writeFile(tokenFile, "scoped-test-token", { mode: 0o600 });
    try {
      const store = new Map<string, { version: number; data: unknown }>();
      const seenBodies: Array<{ path: string; body: unknown }> = [];
      const mockFetch = async (request: string | URL | Request, init?: RequestInit) => {
        const url = new URL(request instanceof Request ? request.url : String(request));
        const method = init?.method ?? "GET";
        if (method === "GET") {
          const entry = store.get(url.pathname);
          return entry
            ? Response.json({ data: { data: entry.data } })
            : new Response(null, { status: 404 });
        }
        if (method === "POST") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            options?: { cas?: number };
            data: unknown;
          };
          seenBodies.push({ path: url.pathname, body: parsed });
          const existing = store.get(url.pathname);
          if (parsed.options?.cas === 0 && existing) {
            return new Response(
              JSON.stringify({ errors: ["check-and-set parameter did not match"] }),
              {
                status: 400,
              },
            );
          }
          store.set(url.pathname, { version: (existing?.version ?? 0) + 1, data: parsed.data });
          return Response.json({ data: { version: (existing?.version ?? 0) + 1 } });
        }
        return new Response(null, { status: 405 });
      };

      const opts = {
        address: "https://openbao.local:8200",
        tokenFile,
        fetch: mockFetch,
      };
      const kv = createOpenBaoKV(opts);
      const schema = z.object({ v: z.string() });
      const u1 = "11111111-1111-4111-8111-111111111111";
      const u2 = "22222222-2222-4222-8222-222222222222";

      for (const validKey of [
        `deploy-targets/${u1}/${u2}`,
        `agent-runtimes/${u1}/${u2}`,
        "deploy-oidc/signing-key",
      ]) {
        await kv.put(validKey, { v: "v1" }, schema);
        expect(await kv.read(validKey, schema)).toEqual({ v: "v1" });
        // Overwriting via put succeeds without HTTP 400 cas:0 failure
        await kv.put(validKey, { v: "v2" }, schema);
        expect(await kv.read(validKey, schema)).toEqual({ v: "v2" });
      }
      expect(seenBodies.every((b) => !(b.body as { options?: unknown }).options)).toBe(true);

      // create still enforces cas:0
      await expect(kv.create("deploy-oidc/signing-key", { v: "v3" }, schema)).rejects.toThrow(
        /unavailable/i,
      );

      // Invalid keys are rejected before any HTTP call
      await expect(kv.read("deploy-oidc/other", schema)).rejects.toThrow(
        "Invalid Kabiro secret identity",
      );
      await expect(kv.read("deploy-targets/not-a-uuid/foo", schema)).rejects.toThrow(
        "Invalid Kabiro secret identity",
      );

      // Typed OIDC key store + issuer end-to-end persistence and rotation via OpenBao put
      store.clear();
      const oidcStore = createOpenBaoDeployOidcKeyStore(opts);
      const issuer1 = createKabiroDeployOidcIssuer({
        kabiroOrigin: "https://kabiro.example.com",
        keyStore: oidcStore,
      });
      await issuer1.ensureInitialized();
      const kid1 = issuer1.jwksDocument().keys[0]?.["kid"];
      const rotated = await issuer1.rotateKeys();
      expect(rotated.kid).not.toBe(kid1);
      const issuer2 = createKabiroDeployOidcIssuer({
        kabiroOrigin: "https://kabiro.example.com",
        keyStore: createOpenBaoDeployOidcKeyStore(opts),
      });
      await issuer2.ensureInitialized();
      expect(issuer2.jwksDocument().keys.map((k) => k["kid"])).toEqual([rotated.kid, kid1]);

      // Typed deploy-target secrets store works via OpenBao
      const targetSecrets = createOpenBaoDeployTargetSecrets(opts);
      const targetKey = `deploy-targets/${u1}/${u2}`;
      await targetSecrets.create(targetKey, {
        providerToken: "tok-123",
        runtimeSecrets: [{ name: "DB_PASS", value: "sec-456" }],
      });
      expect(await targetSecrets.read(targetKey)).toEqual({
        providerToken: "tok-123",
        runtimeSecrets: [{ name: "DB_PASS", value: "sec-456" }],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("shellQuote, buildRunnerShellScript POSIX-quoting, and buildLocalRunnerProcessEnv secret stripping", () => {
    for (const [raw, expected] of [
      ["infra", "'infra'"],
      ["it's-quoted", "'it'\\''s-quoted'"],
      ["$(id)`whoami`$HOME", "'$(id)`whoami`$HOME'"],
      ['a"b\\c;d|e&f', "'a\"b\\c;d|e&f'"],
    ] as const) {
      expect(shellQuote(raw)).toBe(expected);
      const script = buildRunnerShellScript({
        mode: "plan",
        commitSha: raw,
        workingDir: raw,
        stackName: raw,
        stackConfigEntries: [{ key: raw, envVar: "KABIRO_STACK_CFG_0" }],
        secretConfigEntries: [{ key: raw, envVar: "KABIRO_TARGET_SECRET_0" }],
      });
      for (const expectedLine of [
        `WORKDIR="\${KABIRO_PULUMI_WORKDIR:-/tmp/kabiro-repo}"`,
        `git -C "$WORKDIR" fetch --depth 1 -q origin ${expected}`,
        `cd "$WORKDIR"/${expected}`,
        `pulumi stack select ${expected} --create --non-interactive`,
        `pulumi config set ${expected} "$KABIRO_STACK_CFG_0"`,
        `pulumi config set --secret ${expected} --non-interactive`,
      ])
        expect(script).toContain(expectedLine);
    }

    for (const secretKey of [
      "DATABASE_URL",
      "KABIRO_AUTH_SECRET",
      "KABIRO_ADMIN_PASSWORD",
      "KABIRO_FORGEJO_TOKEN",
      "KABIRO_FORGEJO_ADMIN_TOKEN",
      "KABIRO_MODEL_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
    ]) {
      const childEnv = buildLocalRunnerProcessEnv(
        {
          PATH: "/usr/bin:/bin",
          HOME: "/home/runner",
          TMPDIR: "/tmp/custom",
          HTTPS_PROXY: "http://proxy.internal:8080",
          [secretKey]: "super-secret-control-plane-value",
        },
        { PULUMI_BACKEND_URL: "file:///tmp/state" },
        { repositoryCloneUrl: "http://forge/repo.git", workdir: "/tmp/kabiro-pulumi-123/repo" },
      );
      expect(childEnv[secretKey]).toBeUndefined();
      expect(childEnv).toMatchObject({
        PATH: "/usr/bin:/bin",
        HOME: "/home/runner",
        TMPDIR: "/tmp/custom",
        HTTPS_PROXY: "http://proxy.internal:8080",
        PULUMI_BACKEND_URL: "file:///tmp/state",
        KABIRO_REPO_CLONE_URL: "http://forge/repo.git",
        KABIRO_PULUMI_WORKDIR: "/tmp/kabiro-pulumi-123/repo",
      });
    }
  });
});
