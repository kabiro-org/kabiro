import { readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeployTargetView, StoredRunnerHandle } from "#domain/deploy-targets";
import {
  inClusterKubernetesRequest,
  isInClusterKubernetes,
} from "#runtime-kubernetes/kubernetes-api";
import {
  buildFallbackStackOutputs,
  buildRunnerEnvironment,
  collectCredentialSecrets,
  DEFAULT_DEADLINE_SECONDS,
  type DeployExecutionRunner,
  type DeployRunnerPollResult,
  type DeployRunnerRequest,
  type DeployRunnerResult,
  type DeployRunnerStartResult,
  resolveDeployRunnerEnv,
  resolvePulumiStateBackend,
} from "./pulumi-env";
import {
  buildRunnerShellScript,
  parsePulumiExecutionOutput,
  scrubRunnerLogs,
} from "./pulumi-output";

export type { DeployExecutionRunner, DeployRunnerRequest, DeployRunnerResult };
export {
  buildRunnerEnvironment,
  parsePulumiExecutionOutput,
  resolvePulumiStateBackend,
  scrubRunnerLogs,
};

function buildPodVolumes(
  secretName: string,
  hasFiles: boolean,
  needsOidcProjection: boolean,
  oidcAudience?: string,
) {
  const volumeMounts: Array<Record<string, unknown>> = [
    { name: "tmp", mountPath: "/tmp" },
    { name: "home", mountPath: "/home/pulumi" },
  ];
  const volumes: Array<Record<string, unknown>> = [
    { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
    { name: "home", emptyDir: { sizeLimit: "512Mi" } },
  ];

  if (hasFiles) {
    volumeMounts.push({ name: "deploy-files", mountPath: "/run/kabiro-deploy", readOnly: true });
    volumes.push({
      name: "deploy-files",
      secret: { secretName: `${secretName}-files`, defaultMode: 0o400 },
    });
  }

  if (needsOidcProjection) {
    volumeMounts.push({
      name: "oidc-token",
      mountPath: "/var/run/secrets/kabiro-oidc",
      readOnly: true,
    });
    volumes.push({
      name: "oidc-token",
      projected: {
        sources: [
          {
            serviceAccountToken: {
              audience: oidcAudience ?? "sts.amazonaws.com",
              expirationSeconds: 900,
              path: "token",
            },
          },
        ],
      },
    });
  }

  return { volumeMounts, volumes };
}

export function parseDeployRunnerNodeSelector(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> | undefined {
  const raw = env["KABIRO_DEPLOY_RUNNER_NODE_SELECTOR"]?.trim();
  if (!raw) return undefined;
  const parsed: Record<string, string> = {};
  if (raw.startsWith("{")) {
    const json = JSON.parse(raw) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      throw new Error("KABIRO_DEPLOY_RUNNER_NODE_SELECTOR must be a JSON object or key=value list");
    }
    for (const [k, v] of Object.entries(json as Record<string, unknown>)) {
      const key = k.trim();
      if (typeof v !== "string" || !key || !v.trim()) {
        throw new Error("KABIRO_DEPLOY_RUNNER_NODE_SELECTOR entries must be non-empty strings");
      }
      parsed[key] = v.trim();
    }
  } else {
    for (const entry of raw.split(",")) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) {
        throw new Error(`Invalid KABIRO_DEPLOY_RUNNER_NODE_SELECTOR entry: ${trimmed}`);
      }
      const key = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      if (!key || !value) {
        throw new Error(`Invalid KABIRO_DEPLOY_RUNNER_NODE_SELECTOR entry: ${trimmed}`);
      }
      parsed[key] = value;
    }
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

/**
 * Renders hardened, zero-privilege ephemeral Namespace + NetworkPolicy + Secret + Pod manifests
 * for an isolated Pulumi TypeScript execution run.
 */
export function renderDeployRunnerPodResources(input: {
  promotionId: string;
  projectId: string;
  targetId: string;
  image: string;
  mode: "plan" | "apply";
  commitSha: string;
  workingDir: string;
  stackName: string;
  repositoryCloneUrl: string;
  env: Record<string, string>;
  files: Record<string, string>;
  stackConfigEntries?: ReadonlyArray<{ key: string; envVar: string }>;
  secretConfigEntries?: ReadonlyArray<{ key: string; envVar: string }>;
  needsOidcProjection: boolean;
  oidcAudience?: string;
  nodeSelector?: Record<string, string> | undefined;
  releaseNamespace?: string | undefined;
  releaseInstance?: string | undefined;
}) {
  const shortId = input.promotionId
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase()
    .slice(0, 12);
  const namespace = `kabiro-deploy-${input.mode}-${shortId}`;
  const secretName = `deploy-creds-${shortId}`;
  const podName = `pulumi-${input.mode}-${shortId}`;

  const labels = {
    "kabiro.dev/ephemeral-runner": "pulumi",
    "kabiro.dev/component": "deploy-runner",
    "kabiro.dev/project-id": input.projectId,
    "kabiro.dev/target-id": input.targetId,
    "kabiro.dev/promotion-id": input.promotionId,
  };

  const script = buildRunnerShellScript({
    mode: input.mode,
    commitSha: input.commitSha,
    workingDir: input.workingDir,
    stackName: input.stackName,
    ...(input.stackConfigEntries ? { stackConfigEntries: input.stackConfigEntries } : {}),
    ...(input.secretConfigEntries ? { secretConfigEntries: input.secretConfigEntries } : {}),
  });

  const fileSecretData: Record<string, string> = { ...input.files };
  const hasFiles = Object.keys(fileSecretData).length > 0;
  const { volumeMounts, volumes } = buildPodVolumes(
    secretName,
    hasFiles,
    input.needsOidcProjection,
    input.oidcAudience,
  );

  const releaseNamespace = input.releaseNamespace?.trim();
  const releaseInstance = input.releaseInstance?.trim();
  const egressRules: Array<Record<string, unknown>> = [
    {
      ports: [
        { protocol: "UDP", port: 53 },
        { protocol: "TCP", port: 53 },
      ],
    },
    {
      to: [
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
      ],
      ports: [{ protocol: "TCP", port: 443 }],
    },
  ];

  if (releaseNamespace) {
    const releaseNsSelector = {
      matchLabels: { "kubernetes.io/metadata.name": releaseNamespace },
    };
    const instanceLabels = releaseInstance ? { "app.kubernetes.io/instance": releaseInstance } : {};
    egressRules.push(
      {
        to: [
          {
            namespaceSelector: releaseNsSelector,
            podSelector: {
              matchLabels: { ...instanceLabels, "app.kubernetes.io/component": "forgejo" },
            },
          },
        ],
        ports: [{ protocol: "TCP", port: 3000 }],
      },
      {
        to: [
          {
            namespaceSelector: releaseNsSelector,
            podSelector: {
              matchLabels: { ...instanceLabels, "app.kubernetes.io/component": "objects" },
            },
          },
        ],
        ports: [{ protocol: "TCP", port: 3900 }],
      },
    );
  }

  const manifests: Array<Record<string, unknown>> = [
    { apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels } },
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: `deploy-runner-isolation-${shortId}`, namespace, labels },
      spec: {
        podSelector: {},
        policyTypes: ["Ingress", "Egress"],
        ingress: [],
        egress: egressRules,
      },
    },
    {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: secretName, namespace, labels },
      type: "Opaque",
      stringData: { ...input.env, KABIRO_REPO_CLONE_URL: input.repositoryCloneUrl },
    },
  ];

  if (hasFiles) {
    manifests.push({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: `${secretName}-files`, namespace, labels },
      type: "Opaque",
      stringData: fileSecretData,
    });
  }

  manifests.push({
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: podName, namespace, labels },
    spec: {
      ...(input.nodeSelector && Object.keys(input.nodeSelector).length > 0
        ? { nodeSelector: input.nodeSelector }
        : {}),
      restartPolicy: "Never",
      activeDeadlineSeconds: DEFAULT_DEADLINE_SECONDS,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostNetwork: false,
      hostPID: false,
      hostIPC: false,
      shareProcessNamespace: false,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "pulumi-runner",
          image: input.image,
          imagePullPolicy: "IfNotPresent",
          command: ["/bin/sh", "-c", script],
          env: [
            { name: "HOME", value: "/home/pulumi" },
            { name: "PULUMI_HOME", value: "/home/pulumi/.pulumi" },
            { name: "NPM_CONFIG_CACHE", value: "/tmp/.npm" },
            { name: "XDG_CONFIG_HOME", value: "/home/pulumi/.config" },
            { name: "XDG_CACHE_HOME", value: "/tmp/.cache" },
          ],
          envFrom: [{ secretRef: { name: secretName } }],
          securityContext: {
            readOnlyRootFilesystem: true,
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
          },
          resources: {
            requests: { cpu: "250m", memory: "512Mi" },
            limits: { cpu: "2", memory: "2Gi" },
          },
          volumeMounts,
        },
      ],
      volumes,
    },
  });

  return { namespace, podName, secretName, manifests };
}

