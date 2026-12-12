import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql as query,
} from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  change,
  developmentWorkspace,
  project as projectModel,
  runtimeAttempt,
  ticket as ticketModel,
} from "#db/schema";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import { runtimeIdentity } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import type { NativeTagRef, SubstrateCall } from "#runtime-kubernetes/substrate-control";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { resolveRepositoryRevision } from "./git-http";
import type { RuntimeHub } from "./hub";
import { trackNativeOperation } from "./native-lock";
import {
  createSubstrateExecution,
  type SubstrateConfiguration,
  substrateTemplateSHA256,
} from "./substrate";
import {
  hasUnsettledBootstrapIn,
  substrateBootstrapContinuationBlocked,
  substrateWorkspaceGrantIn,
  substrateWorkspaceRevisionIn,
  withRuntimeSingleflight,
} from "./substrate-authority";
import {
  absentBoundNativeResource,
  applyActorEdgeConfiguration,
  assertCurrentSubstrateDatabase,
  configuredSubstrateInstallation,
  createSubstrateControls,
  declaredAppName,
  type FrozenProjectTemplate,
  loadValidatedStartupConfiguration,
  type ProjectConfigurationReader,
  previousCrashedOomResources,
  readProjectEnvironmentIn,
  recoverProvisions,
  renderBoundSubstrateTemplate,
  resolveProjectSubstrateConfig,
  retainedSubstrateConfiguration,
  type SubstrateDatabase,
  type SubstrateInstallationConfiguration,
  type SubstrateWorkspaceConfiguration,
  substrateAtespaceName,
  substrateInstallationConfiguration,
  substrateWorkspaceConfiguration,
} from "./substrate-configuration";
import { createSubstrateExecContext, stopIn } from "./substrate-exec-actor";
import {
  attachWorkspaceBaseTag,
  type BoundNativeProvisioningFacts,
  buildBoundSubstrateBase,
  loadSavedProvision,
  provisionAndPrepareBoundResources,
  verifyRetainedWorkspaceResources,
} from "./substrate-provisioning";

export {
  applyActorEdgeConfiguration,
  configuredSubstrateInstallation,
  retainedSubstrateConfiguration,
  type SubstrateInstallationConfiguration,
  type SubstrateWorkspaceConfiguration,
  substrateInstallationConfiguration,
  substrateWorkspaceConfiguration,
};

type WorkspaceIntent = {
  configuration: SubstrateWorkspaceConfiguration;
  revision: string;
  repositoryURL: string;
  branch: string;
  actorTemplatePath: string;
  projectTemplate: FrozenProjectTemplate;
  templateSHA256: string;
  environment: { version: number; secretKey: string | null };
  systemContract: SystemContract | null;
  sourceTag?: NativeTagRef | undefined;
};

async function resolveWorkspaceTarget(
  database: ReturnType<typeof createDatabase>,
  projectID: string,
  userID: string,
  changeID: string | undefined,
  selectedWorkspaceID: string | undefined,
): Promise<string> {
  if (!selectedWorkspaceID)
    return changeID
      ? ticketWorkspaceIdentity(changeID).workspaceID
      : personalWorkspaceIdentity(projectID, userID).workspaceID;
  if (changeID)
    throw new CommandError("conflict", "Ticket Workspace selection is fixed by its Change");
  const selected = await database.client.begin((sql) =>
    workspaceWriteAuthorityIn(sql, selectedWorkspaceID, userID),
  );
  if (
    selected.kind !== "personal" ||
    selected.projectID !== projectID ||
    !selected.ownerID ||
    selectedWorkspaceID !== personalWorkspaceIdentity(projectID, selected.ownerID).workspaceID
  )
    throw new CommandError("not-found", "Personal Workspace not found");
  return selectedWorkspaceID;
}

export async function retireCrashedBootstrapAttempt<
  Provision extends { atespace: unknown; policy: unknown; template: unknown },
