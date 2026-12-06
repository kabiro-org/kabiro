import { createHash } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { monitoringHook, operation, project, projectAgent, projectRelease } from "#db/schema";
import {
  canApproveDeployTarget,
  canonicalDeployPlanPayload,
  type DeployPlanResource,
  type DeployPromotionState,
  type DeployPromotionView,
  type DeployReleaseArtifactRef,
  type DeployTargetConnectionTestResult,
  type DeployTargetSaveInput,
  type DeployTargetVerifyDraftInput,
  type DeployTargetView,
  deployPlanDiffSchema,
  deployTargetSaveInput,
  deployTargetSlug,
  deployTargetVerifyDraftInput,
  generatePulumiStarterFiles,
  type StoredPromotionPayload,
  type StoredTargetPayload,
  storedPromotionPayloadSchema,
  storedPromotionResultSchema,
  storedTargetPayloadSchema,
  storedTargetResultSchema,
  summarizeDeployPlan,
} from "#domain/project/deploy-targets";
import { releaseArtifact, releasePackageOwner } from "#domain/project/release";
import type { createForgejoClient } from "#forge/forge";
import { projectAccessIn } from "../access/authority";
import { CommandError } from "../command-error";
import { deriveDeployOtelToken } from "../monitoring/api";
import { runDeployTargetConnectionTest } from "./connection-test";
import { createKabiroDeployOidcIssuer, type KabiroDeployOidcIssuer } from "./oidc";
import {
  createOpenBaoDeployTargetSecrets,
  type DeployTargetSecretsStore,
  type StoredDeployTargetSecret,
} from "./openbao";
import {
  createPulumiDeployRunner,
  type DeployExecutionRunner,
  type DeployRunnerResult,
} from "./pulumi-runner";

const TARGET_KIND = "deploy.target";
const PROMOTION_KIND = "deploy.promotion";

function repositoryNameFromURL(rawUrl: string): string | null {
  const match = /\/([\w.-]+?)(?:\.git)?$/i.exec(rawUrl.trim());
  return match?.[1] ?? null;
}

function resolveCloneURL(rawUrl: string | null | undefined, transportOrigin?: string): string {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) return "";
  if (!transportOrigin) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const transport = new URL(transportOrigin);
    parsed.protocol = transport.protocol;
    parsed.host = transport.host;
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

function parseTargetPayload(raw: unknown): StoredTargetPayload {
  return storedTargetPayloadSchema.parse(raw);
}

function parsePromotionPayload(raw: unknown): StoredPromotionPayload {
  return storedPromotionPayloadSchema.parse(raw);
}

