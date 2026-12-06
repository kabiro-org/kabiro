import type {
  DeployPlanDiff,
  DeployReleaseArtifactRef,
  DeployTargetView,
  StoredRunnerHandle,
} from "#domain/project/deploy-targets";
import type { StoredDeployTargetSecret } from "./openbao";

export const MAX_LOG_BYTES = 16_384;
export const DEFAULT_DEADLINE_SECONDS = 600;
export const JSON_BEGIN = "__KABIRO_PULUMI_JSON_BEGIN__";
export const JSON_END = "__KABIRO_PULUMI_JSON_END__";
export const OUTPUTS_BEGIN = "__KABIRO_PULUMI_OUTPUTS_BEGIN__";
export const OUTPUTS_END = "__KABIRO_PULUMI_OUTPUTS_END__";
export const REFRESH_BEGIN = "__KABIRO_PULUMI_REFRESH_BEGIN__";
export const REFRESH_END = "__KABIRO_PULUMI_REFRESH_END__";

export type DeployRunnerRequest = {
  mode: "plan" | "apply";
  promotionId: string;
  projectId: string;
  projectSlug: string;
  target: DeployTargetView;
  commitSha: string;
  releaseVersion: string;
  releaseArtifacts?: readonly DeployReleaseArtifactRef[] | undefined;
  registryHost?: string | undefined;
  packageOwner?: string | undefined;
  registryPullUsername?: string | undefined;
  registryPullToken?: string | undefined;
  repositoryCloneUrl: string;
  credentials: StoredDeployTargetSecret | undefined;
  otelEndpoint: string | null;
  otelToken: string | null;
  oidcToken?: string | null | undefined;
};

export type DeployRunnerResult =
  | {
      status: "ok";
      plan: DeployPlanDiff;
      liveUrls: string[];
      logs: string;
      executionMode: "kubernetes-pod" | "local-pulumi";
    }
  | {
      status: "failed";
      error: string;
      logs: string;
      executionMode: "kubernetes-pod" | "local-pulumi";
    }
  | {
      status: "uncertain";
      error: string;
      logs: string;
      executionMode: "kubernetes-pod" | "local-pulumi";
    };

export type DeployRunnerStartResult =
  | {
      status: "started";
      handle: StoredRunnerHandle;
      executionMode: "kubernetes-pod";
    }
  | DeployRunnerResult;

export type DeployRunnerPollResult =
  | { status: "running"; phase?: string; logs?: string }
  | DeployRunnerResult;

export type DeployExecutionRunner = {
  readonly configured: boolean;
  readonly mode: "kubernetes-pod" | "local-pulumi" | "disabled";
  execute(request: DeployRunnerRequest): Promise<DeployRunnerResult>;
  start?(request: DeployRunnerRequest): Promise<DeployRunnerStartResult>;
  poll?(
    handle: StoredRunnerHandle,
    context: {
      target: Pick<DeployTargetView, "id" | "environment" | "stateBackendMode" | "stateBackendUrl">;
      projectId: string;
      releaseVersion: string;
      secretsToScrub?: readonly string[];
    },
  ): Promise<DeployRunnerPollResult>;
};

export type PulumiStateBackendResolution = {
  backendUrl: string;
  env: Record<string, string>;
  files: Record<string, string>;
  secretsToScrub: string[];
};