function podErrorResult(
  mode: "plan" | "apply",
  error: string,
  logs = "",
  forceFailed = false,
): DeployRunnerResult {
  return {
    status: !forceFailed && mode === "apply" ? "uncertain" : "failed",
    error,
    logs,
    executionMode: "kubernetes-pod",
  };
}

async function deleteRunnerNamespace(
  k8s: typeof inClusterKubernetesRequest,
  namespace: string,
): Promise<boolean> {
  try {
    await k8s("DELETE", `/api/v1/namespaces/${namespace}`, undefined, { timeoutMS: 15_000 });
    return true;
  } catch {
    return false;
  }
}

function manifestPath(namespace: string, kind: unknown): string {
  if (kind === "Namespace") return "/api/v1/namespaces";
  if (kind === "NetworkPolicy")
    return `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`;
  if (kind === "Secret") return `/api/v1/namespaces/${namespace}/secrets`;
  return `/api/v1/namespaces/${namespace}/pods`;
}

async function applyManifestsToCluster(
  k8s: typeof inClusterKubernetesRequest,
  namespace: string,
  manifests: ReadonlyArray<Record<string, unknown>>,
  mode: "plan" | "apply",
  secretsToScrub: readonly string[],
): Promise<DeployRunnerResult | null> {
  let createdNamespace = false;
  try {
    for (const resource of manifests) {
      const kind = resource["kind"];
      const res = await k8s("POST", manifestPath(namespace, kind), resource, { timeoutMS: 15_000 });
      if (res.status < 200 || res.status >= 300) {
        if (createdNamespace) await deleteRunnerNamespace(k8s, namespace);
        return podErrorResult(
          mode,
          `Runner setup failed (${String(kind)}: HTTP ${res.status}).`,
          scrubRunnerLogs(res.body, secretsToScrub),
        );
      }
      if (kind === "Namespace") createdNamespace = true;
    }
    return null;
  } catch (err) {
    if (createdNamespace) await deleteRunnerNamespace(k8s, namespace);
    const message = err instanceof Error ? err.message : "Runner communication error";
    return podErrorResult(
      mode,
      mode === "apply"
        ? `Lost contact while starting deployment runner (${message}). Refresh state before retrying.`
        : `Deployment preview runner failed to start (${message}).`,
    );
  }
}

