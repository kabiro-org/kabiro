import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, inArray, isNotNull, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction, withAdvisoryLock } from "#db/client";
import { project, runtimeAttempt, substrateProvision } from "#db/schema";
import {
  runtimeIdentity,
  runtimePublicationToken,
  substrateKabiroURL,
  substrateRepositoryCloneURL,
} from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import {
  createPersistentSubstrateControl,
  nativeActor,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { runtimeVerificationProcess } from "#runtime-kubernetes/agent-process";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { resolveRepositoryRevision } from "./git-http";
import type { RuntimeHub } from "./hub";
import {
  createSubstrateExecution,
  requireSubstrateActor,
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
  previousCrashedOomResources,
  type ProjectConfigurationReader,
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
import {
  type SubstrateIsolatedOwner,
  substrateIsolatedAuthorityIn,
  substrateIsolatedGrantIn,
  substrateStagingOwner,
} from "./substrate-isolated-grant";

type Database = ReturnType<typeof createDatabase>;

const stagingConfiguration = z.strictObject({
  actorTemplatePath: z.string().min(1),
  channels: z
    .array(
      z.strictObject({
        name: z.string(),
        kind: z.literal("app"),
        target: z.string(),
        healthPath: z.string(),
      }),
    )
    .min(1)
    .max(4),
  processes: z
    .array(
      z.strictObject({
        name: z.string(),
        label: z.string().optional(),
        command: z.array(z.string()).min(1),
      }),
    )
    .min(1)
    .max(4),
});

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
    declaration: z.infer<typeof stagingConfiguration> | null;
    templateSHA256: string;
  };
};

type IsolatedProvisionPhase =
  | {
      phase: "fresh-generation";
      generation: number;
      attemptID: string;
      config: SubstrateWorkspaceConfiguration;
    }
  | {
      phase: "continue-existing";
      generation: number;
      attemptID: string;
      config: SubstrateWorkspaceConfiguration;
      prior: { attemptID: string; generation: number; intent: IsolatedProvision["intent"] };
    };

function classifyIsolatedRecoveryAction(state: string): "stop" | "start" | "recover" {
  if (["stop-intended", "stopping", "cleanup-failed"].includes(state)) return "stop";
  return state === "create-intended" ? "start" : "recover";
}

async function classifyIsolatedProvisionPhase(
  sql: SubstrateDatabase["client"],
  config: SubstrateWorkspaceConfiguration,
  purpose: SubstrateIsolatedOwner,
): Promise<IsolatedProvisionPhase> {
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
  if (!previous || retired) {
    const generation = retired ? (previous?.generation ?? 0) + 1 : 1;
    const oomStepFrom = retired
      ? await previousCrashedOomResources(sql, purpose.isolatedID, purpose.isolatedKind)
      : null;
    const desired = await resolveProjectSubstrateConfig(sql, config, {
      applyTier: purpose.isolatedKind === "staging",
      oomStepFrom,
    });
    return {
      phase: "fresh-generation",
      generation,
      attemptID: runtimeIdentity(purpose.isolatedID, generation).attemptID,
      config: desired,
    };
  }
  const desired = await resolveProjectSubstrateConfig(sql, config);
  return {
    phase: "continue-existing",
    generation: previous.generation,
    attemptID: runtimeIdentity(purpose.isolatedID, previous.generation).attemptID,
    config: retainedSubstrateConfiguration(desired, previous.intent.configuration),
    prior: previous,
  };
}

async function ensureStagingPreviewDecision(options: {
  sql: SubstrateDatabase["client"];
  projectID: string;
  userID: string;
  promotionID: string | undefined;
  readContract: (repository: string, revision: string) => Promise<SystemContract>;
}): Promise<
  | { action: "reuse-active"; attemptID: string }
  | { action: "retire-failed"; attemptID: string }
  | { action: "provision" }
