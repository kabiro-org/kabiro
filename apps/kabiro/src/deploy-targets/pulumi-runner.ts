import {
  type inClusterKubernetesRequest,
  isInClusterKubernetes,
} from "#runtime-kubernetes/kubernetes-api";
import {
  executeInIsolatedKubernetesPod,
  pollIsolatedKubernetesPod,
  startIsolatedKubernetesPod,
} from "./pulumi-k8s";
import { executeLocalPulumiCli } from "./pulumi-local";
import type { DeployExecutionRunner } from "./pulumi-types";

export { buildRunnerEnvironment, resolvePulumiStateBackend } from "./pulumi-env";
export { renderDeployRunnerPodResources } from "./pulumi-k8s";
export { parsePulumiExecutionOutput, scrubRunnerLogs } from "./pulumi-output";
export type {
  DeployExecutionRunner,
  DeployRunnerPollResult,
  DeployRunnerRequest,
  DeployRunnerResult,
  DeployRunnerStartResult,
  PulumiStateBackendResolution,
} from "./pulumi-types";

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
    const podOpts = {
      image: runnerImage,
      runtimeSecret: options.runtimeSecret,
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
