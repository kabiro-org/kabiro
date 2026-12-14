import { and, eq, inArray, isNotNull, isNull, ne, sql as query, type SQL } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyChangeById, notifyInvalidation, notifyRuntimeAttemptById } from "#db/invalidation";
import { project, runtimeAttempt } from "#db/schema";
import { runtimeIdentity, substrateRepositoryCloneURL } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { prepareRuntimeRepository, resolveRepositoryRevision } from "./git-http";
import type { RuntimeHub } from "./hub";
import type { SubstrateIsolatedConfiguration } from "./substrate";
import {
  bindStagingPromotionAttemptIn,
  type SubstrateIsolatedOwner,
  substrateIsolatedAuthorityIn,
  substrateStagingOwner,
  withRuntimeSingleflight,
} from "./substrate-authority";
import {
  type buildAppChannels,
  buildDeclaredAppAssignment,
  buildRuntimeSourceURL,
  type FrozenProjectTemplate,
  nativeProjectConfiguration,
  type ProjectConfigurationReader,
  readProjectEnvironmentIn,
  resolveProjectSubstrateConfig,
  type SubstrateDatabase,
  type SubstrateWorkspaceConfiguration,
} from "./substrate-configuration";
import {
  createSubstrateOwner,
  provisionOwnedSubstrateAttempt,
  renderOwnedProjectTemplate,
  type SavedProvisionRow,
} from "./substrate-provisioning";
import { canonicalSubstrateJSON } from "./substrate-template";

type Database = ReturnType<typeof createDatabase>;
type IsolatedScope = Awaited<ReturnType<typeof substrateIsolatedAuthorityIn>>;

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

type IsolatedProvision = SavedProvisionRow<IsolatedIntent>;

const toStagingDeclaration = (
  actorTemplatePath: string,
  assignment: ReturnType<typeof buildDeclaredAppAssignment>,
): StagingDeclaration => ({
  actorTemplatePath,
  channels: assignment.channels,
  processes: assignment.processes.map(({ name, label, command }) => ({ name, label, command })),
});

const canonical = (value: unknown) => JSON.stringify(canonicalSubstrateJSON(value));

function isWarmConfigCompatible(
  existing: IsolatedProvision,
  desired: SubstrateWorkspaceConfiguration,
  templateSHA256: string,
  envVersion: number,
): boolean {
  const cur = existing.intent.configuration;
  const sortHosts = (hosts: readonly string[]) => JSON.stringify([...new Set(hosts)].sort());
  return (
    templateSHA256 === existing.intent.projectTemplate.sha256 &&
    envVersion === existing.intent.environment.version &&
    cur.resources?.cpuMilli === desired.resources?.cpuMilli &&
    cur.resources?.memoryMiB === desired.resources?.memoryMiB &&
    cur.workloadImage === desired.workloadImage &&
    sortHosts(cur.egressHosts) === sortHosts(desired.egressHosts) &&
    canonical(cur.workerSelector) === canonical(desired.workerSelector)
  );
}