> {
  const { sql, projectID, userID, promotionID, readContract } = options;
  await sql.begin((tx) => projectAuthorityIn(tx, userID, projectID));
  if (promotionID) return { action: "provision" };
  const db = drizzleTransaction(sql);
  const [selectedProject] = await db
    .select({
      repository: project.repositoryUrl,
      branch: project.defaultBranch,
      stagingPreview: project.stagingPreview,
    })
    .from(project)
    .where(eq(project.id, projectID));
  const preview = selectedProject?.stagingPreview ?? null;
  if (preview?.runtimeAttemptId) {
    const [current] = await db
      .select({ state: runtimeAttempt.state })
      .from(runtimeAttempt)
      .where(
        and(eq(runtimeAttempt.id, preview.runtimeAttemptId), isNotNull(runtimeAttempt.atespace)),
      );
    if (!current) throw new Error("Staging must use its original native execution identity");
    if (current.state === "failed")
      return { action: "retire-failed", attemptID: preview.runtimeAttemptId };
    if (!["stopped", "create-intended"].includes(current.state))
      return { action: "reuse-active", attemptID: preview.runtimeAttemptId };
  }
  if (!preview) {
    if (!selectedProject) throw new Error("Staging Project is unavailable");
    const revision = await resolveRepositoryRevision(
      selectedProject.repository,
      selectedProject.branch,
    );
    await readContract(selectedProject.repository, revision);
    await sql.begin(async (tx) => {
      await projectAuthorityIn(tx, userID, projectID);
      await drizzleTransaction(tx)
        .update(project)
        .set({
          stagingPreview: { state: "pending", revision, runtimeAttemptId: null },
          updatedAt: query`now()`,
        })
        .where(and(eq(project.id, projectID), isNull(project.stagingPreview)));
    });
  }
  return { action: "provision" };
}

function wrapStagingCapacityCall(options: {
  database: SubstrateDatabase;
  editor: SubstrateCall;
  projectID: string;
  row: IsolatedProvision;
  bound: SubstrateIsolatedConfiguration;
  selected: SubstrateWorkspaceConfiguration;
}): SubstrateCall {
  const { database, editor, projectID, row, bound, selected } = options;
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
        try {
          await database.client.begin(async (sql) => {
            const db = drizzleTransaction(sql);
            await substrateIsolatedGrantIn(
              sql,
              projectID,
              {
                isolatedID: row.ownerId,
                isolatedKind: row.kind,
                promotionID: row.intent.promotionID,
              },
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
                ),
              );
            const resumed = await actorRPCIn(sql, row.runtimeAttemptId, "resume", "initial");
            const intent = { ...bound, actorSelector: selected.workerSelector };
            const meta = binding?.meta ?? {};
            if (
              !binding?.atespace ||
              !meta.actorName ||
              !isDeepStrictEqual(meta.bindingIntent, intent) ||
              meta.createRejected ||
              binding.deleteIntendedAt ||
              binding.deletedAt ||
              (meta.checkpoint ?? null) !== null ||
              !resumed?.attempted ||
              resumed.outcome !== null ||
              resumed.originCheckpoint !== null ||
              resumed.actorUID !== binding.actorUid ||
              nativeActor.parse(binding.observation).metadata.version !== resumed.nativeVersion ||
              (await actorRPCIn(sql, row.runtimeAttemptId, "suspend", "initial"))
            )
              return;
            const actor = requireSubstrateActor(
              await editor("GetActor", {
                actor: { atespace: binding.atespace, name: meta.actorName },
              }),
              {
                ...binding,
                atespace: binding.atespace,
                actorName: meta.actorName,
                intent,
                actorUID: binding.actorUid,
                attemptedAt: meta.createAttemptedAt ?? null,
              },
            );
            if (
              actor.metadata.version !== resumed.nativeVersion ||
              actor.status.state !== "ACTOR_STATE_SUSPENDED" ||
              actor.status.workerAssignment ||
              actor.status.assignedNode ||
              actor.status.lastAssignedGeneration ||
              actor.status.snapshots?.length ||
              actor.sourceTag !== undefined
            )
              return;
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
        } catch {
          // Preserve original RPC error if reclassification fails.
        }
      }
      throw cause;
    }
  };
}