>(options: {
  database: ReturnType<typeof createDatabase>;
  deployment: string;
  workspaceID: string;
  userID: string;
  sourceOnly: boolean;
  loadSaved(
    workspaceID: string,
    generation: number,
    sql: ReturnType<typeof createDatabase>["client"],
  ): Promise<Provision>;
  stopProvision(
    workspaceID: string,
    provision: Provision,
    sql: ReturnType<typeof createDatabase>["client"],
  ): Promise<unknown>;
}): Promise<boolean> {
  if (options.sourceOnly || options.deployment !== "fresh-workspaces") return false;
  return withRuntimeSingleflight(`runtime:${options.workspaceID}`, async () => {
    const sql = options.database.client;
    const db = drizzleTransaction(sql);
    const [latest] = await db
      .select({ generation: runtimeAttempt.generation })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.workspaceId, options.workspaceID),
          isNotNull(runtimeAttempt.provisionIntent),
        ),
      )
      .orderBy(desc(runtimeAttempt.generation))
      .limit(1);
    if (!latest) return false;
    const attemptID = runtimeIdentity(options.workspaceID, latest.generation).attemptID;
    const [crashed] = await db
      .select({ id: runtimeAttempt.id })
      .from(runtimeAttempt)
      .innerJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
      .where(
        and(
          eq(runtimeAttempt.id, attemptID),
          eq(runtimeAttempt.workspaceId, options.workspaceID),
          eq(runtimeAttempt.generation, latest.generation),
          inArray(runtimeAttempt.state, ["starting", "failed"]),
          isNotNull(runtimeAttempt.actorUid),
          isNull(runtimeAttempt.deletedAt),
          query`${runtimeAttempt.observation}->>'state' = 'ACTOR_STATE_CRASHED'`,
          query`(
            (${runtimeAttempt.readyAt} IS NULL AND NULLIF(${runtimeAttempt.meta}->'checkpoint', 'null'::jsonb) IS NULL)
            OR (${developmentWorkspace.kind} = 'personal' AND ${developmentWorkspace.changeId} IS NULL AND ${runtimeAttempt.state} = 'failed')
          )`,
        ),
      );
    if (!crashed) return false;
    const prior = await options.loadSaved(options.workspaceID, latest.generation, sql);
    if (!prior.atespace || !prior.policy || !prior.template) return false;
    await sql.begin((tx) =>
      substrateWorkspaceGrantIn(
        options.database,
        tx,
        options.workspaceID,
        options.userID,
        true,
        false,
      ),
    );
    await options.stopProvision(options.workspaceID, prior, sql);
    return true;
  });
}

async function advanceUnstartedPersonalWorkspaceRevision(input: {
  sql: ReturnType<typeof createDatabase>["client"];
  workspace: { owner: string | null; changeID: string | null; branch: string } | undefined;
  hasPriorProvision: boolean;
  workspaceID: string;
  repository: string;
  branch: string;
  revision: string;
  actorTemplatePath: string;
  readConfiguration: ProjectConfigurationReader | undefined;
}): Promise<{
  revision: string;
  startup?: Awaited<ReturnType<ProjectConfigurationReader>> | undefined;
}> {
  if (
    !input.workspace ||
    input.workspace.changeID ||
    input.hasPriorProvision ||
    !input.readConfiguration
  )
    return { revision: input.revision };
  const currentConfig = await input.readConfiguration(
    input.repository,
    input.revision,
    input.actorTemplatePath,
  );
  if (currentConfig.actorTemplate) return { revision: input.revision, startup: currentConfig };
  const latestRevision = await resolveRepositoryRevision(input.repository, input.branch).catch(
    () => null,
  );
  if (!latestRevision || latestRevision === input.revision)
    return { revision: input.revision, startup: currentConfig };
  const latestConfig = await input
    .readConfiguration(input.repository, latestRevision, input.actorTemplatePath)
    .catch(() => null);
  if (!latestConfig?.actorTemplate) return { revision: input.revision, startup: currentConfig };
  const updated = await input.sql.begin(async (tx) => {
    const db = drizzleTransaction(tx);
    const [existingAttempt] = await db
      .select({ id: runtimeAttempt.id })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.workspaceId, input.workspaceID))
      .limit(1);
    if (existingAttempt) return [];
    return db
      .update(developmentWorkspace)
      .set({ sourceRevision: latestRevision, updatedAt: query`now()` })
      .where(
        and(
          eq(developmentWorkspace.id, input.workspaceID),
          eq(developmentWorkspace.kind, "personal"),
          isNull(developmentWorkspace.changeId),
          eq(developmentWorkspace.sourceRevision, input.revision),
        ),
      )
      .returning({ id: developmentWorkspace.id });
  });
  return updated.length === 1
    ? { revision: latestRevision, startup: latestConfig }
    : { revision: input.revision, startup: currentConfig };
}