async function buildIsolatedPlan(opts: {
  sql: SubstrateDatabase["client"];
  secret: string;
  selected: SubstrateWorkspaceConfiguration;
  generation: number;
  attemptID: string;
  purpose: SubstrateIsolatedOwner;
  userID: string;
  scope: IsolatedScope;
  priorIntent?: IsolatedIntent | undefined;
  readContract: (repository: string, revision: string) => Promise<SystemContract>;
  readConfiguration?: ProjectConfigurationReader | undefined;
}) {
  const { sql, secret, selected, attemptID, purpose, userID, scope, priorIntent } = opts;
  const isStaging = purpose.isolatedKind === "staging";
  if (!isStaging) {
    new URL(substrateRepositoryCloneURL(scope.repository, selected));
    if (!scope.runnerUUID || !scope.runnerToken || !scope.jobHandle || !scope.version)
      throw new Error("Native publication requires its bound runner and version");
  }
  const [contract, rendered] = await Promise.all([
    isStaging ? opts.readContract(scope.repository, scope.revision) : Promise.resolve(undefined),
    renderOwnedProjectTemplate({
      sql,
      secret,
      config: selected,
      envName: isStaging && !priorIntent ? "main-preview" : null,
      priorTemplate: priorIntent?.projectTemplate,
      readConfiguration: opts.readConfiguration,
      repository: scope.repository,
      revision: scope.revision,
      actorTemplatePath: scope.actorTemplatePath,
    }),
  ]);
  const environment = priorIntent?.environment ?? {
    environment: isStaging ? ("main-preview" as const) : ("development" as const),
    version: rendered.envRow?.version ?? 0,
    secretKey: rendered.envRow?.secretKey ?? null,
  };
  const appAssignment = contract
    ? buildDeclaredAppAssignment(contract, selected, attemptID)
    : undefined;
  const declaration = appAssignment
    ? toStagingDeclaration(scope.actorTemplatePath, appAssignment)
    : null;
  return {
    template: rendered.template,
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
      projectTemplate: rendered.projectTemplate,
      runnerUUID: scope.runnerUUID,
      jobHandle: scope.jobHandle,
      version: scope.version,
      environment,
      declaration,
      systemContract: contract ?? null,
      templateSHA256: rendered.templateSHA256,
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
  const saved = (attemptID: string, sql = database.client) =>
    runtime.loadByWhere(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.projectId, runtime.config.projectID),
        inArray(runtimeAttempt.isolatedKind, ["staging", "publication"]),
      ),
      sql,
    );

  const runtime = createSubstrateOwner<IsolatedIntent, SubstrateIsolatedConfiguration>({
    database,
    hub,
    secret,
    input,
    editorCall,
    provisionerCall,
    shutdownCoding,
    savedErrorMessage: "Native isolated identity differs from its provisioning intent",
    unconfirmedMessage: "Native isolated provisioning outcome is unconfirmed",
    verifySaved: (r) =>
      Boolean(r.runtimeAttemptId && r.projectId) &&
      (r.kind === "staging" || r.kind === "publication") &&
      runtimeIdentity(r.ownerId, r.generation).attemptID === r.runtimeAttemptId,
    attemptWhere: and(
      isNull(runtimeAttempt.workspaceId),
      isNull(runtimeAttempt.changeId),
      inArray(runtimeAttempt.isolatedKind, ["staging", "publication"]),
    ),
    recoverWhere: and(
      inArray(runtimeAttempt.isolatedKind, ["staging", "publication"]),
      isNotNull(runtimeAttempt.atespace),
      inArray(runtimeAttempt.state, ["create-intended", "starting", "ready", "stopping"]),
    ),
    recoverLabel: "Isolated runtime recovery skipped an attempt",
    bindExtra: (row) => {
      const decl = row.intent.declaration;
      return {
        isolatedID: row.ownerId,
        isolatedKind: row.kind as "staging" | "publication",
        promotionID: row.intent.promotionID,
        environment: row.intent.environment,
        ...(decl ? { declaredApps: decl.channels.map((c) => c.name) } : {}),
      };
    },
    recoverRow: async (row, exec) => {
      if (row.state === "stopping") await exec?.stop();
      else if (row.state === "create-intended")
        await exec?.start((await saved(row.id)).intent.createdBy);
      else await exec?.recover();
    },
  });

  const { config, editor, owner, execution } = runtime;
  const stagingAttemptWhere = (attemptID: string, ...extra: SQL[]) =>
    and(
      eq(runtimeAttempt.id, attemptID),
      eq(runtimeAttempt.projectId, config.projectID),
      eq(runtimeAttempt.isolatedKind, "staging"),
      isNull(runtimeAttempt.deletedAt),
      ...extra,
    );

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
        if (inserted.length > 0)
          await notifyInvalidation(tx, { projectId: config.projectID, scope: "lifecycle" });
      });
    }
    return null;
  }

  const provision = (purpose: SubstrateIsolatedOwner, userID: string, sql: Database["client"]) =>
    provisionOwnedSubstrateAttempt<IsolatedIntent, IsolatedScope, IsolatedProvision>(sql, {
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
            and(eq(runtimeAttempt.id, previous.attemptID), eq(runtimeAttempt.state, "stopped")),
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

  async function syncStagingActor(input: {
    attemptID: string;
    operationId: string;
    repository: string;
    revision: string;
    repositoryURL: string;
    assignment: {
      processes: ReadonlyArray<Record<string, unknown>>;
      channels: ReadonlyArray<Record<string, unknown>>;
    };
    mismatchError: string;
    onSourceUpdated?: () => void;
  }) {
    if (input.repository.startsWith("file://"))
      await prepareRuntimeRepository(input.attemptID, input.repository, input.revision);
    const source = await hub.parentOperation(input.attemptID, {
      operationId: input.operationId,
      action: "source-update",
      expectedSha: input.revision,
      repositoryURL: input.repositoryURL,
    });
    input.onSourceUpdated?.();
    if (source.commitSHA && source.commitSHA !== input.revision)
      throw new Error(input.mismatchError);
    const parsed = source.data ? (JSON.parse(source.data) as { lockfileHash?: unknown }) : null;
    const lockfileHash = typeof parsed?.lockfileHash === "string" ? parsed.lockfileHash : "";
    await hub.childOperation(
      input.attemptID,
      {
        operationId: input.operationId,
        action: "runtime-reload",
        data: JSON.stringify({
          lockfileHash,
          processes: input.assignment.processes,
          channels: input.assignment.channels,
        }),
      },
      180_000,
    );
  }

  async function rollbackWarmUpdate(
    sql: Database["client"],
    attemptID: string,
    existing: IsolatedProvision,
    promotionID: string,
    repositoryURL: string,
  ) {
    try {
      const prevAssignment = existing.intent.systemContract
        ? buildDeclaredAppAssignment(existing.intent.systemContract, existing.retained, attemptID)
        : existing.intent.declaration
          ? {
              processes: existing.intent.declaration.processes,
              channels: existing.intent.declaration.channels,
            }
          : { processes: [], channels: [] };
      await syncStagingActor({
        attemptID,
        operationId: `${promotionID}:rollback`,
        repository: existing.intent.repository,
        revision: existing.intent.revision,
        repositoryURL,
        assignment: prevAssignment,
        mismatchError: "Warm rollback source-update returned an unexpected commit SHA",
      });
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
        .where(stagingAttemptWhere(attemptID, ne(runtimeAttempt.state, "stopped")))
        .returning({ id: runtimeAttempt.id });
      if (marked.length > 0) await notifyRuntimeAttemptById(sql, attemptID);
    }
  }

  async function tryWarmStagingUpdate(
    sql: Database["client"],
    userID: string,
    promotionID: string,
    scope: IsolatedScope,
  ): Promise<string | null> {
    try {
      const db = drizzleTransaction(sql);
      const [proj] = await db
        .select({ stagingPreview: project.stagingPreview })
        .from(project)
        .where(eq(project.id, config.projectID));
      const attemptID = proj?.stagingPreview?.runtimeAttemptId ?? null;
      if (!attemptID) return null;

      const [attempt] = await db
        .select({ id: runtimeAttempt.id, state: runtimeAttempt.state })
        .from(runtimeAttempt)
        .where(
          stagingAttemptWhere(
            attemptID,
            isNotNull(runtimeAttempt.actorUid),
            inArray(runtimeAttempt.state, ["ready", "paused"]),
          ),
        );
      if (!attempt) return null;

      const existing = await saved(attemptID, sql);
      if (
        !existing.atespace ||
        !existing.policy ||
        !existing.template ||
        existing.intent.actorTemplatePath !== scope.actorTemplatePath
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
      if (
        !isWarmConfigCompatible(
          existing,
          desiredConfig,
          nativeProject.frozen.sha256,
          envRow?.version ?? 0,
        )
      )
        return null;

      const isConnected = () => hub.parentConnected(attemptID) && hub.connected(attemptID);
      if (attempt.state === "paused") {
        await execution(existing).resume(userID);
        const deadline = Date.now() + warmReconnectTimeoutMS;
        while (!isConnected() && Date.now() < deadline)
          await hub.waitForUpdate(attemptID, Math.max(10, deadline - Date.now()));
      }
      if (!isConnected()) return null;

      return await withRuntimeSingleflight(`runtime:${existing.ownerId}`, async () => {
        if (!isConnected()) return null;
        const [live] = await db
          .select({ id: runtimeAttempt.id })
          .from(runtimeAttempt)
          .where(
            stagingAttemptWhere(attemptID, inArray(runtimeAttempt.state, ["starting", "ready"])),
          );
        if (!live) return null;

        const repositoryURL = buildRuntimeSourceURL(existing.retained.connectorURL, attemptID);
        let sourceUpdated = false;
        try {
          const assignment = buildDeclaredAppAssignment(contract, existing.retained, attemptID);
          await syncStagingActor({
            attemptID,
            operationId: promotionID,
            repository: scope.repository,
            revision: scope.revision,
            repositoryURL,
            assignment,
            mismatchError: "Warm source-update returned an unexpected commit SHA",
            onSourceUpdated: () => {
              sourceUpdated = true;
            },
          });
          const declaration = toStagingDeclaration(scope.actorTemplatePath, assignment);
          await sql.begin(async (tx) => {
            await substrateIsolatedAuthorityIn(
              tx,
              config.projectID,
              { isolatedID: promotionID, isolatedKind: "staging", promotionID },
              userID,
              attemptID,
            );
            const updated = await drizzleTransaction(tx)
              .update(runtimeAttempt)
              .set({
                revision: scope.revision,
                declaredApps: declaration.channels.map((c) => c.name),
                provisionIntent: {
                  ...existing.intent,
                  promotionID,
                  revision: scope.revision,
                  declaration,
                  systemContract: contract,
                },
                state: "ready",
                readyAt: query`COALESCE(${runtimeAttempt.readyAt}, now())`,
                failure: null,
                updatedAt: query`now()`,
              })
              .where(stagingAttemptWhere(attemptID))
              .returning({ id: runtimeAttempt.id });
            if (updated.length !== 1)
              throw new Error("Main Preview attempt changed during warm update");
            const changeId = await bindStagingPromotionAttemptIn(
              tx,
              config.projectID,
              promotionID,
              attemptID,
            );
            await notifyRuntimeAttemptById(tx, attemptID);
            await notifyChangeById(tx, changeId, { releases: true });
          });
          return attemptID;
        } catch (cause) {
          if (sourceUpdated)
            await rollbackWarmUpdate(sql, attemptID, existing, promotionID, repositoryURL);
          throw cause;
        }
      });
    } catch (cause) {
      reportFailure("Warm in-place Main Preview update failed; falling back to cold replacement")(
        cause,
      );
      return null;
    }
  }

  return {
    forAttempt: (attemptID: string) => runtime.forAttempt(attemptID),
    recover: runtime.recover,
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
          const scope = await sql.begin((tx) =>
            substrateIsolatedAuthorityIn(
              tx,
              config.projectID,
              purpose,
              userID,
              runtimeIdentity(promotionID, 1).attemptID,
            ),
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
    publish(publicationID: string, userID: string) {
      return withRuntimeSingleflight(`native-isolated:${publicationID}`, async () => {
        const row = await provision(
          { isolatedID: publicationID, isolatedKind: "publication", promotionID: null },
          userID,
          database.client,
        );
        return execution(row).start(userID);
      });
    },
  };
}
