import { and, desc, eq, inArray, isNotNull, isNull, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { project, runtimeAttempt, substrateProvision } from "#db/schema";
import {
  runtimeIdentity,
  runtimePublicationToken,
  substrateKabiroURL,
  substrateRepositoryCloneURL,
} from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import { runtimeVerificationProcess } from "#runtime-kubernetes/agent-process";
import {
  createPersistentSubstrateControl,
  type NativeActor,
  nativeActor,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { resolveRepositoryRevision } from "./git-http";
import type { RuntimeHub } from "./hub";
import {
  createSubstrateExecution,
  type SubstrateIsolatedConfiguration,
  substrateTemplateSHA256,
} from "./substrate";
import {
  assertCurrentSubstrateDatabase,
  type BoundNativeProvisioningFacts,
  buildAppChannels,
  buildBoundSubstrateBase,
  declaredAppName,
  type FrozenProjectTemplate,
  nativeProjectConfiguration,
  type ProjectConfigurationReader,
  previousCrashedOomResources,
  provisionAndPrepareBoundResources,
  readProjectEnvironmentIn,
  readProvisionResources,
  renderBoundSubstrateTemplate,
  resolveProjectSubstrateConfig,
  retainedSubstrateConfiguration,
  runtimeAppOrigins,
  type SubstrateDatabase,
  type SubstrateWorkspaceConfiguration,
  substrateAtespaceName,
  substrateWorkspaceConfiguration,
} from "./substrate-configuration";
import { actorRPCIn } from "./substrate-exec-actor";
import { liveNativeActorWhere, withRuntimeSingleflight } from "./substrate-grant";
import {
  type SubstrateIsolatedOwner,
  substrateIsolatedAuthorityIn,
  substrateIsolatedGrantIn,
  substrateStagingOwner,
} from "./substrate-isolated-grant";

type Database = ReturnType<typeof createDatabase>;

type StagingDeclaration = {
  actorTemplatePath: string;
  channels: ReturnType<typeof buildAppChannels>;
  processes: Array<{ name: string; label: string; command: string[] }>;
};

type IsolatedProvision = BoundNativeProvisioningFacts & {
  ownerId: string;
  kind: "staging" | "publication";
  projectId: string;
  generation: number;
  runtimeAttemptId: string;
  retained: SubstrateWorkspaceConfiguration;
  intent: {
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
    templateSHA256: string;
  };
};

const isUnstartedSuspendedActor = (actor: NativeActor, uid: string | null, version: string) =>
  actor.metadata.uid === uid &&
  actor.metadata.version === version &&
  actor.status.state === "ACTOR_STATE_SUSPENDED" &&
  !actor.status.workerAssignment &&
  !actor.status.assignedNode &&
  !actor.status.lastAssignedGeneration &&
  !actor.status.snapshots?.length &&
  actor.sourceTag === undefined;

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
    const resumed = await actorRPCIn(sql, row.runtimeAttemptId, "resume", "initial");
    const meta = binding?.meta ?? {};
    if (
      !binding?.atespace ||
      !meta.actorName ||
      (meta.checkpoint ?? null) !== null ||
      !resumed?.attempted ||
      resumed.outcome !== null ||
      resumed.originCheckpoint !== null ||
      resumed.actorUID !== binding.actorUid ||
      nativeActor.parse(binding.observation).metadata.version !== resumed.nativeVersion ||
      (await actorRPCIn(sql, row.runtimeAttemptId, "suspend", "initial"))
    )
      return;
    const actor = nativeActor.parse(
      await editor("GetActor", { actor: { atespace: binding.atespace, name: meta.actorName } }),
    );
    if (!isUnstartedSuspendedActor(actor, binding.actorUid, resumed.nativeVersion)) return;
    await db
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
          isNull(runtimeAttempt.stopIntendedAt),
        ),
      );
  });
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
  priorIntent?: IsolatedProvision["intent"] | undefined;
  readContract: (repository: string, revision: string) => Promise<SystemContract>;
  readConfiguration?: ProjectConfigurationReader | undefined;
}) {
  const { sql, secret, selected, generation, attemptID, purpose, userID, scope, priorIntent } =
    opts;
  const isStaging = purpose.isolatedKind === "staging";
  const envRow = isStaging
    ? await readProjectEnvironmentIn(sql, selected.projectID, "main-preview")
    : undefined;
  const environment = priorIntent?.environment ?? {
    environment: isStaging ? ("main-preview" as const) : ("development" as const),
    version: envRow?.version ?? 0,
    secretKey: envRow?.secretKey ?? null,
  };
  const publicOriginURL = new URL(
    selected.publicOrigin ?? `https://${new URL(selected.connectorURL).host}`,
  );
  const contract = isStaging
    ? await opts.readContract(scope.repository, scope.revision)
    : undefined;
  const declaration: StagingDeclaration | null = contract
    ? {
        actorTemplatePath: scope.actorTemplatePath,
        channels: buildAppChannels(contract),
        processes: contract.apps.map((app) => ({
          name: declaredAppName(app.id, contract.primaryApp),
          label: app.label,
          command: app.command,
        })),
      }
    : null;
  const origins = contract
    ? runtimeAppOrigins(publicOriginURL.origin, attemptID, contract)
    : undefined;
  let pubProcess: ReturnType<typeof runtimeVerificationProcess> | undefined;
  if (!isStaging) {
    const forgeURL = new URL(substrateRepositoryCloneURL(scope.repository, selected)).origin;
    if (!scope.runnerUUID || !scope.runnerToken || !scope.jobHandle || !scope.version)
      throw new Error("Native publication requires its bound runner and version");
    pubProcess = runtimeVerificationProcess({
      forgeURL,
      runnerUUID: scope.runnerUUID,
      runnerToken: scope.runnerToken,
      runnerLabel: "kabiro-publication",
      handle: scope.jobHandle,
      publication: {
        id: purpose.isolatedID,
        version: scope.version,
        credentialURL: substrateKabiroURL(
          `/internal/releases/${purpose.isolatedID}/credentials`,
          selected,
        ),
        credentialToken: runtimePublicationToken(secret, purpose.isolatedID),
        registryURL: forgeURL,
      },
    });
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
    attemptID,
    generation,
    revision: scope.revision,
    actorTemplatePath: scope.actorTemplatePath,
    projectTemplate: nativeProject.frozen,
    nativeProject: nativeProject.template,
    environmentVersion: environment.version,
    channels: declaration?.channels ?? [
      {
        name: "verification",
        kind: "verification",
        target: "http://127.0.0.1:4500",
        healthPath: "/health",
      },
    ],
    processes: declaration
      ? declaration.processes.map((p) => ({
          ...p,
          ...(origins
            ? {
                env: {
                  KABIRO_APP_ORIGINS: JSON.stringify(origins),
                  __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: `.runtime.${publicOriginURL.hostname}`,
                },
              }
            : {}),
        }))
      : pubProcess
        ? [pubProcess]
        : [],
    sourceWorkspaceID: attemptID,
  });
  const intent: IsolatedProvision["intent"] = {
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
    templateSHA256: substrateTemplateSHA256(template),
  };
  return { template, intent };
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
) {
  const config = substrateWorkspaceConfiguration(input);
  const editor = editorCall ?? createPersistentSubstrateControl(config.connection);
  const owner = provisionerCall ?? createPersistentSubstrateControl(config.provisioner);

  async function saved(attemptID: string, sql = database.client): Promise<IsolatedProvision> {
    const [row] = await drizzleTransaction(sql)
      .select({
        ownerId: substrateProvision.ownerId,
        kind: substrateProvision.kind,
        projectId: substrateProvision.projectId,
        generation: substrateProvision.generation,
        runtimeAttemptId: substrateProvision.runtimeAttemptId,
        intent: query<IsolatedProvision["intent"]>`${substrateProvision.intent}`,
        resources: substrateProvision.resources,
      })
      .from(substrateProvision)
      .where(
        and(
          eq(substrateProvision.runtimeAttemptId, attemptID),
          eq(substrateProvision.projectId, config.projectID),
          inArray(substrateProvision.kind, ["staging", "publication"]),
        ),
      );
    if (
      !row?.runtimeAttemptId ||
      !row.projectId ||
      (row.kind !== "staging" && row.kind !== "publication") ||
      runtimeIdentity(row.ownerId, row.generation).attemptID !== row.runtimeAttemptId
    )
      throw new Error("Native isolated identity differs from its provisioning intent");
    const desired = await resolveProjectSubstrateConfig(sql, config);
    const retained = retainedSubstrateConfiguration(desired, row.intent.configuration, {
      allowRevokedEgress: true,
    });
    return {
      ownerId: row.ownerId,
      kind: row.kind,
      projectId: row.projectId,
      generation: row.generation,
      runtimeAttemptId: row.runtimeAttemptId,
      retained,
      intent: row.intent,
      ...readProvisionResources(row.resources),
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
          actorState: query<string | null>`${runtimeAttempt.observation}#>>'{status,state}'`,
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
        await drizzleTransaction(tx)
          .update(project)
          .set({
            stagingPreview: { state: "pending", revision, runtimeAttemptId: null },
            updatedAt: query`now()`,
          })
          .where(and(eq(project.id, config.projectID), isNull(project.stagingPreview)));
      });
    }
    return null;
  }

  async function provision(
    purpose: SubstrateIsolatedOwner,
    userID: string,
    sql: Database["client"],
  ) {
    await assertCurrentSubstrateDatabase(
      sql,
      config.database,
      "Native isolated database differs from its installation",
    );
    const db = drizzleTransaction(sql);
    const [previous] = await db
      .select({
        attemptID: query<string>`${substrateProvision.runtimeAttemptId}`,
        generation: substrateProvision.generation,
        intent: query<IsolatedProvision["intent"]>`${substrateProvision.intent}`,
      })
      .from(substrateProvision)
      .where(
        and(
          eq(substrateProvision.ownerId, purpose.isolatedID),
          eq(substrateProvision.kind, purpose.isolatedKind),
          eq(substrateProvision.projectId, config.projectID),
        ),
      )
      .orderBy(desc(substrateProvision.generation))
      .limit(1);
    const [retired] =
      previous && purpose.isolatedKind === "staging" && !purpose.promotionID
        ? await db
            .select({ id: runtimeAttempt.id })
            .from(runtimeAttempt)
            .where(
              and(
                eq(runtimeAttempt.id, previous.attemptID),
                eq(runtimeAttempt.state, "stopped"),
                isNotNull(runtimeAttempt.deletedAt),
              ),
            )
        : [];
    const fresh = !previous || Boolean(retired);
    const generation = fresh
      ? retired
        ? (previous?.generation ?? 0) + 1
        : 1
      : previous.generation;
    const attemptID = runtimeIdentity(purpose.isolatedID, generation).attemptID;
    const desired = await resolveProjectSubstrateConfig(sql, config, {
      applyTier: fresh && purpose.isolatedKind === "staging",
      oomStepFrom: retired
        ? await previousCrashedOomResources(sql, purpose.isolatedID, purpose.isolatedKind)
        : null,
    });
    const selected = fresh
      ? desired
      : retainedSubstrateConfiguration(desired, previous.intent.configuration);
    const scope = await sql.begin((tx) =>
      substrateIsolatedAuthorityIn(tx, config.projectID, purpose, userID, attemptID),
    );
    const plan = await buildIsolatedPlan({
      sql,
      secret,
      selected,
      generation,
      attemptID,
      purpose,
      userID,
      scope,
      priorIntent: fresh ? undefined : previous.intent,
      readContract,
      readConfiguration,
    });
    if (fresh) {
      await sql.begin(async (tx) => {
        await substrateIsolatedAuthorityIn(tx, config.projectID, purpose, userID, attemptID);
        await drizzleTransaction(tx).insert(substrateProvision).values({
          ownerId: purpose.isolatedID,
          kind: purpose.isolatedKind,
          projectId: config.projectID,
          generation,
          runtimeAttemptId: attemptID,
          intent: plan.intent,
        });
      });
    }
    return provisionAndPrepareBoundResources(sql, {
      label: "isolated",
      atespace: substrateAtespaceName(attemptID, selected.atespace),
      ...(selected.atespace ? { sharedAtespace: true } : {}),
      editorPrincipal: selected.editorPrincipal,
      template: plan.template,
      templateSHA256: plan.intent.templateSHA256,
      identity: eq(substrateProvision.runtimeAttemptId, attemptID),
      editor,
      owner,
      authorize: () =>
        sql.begin((tx) =>
          substrateIsolatedAuthorityIn(tx, config.projectID, purpose, userID, attemptID),
        ),
      read: () => saved(attemptID, sql),
      attemptID,
      repository: scope.repository,
      revision: scope.revision,
    });
  }

  return {
    async forAttempt(attemptID: string) {
      const [row] = await database.db
        .select({ attemptID: substrateProvision.runtimeAttemptId })
        .from(substrateProvision)
        .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, substrateProvision.runtimeAttemptId))
        .where(
          and(
            inArray(substrateProvision.kind, ["staging", "publication"]),
            eq(runtimeAttempt.id, attemptID),
            eq(runtimeAttempt.projectId, config.projectID),
            isNull(runtimeAttempt.workspaceId),
            isNull(runtimeAttempt.changeId),
            eq(query`${runtimeAttempt.isolatedKind}::text`, substrateProvision.kind),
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
        .innerJoin(
          substrateProvision,
          and(
            inArray(substrateProvision.kind, ["staging", "publication"]),
            eq(substrateProvision.runtimeAttemptId, runtimeAttempt.id),
          ),
        )
        .where(
          and(
            eq(runtimeAttempt.projectId, config.projectID),
            inArray(runtimeAttempt.state, [
              "create-intended",
              "starting",
              "ready",
              "stop-intended",
              "stopping",
              "cleanup-failed",
            ]),
          ),
        );
      for (const row of rows) {
        try {
          const runtime = await this.forAttempt(row.id);
          if (["stop-intended", "stopping", "cleanup-failed"].includes(row.state))
            await runtime?.stop();
          else if (row.state === "create-intended")
            await runtime?.start((await saved(row.id)).intent.createdBy);
          else await runtime?.recover();
        } catch (cause) {
          reportFailure("Isolated runtime recovery skipped an attempt")(cause);
        }
      }
    },
  };
}