type WorkspaceProvision = BoundNativeProvisioningFacts & {
  generation: number;
  retained: SubstrateWorkspaceConfiguration;
  intent: WorkspaceIntent;
};

type WorkspaceRecord = { owner: string | null; changeID: string | null; branch: string };

type WorkspaceProvisionPhase =
  | {
      phase: "reuse-confirmed";
      generation: number;
      attemptID: string;
      atespace: string;
      config: SubstrateWorkspaceConfiguration;
      provision: WorkspaceProvision;
    }
  | {
      phase: "resume-incomplete";
      generation: number;
      attemptID: string;
      atespace: string;
      config: SubstrateWorkspaceConfiguration;
      prior: WorkspaceProvision;
      workspace: WorkspaceRecord | undefined;
      startRecorded: boolean;
    }
  | {
      phase: "fresh-generation";
      generation: number;
      attemptID: string;
      atespace: string;
      config: SubstrateWorkspaceConfiguration;
      workspace: WorkspaceRecord | undefined;
      startRecorded: boolean;
    };

async function advanceStoppedWorkspacePredecessor(options: {
  database: SubstrateDatabase;
  sql: SubstrateDatabase["client"];
  editor: SubstrateCall;
  workspaceID: string;
  userID: string;
  latest: { generation: number; intent: WorkspaceIntent };
  attemptID: string;
  sourceOnly?: boolean | undefined;
}) {
  const { database, sql, editor, workspaceID, userID, latest, attemptID, sourceOnly } = options;
  const [predecessor] = await drizzleTransaction(sql)
    .select({
      state: runtimeAttempt.state,
      actorUID: runtimeAttempt.actorUid,
      deleted: query<boolean>`${runtimeAttempt.deletedAt} IS NOT NULL`,
    })
    .from(runtimeAttempt)
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.workspaceId, workspaceID),
        eq(runtimeAttempt.generation, latest.generation),
      ),
    );
  if (predecessor?.state !== "stopped") return false;
  if (!predecessor.deleted || !predecessor.actorUID)
    throw new CommandError(
      "unavailable",
      "Original native cleanup is unconfirmed; no replacement was created",
    );
  await sql.begin((tx) =>
    substrateWorkspaceGrantIn(database, tx, workspaceID, userID, true, Boolean(sourceOnly)),
  );
  if (
    await absentBoundNativeResource(editor, "GetActor", {
      actor: {
        atespace: substrateAtespaceName(
          latest.intent.configuration.projectID,
          latest.intent.configuration.atespace,
        ),
        name: `runtime-${attemptID.replaceAll("-", "")}`,
      },
    })
  )
    throw new CommandError(
      "conflict",
      "Original native Actor is no longer absent; no replacement was created",
    );
  return true;
}