async function startIsolatedKubernetesPod(
  request: DeployRunnerRequest,
  options: {
    image: string;
    runtimeSecret: string;
    nodeSelector?: Record<string, string> | undefined;
    releaseNamespace?: string | undefined;
    releaseInstance?: string | undefined;
    k8sRequest?: typeof inClusterKubernetesRequest;
  },
): Promise<DeployRunnerStartResult> {
  const k8s = options.k8sRequest ?? inClusterKubernetesRequest;
  const built = resolveDeployRunnerEnv(request, options.runtimeSecret, "/run/kabiro-deploy");
  const rendered = renderDeployRunnerPodResources({
    promotionId: request.promotionId,
    projectId: request.projectId,
    targetId: request.target.id,
    image: options.image,
    mode: request.mode,
    commitSha: request.commitSha,
    workingDir: request.target.workingDir || "infra",
    stackName: request.target.stackName,
    repositoryCloneUrl: request.repositoryCloneUrl,
    env: built.env,
    files: built.files,
    stackConfigEntries: built.stackConfigEntries,
    secretConfigEntries: built.secretConfigEntries,
    needsOidcProjection: built.needsOidcProjection,
    ...(built.oidcAudience ? { oidcAudience: built.oidcAudience } : {}),
    ...(options.nodeSelector ? { nodeSelector: options.nodeSelector } : {}),
    ...(options.releaseNamespace ? { releaseNamespace: options.releaseNamespace } : {}),
    ...(options.releaseInstance ? { releaseInstance: options.releaseInstance } : {}),
  });

  const failure = await applyManifestsToCluster(
    k8s,
    rendered.namespace,
    rendered.manifests,
    request.mode,
    built.secretsToScrub,
  );
  if (failure) return failure;

  const now = Date.now();
  return {
    status: "started",
    executionMode: "kubernetes-pod",
    handle: {
      namespace: rendered.namespace,
      podName: rendered.podName,
      mode: request.mode,
      startedAt: new Date(now).toISOString(),
      deadlineAt: new Date(now + DEFAULT_DEADLINE_SECONDS * 1000).toISOString(),
    },
  };
}

