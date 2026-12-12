import { and, eq, inArray, isNotNull, isNull, ne, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyChangeById, notifyInvalidation, notifyRuntimeAttemptById } from "#db/invalidation";
import { change, project, runtimeAttempt } from "#db/schema";
import { runtimeIdentity, substrateRepositoryCloneURL } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import {
  type NativeActor,
  nativeActor,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import {
  prepareRuntimeRepository,
  resolveRepositoryRevision,
  runtimeSourceCapability,
} from "./git-http";
import type { RuntimeHub } from "./hub";
import {
  createSubstrateExecution,
  type SubstrateIsolatedConfiguration,
  substrateTemplateSHA256,
} from "./substrate";
import {
  liveNativeActorWhere,
  type SubstrateIsolatedOwner,
  substrateIsolatedAuthorityIn,
  substrateIsolatedGrantIn,
  substrateStagingOwner,
  withRuntimeSingleflight,
} from "./substrate-authority";
import {
  type buildAppChannels,
  buildDeclaredAppAssignment,
  createSubstrateControls,
  type FrozenProjectTemplate,
  nativeProjectConfiguration,
  type ProjectConfigurationReader,
  readProjectEnvironmentIn,
  recoverProvisions,
  renderBoundSubstrateTemplate,
  resolveProjectSubstrateConfig,
  type SubstrateDatabase,
  type SubstrateWorkspaceConfiguration,
} from "./substrate-configuration";
import { runtimeActorObservationSchema } from "./substrate-exec-actor";
import { matchesSourceTag } from "./substrate-observation";
import {
  type BoundNativeProvisioningFacts,
  buildBoundSubstrateBase,
  loadSavedProvision,
  provisionOwnedSubstrateAttempt,
} from "./substrate-provisioning";
import { canonicalSubstrateJSON } from "./substrate-template";

type Database = ReturnType<typeof createDatabase>;

type StagingDeclaration = {
  actorTemplatePath: string;
  channels: ReturnType<typeof buildAppChannels>;
  processes: Array<{ name: string; label: string; command: string[] }>;
};

type IsolatedIntent = {
  configuration: SubstrateWorkspaceConfiguration;
  createdBy: string;
  promotionID: string | null;
  revision: string;
  repository: string;
  actorTemplatePath: string;
  projectTemplate: FrozenProjectTemplate;
  runnerUUID: string | null;
  jobHandle: string | null;
  version: string | null;
  environment: SubstrateIsolatedConfiguration["environment"];
  declaration: StagingDeclaration | null;
  systemContract?: SystemContract | null;
  templateSHA256: string;
};

type IsolatedProvision = BoundNativeProvisioningFacts & {
  ownerId: string;
  kind: "staging" | "publication";
  projectId: string;
  generation: number;
  runtimeAttemptId: string;
  retained: SubstrateWorkspaceConfiguration;
  intent: IsolatedIntent;
};

const isUnstartedSuspendedActor = (
  actor: NativeActor,
  uid: string | null,
  version: string,
  expectedSourceTag?: { atespace: string; name: string },
) =>
  actor.metadata.uid === uid &&
  actor.metadata.version === version &&
  actor.status.state === "ACTOR_STATE_SUSPENDED" &&
  !actor.status.workerAssignment &&
  !actor.status.assignedNode &&
  !actor.status.lastAssignedGeneration &&
  !actor.status.snapshots?.length &&
  matchesSourceTag(actor.sourceTag, expectedSourceTag);

async function recordStagingCapacityFailure(
  database: SubstrateDatabase,
  editor: SubstrateCall,
  projectID: string,
  row: IsolatedProvision,
) {
  await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    await substrateIsolatedGrantIn(
      sql,
      projectID,
      { isolatedID: row.ownerId, isolatedKind: row.kind, promotionID: row.intent.promotionID },
      row.runtimeAttemptId,
      row.intent.createdBy,
    );
    const [binding] = await db
      .select()
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.id, row.runtimeAttemptId),
          isNotNull(runtimeAttempt.atespace),
          liveNativeActorWhere(runtimeAttempt),
        ),
      );
    const meta = binding?.meta ?? {};
    const observed = binding?.observation
      ? runtimeActorObservationSchema.safeParse(binding.observation)
      : null;
    if (
      !binding?.atespace ||
      !meta.actorName ||
      (meta.checkpoint ?? null) !== null ||
      !observed?.success ||
      observed.data.state !== "ACTOR_STATE_SUSPENDED"
    )
      return;
    const rawSourceTag = (meta.bindingIntent as Record<string, unknown> | null | undefined)?.[
      "sourceTag"
    ];
    const expectedSourceTag =
      rawSourceTag &&
      typeof rawSourceTag === "object" &&
      typeof (rawSourceTag as Record<string, unknown>)["atespace"] === "string" &&
      typeof (rawSourceTag as Record<string, unknown>)["name"] === "string"
        ? {
            atespace: String((rawSourceTag as Record<string, unknown>)["atespace"]),
            name: String((rawSourceTag as Record<string, unknown>)["name"]),
          }
        : undefined;
    const actor = nativeActor.parse(
      await editor("GetActor", { actor: { atespace: binding.atespace, name: meta.actorName } }),
    );
    if (
      !isUnstartedSuspendedActor(actor, binding.actorUid, observed.data.version, expectedSourceTag)
    )
      return;
    const failed = await db
      .update(runtimeAttempt)
      .set({
        state: "failed",
        failure:
          "Staging could not start because native execution capacity was exhausted. Its original resources are retained; stop them before explicitly retrying.",
        updatedAt: query`now()`,
      })
      .where(
        and(
          eq(runtimeAttempt.id, row.runtimeAttemptId),
          eq(runtimeAttempt.state, "starting"),
          isNull(runtimeAttempt.readyAt),
        ),
      )
      .returning({ id: runtimeAttempt.id });
    if (failed.length > 0) await notifyRuntimeAttemptById(sql, row.runtimeAttemptId);
  });
}

