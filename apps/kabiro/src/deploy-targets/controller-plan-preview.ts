import { createHash } from "node:crypto";
import { operation } from "#db/schema";
import {
  canonicalDeployPlanPayload,
  type DeployPlanResource,
  type DeployPromotionView,
  type DeployTargetView,
  deployPlanDiffSchema,
  type StoredPromotionPayload,
  summarizeDeployPlan,
} from "#domain/project/deploy-targets";
import { CommandError } from "../command-error";
import { type DeployTargetsContext, PROMOTION_KIND, toPromotionView } from "./controller-views";

const PROVIDER_SYNTHETIC_RESOURCE: Record<DeployTargetView["provider"], string> = {
  kubernetes: "kubernetes:apps/v1:Deployment",
  cloudflare: "cloudflare:index:WorkerScript",
  aws: "aws:ecs:Service",
  gcp: "gcp:cloudrunv2:Service",
  azure: "azure-native:app:ContainerApp",
  hetzner: "hcloud:index:Server",
};

export async function createSynthesizedPreview(
  ctx: DeployTargetsContext,
  input: {
    userID: string;
    projectID: string;
    projectSlug: string;
    target: DeployTargetView;
    releaseId: string | null;
    releaseVersion: string;
    commitSha: string;
    hasPulumiProgram: boolean;
    studioAgents: ReadonlyArray<{ slug: string; name: string }>;
  },
): Promise<DeployPromotionView> {
  const action: "create" | "update" = input.target.lastReleaseVersion ? "update" : "create";
  const providerPrefix = PROVIDER_SYNTHETIC_RESOURCE[input.target.provider];
  const resources: DeployPlanResource[] = [
    {
      urn: `urn:pulumi:${input.target.stackName}::${input.projectSlug}::${providerPrefix}::app`,
      type: providerPrefix,
      name: input.projectSlug,
      action,
      detail: `${input.target.provider} (${input.target.environment}) · v${input.releaseVersion}`,
    },
    ...input.studioAgents.map((a) => ({
      urn: `urn:pulumi:${input.target.stackName}::${input.projectSlug}::mastra:Agent::${a.slug}`,
      type: "mastra:Agent",
      name: a.name,
      action,
      detail: "OTLP telemetry wired via KABIRO_OTEL_ENDPOINT",
    })),
  ];

  const plan = deployPlanDiffSchema.parse({
    engine: "synthesized",
    refreshed: false,
    driftDetected: false,
    resources,
    summary: summarizeDeployPlan(resources),
    outputs: {
      deployedVersion: input.releaseVersion,
      environment: input.target.environment,
      stateBackend:
        input.target.stateBackendMode === "external"
          ? (input.target.stateBackendUrl ?? "external")
          : "kabiro-garage-encrypted",
    },
    urls: [],
  });

  const planHash = createHash("sha256")
    .update(
      canonicalDeployPlanPayload({
        targetId: input.target.id,
        releaseVersion: input.releaseVersion,
        commitSha: input.commitSha,
        plan,
      }),
    )
    .digest("hex");

  const now = new Date();
  const promoId = crypto.randomUUID();
  const payload: StoredPromotionPayload = {
    targetId: input.target.id,
    releaseId: input.releaseId,
    releaseVersion: input.releaseVersion,
    commitSha: input.commitSha,
    executionMode: "preview",
    planHash,
    plan,
    plannedBy: input.userID,
    approvedBy: null,
    approvedAt: null,
    runnerHandle: null,
  };

  const [created] = await ctx.database.db
    .insert(operation)
    .values({
      id: promoId,
      kind: PROMOTION_KIND,
      scopeType: "project",
      scopeId: input.projectID,
      idempotencyKey: `${PROMOTION_KIND}:${input.target.id}:${promoId}`,
      state: "plan_ready",
      payload,
      result: {
        summaryMessage: input.hasPulumiProgram
          ? `Dry-run estimate only (+${plan.summary.create} ~${plan.summary.update}). Configure KABIRO_PULUMI_RUNNER_IMAGE on this cluster to run live deployments.`
          : `Dry-run estimate only (+${plan.summary.create} ~${plan.summary.update}). Commit ${input.target.workingDir}/Pulumi.yaml to the repository to enable live deployments.`,
      },
      createdBy: input.userID,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!created) throw new CommandError("conflict", "Failed to save deployment plan.");
  return toPromotionView(created);
}