async function fetchLivePodLogs(
  k8s: typeof inClusterKubernetesRequest,
  handle: StoredRunnerHandle,
  secretsToScrub: readonly string[],
): Promise<string> {
  try {
    const res = await k8s(
      "GET",
      `/api/v1/namespaces/${handle.namespace}/pods/${handle.podName}/log?tailLines=200`,
      undefined,
      { timeoutMS: 5_000 },
    );
    return res.status >= 200 && res.status < 300 && res.body
      ? scrubRunnerLogs(res.body, secretsToScrub)
      : "";
  } catch {
    return "";
  }
}

function finalizeCompletedPod(
  handle: StoredRunnerHandle,
  phase: string,
  rawLogs: string,
  scrubbedLogs: string,
  context: {
    target: Pick<DeployTargetView, "id" | "environment" | "stateBackendMode" | "stateBackendUrl">;
    releaseVersion: string;
  },
): DeployRunnerResult {
  if (phase === "Succeeded") {
    const output = parsePulumiExecutionOutput({
      rawLogs,
      fallbackOutputs: buildFallbackStackOutputs(context.target, context.releaseVersion),
    });
    return {
      status: "ok",
      plan: output.plan,
      liveUrls: output.liveUrls,
      logs: scrubbedLogs,
      executionMode: "kubernetes-pod",
    };
  }

  if (phase !== "Failed") {
    return podErrorResult(
      handle.mode,
      handle.mode === "apply"
        ? "Deployment runner timed out before confirming completion. Refresh state to verify live resources."
        : "Deployment preview runner timed out.",
      scrubbedLogs,
    );
  }

  return podErrorResult(
    handle.mode,
    `Pulumi ${handle.mode} exited with an error in the isolated runner.`,
    scrubbedLogs,
    true,
  );
}

async function pollIsolatedKubernetesPod(
  handle: StoredRunnerHandle,
  context: {
    target: Pick<DeployTargetView, "id" | "environment" | "stateBackendMode" | "stateBackendUrl">;
    projectId: string;
    releaseVersion: string;
    secretsToScrub?: readonly string[];
  },
  options: {
    runtimeSecret: string;
    k8sRequest?: typeof inClusterKubernetesRequest;
  },
): Promise<DeployRunnerPollResult> {
  const k8s = options.k8sRequest ?? inClusterKubernetesRequest;
  const stateBackend = resolvePulumiStateBackend({
    projectId: context.projectId,
    target: context.target,
    runtimeSecret: options.runtimeSecret,
    secretMountDir: "/run/kabiro-deploy",
  });
  const secretsToScrub = [...stateBackend.secretsToScrub, ...(context.secretsToScrub ?? [])];

  try {
    const podRes = await k8s(
      "GET",
      `/api/v1/namespaces/${handle.namespace}/pods/${handle.podName}`,
      undefined,
      { timeoutMS: 10_000 },
    );

    if (podRes.status === 404) {
      return podErrorResult(
        handle.mode,
        handle.mode === "apply"
          ? "Deployment runner pod is no longer present. Refresh state to verify live resources."
          : "Deployment preview pod disappeared before completing.",
      );
    }

    if (podRes.status < 200 || podRes.status >= 300) return { status: "running" };

    const parsed = JSON.parse(podRes.body) as { status?: { phase?: string } };
    const phase = parsed.status?.phase ?? "Pending";
    const timedOut = Date.now() >= new Date(handle.deadlineAt).getTime();

    if (phase !== "Succeeded" && phase !== "Failed" && !timedOut) {
      const liveLogs = await fetchLivePodLogs(k8s, handle, secretsToScrub);
      return { status: "running", phase, ...(liveLogs ? { logs: liveLogs } : {}) };
    }

    const logRes = await k8s(
      "GET",
      `/api/v1/namespaces/${handle.namespace}/pods/${handle.podName}/log`,
      undefined,
      { timeoutMS: 15_000 },
    );
    const rawLogs = logRes.status >= 200 && logRes.status < 300 ? logRes.body : "";
    const scrubbedLogs = scrubRunnerLogs(rawLogs, secretsToScrub);
    await deleteRunnerNamespace(k8s, handle.namespace);
    return finalizeCompletedPod(handle, phase, rawLogs, scrubbedLogs, context);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Runner communication error";
    return podErrorResult(
      handle.mode,
      handle.mode === "apply"
        ? `Lost contact with deployment runner (${message}). Refresh state before retrying.`
        : `Deployment preview failed (${message}).`,
    );
  }
}