function wrapStagingCapacityCall(
  database: SubstrateDatabase,
  editor: SubstrateCall,
  projectID: string,
  row: IsolatedProvision,
): SubstrateCall {
  return async (method, request) => {
    try {
      return await editor(method, request);
    } catch (cause) {
      if (
        row.kind === "staging" &&
        method === "ResumeActor" &&
        cause instanceof SubstrateRPCError &&
        cause.code === "ResourceExhausted"
      ) {
        await recordStagingCapacityFailure(database, editor, projectID, row).catch(() => {});
      }
      throw cause;
    }
  };
}

async function buildIsolatedPlan(opts: {
  sql: SubstrateDatabase["client"];
  secret: string;
  selected: SubstrateWorkspaceConfiguration;
  generation: number;
  attemptID: string;
  purpose: SubstrateIsolatedOwner;
  userID: string;
  scope: Awaited<ReturnType<typeof substrateIsolatedAuthorityIn>>;
  priorIntent?: IsolatedIntent | undefined;
  readContract: (repository: string, revision: string) => Promise<SystemContract>;
  readConfiguration?: ProjectConfigurationReader | undefined;
}) {
  const { sql, secret, selected, attemptID, purpose, userID, scope, priorIntent } = opts;
  const isStaging = purpose.isolatedKind === "staging";
  const envRow = isStaging
    ? await readProjectEnvironmentIn(sql, selected.projectID, "main-preview")
    : undefined;
  const environment = priorIntent?.environment ?? {
    environment: isStaging ? ("main-preview" as const) : ("development" as const),
    version: envRow?.version ?? 0,
    secretKey: envRow?.secretKey ?? null,
  };
  const contract = isStaging
    ? await opts.readContract(scope.repository, scope.revision)
    : undefined;
  const appAssignment = contract
    ? buildDeclaredAppAssignment(contract, selected, attemptID)
    : undefined;
  const declaration: StagingDeclaration | null = appAssignment
    ? {
        actorTemplatePath: scope.actorTemplatePath,
        channels: appAssignment.channels,
        processes: appAssignment.processes.map(({ name, label, command }) => ({
          name,
          label,
          command,
        })),
      }
    : null;
  if (!isStaging) {
    new URL(substrateRepositoryCloneURL(scope.repository, selected));
    if (!scope.runnerUUID || !scope.runnerToken || !scope.jobHandle || !scope.version)
      throw new Error("Native publication requires its bound runner and version");
  }
  const nativeProject = await nativeProjectConfiguration(
    priorIntent?.projectTemplate,
    opts.readConfiguration,
    scope.repository,
    scope.revision,
    scope.actorTemplatePath,
  );
  const template = renderBoundSubstrateTemplate({
    config: selected,
    secret,
    nativeProject: nativeProject.template,
  });
  return {
    template,
    repository: scope.repository,
    revision: scope.revision,
    ...(declaration ? { declaredApps: declaration.channels.map((c) => c.name) } : {}),
    intent: {
      configuration: selected,
      createdBy: userID,
      promotionID: purpose.promotionID,
      revision: scope.revision,
      repository: scope.repository,
      actorTemplatePath: scope.actorTemplatePath,
      projectTemplate: nativeProject.frozen,
      runnerUUID: scope.runnerUUID,
      jobHandle: scope.jobHandle,
      version: scope.version,
      environment,
      declaration,
      systemContract: contract ?? null,
      templateSHA256: substrateTemplateSHA256(template),
    },
  };
}