function toTargetView(row: typeof operation.$inferSelect): DeployTargetView {
  const payload = parseTargetPayload(row.payload);
  const result = storedTargetResultSchema.catch({}).parse(row.result ?? {});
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
    secretKeys: payload.secretKeys,
    stackConfig: payload.stackConfig,
    stateBackendMode: payload.stateBackendUrl ? "external" : "garage",
    stateBackendUrl: payload.stateBackendUrl ?? null,
    externalSecretRefs: payload.externalSecretRefs,
    lastReleaseVersion: result.lastReleaseVersion ?? null,
    lastCommitSha: result.lastCommitSha ?? null,
    lastDeployedAt: result.lastDeployedAt ?? null,
    liveUrls: result.liveUrls ?? [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toPromotionView(row: typeof operation.$inferSelect): DeployPromotionView {
  const payload = parsePromotionPayload(row.payload);
  const result = storedPromotionResultSchema.catch({}).parse(row.result ?? {});
  return {
    id: row.id,
    projectId: row.scopeId,
    targetId: payload.targetId,
    releaseId: payload.releaseId ?? null,
    releaseVersion: payload.releaseVersion,
    commitSha: payload.commitSha,
    state: row.state as DeployPromotionState,
    executionMode: payload.executionMode ?? "preview",
    planHash: payload.planHash ?? null,
    plan: payload.plan ?? null,
    liveUrls: result.liveUrls ?? [],
    summaryMessage: result.summaryMessage ?? row.error ?? "",
    logs: result.logs ?? "",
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
  forgeTransportOrigin?: string | undefined;
  forgePublicOrigin?: string | undefined;
  kabiroOrigin?: string | undefined;
  runtimeSecret?: string | undefined;
  secrets?: DeployTargetSecretsStore | undefined;
  runner?: DeployExecutionRunner | undefined;
  oidcIssuer?: KabiroDeployOidcIssuer | undefined;
  fetchImpl?: typeof fetch | undefined;
  ensureDefaultOtelHook?:
    | ((projectID: string, userID: string) => Promise<{ id: string; version: number } | null>)
    | undefined;
  resolveRegistryPullCredential?:
    | ((
        projectID: string,
        userID: string,
      ) => Promise<{ username: string; password: string } | null>)
    | undefined;
}) {
  const {
    database,
    forge,
    forgeOwner,
    forgeTransportOrigin,
    forgePublicOrigin,
    kabiroOrigin,
    runtimeSecret,
    ensureDefaultOtelHook,
    resolveRegistryPullCredential,
  } = dependencies;
  const secrets = dependencies.secrets ?? createOpenBaoDeployTargetSecrets();
  const runner =
    dependencies.runner ??
    createPulumiDeployRunner({ runtimeSecret: dependencies.runtimeSecret ?? "" });
  const oidcIssuer =
    dependencies.oidcIssuer ??
    (kabiroOrigin ? createKabiroDeployOidcIssuer({ kabiroOrigin }) : undefined);
  const doFetch = dependencies.fetchImpl ?? fetch;

  function oidcAudienceForTarget(target: DeployTargetView): string {
    if (target.provider === "gcp") {
      const partA = target.oidcRoleArn?.split("|")[0]?.trim();
      if (partA?.includes("workloadIdentityPools/")) {
        return partA.startsWith("//iam.googleapis.com/")
          ? partA
          : `//iam.googleapis.com/${partA.replace(/^\/+/, "")}`;
      }
      return "https://iam.googleapis.com";
    }
    if (target.provider === "azure") return "api://AzureADTokenExchange";
    return "sts.amazonaws.com";
  }

  async function mintOidcTokenIfNeeded(
    projectID: string,
    projectSlug: string,
    target: DeployTargetView,
  ): Promise<string | null> {
    if (target.authMode !== "oidc" || !oidcIssuer) return null;
    await oidcIssuer.ensureInitialized();
    const subject = oidcIssuer.subjectForTarget({
      projectSlug,
      targetSlug: target.slug,
      environment: target.environment,
    });
    return oidcIssuer.mintRunnerToken({
      subject,
      audience: oidcAudienceForTarget(target),
      projectId: projectID,
      targetId: target.id,
      environment: target.environment,
    });
  }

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

  async function resolveProjectOtelCredentials(
    projectID: string,
  ): Promise<{ endpoint: string | null; token: string | null }> {
    if (!kabiroOrigin) return { endpoint: null, token: null };
    const [hook] = await database.db
      .select({ id: monitoringHook.id, version: monitoringHook.version })
      .from(monitoringHook)
      .where(and(eq(monitoringHook.projectId, projectID), eq(monitoringHook.enabled, true)))
      .limit(1);
    if (!hook) return { endpoint: null, token: null };
    const endpoint = `${kabiroOrigin.replace(/\/+$/, "")}/hooks/monitoring/${hook.id}/v1/traces`;
    const token = runtimeSecret
      ? deriveDeployOtelToken({
          signingKey: runtimeSecret,
          projectId: projectID,
          hookId: hook.id,
          hookVersion: hook.version,
        })
      : null;
    return { endpoint, token };
  }

  function resolveReleaseArtifacts(
    rawArtifacts: unknown,
    projectID: string,
  ): DeployReleaseArtifactRef[] {
    if (!Array.isArray(rawArtifacts) || rawArtifacts.length === 0) return [];
    const registryHost = resolveRegistryHost();
    const pkgOwner = releasePackageOwner(projectID);
    const out: DeployReleaseArtifactRef[] = [];
    for (const item of rawArtifacts) {
      const parsed = releaseArtifact.safeParse(item);
      if (!parsed.success) continue;
      const a = parsed.data;
      const imageRef =
        a.kind === "image" && registryHost
          ? `${registryHost}/${pkgOwner}/${a.name}@${a.digest}`
          : undefined;
      out.push({
        kind: a.kind,
        name: a.name,
        digest: a.digest,
        ...(imageRef ? { imageRef } : {}),
        ...(a.filename ? { filename: a.filename } : {}),
      });
    }
    return out;
  }

  async function loadTargetCredentials(projectID: string, secretRevisionId: string | null) {
    if (!secretRevisionId || !secrets.configured) return undefined;
    return secrets.read(`deploy-targets/${projectID}/${secretRevisionId}`);
  }

  async function settlePlanOutcome(
    promoId: string,
    target: DeployTargetView,
    basePayload: StoredPromotionPayload,
    runResult: DeployRunnerResult,
  ): Promise<DeployPromotionView> {
    const finishedAt = new Date();
    if (runResult.status !== "ok") {
      const [failedRow] = await database.db
        .update(operation)
        .set({
          state: "plan_failed",
          error: runResult.error,
          payload: { ...basePayload, runnerHandle: null },
          result: {
            summaryMessage: runResult.error,
            logs: runResult.logs,
          },
          completedAt: finishedAt,
          updatedAt: finishedAt,
        })
        .where(eq(operation.id, promoId))
        .returning();
      if (!failedRow) throw new CommandError("conflict", "Failed to record plan failure.");
      return toPromotionView(failedRow);
    }

    const planHash = createHash("sha256")
      .update(
        canonicalDeployPlanPayload({
          targetId: target.id,
          releaseVersion: basePayload.releaseVersion,
          commitSha: basePayload.commitSha,
          plan: runResult.plan,
        }),
      )
      .digest("hex");

    const driftPrefix = runResult.plan.driftDetected ? "Drift detected · " : "";
    const [readyRow] = await database.db
      .update(operation)
      .set({
        state: "plan_ready",
        payload: {
          ...basePayload,
          executionMode: runResult.executionMode,
          planHash,
          plan: runResult.plan,
          runnerHandle: null,
        },
        result: {
          liveUrls: runResult.liveUrls,
          logs: runResult.logs,
          summaryMessage: `${driftPrefix}Pulumi plan ready (+${runResult.plan.summary.create} ~${runResult.plan.summary.update} -${runResult.plan.summary.delete}).`,
        },
        updatedAt: finishedAt,
      })
      .where(eq(operation.id, promoId))
      .returning();
    if (!readyRow) throw new CommandError("conflict", "Failed to save Pulumi plan.");
    return toPromotionView(readyRow);
  }

  async function settleApplyOutcome(
    promoId: string,
    targetRowId: string,
    target: DeployTargetView,
    approvedPayload: StoredPromotionPayload,
    applyResult: DeployRunnerResult,
  ): Promise<{ target: DeployTargetView; promotion: DeployPromotionView }> {
    const finishedAt = new Date();
    if (applyResult.status === "failed" || applyResult.status === "uncertain") {
      const nextState: DeployPromotionState =
        applyResult.status === "uncertain" ? "uncertain" : "failed";
      const [failedPromo] = await database.db
        .update(operation)
        .set({
          state: nextState,
          error: applyResult.error,
          payload: { ...approvedPayload, runnerHandle: null },
          result: {
            summaryMessage: applyResult.error,
            logs: applyResult.logs,
          },
          completedAt: finishedAt,
          updatedAt: finishedAt,
        })
        .where(eq(operation.id, promoId))
        .returning();
      if (!failedPromo) {
        throw new CommandError("conflict", "Failed to record promotion status.");
      }
      return {
        target,
        promotion: toPromotionView(failedPromo),
      };
    }

    const urls =
      applyResult.liveUrls.length > 0 ? applyResult.liveUrls : (approvedPayload.plan?.urls ?? []);
    const [updatedPromo] = await database.db
      .update(operation)
      .set({
        state: "succeeded",
        payload: {
          ...approvedPayload,
          executionMode: applyResult.executionMode,
          plan: applyResult.plan,
          runnerHandle: null,
        },
        result: {
          liveUrls: urls,
          logs: applyResult.logs,
          summaryMessage: `Deployed v${approvedPayload.releaseVersion} to ${target.name} (${target.provider} · ${target.environment}).`,
        },
        completedAt: finishedAt,
        updatedAt: finishedAt,
      })
      .where(eq(operation.id, promoId))
      .returning();

    const [updatedTarget] = await database.db
      .update(operation)
      .set({
        result: {
          lastReleaseVersion: approvedPayload.releaseVersion,
          lastCommitSha: approvedPayload.commitSha,
          lastDeployedAt: finishedAt.toISOString(),
          liveUrls: urls,
        },
        updatedAt: finishedAt,
      })
      .where(eq(operation.id, targetRowId))
      .returning();

    if (!updatedPromo || !updatedTarget) {
      throw new CommandError("conflict", "Failed to record promotion outcome.");
    }
    return {
      target: toTargetView(updatedTarget),
      promotion: toPromotionView(updatedPromo),
    };
  }

  const lastProjectPollAt = new Map<string, number>();

  function resolveRegistryHost(): string {
    const registrySource = forgePublicOrigin || forgeTransportOrigin || "";
    if (!registrySource) return "";
    try {
      return new URL(registrySource).host;
    } catch {
      return "";
    }
  }

  async function pollPromotionRow(row: typeof operation.$inferSelect): Promise<void> {
    if (!runner.configured || !runner.poll) return;
    const parsed = storedPromotionPayloadSchema.safeParse(row.payload);
    if (!parsed.success) return;
    const promoPayload = parsed.data;
    const handle = promoPayload.runnerHandle;
    if (!handle) {
      const ageMs = Date.now() - row.updatedAt.getTime();
      if (ageMs < 60_000) return;
      const nextState: DeployPromotionState =
        row.state === "applying" ? "uncertain" : "plan_failed";
      const finishedAt = new Date();
      const msg =
        row.state === "applying"
          ? "Deployment was interrupted before confirmation. Refresh state to verify live resources."
          : "Deployment preview was interrupted before completing.";
      await database.db
        .update(operation)
        .set({
          state: nextState,
          error: msg,
          result: { summaryMessage: msg },
          completedAt: finishedAt,
          updatedAt: finishedAt,
        })
        .where(eq(operation.id, row.id));
      return;
    }

    const [targetRow] = await database.db
      .select()
      .from(operation)
      .where(and(eq(operation.id, promoPayload.targetId), eq(operation.kind, TARGET_KIND)))
      .limit(1);
    if (!targetRow) return;
    const target = toTargetView(targetRow);
    const rawTarget = parseTargetPayload(targetRow.payload);
    const creds = await loadTargetCredentials(row.scopeId, rawTarget.secretRevisionId);
    const secretsToScrub: string[] = [];
    if (creds?.providerToken) secretsToScrub.push(creds.providerToken);
    for (const s of creds?.runtimeSecrets ?? []) {
      if (s.value) secretsToScrub.push(s.value);
    }

    const poll = await runner.poll(handle, {
      target,
      projectId: row.scopeId,
      releaseVersion: promoPayload.releaseVersion,
      secretsToScrub,
    });
    if (poll.status === "running") {
      const prevResult = storedPromotionResultSchema.catch({}).parse(row.result ?? {});
      const phaseLabel = poll.phase ? ` (${poll.phase})` : "";
      const nextSummary =
        row.state === "applying"
          ? `Deploying v${promoPayload.releaseVersion} to ${target.name}${phaseLabel}…`
          : `Planning v${promoPayload.releaseVersion} on ${target.name}${phaseLabel}…`;
      if (poll.logs !== prevResult.logs || nextSummary !== prevResult.summaryMessage) {
        await database.db
          .update(operation)
          .set({
            result: {
              ...prevResult,
              summaryMessage: nextSummary,
              ...(poll.logs ? { logs: poll.logs } : {}),
            },
            updatedAt: new Date(),
          })
          .where(eq(operation.id, row.id));
      }
      return;
    }

    if (row.state === "planning") {
      await settlePlanOutcome(row.id, target, promoPayload, poll);
    } else {
      await settleApplyOutcome(row.id, targetRow.id, target, promoPayload, poll);
    }
  }

  async function recoverActivePromotions(): Promise<void> {
    if (!runner.configured || !runner.poll) return;
    const activeRows = await database.db
      .select()
      .from(operation)
      .where(
        and(eq(operation.kind, PROMOTION_KIND), inArray(operation.state, ["planning", "applying"])),
      )
      .limit(25);

    for (const row of activeRows) {
      await pollPromotionRow(row);
    }
  }

  return {
    recover: recoverActivePromotions,

    async list(
      userID: string,
      projectID: string,
    ): Promise<{
      targets: DeployTargetView[];
      promotions: DeployPromotionView[];
      canManage: boolean;
      secretStoreConfigured: boolean;
      runnerConfigured: boolean;
      runnerMode: "kubernetes-pod" | "local-pulumi" | "disabled";
      oidcIssuerUrl: string | null;
      oidcPublicHttpsReady: boolean;
    }> {
      const access = await requireSystemAuthority(userID, projectID);
      let [targets, promotions] = await Promise.all([
        listRawTargets(projectID),
        listRawPromotions(projectID),
      ]);
      // Stream live pod logs on demand when a promotion is actively running (throttled to 1.5s/project)
      const activeForProject = promotions.filter(
        (p) => p.state === "planning" || p.state === "applying",
      );
      if (activeForProject.length > 0 && runner.configured && runner.poll) {
        const now = Date.now();
        const prev = lastProjectPollAt.get(projectID) ?? 0;
        if (now - prev >= 1_500) {
          lastProjectPollAt.set(projectID, now);
          await Promise.all(activeForProject.slice(0, 3).map((row) => pollPromotionRow(row)));
          [targets, promotions] = await Promise.all([
            listRawTargets(projectID),
            listRawPromotions(projectID),
          ]);
        }
      }
      return {
        targets: targets.map(toTargetView),
        promotions: promotions.map(toPromotionView),
        canManage: access.manage,
        secretStoreConfigured: secrets.configured,
        runnerConfigured: runner.configured,
        runnerMode: runner.mode,
        oidcIssuerUrl: oidcIssuer?.issuerUrl ?? null,
        oidcPublicHttpsReady: oidcIssuer?.publicHttpsReady ?? false,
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

      const prevPayload = existingRow ? parseTargetPayload(existingRow.payload) : undefined;
      const targetID = existingRow?.id ?? crypto.randomUUID();
      const slug = deployTargetSlug(parsed.name);
      const stackName = parsed.stackName?.trim() || `${slug}-${parsed.environment}`;
      const newRuntimeSecrets = parsed.runtimeSecrets ?? [];
      const removeKeys = new Set(parsed.removeSecretKeys ?? []);
      const trimmedNewToken = parsed.providerToken?.trim() ?? "";
      const secretMutationRequested =
        Boolean(trimmedNewToken) || newRuntimeSecrets.length > 0 || removeKeys.size > 0;

      let secretRevisionId = prevPayload?.secretRevisionId ?? null;
      let hasProviderSecret = Boolean(prevPayload?.hasProviderSecret);
      let mergedSecretKeys = (prevPayload?.secretKeys ?? []).filter((k) => !removeKeys.has(k));

      if (secretMutationRequested) {
        if (secrets.configured) {
          // Always merge with previous OpenBao revision so adding a runtime secret NEVER wipes providerToken (or vice versa).
          const prevSecret: StoredDeployTargetSecret | undefined = prevPayload?.secretRevisionId
            ? await secrets.read(`deploy-targets/${projectID}/${prevPayload.secretRevisionId}`)
            : undefined;
          const mergedProviderToken = trimmedNewToken || prevSecret?.providerToken?.trim() || "";
          const runtimeMap = new Map<string, string>();
          for (const item of prevSecret?.runtimeSecrets ?? []) {
            if (!removeKeys.has(item.name)) runtimeMap.set(item.name, item.value);
          }
          for (const item of newRuntimeSecrets) {
            if (!removeKeys.has(item.name)) runtimeMap.set(item.name, item.value);
          }
          const mergedRuntimeSecrets = [...runtimeMap.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, value]) => ({ name, value }));

          const revId = crypto.randomUUID();
          await secrets.create(`deploy-targets/${projectID}/${revId}`, {
            ...(mergedProviderToken ? { providerToken: mergedProviderToken } : {}),
            runtimeSecrets: mergedRuntimeSecrets,
          });
          secretRevisionId = revId;
          hasProviderSecret = Boolean(mergedProviderToken);
          mergedSecretKeys = mergedRuntimeSecrets.map((s) => s.name);
        } else {
          // Local/test installs without OpenBao cannot store real secrets; record keys honestly without faking a stored token.
          hasProviderSecret = Boolean(trimmedNewToken) || Boolean(prevPayload?.hasProviderSecret);
          mergedSecretKeys = [
            ...new Set([...mergedSecretKeys, ...newRuntimeSecrets.map((s) => s.name)]),
          ].sort();
        }
      }

      const payload: StoredTargetPayload = {
        name: parsed.name,
        slug,
        provider: parsed.provider,
        environment: parsed.environment,
        stackName,
        workingDir: parsed.workingDir || "infra",
        authMode: parsed.authMode,
        oidcRoleArn: parsed.oidcRoleArn?.trim() || null,
        hasProviderSecret,
        secretKeys: mergedSecretKeys,
        secretRevisionId,
        stackConfig: parsed.stackConfig ?? prevPayload?.stackConfig ?? {},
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
      // Auto-provision a default observe-only OTLP monitoring hook so deployed apps light up the canvas immediately
      if (ensureDefaultOtelHook) {
        await ensureDefaultOtelHook(projectID, userID).catch(() => null);
      }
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

    async scaffoldInfra(
      userID: string,
      projectID: string,
      targetID: string,
    ): Promise<{ branch: string; commitSha: string; files: string[] }> {
      await requireSystemAuthority(userID, projectID);
      if (!forge || !forgeOwner) {
        throw new CommandError("unavailable", "Project Git repository is not configured.");
      }

      const [[targetRow], [proj]] = await Promise.all([
        database.db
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
          .limit(1),
        database.db
          .select({ slug: project.slug, repositoryUrl: project.repositoryUrl })
          .from(project)
          .where(eq(project.id, projectID))
          .limit(1),
      ]);
      if (!targetRow) throw new CommandError("not-found", "Deploy Target not found.");
      const target = toTargetView(targetRow);
      const repoName = proj?.repositoryUrl ? repositoryNameFromURL(proj.repositoryUrl) : null;
      if (!repoName) {
        throw new CommandError("conflict", "Project repository has not been initialized yet.");
      }

      const repository = { owner: forgeOwner, name: repoName };
      const defaultBranch = await forge.getDefaultBranch(repository);
      const existingYaml = await forge.getOptionalFile(
        repository,
        `${target.workingDir}/Pulumi.yaml`,
        defaultBranch.headSha,
      );
      if (existingYaml) {
        throw new CommandError(
          "conflict",
          `${target.workingDir}/Pulumi.yaml already exists in the repository.`,
        );
      }

      const starterFiles = generatePulumiStarterFiles({
        projectSlug: proj?.slug ?? "app",
        provider: target.provider,
        workingDir: target.workingDir,
      });

      // Commit to an isolated review branch instead of pushing directly to the protected default branch.
      const reviewBranch = `kabiro/scaffold-infra-${target.slug}-${crypto.randomUUID().slice(0, 6)}`;
      await forge.ensureBranch(repository, reviewBranch, defaultBranch.headSha);

      const result = await forge.upsertFiles({
        repository,
        branch: reviewBranch,
        message: `Scaffold Pulumi TypeScript starter in ${target.workingDir}/ for ${target.name}`,
        files: starterFiles,
      });
      return {
        branch: reviewBranch,
        commitSha: result.commitSha,
        files: starterFiles.map((f) => f.path),
      };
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
      const rawTargetPayload = parseTargetPayload(targetRow.payload);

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

      const cloneUrl = resolveCloneURL(proj?.repositoryUrl, forgeTransportOrigin);
      const shouldRunIsolatedPulumi =
        runner.configured && (hasPulumiProgram || (!forge && Boolean(cloneUrl)));

      if (shouldRunIsolatedPulumi) {
        const promoId = crypto.randomUUID();
        const startedAt = new Date();
        const initialPayload: StoredPromotionPayload = {
          targetId: target.id,
          releaseId: rel?.id ?? null,
          releaseVersion,
          commitSha,
          executionMode: runner.mode === "disabled" ? "preview" : runner.mode,
          planHash: null,
          plan: null,
          plannedBy: userID,
          approvedBy: null,
          approvedAt: null,
          runnerHandle: null,
        };

        // Persist planning intent BEFORE spawning the isolated runner
        const [insertedRow] = await database.db
          .insert(operation)
          .values({
            id: promoId,
            kind: PROMOTION_KIND,
            scopeType: "project",
            scopeId: projectID,
            idempotencyKey: `${PROMOTION_KIND}:${target.id}:${promoId}`,
            state: "planning",
            payload: initialPayload,
            result: { summaryMessage: "Running Pulumi preview in isolated runner…" },
            createdBy: userID,
            createdAt: startedAt,
            updatedAt: startedAt,
          })
          .returning();

        const releaseArtifacts = resolveReleaseArtifacts(rel?.artifacts, projectID);
        const hasPrivateImage = releaseArtifacts.some((a) => a.kind === "image" && a.imageRef);
        const [credentials, otel, pullCred] = await Promise.all([
          loadTargetCredentials(projectID, rawTargetPayload.secretRevisionId),
          resolveProjectOtelCredentials(projectID),
          hasPrivateImage && resolveRegistryPullCredential
            ? resolveRegistryPullCredential(projectID, userID).catch(() => null)
            : Promise.resolve(null),
        ]);

        const projSlug = proj?.slug ?? "app";
        const registryHost = resolveRegistryHost();
        const packageOwner = releasePackageOwner(projectID);
        const request = {
          mode: "plan" as const,
          promotionId: promoId,
          projectId: projectID,
          projectSlug: projSlug,
          target,
          commitSha,
          releaseVersion,
          releaseArtifacts,
          ...(registryHost ? { registryHost, packageOwner } : {}),
          ...(pullCred
            ? { registryPullUsername: pullCred.username, registryPullToken: pullCred.password }
            : {}),
          repositoryCloneUrl: cloneUrl,
          credentials,
          otelEndpoint: otel.endpoint,
          otelToken: otel.token,
          oidcToken: await mintOidcTokenIfNeeded(projectID, projSlug, target),
        };

        // Prefer non-blocking async K8s Pod start so HTTP requests never block for 10 minutes
        if (runner.start) {
          const started = await runner.start(request);
          if (started.status === "started") {
            const [runningRow] = await database.db
              .update(operation)
              .set({
                payload: {
                  ...initialPayload,
                  executionMode: started.executionMode,
                  runnerHandle: started.handle,
                },
                updatedAt: new Date(),
              })
              .where(eq(operation.id, promoId))
              .returning();
            return toPromotionView(runningRow ?? (insertedRow as typeof operation.$inferSelect));
          }
          return settlePlanOutcome(promoId, target, initialPayload, started);
        }

        const runResult = await runner.execute(request);
        return settlePlanOutcome(promoId, target, initialPayload, runResult);
      }

      // Dry-run synthesized preview (read-only estimate; NEVER approvable as a live deploy)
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
                : target.provider === "azure"
                  ? "azure-native:app:ContainerApp"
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

      const plan = deployPlanDiffSchema.parse({
        engine: "synthesized",
        refreshed: false,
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
        urls: [],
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
      const payload: StoredPromotionPayload = {
        targetId: target.id,
        releaseId: rel?.id ?? null,
        releaseVersion,
        commitSha,
        executionMode: "preview",
        planHash,
        plan,
        plannedBy: userID,
        approvedBy: null,
        approvedAt: null,
        runnerHandle: null,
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
              ? `Dry-run estimate only (+${plan.summary.create} ~${plan.summary.update}). Configure KABIRO_PULUMI_RUNNER_IMAGE on this cluster to run live deployments.`
              : `Dry-run estimate only (+${plan.summary.create} ~${plan.summary.update}). Commit ${target.workingDir}/Pulumi.yaml to the repository to enable live deployments.`,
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
      const promoPayload = parsePromotionPayload(promoRow.payload);

      if (promoRow.state !== "plan_ready") {
        throw new CommandError("conflict", "Only a ready deployment plan can be approved.");
      }
      if (!promoPayload.planHash || promoPayload.planHash !== expectedPlanHash) {
        throw new CommandError(
          "conflict",
          "Deployment plan hash mismatch. Refresh the plan before approving.",
        );
      }

      // Hard safety gate: NEVER simulate or fake a live deployment from a synthesized preview!
      if (promoPayload.plan?.engine !== "pulumi" || promoPayload.executionMode === "preview") {
        throw new CommandError(
          "unavailable",
          "This is a dry-run preview estimate and cannot be applied. Add Pulumi infrastructure files in the repository and enable the Pulumi runner to deploy live.",
        );
      }
      if (!runner.configured) {
        throw new CommandError(
          "unavailable",
          "No live Pulumi deployment runner is configured on this installation.",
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
      const rawTargetPayload = parseTargetPayload(targetRow.payload);

      if (!canApproveDeployTarget(target.environment, access)) {
        throw new CommandError(
          "forbidden",
          "Project Manager approval is required to deploy to production.",
        );
      }

      const now = new Date();
      const approvedPayload: StoredPromotionPayload = {
        ...promoPayload,
        approvedBy: userID,
        approvedAt: now.toISOString(),
        runnerHandle: null,
      };

      // Persist applying intent BEFORE external execution
      const [applyingRow] = await database.db
        .update(operation)
        .set({
          state: "applying",
          payload: approvedPayload,
          result: { summaryMessage: `Applying v${promoPayload.releaseVersion} to ${target.name}…` },
          updatedAt: now,
        })
        .where(eq(operation.id, promoRow.id))
        .returning();

      const [[proj], relRows, credentials, otel] = await Promise.all([
        database.db
          .select({ slug: project.slug, repositoryUrl: project.repositoryUrl })
          .from(project)
          .where(eq(project.id, projectID))
          .limit(1),
        promoPayload.releaseId
          ? database.db
              .select({ artifacts: projectRelease.artifacts })
              .from(projectRelease)
              .where(eq(projectRelease.id, promoPayload.releaseId))
              .limit(1)
          : Promise.resolve([]),
        loadTargetCredentials(projectID, rawTargetPayload.secretRevisionId),
        resolveProjectOtelCredentials(projectID),
      ]);
      const releaseArtifacts = resolveReleaseArtifacts(relRows[0]?.artifacts, projectID);
      const hasPrivateImage = releaseArtifacts.some((a) => a.kind === "image" && a.imageRef);
      const pullCred =
        hasPrivateImage && resolveRegistryPullCredential
          ? await resolveRegistryPullCredential(projectID, userID).catch(() => null)
          : null;

      const projSlug = proj?.slug ?? "app";
      const registryHost = resolveRegistryHost();
      const packageOwner = releasePackageOwner(projectID);
      const request = {
        mode: "apply" as const,
        promotionId: promoRow.id,
        projectId: projectID,
        projectSlug: projSlug,
        target,
        commitSha: promoPayload.commitSha,
        releaseVersion: promoPayload.releaseVersion,
        releaseArtifacts,
        ...(registryHost ? { registryHost, packageOwner } : {}),
        ...(pullCred
          ? { registryPullUsername: pullCred.username, registryPullToken: pullCred.password }
          : {}),
        repositoryCloneUrl: resolveCloneURL(proj?.repositoryUrl, forgeTransportOrigin),
        credentials,
        otelEndpoint: otel.endpoint,
        otelToken: otel.token,
        oidcToken: await mintOidcTokenIfNeeded(projectID, projSlug, target),
      };

      if (runner.start) {
        const started = await runner.start(request);
        if (started.status === "started") {
          const [runningRow] = await database.db
            .update(operation)
            .set({
              payload: {
                ...approvedPayload,
                executionMode: started.executionMode,
                runnerHandle: started.handle,
              },
              updatedAt: new Date(),
            })
            .where(eq(operation.id, promoRow.id))
            .returning();
          return {
            target,
            promotion: toPromotionView(
              runningRow ?? (applyingRow as typeof operation.$inferSelect),
            ),
          };
        }
        return settleApplyOutcome(promoRow.id, targetRow.id, target, approvedPayload, started);
      }

      const applyResult = await runner.execute(request);
      return settleApplyOutcome(promoRow.id, targetRow.id, target, approvedPayload, applyResult);
    },

    async cancelPromotion(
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
      if (!promoRow) throw new CommandError("not-found", "Deployment promotion not found.");
      if (promoRow.state === "applying") {
        throw new CommandError(
          "conflict",
          "Cannot cancel an active deployment while live infrastructure is being updated. Wait for completion or refresh state.",
        );
      }
      if (promoRow.state !== "planning" && promoRow.state !== "plan_ready") {
        return toPromotionView(promoRow);
      }
      const now = new Date();
      const [updated] = await database.db
        .update(operation)
        .set({
          state: "cancelled",
          result: {
            summaryMessage: "Deployment plan cancelled before apply.",
          },
          completedAt: now,
          updatedAt: now,
        })
        .where(eq(operation.id, promoRow.id))
        .returning();
      if (!updated) throw new CommandError("conflict", "Failed to cancel deployment plan.");
      return toPromotionView(updated);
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
      const payload = parsePromotionPayload(promoRow.payload);
      return this.plan(userID, projectID, payload.targetId, payload.releaseId ?? undefined);
    },

    async testConnection(
      userID: string,
      projectID: string,
      targetID: string,
    ): Promise<DeployTargetConnectionTestResult> {
      await requireSystemAuthority(userID, projectID);

      const [[targetRow], [proj]] = await Promise.all([
        database.db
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
          .limit(1),
        database.db
          .select({ slug: project.slug })
          .from(project)
          .where(eq(project.id, projectID))
          .limit(1),
      ]);
      if (!targetRow) throw new CommandError("not-found", "Deploy Target not found.");
      const target = toTargetView(targetRow);
      const rawTargetPayload = parseTargetPayload(targetRow.payload);
      const credentials = await loadTargetCredentials(projectID, rawTargetPayload.secretRevisionId);

      return runDeployTargetConnectionTest({
        projectID,
        projectSlug: proj?.slug ?? "app",
        target,
        secretStoreConfigured: secrets.configured,
        credentials,
        oidcIssuer,
        mintOidcToken: () => mintOidcTokenIfNeeded(projectID, proj?.slug ?? "app", target),
        doFetch,
      });
    },

    async verifyDraft(
      userID: string,
      projectID: string,
      rawInput: DeployTargetVerifyDraftInput,
    ): Promise<DeployTargetConnectionTestResult> {
      await requireProjectManager(userID, projectID);
      const parsed = deployTargetVerifyDraftInput.parse(rawInput);
      const [proj] = await database.db
        .select({ slug: project.slug })
        .from(project)
        .where(eq(project.id, projectID))
        .limit(1);
      const slug = deployTargetSlug(parsed.name);
      const draftTarget = {
        id: crypto.randomUUID(),
        slug,
        provider: parsed.provider,
        environment: parsed.environment,
        authMode: parsed.authMode,
        oidcRoleArn: parsed.oidcRoleArn?.trim() || null,
        hasProviderSecret: Boolean(parsed.providerToken?.trim()),
        stateBackendMode: "garage" as const,
        stateBackendUrl: null,
      };
      return runDeployTargetConnectionTest({
        projectID,
        projectSlug: proj?.slug ?? "app",
        target: draftTarget,
        secretStoreConfigured: secrets.configured,
        isDraft: true,
        credentials: parsed.providerToken?.trim()
          ? { providerToken: parsed.providerToken.trim(), runtimeSecrets: [] }
          : undefined,
        oidcIssuer,
        mintOidcToken: () =>
          mintOidcTokenIfNeeded(projectID, proj?.slug ?? "app", draftTarget as DeployTargetView),
        doFetch,
      });
    },
  };
}