async function executeInIsolatedKubernetesPod(
  request: DeployRunnerRequest,
  options: {
    image: string;
    runtimeSecret: string;
    nodeSelector?: Record<string, string> | undefined;
    releaseNamespace?: string | undefined;
    releaseInstance?: string | undefined;
    k8sRequest?: typeof inClusterKubernetesRequest;
    pollIntervalMs?: number;
    maxWaitMs?: number;
  },
): Promise<DeployRunnerResult> {
  const started = await startIsolatedKubernetesPod(request, options);
  if (started.status !== "started") return started;

  const deadline = options.maxWaitMs
    ? Date.now() + options.maxWaitMs
    : new Date(started.handle.deadlineAt).getTime();
  const pollMs = options.pollIntervalMs ?? 1_500;
  const secretsToScrub = collectCredentialSecrets(request.credentials, [
    request.otelToken,
    request.oidcToken,
  ]);

  const handle: StoredRunnerHandle = {
    ...started.handle,
    deadlineAt: new Date(deadline).toISOString(),
  };

  for (;;) {
    const poll = await pollIsolatedKubernetesPod(
      handle,
      {
        target: request.target,
        projectId: request.projectId,
        releaseVersion: request.releaseVersion,
        secretsToScrub,
      },
      options,
    );
    if (poll.status !== "running") return poll;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

const LOCAL_RUNNER_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

export function buildLocalRunnerProcessEnv(
  hostEnv: Readonly<Record<string, string | undefined>>,
  builtEnv: Readonly<Record<string, string>>,
  overrides: {
    repositoryCloneUrl: string;
    workdir: string;
  },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of LOCAL_RUNNER_ENV_ALLOWLIST) {
    const value = hostEnv[key];
    if (value !== undefined) env[key] = value;
  }
  return {
    ...env,
    ...builtEnv,
    KABIRO_REPO_CLONE_URL: overrides.repositoryCloneUrl,
    KABIRO_PULUMI_WORKDIR: overrides.workdir,
  };
}

async function executeLocalPulumiCli(
  request: DeployRunnerRequest,
  options: { runtimeSecret: string; timeoutMs?: number },
): Promise<DeployRunnerResult> {
  const scratchDir = await mkdtemp(join(tmpdir(), "kabiro-pulumi-"));
  const secretsDir = join(scratchDir, "secrets");
  const repoWorkdir = join(scratchDir, "repo");
  const built = resolveDeployRunnerEnv(request, options.runtimeSecret, secretsDir);

  try {
    await Bun.$`mkdir -p ${secretsDir}`.quiet();
    for (const [name, content] of Object.entries(built.files)) {
      const targetPath = join(secretsDir, name);
      await writeFile(targetPath, content, { mode: 0o600 });
      await chmod(targetPath, 0o600);
    }

    const script = buildRunnerShellScript({
      mode: request.mode,
      commitSha: request.commitSha,
      workingDir: request.target.workingDir || "infra",
      stackName: request.target.stackName,
      stackConfigEntries: built.stackConfigEntries,
      secretConfigEntries: built.secretConfigEntries,
    });

    const proc = Bun.spawn(["/bin/sh", "-c", script], {
      cwd: scratchDir,
      env: buildLocalRunnerProcessEnv(process.env, built.env, {
        repositoryCloneUrl: request.repositoryCloneUrl,
        workdir: repoWorkdir,
      }),
      stdout: "pipe",
      stderr: "pipe",
    });

    const timeoutMs = options.timeoutMs ?? DEFAULT_DEADLINE_SECONDS * 1000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);

    const combined = `${stdout}\n${stderr}`;
    const scrubbedLogs = scrubRunnerLogs(combined, built.secretsToScrub);

    if (timedOut) {
      return {
        status: request.mode === "apply" ? "uncertain" : "failed",
        error:
          request.mode === "apply"
            ? "Local Pulumi runner timed out during apply. Refresh state to verify live resources."
            : "Local Pulumi preview timed out.",
        logs: scrubbedLogs,
        executionMode: "local-pulumi",
      };
    }

    if (exitCode !== 0) {
      return {
        status: "failed",
        error: `Pulumi ${request.mode} exited with code ${exitCode}.`,
        logs: scrubbedLogs,
        executionMode: "local-pulumi",
      };
    }

    const parsed = parsePulumiExecutionOutput({
      rawLogs: combined,
      fallbackOutputs: buildFallbackStackOutputs(request.target, request.releaseVersion),
    });
    return {
      status: "ok",
      plan: parsed.plan,
      liveUrls: parsed.liveUrls,
      logs: scrubbedLogs,
      executionMode: "local-pulumi",
    };
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}

function resolveReleaseNamespace(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const fromEnv = env["KABIRO_NAMESPACE"]?.trim();
  if (fromEnv) return fromEnv;
  if (!isInClusterKubernetes(env)) return undefined;
  try {
    const ns = readFileSync(
      "/var/run/secrets/kubernetes.io/serviceaccount/namespace",
      "utf8",
    ).trim();
    return ns || undefined;
  } catch {
    return undefined;
  }
}

export function createPulumiDeployRunner(options: {
  runtimeSecret: string;
  env?: Record<string, string | undefined>;
  k8sRequest?: typeof inClusterKubernetesRequest;
}): DeployExecutionRunner {
  const env = options.env ?? process.env;
  const runnerImage = env["KABIRO_PULUMI_RUNNER_IMAGE"]?.trim();
  const modeEnv = env["KABIRO_PULUMI_RUNNER_MODE"]?.trim().toLowerCase();

  if (modeEnv === "local") {
    return {
      configured: true,
      mode: "local-pulumi",
      execute: (request) =>
        executeLocalPulumiCli(request, { runtimeSecret: options.runtimeSecret }),
    };
  }

  if (runnerImage && (isInClusterKubernetes(env) || options.k8sRequest)) {
    const nodeSelector = parseDeployRunnerNodeSelector(env);
    const releaseNamespace = resolveReleaseNamespace(env);
    const releaseInstance = env["KABIRO_HELM_RELEASE"]?.trim() || undefined;
    const podOpts = {
      image: runnerImage,
      runtimeSecret: options.runtimeSecret,
      ...(nodeSelector ? { nodeSelector } : {}),
      ...(releaseNamespace ? { releaseNamespace } : {}),
      ...(releaseInstance ? { releaseInstance } : {}),
      ...(options.k8sRequest ? { k8sRequest: options.k8sRequest } : {}),
    };
    return {
      configured: true,
      mode: "kubernetes-pod",
      execute: (request) => executeInIsolatedKubernetesPod(request, podOpts),
      start: (request) => startIsolatedKubernetesPod(request, podOpts),
      poll: (handle, ctx) => pollIsolatedKubernetesPod(handle, ctx, podOpts),
    };
  }

  return {
    configured: false,
    mode: "disabled",
    async execute() {
      return {
        status: "failed",
        error: "Pulumi execution runner is not configured on this installation.",
        logs: "",
        executionMode: "kubernetes-pod",
      };
    },
  };
}
