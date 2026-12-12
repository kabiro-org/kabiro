import { and, eq, inArray, isNotNull, isNull, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation, notifyRuntimeAttemptById } from "#db/invalidation";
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
  type NativeActor,
  nativeActor,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { resolveRepositoryRevision } from "./git-http";
import type { RuntimeHub } from "./hub";
import {
  createSubstrateExecution,
  type SubstrateIsolatedConfiguration,
  substrateTemplateSHA256,
} from "./substrate";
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
  type SubstrateDatabase,
  type SubstrateWorkspaceConfiguration,
  VERIFICATION_CHANNEL,
} from "./substrate-configuration";
import { runtimeActorObservationSchema } from "./substrate-exec-actor";
import { liveNativeActorWhere, withRuntimeSingleflight } from "./substrate-grant";
import {
  type SubstrateIsolatedOwner,
  substrateIsolatedAuthorityIn,
  substrateIsolatedGrantIn,
  substrateStagingOwner,
} from "./substrate-isolated-grant";
import {
  type BoundNativeProvisioningFacts,
  buildBoundSubstrateBase,
  loadSavedProvision,
  provisionOwnedSubstrateAttempt,
} from "./substrate-provisioning";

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

const isUnstartedSuspendedActor = (actor: NativeActor, uid: string | null, version: string) =>
  actor.metadata.uid === uid &&
  actor.metadata.version === version &&
  actor.status.state === "ACTOR_STATE_SUSPENDED" &&
  !actor.status.workerAssignment &&
  !actor.status.assignedNode &&
  !actor.status.lastAssignedGeneration &&
  !actor.status.snapshots?.length &&
  actor.sourceTag === undefined;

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
    const actor = nativeActor.parse(
      await editor("GetActor", { actor: { atespace: binding.atespace, name: meta.actorName } }),
    );
    if (!isUnstartedSuspendedActor(actor, binding.actorUid, observed.data.version)) return;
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
    channels: appAssignment?.channels ?? VERIFICATION_CHANNEL,
    processes: appAssignment ? appAssignment.processes : pubProcess ? [pubProcess] : [],
    sourceWorkspaceID: attemptID,
  });
  return {
    template,
    repository: scope.repository,
    revision: scope.revision,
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
) {
  const { config, editor, owner } = createSubstrateControls(input, editorCall, provisionerCall);

  async function saved(attemptID: string, sql = database.client): Promise<IsolatedProvision> {
    const row = await loadSavedProvision<IsolatedIntent>(
      sql,
      config,
      and(
        eq(substrateProvision.runtimeAttemptId, attemptID),
        eq(substrateProvision.projectId, config.projectID),
        inArray(substrateProvision.kind, ["staging", "publication"]),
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
      projectId: row.projectId as string,
      runtimeAttemptId: row.runtimeAttemptId as string,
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
      identity: (attemptID) => eq(substrateProvision.runtimeAttemptId, attemptID),
      read: (attemptID) => saved(attemptID, sql),
    });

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
      await recoverProvisions(rows, "Isolated runtime recovery skipped an attempt", async (row) => {
        const runtime = await this.forAttempt(row.id);
        if (["stop-intended", "stopping", "cleanup-failed"].includes(row.state))
          await runtime?.stop();
        else if (row.state === "create-intended")
          await runtime?.start((await saved(row.id)).intent.createdBy);
        else await runtime?.recover();
      });
    },
  };
}