async function buildIsolatedProvisionPlan(options: {
  sql: SubstrateDatabase["client"];
  secret: string;
  phase: IsolatedProvisionPhase;
  purpose: SubstrateIsolatedOwner;
  userID: string;
  scope: Awaited<ReturnType<typeof substrateIsolatedAuthorityIn>>;
  readContract: (repository: string, revision: string) => Promise<SystemContract>;
  readConfiguration: ProjectConfigurationReader | undefined;
}) {
  const { sql, secret, phase, purpose, userID, scope, readContract, readConfiguration } = options;
  const { config: selected, generation, attemptID } = phase;
  const prior = phase.phase === "continue-existing" ? phase.prior : undefined;
  const currentEnvironment =
    purpose.isolatedKind === "staging"
      ? await readProjectEnvironmentIn(sql, selected.projectID, "main-preview")
      : undefined;
  const environment = prior?.intent.environment ?? {
    environment:
      purpose.isolatedKind === "staging" ? ("main-preview" as const) : ("development" as const),
    version: currentEnvironment?.version ?? 0,
    secretKey: currentEnvironment?.secretKey ?? null,
  };
  const connectorURL = new URL(selected.connectorURL);
  const publicOriginURL = new URL(process.env["KABIRO_BASE_URL"] || `https://${connectorURL.host}`);
  const kabiroOrigin = publicOriginURL.origin;
  const runtimeAllowedHost = `.runtime.${publicOriginURL.hostname}`;
  const contract =
    purpose.isolatedKind === "staging"
      ? await readContract(scope.repository, scope.revision)
      : undefined;
  const declaration = contract
    ? stagingConfiguration.parse({
        actorTemplatePath: scope.actorTemplatePath,
        channels: buildAppChannels(contract),
        processes: contract.apps.map((app) => ({
          name: declaredAppName(app.id, contract.primaryApp),
          label: app.label,
          command: app.command,
        })),
      })
    : null;
  const origins = contract ? runtimeAppOrigins(kabiroOrigin, attemptID, contract) : undefined;
  const forgeURL =
    purpose.isolatedKind === "publication"
      ? new URL(substrateRepositoryCloneURL(scope.repository, selected)).origin
      : undefined;
  if (
    purpose.isolatedKind === "publication" &&
    (!forgeURL || !scope.runnerUUID || !scope.runnerToken || !scope.jobHandle || !scope.version)
  )
    throw new Error("Native publication requires its original bound runner and version");
  const publicationProcess =
    forgeURL && scope.runnerUUID && scope.runnerToken && scope.jobHandle && scope.version
      ? runtimeVerificationProcess({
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
        })
      : undefined;
  if (!declaration && !publicationProcess)
    throw new Error("Native isolated work requires its original executable owner");
  const nativeProject = await nativeProjectConfiguration(
    prior?.intent.projectTemplate,
    readConfiguration,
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
      ? declaration.processes.map((process) => ({
          ...process,
          ...(origins
            ? {
                env: {
                  KABIRO_APP_ORIGINS: JSON.stringify(origins),
                  __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: runtimeAllowedHost,
                },
              }
            : {}),
        }))
      : publicationProcess
        ? [publicationProcess]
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

// Kabiro's existing Staging/promotion/publication rows commission these jobs.
// This records their concrete native creates and uses the same Actor adapter.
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
    const [selected] = await drizzleTransaction(sql)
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
      !selected?.runtimeAttemptId ||
      !selected.projectId ||
      (selected.kind !== "staging" && selected.kind !== "publication") ||
      runtimeIdentity(selected.ownerId, selected.generation).attemptID !== selected.runtimeAttemptId
    )
      throw new Error("Native isolated identity differs from its immutable provisioning intent");
    const desired = await resolveProjectSubstrateConfig(sql, config);
    const retained = retainedSubstrateConfiguration(desired, selected.intent.configuration, {
      allowRevokedEgress: true,
    });
    return {
      ownerId: selected.ownerId,
      kind: selected.kind,
      projectId: selected.projectId,
      generation: selected.generation,
      runtimeAttemptId: selected.runtimeAttemptId,
      retained,
      intent: selected.intent,
      ...readProvisionResources(selected.resources),
    };
  }

  function execution(row: IsolatedProvision) {
    const selected = row.retained;
    const declaration = row.intent.declaration;
    const bound: SubstrateIsolatedConfiguration = {
      ...buildBoundSubstrateBase(
        selected,
        { ...row, templateSHA256: row.intent.templateSHA256 },
        "Native isolated provisioning outcome is unconfirmed",
      ),
      isolatedID: row.ownerId,
      isolatedKind: row.kind,
      promotionID: row.intent.promotionID,
      environment: row.intent.environment,
      ...(declaration ? { declaredApps: declaration.channels.map((channel) => channel.name) } : {}),
    };
    const call = wrapStagingCapacityCall({
      database,
      editor,
      projectID: config.projectID,
      row,
      bound,
      selected,
    });
    return createSubstrateExecution(database, hub, secret, bound, shutdownCoding, call);
  }

  async function provision(
    purpose: SubstrateIsolatedOwner,
    userID: string,
    sql: Database["client"],
  ) {
    const phase = await classifyIsolatedProvisionPhase(sql, config, purpose);
    const scope = await sql.begin((tx) =>
      substrateIsolatedAuthorityIn(tx, config.projectID, purpose, userID, phase.attemptID),
    );
    const plan = await buildIsolatedProvisionPlan({
      sql,
      secret,
      phase,
      purpose,
      userID,
      scope,
      readContract,
      readConfiguration,
    });
    if (phase.phase === "fresh-generation")
      await sql.begin(async (tx) => {
        await substrateIsolatedAuthorityIn(tx, config.projectID, purpose, userID, phase.attemptID);
        await drizzleTransaction(tx).insert(substrateProvision).values({
          ownerId: purpose.isolatedID,
          kind: purpose.isolatedKind,
          projectId: config.projectID,
          generation: phase.generation,
          runtimeAttemptId: phase.attemptID,
          intent: plan.intent,
        });
      });
    const persisted = await saved(phase.attemptID, sql);
    if (!isDeepStrictEqual(persisted.intent, plan.intent))
      throw new Error("Native isolated inputs differ from their immutable provisioning intent");
    return provisionAndPrepareBoundResources(sql, {
      label: "isolated",
      atespace: substrateAtespaceName(phase.attemptID, phase.config.atespace),
      ...(phase.config.atespace ? { sharedAtespace: true } : {}),
      editorPrincipal: phase.config.editorPrincipal,
      template: plan.template,
      templateSHA256: plan.intent.templateSHA256,
      identity: eq(substrateProvision.runtimeAttemptId, phase.attemptID),
      editor,
      owner,
      authorize: () =>
        sql.begin((tx) =>
          substrateIsolatedAuthorityIn(tx, config.projectID, purpose, userID, phase.attemptID),
        ),
      read: () => saved(phase.attemptID, sql),
      attemptID: phase.attemptID,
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
      const outcome = await withAdvisoryLock(database, key, async (sql) => {
        const decision = await ensureStagingPreviewDecision({
          sql,
          projectID: config.projectID,
          userID,
          promotionID,
          readContract,
        });
        if (decision.action === "reuse-active") return decision;
        if (decision.action === "retire-failed") {
          await execution(await saved(decision.attemptID, sql)).stop();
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
        return { action: "start" as const, row };
      });
      if (outcome.action === "reuse-active") return outcome.attemptID;
      return execution(outcome.row).start(userID);
    },
    async publish(publicationID: string, userID: string) {
      const row = await withAdvisoryLock(database, `native-isolated:${publicationID}`, (sql) =>
        provision(
          { isolatedID: publicationID, isolatedKind: "publication", promotionID: null },
          userID,
          sql,
        ),
      );
      return execution(row).start(userID);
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
          const action = classifyIsolatedRecoveryAction(row.state);
          if (action === "stop") await runtime?.stop();
          else if (action === "start") await runtime?.start((await saved(row.id)).intent.createdBy);
          else await runtime?.recover();
        } catch (cause) {
          reportFailure("Isolated runtime recovery skipped an attempt")(cause);
        }
      }
    },
  };
}
