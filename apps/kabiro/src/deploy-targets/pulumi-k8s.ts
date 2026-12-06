import type { DeployTargetView, StoredRunnerHandle } from "#domain/project/deploy-targets";
import { inClusterKubernetesRequest } from "#runtime-kubernetes/kubernetes-api";
import { buildRunnerEnvironment, resolvePulumiStateBackend } from "./pulumi-env";
import { renderDeployRunnerPodResources } from "./pulumi-k8s-manifest";
import { parsePulumiExecutionOutput, scrubRunnerLogs } from "./pulumi-output";
import {
  DEFAULT_DEADLINE_SECONDS,
  type DeployRunnerPollResult,
  type DeployRunnerRequest,
  type DeployRunnerResult,
  type DeployRunnerStartResult,
} from "./pulumi-types";

export { renderDeployRunnerPodResources } from "./pulumi-k8s-manifest";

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
        return {
          status: mode === "apply" ? "uncertain" : "failed",
          error: `Runner setup failed (${String(kind)}: HTTP ${res.status}).`,
          logs: scrubRunnerLogs(res.body, secretsToScrub),
          executionMode: "kubernetes-pod",
        };
      }
      if (kind === "Namespace") createdNamespace = true;
    }
    return null;
  } catch (err) {
    if (createdNamespace) await deleteRunnerNamespace(k8s, namespace);
    const message = err instanceof Error ? err.message : "Runner communication error";
    return {
      status: mode === "apply" ? "uncertain" : "failed",
      error:
        mode === "apply"
          ? `Lost contact while starting deployment runner (${message}). Refresh state before retrying.`
          : `Deployment preview runner failed to start (${message}).`,
      logs: "",
      executionMode: "kubernetes-pod",
    };
  }
}

export async function startIsolatedKubernetesPod(
  request: DeployRunnerRequest,
  options: {
    image: string;
    runtimeSecret: string;
    k8sRequest?: typeof inClusterKubernetesRequest;
  },
): Promise<DeployRunnerStartResult> {
  const k8s = options.k8sRequest ?? inClusterKubernetesRequest;
  const stateBackend = resolvePulumiStateBackend({
    projectId: request.projectId,
    target: request.target,
    runtimeSecret: options.runtimeSecret,
    secretMountDir: "/run/kabiro-deploy",
  });
  const built = buildRunnerEnvironment({
    request,
    stateBackend,
    secretMountDir: "/run/kabiro-deploy",
  });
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
      fallbackOutputs: {
        deployedVersion: context.releaseVersion,
        environment: context.target.environment,
        stateBackend:
          context.target.stateBackendMode === "external"
            ? (context.target.stateBackendUrl ?? "external")
            : "kabiro-garage-encrypted",
      },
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
    return {
      status: handle.mode === "apply" ? "uncertain" : "failed",
      error:
        handle.mode === "apply"
          ? "Deployment runner timed out before confirming completion. Refresh state to verify live resources."
          : "Deployment preview runner timed out.",
      logs: scrubbedLogs,
      executionMode: "kubernetes-pod",
    };
  }

  return {
    status: "failed",
    error: `Pulumi ${handle.mode} exited with an error in the isolated runner.`,
    logs: scrubbedLogs,
    executionMode: "kubernetes-pod",
  };
}

export async function pollIsolatedKubernetesPod(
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
      return {
        status: handle.mode === "apply" ? "uncertain" : "failed",
        error:
          handle.mode === "apply"
            ? "Deployment runner pod is no longer present. Refresh state to verify live resources."
            : "Deployment preview pod disappeared before completing.",
        logs: "",
        executionMode: "kubernetes-pod",
      };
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
    return {
      status: handle.mode === "apply" ? "uncertain" : "failed",
      error:
        handle.mode === "apply"
          ? `Lost contact with deployment runner (${message}). Refresh state before retrying.`
          : `Deployment preview failed (${message}).`,
      logs: "",
      executionMode: "kubernetes-pod",
    };
  }
}

export async function executeInIsolatedKubernetesPod(
  request: DeployRunnerRequest,
  options: {
    image: string;
    runtimeSecret: string;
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
  const secretsToScrub: string[] = [];
  if (request.credentials?.providerToken) secretsToScrub.push(request.credentials.providerToken);
  if (request.otelToken) secretsToScrub.push(request.otelToken);
  if (request.oidcToken) secretsToScrub.push(request.oidcToken);
  for (const s of request.credentials?.runtimeSecrets ?? []) {
    if (s.value) secretsToScrub.push(s.value);
  }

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
