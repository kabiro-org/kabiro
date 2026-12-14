import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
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
import { type SubstrateConfiguration, substrateTemplateSHA256 } from "./substrate";
import {
  substrateWorkspaceGrantIn,
  substrateWorkspaceRevisionIn,
  withRuntimeSingleflight,
} from "./substrate-authority";
import {
  applyActorEdgeConfiguration,
  configuredSubstrateInstallation,
  declaredAppName,
  type FrozenProjectTemplate,
  loadValidatedStartupConfiguration,
  type ProjectConfigurationReader,
  previousCrashedOomResources,
  projectAtespaceName,
  readProjectEnvironmentIn,
  renderBoundSubstrateTemplate,
  resolveProjectSubstrateConfig,
  retainedSubstrateConfiguration,
  type SubstrateDatabase,
  type SubstrateInstallationConfiguration,
  type SubstrateWorkspaceConfiguration,
  substrateInstallationConfiguration,
  substrateWorkspaceConfiguration,
} from "./substrate-configuration";
import { createSubstrateExecContext, stopIn } from "./substrate-exec-actor";
import {
  attachWorkspaceBaseTag,
  type BoundNativeProvisioningFacts,
  createSubstrateOwner,
  provisionAndPrepareBoundResources,
} from "./substrate-provisioning";

export {
  applyActorEdgeConfiguration,
  configuredSubstrateInstallation,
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

type WorkspaceProvision = BoundNativeProvisioningFacts & {
  generation: number;
  retained: SubstrateWorkspaceConfiguration;
  intent: WorkspaceIntent;
};

type WorkspaceRecord = {
  owner: string | null;
  changeID: string | null;
  branch: string;
  kind: "personal" | "ticket";
};

type PhaseBase = {
  generation: number;
  attemptID: string;
  atespace: string;
  config: SubstrateWorkspaceConfiguration;
};

type WorkspaceProvisionPhase = PhaseBase &
  (
    | { phase: "reuse-confirmed"; provision: WorkspaceProvision }
    | {
        phase: "resume-incomplete";
        prior: WorkspaceProvision;
        workspace: WorkspaceRecord | undefined;
        startRecorded: boolean;
      }
    | {
        phase: "fresh-generation";
        workspace: WorkspaceRecord | undefined;
        startRecorded: boolean;
      }
  );

type RecordStart = (sql: DatabaseTransaction, workspaceID: string) => Promise<void>;

const declaredAppNames = (contract: SystemContract | null) =>
  contract ? contract.apps.map((app) => declaredAppName(app.id, contract.primaryApp)) : [];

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

async function advanceUnstartedPersonalWorkspaceRevision(input: {
  sql: SubstrateDatabase["client"];
  workspace: { owner: string | null; changeID: string | null; branch: string } | undefined;
  hasPriorProvision: boolean;
  workspaceID: string;
  repository: string;
  branch: string;
  revision: string;
  actorTemplatePath: string;
  readConfiguration: ProjectConfigurationReader | undefined;
}) {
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

async function advanceReplaceablePredecessor(options: {
  database: SubstrateDatabase;
  sql: SubstrateDatabase["client"];
  workspaceID: string;
  workspaceKind: "personal" | "ticket" | undefined;
  userID: string;
  generation: number;
  attemptID: string;
  sourceOnly?: boolean | undefined;
  stopPredecessor?:
    | ((workspaceID: string, generation: number, sql: SubstrateDatabase["client"]) => Promise<void>)
    | undefined;
}) {
  const { database, sql, workspaceID, workspaceKind, userID, generation, attemptID, sourceOnly } =
    options;
  const [predecessor] = await drizzleTransaction(sql)
    .select({
      state: runtimeAttempt.state,
      readyAt: runtimeAttempt.readyAt,
      actorUID: runtimeAttempt.actorUid,
      deletedAt: runtimeAttempt.deletedAt,
    })
    .from(runtimeAttempt)
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.workspaceId, workspaceID),
        eq(runtimeAttempt.generation, generation),
      ),
    );
  if (!predecessor) return false;
  const replaceableFailed =
    !sourceOnly &&
    predecessor.state === "failed" &&
    (predecessor.readyAt === null || workspaceKind === "personal") &&
    predecessor.actorUID !== null &&
    predecessor.deletedAt === null;
  if (replaceableFailed && options.stopPredecessor) {
    await sql.begin((tx) =>
      substrateWorkspaceGrantIn(database, tx, workspaceID, userID, true, false),
    );
    await options.stopPredecessor(workspaceID, generation, sql);
    return true;
  }
  if (predecessor.state !== "stopped") return false;
  await sql.begin((tx) =>
    substrateWorkspaceGrantIn(database, tx, workspaceID, userID, true, Boolean(sourceOnly)),
  );
  return true;
}

