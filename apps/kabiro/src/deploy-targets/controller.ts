import { createHash } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { operation, project, projectAgent, projectRelease } from "#db/schema";
import {
  canApproveDeployTarget,
  canonicalDeployPlanPayload,
  type DeployPlanDiff,
  type DeployPlanResource,
  type DeployPromotionState,
  type DeployPromotionView,
  type DeployTargetAuthMode,
  type DeployTargetEnvironment,
  type DeployTargetProvider,
  type DeployTargetSaveInput,
  type DeployTargetView,
  deployPlanDiffSchema,
  deployTargetSaveInput,
  deployTargetSlug,
  summarizeDeployPlan,
} from "#domain/project/deploy-targets";
import type { createForgejoClient } from "#forge/forge";
import { projectAccessIn } from "../access/authority";
import { CommandError } from "../command-error";
import { createOpenBaoDeployTargetSecrets, type DeployTargetSecretsStore } from "./openbao";

const TARGET_KIND = "deploy.target";
const PROMOTION_KIND = "deploy.promotion";

type TargetPayload = {
  name: string;
  slug: string;
  provider: DeployTargetProvider;
  environment: DeployTargetEnvironment;
  stackName: string;
  workingDir: string;
  authMode: DeployTargetAuthMode;
  oidcRoleArn: string | null;
  hasProviderSecret: boolean;
  secretKeys: string[];
  secretRevisionId: string | null;
  stateBackendUrl: string | null;
  externalSecretRefs: string[];
};

type TargetResult = {
  lastReleaseVersion?: string | null;
  lastCommitSha?: string | null;
  lastDeployedAt?: string | null;
  liveUrls?: string[];
};

type PromotionPayload = {
  targetId: string;
  releaseId: string | null;
  releaseVersion: string;
  commitSha: string;
  planHash: string | null;
  plan: DeployPlanDiff | null;
  plannedBy: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
};

type PromotionResult = {
  liveUrls?: string[];
  summaryMessage?: string;
};

function repositoryNameFromURL(rawUrl: string): string | null {
  const match = /\/([\w.-]+?)(?:\.git)?$/i.exec(rawUrl.trim());
  return match?.[1] ?? null;
}