export async function classifyWorkspaceProvisionPhase(options: {
  database: SubstrateDatabase;
  sql: SubstrateDatabase["client"];
  desiredConfiguration: SubstrateWorkspaceConfiguration;
  editor: SubstrateCall;
  workspaceID: string;
  userID: string;
  changeID: string | undefined;
  sourceOnly?: boolean | undefined;
  recordStart: ((sql: DatabaseTransaction, workspaceID: string) => Promise<void>) | undefined;
  loadSaved(
    workspaceID: string,
    generation: number,
    sql: SubstrateDatabase["client"],
  ): Promise<WorkspaceProvision>;
}): Promise<WorkspaceProvisionPhase> {
  const {
    database,
    sql,
    desiredConfiguration,
    workspaceID,
    userID,
    changeID,
    sourceOnly,
    recordStart,
  } = options;
  const db = drizzleTransaction(sql);
  const [latest] = await db
    .select({
      generation: runtimeAttempt.generation,
      intent: query<WorkspaceIntent>`${runtimeAttempt.provisionIntent}`,
    })
    .from(runtimeAttempt)
    .where(
      and(eq(runtimeAttempt.workspaceId, workspaceID), isNotNull(runtimeAttempt.provisionIntent)),
    )
    .orderBy(desc(runtimeAttempt.generation))
    .limit(1);
  const resolvedDesired = await resolveProjectSubstrateConfig(sql, desiredConfiguration);
  const originalConfiguration = latest
    ? retainedSubstrateConfiguration(resolvedDesired, latest.intent.configuration, {
        allowRevokedEgress: true,
      })
    : resolvedDesired;
  await assertCurrentSubstrateDatabase(
    sql,
    originalConfiguration.database,
    "Native provisioning requires its explicitly owned database",
  );
  let startRecorded = false;
  await sql.begin(async (tx) => {
    if (changeID) await projectAuthorityIn(tx, userID, originalConfiguration.projectID);
    else await projectDevelopmentAuthorityIn(tx, userID, originalConfiguration.projectID);
    if (!recordStart) return;
    const [existing] = await drizzleTransaction(tx)
      .select({ id: developmentWorkspace.id })
      .from(developmentWorkspace)
      .where(eq(developmentWorkspace.id, workspaceID));
    if (existing) {
      await recordStart(tx, workspaceID);
      startRecorded = true;
    }
  });
  let prior = latest;
  let generation = latest?.generation ?? 1;
  let attemptID = runtimeIdentity(workspaceID, generation).attemptID;
  if (
    latest &&
    originalConfiguration.deployment === "fresh-workspaces" &&
    (await advanceStoppedWorkspacePredecessor({
      database,
      sql,
      editor: options.editor,
      workspaceID,
      userID,
      latest,
      attemptID,
      sourceOnly,
    }))
  ) {
    generation++;
    attemptID = runtimeIdentity(workspaceID, generation).attemptID;
    prior = undefined;
  }
  const config = prior
    ? retainedSubstrateConfiguration(resolvedDesired, prior.intent.configuration)
    : await resolveProjectSubstrateConfig(sql, desiredConfiguration, {
        applyTier: true,
        oomStepFrom:
          generation > 1 ? await previousCrashedOomResources(sql, workspaceID, "workspace") : null,
      });
  const atespace = substrateAtespaceName(config.projectID, config.atespace);
  const [workspace] = await db
    .select({
      owner: developmentWorkspace.ownerUserId,
      changeID: developmentWorkspace.changeId,
      branch: developmentWorkspace.sourceBranch,
    })
    .from(developmentWorkspace)
    .where(eq(developmentWorkspace.id, workspaceID));
  if (workspace && (changeID ? workspace.changeID !== changeID : !workspace.owner))
    throw new CommandError("conflict", "Retained Workspace is never converted or adopted");
  if (
    prior &&
    (await hasUnsettledBootstrapIn(sql, config.deployment, workspaceID, attemptID, true))
  )
    throw new CommandError("conflict", substrateBootstrapContinuationBlocked);
  if (prior) {
    const original = await options.loadSaved(workspaceID, generation, sql);
    if (original.atespace && original.policy && original.template)
      return {
        phase: "reuse-confirmed",
        generation,
        attemptID,
        atespace,
        config,
        provision: original,
      };
    return {
      phase: "resume-incomplete",
      generation,
      attemptID,
      atespace,
      config,
      prior: original,
      workspace,
      startRecorded,
    };
  }
  return {
    phase: "fresh-generation",
    generation,
    attemptID,
    atespace,
    config,
    workspace,
    startRecorded,
  };
}