export function createSubstrateIsolated(
  database: Database,
  hub: RuntimeHub,
  secret: string,
  input: SubstrateWorkspaceConfiguration,
  readContract: (repository: string, revision: string) => Promise<SystemContract>,
  editorCall?: SubstrateCall,
  provisionerCall?: SubstrateCall,
  shutdownCoding = createCodingRuntimeShutdown(database, hub),
  readConfiguration?: ProjectConfigurationReader,
  warmReconnectTimeoutMS = 20_000,
) {
  const { config, editor, owner } = createSubstrateControls(input, editorCall, provisionerCall);

  async function saved(attemptID: string, sql = database.client): Promise<IsolatedProvision> {
    const row = await loadSavedProvision<IsolatedIntent>(
      sql,
      config,
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.projectId, config.projectID),
        inArray(runtimeAttempt.isolatedKind, ["staging", "publication"]),
      ),
      "Native isolated identity differs from its provisioning intent",
      (r) =>
        Boolean(r.runtimeAttemptId && r.projectId) &&
        (r.kind === "staging" || r.kind === "publication") &&
        runtimeIdentity(r.ownerId, r.generation).attemptID === r.runtimeAttemptId,
    );
    return {
      ...row,
      kind: row.kind as "staging" | "publication",
      projectId: row.projectId,
      runtimeAttemptId: row.runtimeAttemptId,
    };
  }

  function execution(row: IsolatedProvision) {
    const decl = row.intent.declaration;
    const bound: SubstrateIsolatedConfiguration = {
      ...buildBoundSubstrateBase(
        row.retained,
        { ...row, templateSHA256: row.intent.templateSHA256 },
        "Native isolated provisioning outcome is unconfirmed",
      ),
      isolatedID: row.ownerId,
      isolatedKind: row.kind,
      promotionID: row.intent.promotionID,
      environment: row.intent.environment,
      ...(decl ? { declaredApps: decl.channels.map((c) => c.name) } : {}),
    };
    return createSubstrateExecution(
      database,
      hub,
      secret,
      bound,
      shutdownCoding,
      wrapStagingCapacityCall(database, editor, config.projectID, row),
    );
  }

  async function ensureStagingPreview(sql: Database["client"], userID: string) {
    const db = drizzleTransaction(sql);
    const [proj] = await db
      .select({
        repository: project.repositoryUrl,
        branch: project.defaultBranch,
        stagingPreview: project.stagingPreview,
      })
      .from(project)
      .where(eq(project.id, config.projectID));
    const preview = proj?.stagingPreview ?? null;
    if (preview?.runtimeAttemptId) {
      const [cur] = await db
        .select({
          state: runtimeAttempt.state,
          actorState: query<string | null>`${runtimeAttempt.observation}->>'state'`,
        })
        .from(runtimeAttempt)
        .where(
          and(eq(runtimeAttempt.id, preview.runtimeAttemptId), isNotNull(runtimeAttempt.atespace)),
        );
      if (!cur) throw new Error("Staging must use its original native execution identity");
      if (cur.state === "failed" && cur.actorState === "ACTOR_STATE_CRASHED")
        await execution(await saved(preview.runtimeAttemptId, sql)).stop();
      else if (!["stopped", "create-intended"].includes(cur.state)) return preview.runtimeAttemptId;
      return null;
    }
    if (!preview) {
      if (!proj) throw new Error("Staging Project is unavailable");
      const revision = await resolveRepositoryRevision(proj.repository, proj.branch);
      await readContract(proj.repository, revision);
      await sql.begin(async (tx) => {
        await projectAuthorityIn(tx, userID, config.projectID);
        const inserted = await drizzleTransaction(tx)
          .update(project)
          .set({
            stagingPreview: { state: "pending", revision, runtimeAttemptId: null },
            updatedAt: query`now()`,
          })
          .where(and(eq(project.id, config.projectID), isNull(project.stagingPreview)))
          .returning({ id: project.id });
        if (inserted.length > 0) {
          await notifyInvalidation(tx, { projectId: config.projectID, scope: "lifecycle" });
        }
      });
    }
    return null;
  }

  const provision = (purpose: SubstrateIsolatedOwner, userID: string, sql: Database["client"]) =>
    provisionOwnedSubstrateAttempt<
      IsolatedIntent,
      Awaited<ReturnType<typeof substrateIsolatedAuthorityIn>>,
      IsolatedProvision
    >(sql, {
      label: "isolated",
      dbError: "Native isolated database differs from its installation",
      config,
      ownerID: purpose.isolatedID,
      userID,
      kind: purpose.isolatedKind,
      scopedProjectID: config.projectID,
      editor,
      owner,
      async isReplaceable(previous) {
        if (purpose.isolatedKind !== "staging" || purpose.promotionID) return false;
        const [retired] = await drizzleTransaction(sql)
          .select({ id: runtimeAttempt.id })
          .from(runtimeAttempt)
          .where(
            and(
              eq(runtimeAttempt.id, previous.attemptID),
              eq(runtimeAttempt.state, "stopped"),
              isNotNull(runtimeAttempt.deletedAt),
            ),
          );
        return Boolean(retired);
      },
      applyTier: (fresh) => fresh && purpose.isolatedKind === "staging",
      resourceKind: purpose.isolatedKind === "staging" ? "preview" : "workspace",
      authorizeIn: (tx, attemptID) =>
        substrateIsolatedAuthorityIn(tx, config.projectID, purpose, userID, attemptID),
      buildPlan: (args) =>
        buildIsolatedPlan({
          sql,
          secret,
          ...args,
          purpose,
          userID,
          readContract,
          readConfiguration,
        }),
      identity: (attemptID) => eq(runtimeAttempt.id, attemptID),
      read: (attemptID) => saved(attemptID, sql),
    });

  async function findWarmStagingCandidate(
    sql: Database["client"],
    scope: Awaited<ReturnType<typeof substrateIsolatedAuthorityIn>>,
  ) {
    const db = drizzleTransaction(sql);
    const [proj] = await db
      .select({ stagingPreview: project.stagingPreview })
      .from(project)
      .where(eq(project.id, config.projectID));
    const existingAttemptID = proj?.stagingPreview?.runtimeAttemptId ?? null;
    if (!existingAttemptID) return null;

    const [existingAttempt] = await db
      .select({ id: runtimeAttempt.id, state: runtimeAttempt.state })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.id, existingAttemptID),
          eq(runtimeAttempt.projectId, config.projectID),
          eq(runtimeAttempt.isolatedKind, "staging"),
          isNull(runtimeAttempt.deletedAt),
          isNotNull(runtimeAttempt.actorUid),
          inArray(runtimeAttempt.state, ["ready", "paused"]),
        ),
      );
    if (!existingAttempt) return null;

    const existingRow = await saved(existingAttemptID, sql);
    if (
      !existingRow.atespace ||
      !existingRow.policy ||
      !existingRow.template ||
      existingRow.intent.actorTemplatePath !== scope.actorTemplatePath
    )
      return null;

    const [nativeProject, contract, envRow, desiredConfig] = await Promise.all([
      nativeProjectConfiguration(
        undefined,
        readConfiguration,
        scope.repository,
        scope.revision,
        scope.actorTemplatePath,
      ),
      readContract(scope.repository, scope.revision),
      readProjectEnvironmentIn(sql, config.projectID, "main-preview"),
      resolveProjectSubstrateConfig(sql, config, { applyTier: true, kind: "preview" }),
    ]);
    const existingCfg = existingRow.intent.configuration;
    const existingRes = existingCfg.resources;
    const desiredRes = desiredConfig.resources;
    const canonicalHosts = (hosts: readonly string[]) => [...new Set(hosts)].sort();
    const canonicalSelector = (selector: Record<string, string>) =>
      JSON.stringify(canonicalSubstrateJSON(selector));
    if (
      nativeProject.frozen.sha256 !== existingRow.intent.projectTemplate.sha256 ||
      (envRow?.version ?? 0) !== existingRow.intent.environment.version ||
      existingRes?.cpuMilli !== desiredRes?.cpuMilli ||
      existingRes?.memoryMiB !== desiredRes?.memoryMiB ||
      existingCfg.workloadImage !== desiredConfig.workloadImage ||
      JSON.stringify(canonicalHosts(existingCfg.egressHosts)) !==
        JSON.stringify(canonicalHosts(desiredConfig.egressHosts)) ||
      canonicalSelector(existingCfg.workerSelector) !==
        canonicalSelector(desiredConfig.workerSelector)
    )
      return null;
    return { existingAttemptID, existingState: existingAttempt.state, existingRow, contract };
  }

  async function ensureWarmActorConnected(
    existingAttemptID: string,
    existingState: string,
    existingRow: IsolatedProvision,
    userID: string,
    reconnectTimeoutMS = warmReconnectTimeoutMS,
  ): Promise<boolean> {
    const isConnected = () =>
      hub.parentConnected(existingAttemptID) && hub.connected(existingAttemptID);
    if (existingState === "paused") {
      await execution(existingRow).resume(userID);
      if (!isConnected()) {
        const deadline = Date.now() + reconnectTimeoutMS;
        while (!isConnected() && Date.now() < deadline) {
          await hub.waitForUpdate(existingAttemptID, Math.max(10, deadline - Date.now()));
        }
      }
    }
    return isConnected();
  }

  async function commitWarmStagingUpdate(
    sql: Database["client"],
    input: {
      existingAttemptID: string;
      userID: string;
      promotionID: string;
      revision: string;
      declaredApps: string[];
      updatedIntent: IsolatedIntent;
    },
  ) {
    await sql.begin(async (tx) => {
      await substrateIsolatedAuthorityIn(
        tx,
        config.projectID,
        { isolatedID: input.promotionID, isolatedKind: "staging", promotionID: input.promotionID },
        input.userID,
        input.existingAttemptID,
      );
      const txDb = drizzleTransaction(tx);
      const updated = await txDb
        .update(runtimeAttempt)
        .set({
          revision: input.revision,
          declaredApps: input.declaredApps,
          provisionIntent: input.updatedIntent,
          state: "ready",
          readyAt: query`COALESCE(${runtimeAttempt.readyAt}, now())`,
          failure: null,
          updatedAt: query`now()`,
        })
        .where(
          and(
            eq(runtimeAttempt.id, input.existingAttemptID),
            eq(runtimeAttempt.projectId, config.projectID),
            eq(runtimeAttempt.isolatedKind, "staging"),
            isNull(runtimeAttempt.deletedAt),
          ),
        )
        .returning({ id: runtimeAttempt.id });
      if (updated.length !== 1) throw new Error("Main Preview attempt changed during warm update");
      const linked = await txDb
        .update(change)
        .set({
          stagingPromotions: query`(
            SELECT COALESCE(jsonb_agg(
              CASE
                WHEN el->>'id' = ${input.promotionID}
                  AND (el->>'replacementRuntimeAttemptId') IS NULL
                  AND el->>'state' = 'pending'
                THEN el || jsonb_build_object('replacementRuntimeAttemptId', ${input.existingAttemptID}::text, 'state', 'starting', 'updatedAt', now())
                ELSE el
              END ORDER BY idx
            ), '[]'::jsonb)
            FROM jsonb_array_elements(${change.stagingPromotions}) WITH ORDINALITY AS t(el, idx)
          )`,
        })
        .where(
          and(
            eq(change.projectId, config.projectID),
            query`EXISTS (SELECT 1 FROM jsonb_array_elements(${change.stagingPromotions}) AS el WHERE el->>'id' = ${input.promotionID} AND (el->>'replacementRuntimeAttemptId') IS NULL AND el->>'state' = 'pending')`,
          ),
        )
        .returning({ id: change.id });
      if (linked.length !== 1) throw new Error("Promotion execution owner changed before binding");
      await notifyRuntimeAttemptById(tx, input.existingAttemptID);
      if (linked[0]) await notifyChangeById(tx, linked[0].id, { releases: true });
    });
  }

  async function rollbackWarmStagingUpdate(
    sql: Database["client"],
    input: {
      existingAttemptID: string;
      existingRow: IsolatedProvision;
      promotionID: string;
      repositoryURL: string;
    },
  ) {
    const { existingAttemptID, existingRow, promotionID, repositoryURL } = input;
    try {
      if (existingRow.intent.repository.startsWith("file://")) {
        await prepareRuntimeRepository(
          existingAttemptID,
          existingRow.intent.repository,
          existingRow.intent.revision,
        );
      }
      const rollbackSource = await hub.parentOperation(existingAttemptID, {
        operationId: `${promotionID}:rollback`,
        action: "source-update",
        expectedSha: existingRow.intent.revision,
        repositoryURL,
      });
      if (rollbackSource.commitSHA && rollbackSource.commitSHA !== existingRow.intent.revision) {
        throw new Error("Warm rollback source-update returned an unexpected commit SHA");
      }
      const parsedRollback = rollbackSource.data
        ? (JSON.parse(rollbackSource.data) as { lockfileHash?: unknown })
        : undefined;
      const rollbackLockfileHash =
        typeof parsedRollback?.lockfileHash === "string" ? parsedRollback.lockfileHash : "";
      const rollbackAssignment = existingRow.intent.systemContract
        ? buildDeclaredAppAssignment(
            existingRow.intent.systemContract,
            existingRow.retained,
            existingAttemptID,
          )
        : existingRow.intent.declaration
          ? {
              processes: existingRow.intent.declaration.processes,
              channels: existingRow.intent.declaration.channels,
            }
          : { processes: [], channels: [] };
      await hub.childOperation(
        existingAttemptID,
        {
          operationId: `${promotionID}:rollback`,
          action: "runtime-reload",
          data: JSON.stringify({
            lockfileHash: rollbackLockfileHash,
            processes: rollbackAssignment.processes,
            channels: rollbackAssignment.channels,
          }),
        },
        180_000,
      );
    } catch (rollbackCause) {
      reportFailure("Warm Main Preview rollback failed; marking existing attempt failed")(
        rollbackCause,
      );
      const marked = await drizzleTransaction(sql)
        .update(runtimeAttempt)
        .set({
          state: "failed",
          failure:
            "Warm Main Preview update failed and rollback could not restore the previous revision.",
          updatedAt: query`now()`,
        })
        .where(
          and(
            eq(runtimeAttempt.id, existingAttemptID),
            eq(runtimeAttempt.projectId, config.projectID),
            eq(runtimeAttempt.isolatedKind, "staging"),
            isNull(runtimeAttempt.deletedAt),
            ne(runtimeAttempt.state, "stopped"),
          ),
        )
        .returning({ id: runtimeAttempt.id });
      if (marked.length > 0) await notifyRuntimeAttemptById(sql, existingAttemptID);
    }
  }

  async function applyWarmStagingUpdate(
    sql: Database["client"],
    input: {
      existingAttemptID: string;
      existingRow: IsolatedProvision;
      contract: SystemContract;
      userID: string;
      promotionID: string;
      scope: Awaited<ReturnType<typeof substrateIsolatedAuthorityIn>>;
    },
  ): Promise<string | null> {
    const { existingAttemptID, existingRow, contract, userID, promotionID, scope } = input;
    if (!hub.parentConnected(existingAttemptID) || !hub.connected(existingAttemptID)) return null;
    const [live] = await drizzleTransaction(sql)
      .select({ id: runtimeAttempt.id })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.id, existingAttemptID),
          eq(runtimeAttempt.projectId, config.projectID),
          eq(runtimeAttempt.isolatedKind, "staging"),
          isNull(runtimeAttempt.deletedAt),
          inArray(runtimeAttempt.state, ["starting", "ready"]),
        ),
      );
    if (!live) return null;

    if (scope.repository.startsWith("file://"))
      await prepareRuntimeRepository(existingAttemptID, scope.repository, scope.revision);
    const connectorParsed = new URL(existingRow.retained.connectorURL);
    const scheme = connectorParsed.protocol === "ws:" ? "http:" : "https:";
    const repositoryURL = new URL(
      `/internal/runtime-source/${existingAttemptID}/${runtimeSourceCapability(existingAttemptID)}`,
      `${scheme}//${connectorParsed.host}`,
    ).href;

    let sourceUpdated = false;
    try {
      const sourceResult = await hub.parentOperation(existingAttemptID, {
        operationId: promotionID,
        action: "source-update",
        expectedSha: scope.revision,
        repositoryURL,
      });
      sourceUpdated = true;
      if (sourceResult.commitSHA && sourceResult.commitSHA !== scope.revision)
        throw new Error("Warm source-update returned an unexpected commit SHA");
      const parsedSource = sourceResult.data
        ? (JSON.parse(sourceResult.data) as { lockfileHash?: unknown })
        : undefined;
      const lockfileHash =
        typeof parsedSource?.lockfileHash === "string" ? parsedSource.lockfileHash : "";

      const newAppAssignment = buildDeclaredAppAssignment(
        contract,
        existingRow.retained,
        existingAttemptID,
      );
      await hub.childOperation(
        existingAttemptID,
        {
          operationId: promotionID,
          action: "runtime-reload",
          data: JSON.stringify({
            lockfileHash,
            processes: newAppAssignment.processes,
            channels: newAppAssignment.channels,
          }),
        },
        180_000,
      );

      const declaration: StagingDeclaration = {
        actorTemplatePath: scope.actorTemplatePath,
        channels: newAppAssignment.channels,
        processes: newAppAssignment.processes.map(({ name, label, command }) => ({
          name,
          label,
          command,
        })),
      };
      await commitWarmStagingUpdate(sql, {
        existingAttemptID,
        userID,
        promotionID,
        revision: scope.revision,
        declaredApps: declaration.channels.map((c) => c.name),
        updatedIntent: {
          ...existingRow.intent,
          promotionID,
          revision: scope.revision,
          declaration,
          systemContract: contract,
        },
      });
      return existingAttemptID;
    } catch (cause) {
      if (sourceUpdated) {
        await rollbackWarmStagingUpdate(sql, {
          existingAttemptID,
          existingRow,
          promotionID,
          repositoryURL,
        });
      }
      throw cause;
    }
  }

  async function tryWarmStagingUpdate(
    sql: Database["client"],
    userID: string,
    promotionID: string,
    scope: Awaited<ReturnType<typeof substrateIsolatedAuthorityIn>>,
  ): Promise<string | null> {
    try {
      const candidate = await findWarmStagingCandidate(sql, scope);
      if (!candidate) return null;
      const { existingAttemptID, existingState, existingRow, contract } = candidate;
      if (!(await ensureWarmActorConnected(existingAttemptID, existingState, existingRow, userID)))
        return null;

      return await withRuntimeSingleflight(`runtime:${existingRow.ownerId}`, () =>
        applyWarmStagingUpdate(sql, {
          existingAttemptID,
          existingRow,
          contract,
          userID,
          promotionID,
          scope,
        }),
      );
    } catch (cause) {
      reportFailure("Warm in-place Main Preview update failed; falling back to cold replacement")(
        cause,
      );
      return null;
    }
  }

  return {
    async forAttempt(attemptID: string) {
      const [row] = await database.db
        .select({ attemptID: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(
          and(
            eq(runtimeAttempt.id, attemptID),
            eq(runtimeAttempt.projectId, config.projectID),
            ne(runtimeAttempt.state, "provisioning"),
            isNull(runtimeAttempt.workspaceId),
            isNull(runtimeAttempt.changeId),
            inArray(runtimeAttempt.isolatedKind, ["staging", "publication"]),
            isNotNull(runtimeAttempt.provisionIntent),
          ),
        );
      return row ? execution(await saved(attemptID)) : undefined;
    },
    async stage(userID: string, promotionID?: string) {
      const key = promotionID ? `native-isolated:${promotionID}` : `staging:${config.projectID}`;
      return withRuntimeSingleflight(key, async () => {
        const sql = database.client;
        await sql.begin((tx) => projectAuthorityIn(tx, userID, config.projectID));
        if (!promotionID) {
          const reused = await ensureStagingPreview(sql, userID);
          if (reused) return reused;
        } else {
          const purpose: SubstrateIsolatedOwner = {
            isolatedID: promotionID,
            isolatedKind: "staging",
            promotionID,
          };
          const coldAttemptID = runtimeIdentity(promotionID, 1).attemptID;
          const scope = await sql.begin((tx) =>
            substrateIsolatedAuthorityIn(tx, config.projectID, purpose, userID, coldAttemptID),
          );
          const warmAttemptID = await tryWarmStagingUpdate(sql, userID, promotionID, scope);
          if (warmAttemptID) return warmAttemptID;
        }
        const row = await provision(
          {
            isolatedID: promotionID ?? substrateStagingOwner(config.projectID),
            isolatedKind: "staging",
            promotionID: promotionID ?? null,
          },
          userID,
          sql,
        );
        return execution(row).start(userID);
      });
    },
    async publish(publicationID: string, userID: string) {
      return withRuntimeSingleflight(`native-isolated:${publicationID}`, async () => {
        const row = await provision(
          { isolatedID: publicationID, isolatedKind: "publication", promotionID: null },
          userID,
          database.client,
        );
        return execution(row).start(userID);
      });
    },
    async recover() {
      const rows = await database.db
        .select({ id: runtimeAttempt.id, state: runtimeAttempt.state })
        .from(runtimeAttempt)
        .where(
          and(
            eq(runtimeAttempt.projectId, config.projectID),
            inArray(runtimeAttempt.isolatedKind, ["staging", "publication"]),
            isNotNull(runtimeAttempt.provisionIntent),
            isNotNull(runtimeAttempt.atespace),
            inArray(runtimeAttempt.state, ["create-intended", "starting", "ready", "stopping"]),
          ),
        );
      await recoverProvisions(rows, "Isolated runtime recovery skipped an attempt", async (row) => {
        const runtime = await this.forAttempt(row.id);
        if (row.state === "stopping") await runtime?.stop();
        else if (row.state === "create-intended")
          await runtime?.start((await saved(row.id)).intent.createdBy);
        else await runtime?.recover();
      });
    },
  };
}