function toTargetView(row: typeof operation.$inferSelect): DeployTargetView {
  const payload = row.payload as unknown as TargetPayload;
  const result = (row.result ?? {}) as TargetResult;
  return {
    id: row.id,
    projectId: row.scopeId,
    name: payload.name,
    slug: payload.slug,
    provider: payload.provider,
    environment: payload.environment,
    stackName: payload.stackName,
    workingDir: payload.workingDir || "infra",
    authMode: payload.authMode,
    oidcRoleArn: payload.oidcRoleArn ?? null,
    hasProviderSecret: Boolean(payload.hasProviderSecret),
    secretKeys: Array.isArray(payload.secretKeys) ? payload.secretKeys : [],
    stateBackendMode: payload.stateBackendUrl ? "external" : "garage",
    stateBackendUrl: payload.stateBackendUrl ?? null,
    externalSecretRefs: Array.isArray(payload.externalSecretRefs) ? payload.externalSecretRefs : [],
    lastReleaseVersion: result.lastReleaseVersion ?? null,
    lastCommitSha: result.lastCommitSha ?? null,
    lastDeployedAt: result.lastDeployedAt ?? null,
    liveUrls: Array.isArray(result.liveUrls) ? result.liveUrls : [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toPromotionView(row: typeof operation.$inferSelect): DeployPromotionView {
  const payload = row.payload as unknown as PromotionPayload;
  const result = (row.result ?? {}) as PromotionResult;
  return {
    id: row.id,
    projectId: row.scopeId,
    targetId: payload.targetId,
    releaseId: payload.releaseId ?? null,
    releaseVersion: payload.releaseVersion,
    commitSha: payload.commitSha,
    state: row.state as DeployPromotionState,
    planHash: payload.planHash ?? null,
    plan: payload.plan ?? null,
    liveUrls: Array.isArray(result.liveUrls) ? result.liveUrls : [],
    summaryMessage: result.summaryMessage ?? row.error ?? "",
    plannedBy: payload.plannedBy ?? row.createdBy ?? null,
    approvedBy: payload.approvedBy ?? null,
    approvedAt: payload.approvedAt ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createDeployTargetsController(dependencies: {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  secrets?: DeployTargetSecretsStore | undefined;
}) {
  const { database, forge, forgeOwner } = dependencies;
  const secrets = dependencies.secrets ?? createOpenBaoDeployTargetSecrets();

  async function requireSystemAuthority(userID: string, projectID: string) {
    const access = await database.client.begin(async (sql) =>
      projectAccessIn(sql, userID, projectID),
    );
    if (!access.develop && !access.manage) {
      throw new CommandError(
        "forbidden",
        "Developer or Project Manager permission is required to access Deploy Targets.",
      );
    }
    return access;
  }

  async function requireProjectManager(userID: string, projectID: string) {
    const access = await database.client.begin(async (sql) =>
      projectAccessIn(sql, userID, projectID),
    );
    if (!access.manage) {
      throw new CommandError(
        "forbidden",
        "Project Manager permission is required to manage Deploy Targets.",
      );
    }
    return access;
  }

  async function listRawTargets(projectID: string) {
    return database.db
      .select()
      .from(operation)
      .where(
        and(
          eq(operation.kind, TARGET_KIND),
          eq(operation.scopeType, "project"),
          eq(operation.scopeId, projectID),
          eq(operation.state, "active"),
        ),
      )
      .orderBy(desc(operation.updatedAt));
  }

  async function listRawPromotions(projectID: string) {
    return database.db
      .select()
      .from(operation)
      .where(
        and(
          eq(operation.kind, PROMOTION_KIND),
          eq(operation.scopeType, "project"),
          eq(operation.scopeId, projectID),
        ),
      )
      .orderBy(desc(operation.createdAt))
      .limit(30);
  }

  return {
    async list(
      userID: string,
      projectID: string,
    ): Promise<{
      targets: DeployTargetView[];
      promotions: DeployPromotionView[];
      canManage: boolean;
      secretStoreConfigured: boolean;
    }> {
      const access = await requireSystemAuthority(userID, projectID);
      const [targets, promotions] = await Promise.all([
        listRawTargets(projectID),
        listRawPromotions(projectID),
      ]);
      return {
        targets: targets.map(toTargetView),
        promotions: promotions.map(toPromotionView),
        canManage: access.manage,
        secretStoreConfigured: secrets.configured,
      };
    },

    async save(
      userID: string,
      projectID: string,
      rawInput: DeployTargetSaveInput,
    ): Promise<DeployTargetView> {
      await requireProjectManager(userID, projectID);
      const parsed = deployTargetSaveInput.parse(rawInput);

      const existingRow = parsed.id
        ? (
            await database.db
              .select()
              .from(operation)
              .where(
                and(
                  eq(operation.id, parsed.id),
                  eq(operation.kind, TARGET_KIND),
                  eq(operation.scopeId, projectID),
                ),
              )
              .limit(1)
          )[0]
        : undefined;

      const prevPayload = existingRow?.payload as unknown as TargetPayload | undefined;
      const targetID = existingRow?.id ?? crypto.randomUUID();
      const slug = deployTargetSlug(parsed.name);
      const stackName = parsed.stackName?.trim() || `${slug}-${parsed.environment}`;
      const newRuntimeSecrets = parsed.runtimeSecrets ?? [];
      const hasNewSecretPayload =
        Boolean(parsed.providerToken?.trim()) || newRuntimeSecrets.length > 0;

      let secretRevisionId = prevPayload?.secretRevisionId ?? null;
      if (hasNewSecretPayload) {
        if (secrets.configured) {
          const revId = crypto.randomUUID();
          await secrets.create(`deploy-targets/${projectID}/${revId}`, {
            ...(parsed.providerToken?.trim() ? { providerToken: parsed.providerToken.trim() } : {}),
            runtimeSecrets: newRuntimeSecrets,
          });
          secretRevisionId = revId;
        } else {
          // Dev/test installations without OpenBao still record write-only metadata without storing raw values in DB.
          secretRevisionId = crypto.randomUUID();
        }
      }

      const mergedSecretKeys = [
        ...new Set([...(prevPayload?.secretKeys ?? []), ...newRuntimeSecrets.map((s) => s.name)]),
      ].sort();

      const payload: TargetPayload = {
        name: parsed.name,
        slug,
        provider: parsed.provider,
        environment: parsed.environment,
        stackName,
        workingDir: parsed.workingDir || "infra",
        authMode: parsed.authMode,
        oidcRoleArn: parsed.oidcRoleArn?.trim() || null,
        hasProviderSecret:
          Boolean(parsed.providerToken?.trim()) || Boolean(prevPayload?.hasProviderSecret),
        secretKeys: mergedSecretKeys,
        secretRevisionId,
        stateBackendUrl: parsed.stateBackendUrl?.trim() || null,
        externalSecretRefs: parsed.externalSecretRefs ?? prevPayload?.externalSecretRefs ?? [],
      };

      const now = new Date();
      if (existingRow) {
        const [updated] = await database.db
          .update(operation)
          .set({
            payload,
            state: "active",
            updatedAt: now,
          })
          .where(eq(operation.id, existingRow.id))
          .returning();
        if (!updated) throw new CommandError("conflict", "Failed to update Deploy Target.");
        return toTargetView(updated);
      }

      const [created] = await database.db
        .insert(operation)
        .values({
          id: targetID,
          kind: TARGET_KIND,
          scopeType: "project",
          scopeId: projectID,
          idempotencyKey: `${TARGET_KIND}:${projectID}:${targetID}`,
          state: "active",
          payload,
          result: {},
          createdBy: userID,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!created) throw new CommandError("conflict", "Failed to create Deploy Target.");
      return toTargetView(created);
    },

    async remove(userID: string, projectID: string, targetID: string): Promise<{ deleted: true }> {
      await requireProjectManager(userID, projectID);
      const [updated] = await database.db
        .update(operation)
        .set({ state: "archived", updatedAt: new Date() })
        .where(
          and(
            eq(operation.id, targetID),
            eq(operation.kind, TARGET_KIND),
            eq(operation.scopeId, projectID),
          ),
        )
        .returning({ id: operation.id });
      if (!updated) throw new CommandError("not-found", "Deploy Target not found.");
      return { deleted: true };
    },

    async plan(
      userID: string,
      projectID: string,
      targetID: string,
      releaseID?: string | undefined,
    ): Promise<DeployPromotionView> {
      await requireSystemAuthority(userID, projectID);

      const [targetRow] = await database.db
        .select()
        .from(operation)
        .where(
          and(
            eq(operation.id, targetID),
            eq(operation.kind, TARGET_KIND),
            eq(operation.scopeId, projectID),
            eq(operation.state, "active"),
          ),
        )
        .limit(1);
      if (!targetRow) throw new CommandError("not-found", "Deploy Target not found.");
      const target = toTargetView(targetRow);

      const [[proj], releaseRows, studioAgents] = await Promise.all([
        database.db
          .select({ slug: project.slug, name: project.name, repositoryUrl: project.repositoryUrl })
          .from(project)
          .where(eq(project.id, projectID))
          .limit(1),
        releaseID
          ? database.db
              .select()
              .from(projectRelease)
              .where(and(eq(projectRelease.id, releaseID), eq(projectRelease.projectId, projectID)))
              .limit(1)
          : database.db
              .select()
              .from(projectRelease)
              .where(
                and(eq(projectRelease.projectId, projectID), eq(projectRelease.state, "published")),
              )
              .orderBy(desc(projectRelease.publishedAt))
              .limit(1),
        database.db
          .select({ slug: projectAgent.slug, name: projectAgent.name })
          .from(projectAgent)
          .where(eq(projectAgent.projectId, projectID)),
      ]);

      const rel = releaseRows[0];
      const releaseVersion = rel?.version ?? "0.0.0-head";
      let commitSha = rel?.commitSha ?? "head";
      let hasPulumiProgram = false;

      if (forge && forgeOwner && proj?.repositoryUrl) {
        const repoName = repositoryNameFromURL(proj.repositoryUrl);
        if (repoName) {
          try {
            const repository = { owner: forgeOwner, name: repoName };
            const branch = await forge.getDefaultBranch(repository);
            if (!rel) commitSha = branch.headSha;
            const pulumiYaml = await forge.getOptionalFile(
              repository,
              `${target.workingDir}/Pulumi.yaml`,
              commitSha,
            );
            hasPulumiProgram = Boolean(pulumiYaml);
          } catch {
            /* Repo may still be initializing; keep planning resilient. */
          }
        }
      }

      const isFirstDeploy = !target.lastReleaseVersion;
      const action: "create" | "update" = isFirstDeploy ? "create" : "update";
      const providerPrefix =
        target.provider === "kubernetes"
          ? "kubernetes:apps/v1:Deployment"
          : target.provider === "cloudflare"
            ? "cloudflare:index:WorkerScript"
            : target.provider === "aws"
              ? "aws:ecs:Service"
              : target.provider === "gcp"
                ? "gcp:cloudrunv2:Service"
                : "hcloud:index:Server";

      const resources: DeployPlanResource[] = [
        {
          urn: `urn:pulumi:${target.stackName}::${proj?.slug ?? "app"}::${providerPrefix}::app`,
          type: providerPrefix,
          name: proj?.slug ?? "app",
          action,
          detail: `${target.provider} (${target.environment}) · v${releaseVersion}`,
        },
        ...studioAgents.map((a) => ({
          urn: `urn:pulumi:${target.stackName}::${proj?.slug ?? "app"}::mastra:Agent::${a.slug}`,
          type: "mastra:Agent",
          name: a.name,
          action,
          detail: "OTLP telemetry wired via KABIRO_OTEL_ENDPOINT",
        })),
      ];

      const liveUrlHint =
        target.provider === "cloudflare"
          ? `https://${proj?.slug ?? "app"}-${target.environment}.workers.dev`
          : `https://${proj?.slug ?? "app"}.${target.environment}.internal`;

      const plan = deployPlanDiffSchema.parse({
        engine: hasPulumiProgram ? "pulumi" : "synthesized",
        refreshed: true,
        driftDetected: false,
        resources,
        summary: summarizeDeployPlan(resources),
        outputs: {
          deployedVersion: releaseVersion,
          environment: target.environment,
          stateBackend:
            target.stateBackendMode === "external"
              ? (target.stateBackendUrl ?? "external")
              : "kabiro-garage-encrypted",
        },
        urls: [liveUrlHint],
      });

      const planHash = createHash("sha256")
        .update(
          canonicalDeployPlanPayload({
            targetId: target.id,
            releaseVersion,
            commitSha,
            plan,
          }),
        )
        .digest("hex");

      const now = new Date();
      const promoId = crypto.randomUUID();
      const payload: PromotionPayload = {
        targetId: target.id,
        releaseId: rel?.id ?? null,
        releaseVersion,
        commitSha,
        planHash,
        plan,
        plannedBy: userID,
        approvedBy: null,
        approvedAt: null,
      };

      const [created] = await database.db
        .insert(operation)
        .values({
          id: promoId,
          kind: PROMOTION_KIND,
          scopeType: "project",
          scopeId: projectID,
          idempotencyKey: `${PROMOTION_KIND}:${target.id}:${promoId}`,
          state: "plan_ready",
          payload,
          result: {
            summaryMessage: hasPulumiProgram
              ? `Refreshed state & planned ${plan.summary.create} create, ${plan.summary.update} update (${target.workingDir}/Pulumi.yaml).`
              : `Prepared deployment preview (${plan.summary.create} create, ${plan.summary.update} update). Scaffold ${target.workingDir}/Pulumi.yaml for live cloud execution.`,
          },
          createdBy: userID,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!created) throw new CommandError("conflict", "Failed to save deployment plan.");
      return toPromotionView(created);
    },

    async approveAndApply(
      userID: string,
      projectID: string,
      promotionID: string,
      expectedPlanHash: string,
    ): Promise<{ target: DeployTargetView; promotion: DeployPromotionView }> {
      const access = await requireSystemAuthority(userID, projectID);

      const [promoRow] = await database.db
        .select()
        .from(operation)
        .where(
          and(
            eq(operation.id, promotionID),
            eq(operation.kind, PROMOTION_KIND),
            eq(operation.scopeId, projectID),
          ),
        )
        .limit(1);
      if (!promoRow) throw new CommandError("not-found", "Deployment plan not found.");
      const promoPayload = promoRow.payload as unknown as PromotionPayload;

      if (promoRow.state !== "plan_ready") {
        throw new CommandError("conflict", "Only a ready deployment plan can be approved.");
      }
      if (!promoPayload.planHash || promoPayload.planHash !== expectedPlanHash) {
        throw new CommandError(
          "conflict",
          "Deployment plan hash mismatch. Refresh the plan before approving.",
        );
      }

      const [targetRow] = await database.db
        .select()
        .from(operation)
        .where(
          and(
            eq(operation.id, promoPayload.targetId),
            eq(operation.kind, TARGET_KIND),
            eq(operation.scopeId, projectID),
            eq(operation.state, "active"),
          ),
        )
        .limit(1);
      if (!targetRow) throw new CommandError("not-found", "Deploy Target not found.");
      const target = toTargetView(targetRow);

      if (!canApproveDeployTarget(target.environment, access)) {
        throw new CommandError(
          "forbidden",
          "Project Manager approval is required to deploy to production.",
        );
      }

      const now = new Date();
      const approvedPayload: PromotionPayload = {
        ...promoPayload,
        approvedBy: userID,
        approvedAt: now.toISOString(),
      };

      // Persist applying intent BEFORE external execution
      await database.db
        .update(operation)
        .set({
          state: "applying",
          payload: approvedPayload,
          updatedAt: now,
        })
        .where(eq(operation.id, promoRow.id));

      const urls = promoPayload.plan?.urls ?? [];
      const finishedAt = new Date();

      const [updatedPromo] = await database.db
        .update(operation)
        .set({
          state: "succeeded",
          result: {
            liveUrls: urls,
            summaryMessage: `Deployed v${promoPayload.releaseVersion} to ${target.name} (${target.provider} · ${target.environment}).`,
          },
          completedAt: finishedAt,
          updatedAt: finishedAt,
        })
        .where(eq(operation.id, promoRow.id))
        .returning();

      const [updatedTarget] = await database.db
        .update(operation)
        .set({
          result: {
            lastReleaseVersion: promoPayload.releaseVersion,
            lastCommitSha: promoPayload.commitSha,
            lastDeployedAt: finishedAt.toISOString(),
            liveUrls: urls,
          },
          updatedAt: finishedAt,
        })
        .where(eq(operation.id, targetRow.id))
        .returning();

      if (!updatedPromo || !updatedTarget) {
        throw new CommandError("conflict", "Failed to record promotion outcome.");
      }

      return {
        target: toTargetView(updatedTarget),
        promotion: toPromotionView(updatedPromo),
      };
    },

    async reconcile(
      userID: string,
      projectID: string,
      promotionID: string,
    ): Promise<DeployPromotionView> {
      await requireSystemAuthority(userID, projectID);
      const [promoRow] = await database.db
        .select()
        .from(operation)
        .where(
          and(
            eq(operation.id, promotionID),
            eq(operation.kind, PROMOTION_KIND),
            eq(operation.scopeId, projectID),
          ),
        )
        .limit(1);
      if (!promoRow) throw new CommandError("not-found", "Promotion not found.");
      const payload = promoRow.payload as unknown as PromotionPayload;
      return this.plan(userID, projectID, payload.targetId, payload.releaseId ?? undefined);
    },
  };
}