async function loadApprovedTicketBranch(
  db: ReturnType<typeof drizzleTransaction>,
  changeID: string,
  projectID: string,
) {
  const [ticket] = await db
    .select({
      id: change.ticketId,
      revision: query<string>`coalesce(${change.headSha}, ${change.baseSha})`,
      branch: change.branchName,
    })
    .from(change)
    .innerJoin(ticketModel, eq(ticketModel.id, change.ticketId))
    .where(
      and(
        eq(change.id, changeID),
        eq(change.projectId, projectID),
        inArray(change.state, ["starting", "active", "failed"]),
        isNull(change.cancelRequestedAt),
        isNull(ticketModel.trashedAt),
        query`${change.meta}->'branchCreate'->>'state' = 'succeeded'`,
        eq(
          query<string | null>`${change.meta}->'branchCreate'->>'observedHeadSha'`,
          change.baseSha,
        ),
      ),
    );
  if (!ticket) throw new CommandError("conflict", "Approved Ticket branch is not ready");
  return ticket;
}

async function prepareWorkspaceProvisionPlan(options: {
  database: SubstrateDatabase;
  sql: SubstrateDatabase["client"];
  secret: string;
  phase: Extract<WorkspaceProvisionPhase, { phase: "resume-incomplete" | "fresh-generation" }>;
  workspaceID: string;
  userID: string;
  changeID: string | undefined;
  sourceOnly?: boolean | undefined;
  readConfiguration: ProjectConfigurationReader | undefined;
  recordStart: ((sql: DatabaseTransaction, workspaceID: string) => Promise<void>) | undefined;
}) {
  const { database, sql, phase, workspaceID, userID, changeID, sourceOnly, recordStart } = options;
  const db = drizzleTransaction(sql);
  const { config, generation, attemptID } = phase;
  const prior = phase.phase === "resume-incomplete" ? phase.prior : undefined;
  let workspace = phase.workspace;
  let startRecorded = phase.startRecorded;

  const ticket = changeID
    ? await loadApprovedTicketBranch(db, changeID, config.projectID)
    : undefined;
  const [project] = await db
    .select({
      repository: projectModel.repositoryUrl,
      branch: projectModel.defaultBranch,
      actorTemplatePath: projectModel.actorTemplatePath,
    })
    .from(projectModel)
    .where(eq(projectModel.id, config.projectID));
  if (!project) throw new CommandError("not-found", "Project not found");
  const initialRevision = workspace
    ? await sql.begin(async (tx) => {
        await substrateWorkspaceGrantIn(
          database,
          tx,
          workspaceID,
          userID,
          true,
          Boolean(sourceOnly),
        );
        return substrateWorkspaceRevisionIn(tx, workspaceID);
      })
    : (ticket?.revision ?? (await resolveRepositoryRevision(project.repository, project.branch)));
  const branch = workspace?.branch ?? ticket?.branch ?? project.branch;
  const actorTemplatePath = prior?.intent.actorTemplatePath ?? project.actorTemplatePath;
  const { revision, startup: preloaded } = await advanceUnstartedPersonalWorkspaceRevision({
    sql,
    workspace,
    hasPriorProvision: Boolean(prior),
    workspaceID,
    repository: project.repository,
    branch,
    revision: initialRevision,
    actorTemplatePath,
    readConfiguration: options.readConfiguration,
  });
  const workspaceInsertRow = (
    kind: "personal" | "ticket",
    extra: { ownerUserId: string } | { ticketId: string; changeId: string },
  ) => ({
    id: workspaceID,
    projectId: config.projectID,
    kind,
    ...extra,
    sourceBranch: branch,
    sourceRevision: revision,
    createdBy: userID,
  });
  if (!workspace && !changeID && recordStart) {
    await sql.begin(async (tx) => {
      await drizzleTransaction(tx)
        .insert(developmentWorkspace)
        .values(workspaceInsertRow("personal", { ownerUserId: userID }));
      await recordStart(tx, workspaceID);
    });
    startRecorded = true;
    workspace = { owner: userID, changeID: null, branch };
  }
  const { systemContract, projectTemplate, nativeProject } =
    await loadValidatedStartupConfiguration({
      prior,
      readConfiguration: options.readConfiguration,
      preloaded,
      repository: project.repository,
      revision,
      actorTemplatePath,
    });
  const environment = prior?.intent.environment ??
    (await readProjectEnvironmentIn(sql, config.projectID, "development")) ?? {
      version: 0,
      secretKey: null,
    };
  const template = renderBoundSubstrateTemplate({
    config,
    secret: options.secret,
    nativeProject,
  });
  const sourceTag = prior?.intent.sourceTag;
  const intent: WorkspaceIntent = {
    configuration: config,
    revision,
    repositoryURL: project.repository,
    branch,
    actorTemplatePath,
    projectTemplate,
    templateSHA256: substrateTemplateSHA256(template),
    environment,
    systemContract,
    ...(sourceTag ? { sourceTag } : {}),
  };
  await sql.begin(async (tx) => {
    const transaction = drizzleTransaction(tx);
    if (!workspace)
      await transaction
        .insert(developmentWorkspace)
        .values(
          ticket && changeID
            ? workspaceInsertRow("ticket", { ticketId: ticket.id, changeId: changeID })
            : workspaceInsertRow("personal", { ownerUserId: userID }),
        );
    await substrateWorkspaceGrantIn(database, tx, workspaceID, userID, true, Boolean(sourceOnly));
    if ((await substrateWorkspaceRevisionIn(tx, workspaceID)) !== revision)
      throw new CommandError(
        "conflict",
        "Workspace execution revision changed before native provisioning",
      );
    if (!prior)
      await transaction.insert(runtimeAttempt).values({
        id: attemptID,
        projectId: config.projectID,
        workspaceId: workspaceID,
        changeId: workspace?.changeID ?? changeID ?? null,
        generation,
        revision,
        state: "provisioning",
        declaredApps: systemContract
          ? systemContract.apps.map((app) => declaredAppName(app.id, systemContract.primaryApp))
          : [],
        createdBy: userID,
        provisionIntent: intent,
        provisionResources: {},
      });
    if (recordStart && !startRecorded) await recordStart(tx, workspaceID);
  });
  return { template, intent, repository: project.repository, revision };
}