export async function classifyWorkspaceProvisionPhase(options: {
  database: SubstrateDatabase;
  sql: SubstrateDatabase["client"];
  desiredConfiguration: SubstrateWorkspaceConfiguration;
  editor?: SubstrateCall;
  workspaceID: string;
  userID: string;
  changeID: string | undefined;
  sourceOnly?: boolean | undefined;
  recordStart: RecordStart | undefined;
  loadSaved(
    workspaceID: string,
    generation: number,
    sql: SubstrateDatabase["client"],
  ): Promise<WorkspaceProvision>;
  stopPredecessor?:
    | ((workspaceID: string, generation: number, sql: SubstrateDatabase["client"]) => Promise<void>)
    | undefined;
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
  const originalConfig = latest
    ? retainedSubstrateConfiguration(resolvedDesired, latest.intent.configuration)
    : resolvedDesired;
  let startRecorded = false;
  await sql.begin(async (tx) => {
    if (changeID) await projectAuthorityIn(tx, userID, originalConfig.projectID);
    else await projectDevelopmentAuthorityIn(tx, userID, originalConfig.projectID);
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
  const [workspace] = await db
    .select({
      owner: developmentWorkspace.ownerUserId,
      changeID: developmentWorkspace.changeId,
      branch: developmentWorkspace.sourceBranch,
      kind: developmentWorkspace.kind,
    })
    .from(developmentWorkspace)
    .where(eq(developmentWorkspace.id, workspaceID));
  if (workspace && (changeID ? workspace.changeID !== changeID : !workspace.owner))
    throw new CommandError("conflict", "Retained Workspace is never converted or adopted");
  let prior = latest;
  let generation = latest?.generation ?? 1;
  let attemptID = runtimeIdentity(workspaceID, generation).attemptID;
  if (
    latest &&
    (await advanceReplaceablePredecessor({
      database,
      sql,
      workspaceID,
      workspaceKind: workspace?.kind,
      userID,
      generation,
      attemptID,
      sourceOnly,
      stopPredecessor: options.stopPredecessor,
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
  const base: PhaseBase = {
    generation,
    attemptID,
    atespace: projectAtespaceName(config.projectID),
    config,
  };
  if (!prior) return { phase: "fresh-generation", ...base, workspace, startRecorded };
  const original = await options.loadSaved(workspaceID, generation, sql);
  if (original.atespace && original.policy && original.template)
    return { phase: "reuse-confirmed", ...base, provision: original };
  return { phase: "resume-incomplete", ...base, prior: original, workspace, startRecorded };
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
  recordStart: RecordStart | undefined;
}) {
  const { database, sql, phase, workspaceID, userID, changeID, sourceOnly, recordStart } = options;
  const db = drizzleTransaction(sql);
  const { config, generation, attemptID } = phase;
  const prior = phase.phase === "resume-incomplete" ? phase.prior : undefined;
  let workspace = phase.workspace;
  let startRecorded = phase.startRecorded;

  const ticket = changeID
    ? (
        await db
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
              eq(change.projectId, config.projectID),
              or(
                inArray(change.state, ["active", "failed"]),
                and(eq(change.state, "starting"), isNotNull(change.runtimeAttemptId)),
              ),
              isNull(change.cancelRequestedAt),
              isNull(ticketModel.trashedAt),
            ),
          )
      )[0]
    : undefined;
  if (changeID && !ticket)
    throw new CommandError("conflict", "Approved Ticket branch is not ready");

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
    ? await sql.begin((tx) => substrateWorkspaceRevisionIn(tx, workspaceID))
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
    workspace = { owner: userID, changeID: null, branch, kind: "personal" };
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
  const template = renderBoundSubstrateTemplate({ config, secret: options.secret, nativeProject });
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
        declaredApps: declaredAppNames(systemContract),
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
  const runtime = createSubstrateOwner<WorkspaceIntent, SubstrateConfiguration>({
    database,
    hub,
    secret,
    input,
    editorCall,
    provisionerCall,
    shutdownCoding,
    savedErrorMessage: "Native provisioning configuration differs from immutable intent",
    unconfirmedMessage: "Native provisioning outcome is unconfirmed",
    attemptWhere: isNotNull(runtimeAttempt.workspaceId),
    recoverWhere: and(
      isNotNull(runtimeAttempt.workspaceId),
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
    recoverOrderBy: [runtimeAttempt.createdAt, runtimeAttempt.id],
    recoverLabel: "Workspace recovery skipped an attempt",
    ignoreRecoverCommandError: true,
    bindExtra: (row) => ({
      workspaceID: row.ownerId,
      environment: row.intent.environment,
      ...(row.intent.sourceTag ? { sourceTag: row.intent.sourceTag } : {}),
      declaredApps: declaredAppNames(row.intent.systemContract),
    }),
  });

  const { config, editor, owner } = runtime;
  const saved = (
    workspaceID: string,
    generation: number,
    sql: typeof database.client | DatabaseTransaction = database.client,
  ) =>
    runtime.loadByWhere(
      and(eq(runtimeAttempt.workspaceId, workspaceID), eq(runtimeAttempt.generation, generation)),
      sql,
    );

  const stopPredecessor = async (
    workspaceID: string,
    generation: number,
    sql: typeof database.client,
  ) => {
    const prior = await saved(workspaceID, generation, sql);
    if (!prior.atespace || !prior.policy || !prior.template) return;
    await trackNativeOperation(
      stopIn(
        createSubstrateExecContext(
          database,
          hub,
          secret,
          runtime.boundConfiguration(prior),
          shutdownCoding,
          editor,
        ),
        sql,
      ),
    );
  };

  function provisionWorkspace(
    workspaceID: string,
    userID: string,
    changeID: string | undefined,
    recordStart: RecordStart | undefined,
    sourceOnly: boolean,
  ) {
    return withRuntimeSingleflight(`runtime:${workspaceID}`, async () => {
      const sql = database.client;
      const phase = await classifyWorkspaceProvisionPhase({
        database,
        sql,
        desiredConfiguration: config,
        workspaceID,
        userID,
        changeID,
        sourceOnly,
        recordStart,
        loadSaved: saved,
        stopPredecessor,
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
        return phase.provision;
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
      const provisioned = await provisionAndPrepareBoundResources(sql, {
        atespace: phase.atespace,
        projectID: phase.config.projectID,
        editorPrincipal: phase.config.editorPrincipal,
        template: plan.template,
        identity: and(
          eq(runtimeAttempt.id, phase.attemptID),
          eq(runtimeAttempt.workspaceId, workspaceID),
          eq(runtimeAttempt.generation, phase.generation),
        ),
        editor,
        owner,
        authorize: async () => {},
        read: () => saved(workspaceID, phase.generation, sql),
        attemptID: phase.attemptID,
        repository: plan.repository,
        revision: plan.revision,
      });
      return attachWorkspaceBaseTag(sql, editor, workspaceID, phase, provisioned);
    });
  }

  return {
    forAttempt: runtime.forAttempt,
    recover: runtime.recover,
    async start(
      userID: string,
      changeID?: string,
      selectedWorkspaceID?: string,
      recordStart?: RecordStart,
      sourceOnly = false,
    ) {
      const workspaceID = await resolveWorkspaceTarget(
        database,
        config.projectID,
        userID,
        changeID,
        selectedWorkspaceID,
      );
      const row = await provisionWorkspace(workspaceID, userID, changeID, recordStart, sourceOnly);
      return runtime
        .execution({
          ...row,
          ownerId: workspaceID,
          kind: "workspace",
          projectId: config.projectID,
          runtimeAttemptId: runtimeIdentity(workspaceID, row.generation).attemptID,
          resources: null,
        })
        .start(userID, sourceOnly);
    },
  };
}