export function createSubstrateWorkspaces(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  secret: string,
  input: SubstrateWorkspaceConfiguration,
  editorCall?: SubstrateCall,
  provisionerCall?: SubstrateCall,
  readConfiguration?: ProjectConfigurationReader,
  shutdownCoding = createCodingRuntimeShutdown(database, hub),
) {
  const { config, editor, owner } = createSubstrateControls(input, editorCall, provisionerCall);
  if (config.deployment === "owned-test" && !/^owned_[a-f0-9]{32}$/.test(config.database))
    throw new Error("Owned native proof requires its explicitly owned database");

  const saved = (
    workspaceID: string,
    generation: number,
    sql: typeof database.client | DatabaseTransaction = database.client,
  ): Promise<WorkspaceProvision> =>
    loadSavedProvision<WorkspaceIntent>(
      sql,
      config,
      and(eq(runtimeAttempt.workspaceId, workspaceID), eq(runtimeAttempt.generation, generation)),
      "Native provisioning configuration differs from immutable intent",
    );

  const boundConfiguration = (
    workspaceID: string,
    row: WorkspaceProvision,
  ): SubstrateConfiguration => {
    const systemContract = row.intent.systemContract;
    return {
      ...buildBoundSubstrateBase(
        row.retained,
        { ...row, templateSHA256: row.intent.templateSHA256 },
        "Native provisioning outcome is unconfirmed",
      ),
      workspaceID,
      environment: row.intent.environment,
      ...(row.intent.sourceTag ? { sourceTag: row.intent.sourceTag } : {}),
      declaredApps: systemContract
        ? systemContract.apps.map((app) => declaredAppName(app.id, systemContract.primaryApp))
        : [],
    };
  };

  const execution = (workspaceID: string, row: WorkspaceProvision) =>
    createSubstrateExecution(
      database,
      hub,
      secret,
      boundConfiguration(workspaceID, row),
      shutdownCoding,
      editor,
    );

  const retireCrashedBootstrap = (workspaceID: string, userID: string, sourceOnly: boolean) =>
    retireCrashedBootstrapAttempt({
      database,
      deployment: config.deployment,
      workspaceID,
      userID,
      sourceOnly,
      loadSaved: (id, gen, sql) => saved(id, gen, sql),
      stopProvision: (id, provision, sql) =>
        trackNativeOperation(
          (async () => {
            const bound = boundConfiguration(id, provision);
            await assertCurrentSubstrateDatabase(
              sql,
              bound.database,
              "Native adapter is limited to its explicitly owned database",
            );
            await stopIn(
              createSubstrateExecContext(database, hub, secret, bound, shutdownCoding, editor),
              sql,
            );
          })(),
        ),
    });

  function provisionWorkspace(
    workspaceID: string,
    userID: string,
    changeID: string | undefined,
    recordStart: ((sql: DatabaseTransaction, workspaceID: string) => Promise<void>) | undefined,
    sourceOnly: boolean,
  ) {
    return withRuntimeSingleflight(`runtime:${workspaceID}`, async () => {
      const sql = database.client;
      const phase = await classifyWorkspaceProvisionPhase({
        database,
        sql,
        desiredConfiguration: config,
        editor,
        workspaceID,
        userID,
        changeID,
        sourceOnly,
        recordStart,
        loadSaved: (id, gen, conn) => saved(id, gen, conn),
      });
      if (phase.phase === "reuse-confirmed") {
        await sql.begin((tx) =>
          substrateWorkspaceGrantIn(database, tx, workspaceID, userID, true, sourceOnly),
        );
        const [project] = await drizzleTransaction(sql)
          .select({ repository: projectModel.repositoryUrl })
          .from(projectModel)
          .where(eq(projectModel.id, phase.config.projectID));
        if (project?.repository !== phase.provision.intent.repositoryURL)
          throw new Error(
            "Native Workspace repository differs from its original provisioning intent",
          );
        await verifyRetainedWorkspaceResources(
          editor,
          phase.atespace,
          phase.config.editorPrincipal,
          phase.provision.intent.templateSHA256,
          phase.provision,
          {
            sharedAtespace: Boolean(phase.config.atespace),
            ...(phase.provision.template?.metadata.name
              ? { templateName: phase.provision.template.metadata.name }
              : {}),
          },
        );
        return { provision: phase.provision, reused: true as const };
      }
      const plan = await prepareWorkspaceProvisionPlan({
        database,
        sql,
        secret,
        phase,
        workspaceID,
        userID,
        changeID,
        sourceOnly,
        readConfiguration,
        recordStart,
      });
      const persisted = await saved(workspaceID, phase.generation, sql);
      if (
        persisted.intent.revision !== plan.intent.revision ||
        persisted.intent.repositoryURL !== plan.intent.repositoryURL ||
        persisted.intent.branch !== plan.intent.branch ||
        persisted.intent.actorTemplatePath !== plan.intent.actorTemplatePath ||
        persisted.intent.projectTemplate.sha256 !== plan.intent.projectTemplate.sha256 ||
        persisted.intent.templateSHA256 !== plan.intent.templateSHA256
      )
        throw new Error("Native Workspace inputs differ from immutable provisioning intent");
      if (persisted.atespaceRejected || persisted.policyRejected || persisted.templateRejected)
        throw new Error(
          "Native provisioning Create was rejected; foreign resources are never adopted",
        );
      const provisioned = await provisionAndPrepareBoundResources(sql, {
        label: "Workspace",
        atespace: phase.atespace,
        projectID: phase.config.projectID,
        ...(phase.config.atespace ? { sharedAtespace: true } : {}),
        editorPrincipal: phase.config.editorPrincipal,
        template: plan.template,
        templateSHA256: plan.intent.templateSHA256,
        identity: and(
          eq(runtimeAttempt.id, phase.attemptID),
          eq(runtimeAttempt.workspaceId, workspaceID),
          eq(runtimeAttempt.generation, phase.generation),
        ),
        editor,
        owner,
        authorize: () =>
          sql.begin((tx) =>
            substrateWorkspaceGrantIn(
              database,
              tx,
              workspaceID,
              userID,
              Boolean(changeID),
              sourceOnly,
            ),
          ),
        read: () => saved(workspaceID, phase.generation, sql),
        attemptID: phase.attemptID,
        repository: plan.repository,
        revision: plan.revision,
      });
      const resolvedProvision = await attachWorkspaceBaseTag(
        sql,
        editor,
        workspaceID,
        phase,
        provisioned,
      );
      return { provision: resolvedProvision, reused: false as const };
    });
  }

  return {
    async forAttempt(
      attemptID: string,
      sql: typeof database.client | DatabaseTransaction = database.client,
    ) {
      const [attempt] = await drizzleTransaction(sql)
        .select({
          workspaceID: runtimeAttempt.workspaceId,
          generation: runtimeAttempt.generation,
        })
        .from(runtimeAttempt)
        .where(
          and(
            eq(runtimeAttempt.id, attemptID),
            eq(runtimeAttempt.projectId, config.projectID),
            ne(runtimeAttempt.state, "provisioning"),
            isNotNull(runtimeAttempt.workspaceId),
            isNotNull(runtimeAttempt.provisionIntent),
          ),
        );
      return attempt?.workspaceID
        ? execution(attempt.workspaceID, await saved(attempt.workspaceID, attempt.generation, sql))
        : undefined;
    },
    async recover() {
      const attempts = await database.db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(
          and(
            eq(runtimeAttempt.projectId, config.projectID),
            isNotNull(runtimeAttempt.workspaceId),
            isNotNull(runtimeAttempt.provisionIntent),
            isNotNull(runtimeAttempt.atespace),
            isNull(runtimeAttempt.deletedAt),
            or(
              notInArray(runtimeAttempt.state, ["provisioning", "stopped", "failed"]),
              and(
                eq(runtimeAttempt.state, "failed"),
                isNull(runtimeAttempt.readyAt),
                isNotNull(runtimeAttempt.failure),
              ),
            ),
          ),
        )
        .orderBy(runtimeAttempt.createdAt, runtimeAttempt.id);
      await recoverProvisions(
        attempts,
        "Workspace recovery skipped an attempt",
        async (attempt) => {
          await (await this.forAttempt(attempt.id))?.recover();
        },
        true,
      );
    },
    async start(
      userID: string,
      changeID?: string,
      selectedWorkspaceID?: string,
      recordStart?: (sql: DatabaseTransaction, workspaceID: string) => Promise<void>,
      sourceOnly = false,
    ) {
      const workspaceID = await resolveWorkspaceTarget(
        database,
        config.projectID,
        userID,
        changeID,
        selectedWorkspaceID,
      );
      const provision = () =>
        provisionWorkspace(workspaceID, userID, changeID, recordStart, sourceOnly);
      await retireCrashedBootstrap(workspaceID, userID, sourceOnly);
      const { provision: row, reused } = await provision();
      try {
        return await execution(workspaceID, row).start(userID, sourceOnly);
      } catch (cause) {
        if (reused && (await retireCrashedBootstrap(workspaceID, userID, sourceOnly)))
          return execution(workspaceID, (await provision()).provision).start(userID, sourceOnly);
        throw cause;
      }
    },
  };
}
