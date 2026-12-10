import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, inArray, isNull, sql as query } from "drizzle-orm";
import {
  type createDatabase,
  type DatabaseTransaction,
  drizzleTransaction,
  withAdvisoryLock,
} from "#db/client";
import {
  agentTurn,
  change,
  changeCommitOperation,
  developmentWorkspace,
  modelConnectionVersion,
  operation as operationTable,
  project as projectModel,
  runtimeAttempt,
  substrateProvision,
  ticket as ticketModel,
} from "#db/schema";
import {
  runtimeBuildBrowserToken,
  runtimeIdentity,
  runtimeModelToken,
  substrateKabiroURL,
} from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import { computeTierResources } from "#domain/usage";
import { runtimeAgentProcess } from "#runtime-kubernetes/agent-process";
import {
  createPersistentSubstrateControl,
  type SubstrateCall,
} from "#runtime-kubernetes/substrate-control";
import {
  parseSubstrateProjectTemplate,
  type SubstrateProjectTemplate,
  SubstrateProjectTemplateError,
} from "#runtime-kubernetes/substrate-project-template";
import { createCodingRuntimeShutdown } from "../../agents/agent/api";
import { modelEnvironment } from "../../agents/models/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { policyIn } from "../../platform/usage/api";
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
  absentBoundNativeResource,
  applyActorEdgeConfiguration,
  assertCurrentSubstrateDatabase,
  type BoundNativeProvisioningFacts,
  buildAppChannels,
  buildBoundSubstrateBase,
  configuredSubstrateInstallation,
  declaredAppName,
  type FrozenProjectTemplate,
  type ProjectConfigurationReader,
  provisionAndPrepareBoundResources,
  readProjectEnvironmentIn,
  readProvisionResources,
  renderBoundSubstrateTemplate,
  retainedSubstrateConfiguration,
  runtimeAppOrigins,
  type SubstrateAssignmentChannel,
  type SubstrateAssignmentProcess,
  type SubstrateDatabase,
  type SubstrateInstallationConfiguration,
  type SubstrateWorkspaceConfiguration,
  substrateAtespaceName,
  substrateInstallationConfiguration,
  substrateWorkspaceConfiguration,
  verifyRetainedWorkspaceResources,
} from "./substrate-configuration";
import { createSubstrateExecContext } from "./substrate-exec-actor";
import { stopIn } from "./substrate-exec-lifecycle";
import {
  resolveWorkspaceTarget,
  retireCrashedBootstrapAttempt,
  substrateBootstrapContinuationBlocked,
  substrateBootstrapRetentionIn,
  substrateUnsettledBootstrapIn,
  substrateWorkspaceGrantIn,
  substrateWorkspaceRevisionIn,
} from "./substrate-grant";

export {
  applyActorEdgeConfiguration,
  configuredSubstrateInstallation,
  retainedSubstrateConfiguration,
  type SubstrateInstallationConfiguration,
  type SubstrateWorkspaceConfiguration,
  substrateInstallationConfiguration,
  substrateWorkspaceConfiguration,
};

type WorkspaceProvision = BoundNativeProvisioningFacts & {
  generation: number;
  intent: {
    configuration: SubstrateWorkspaceConfiguration;
    revision: string;
    repositoryURL: string;
    branch: string;
    actorTemplatePath: string;
    projectTemplate: FrozenProjectTemplate;
    templateSHA256: string;
    environment: { version: number; secretKey: string | null };
    systemContract: SystemContract | null;
    initialWriterEpoch?: number;
    initialReadOnly?: boolean;
  };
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

const agentModelID = process.env["KABIRO_AGENT_MODEL_ID"]?.trim() || "kabiro-coding-model";

async function agentConfiguration(
  database: SubstrateDatabase,
  changeID: string | null,
  secret: string,
  attemptID: string,
  generation: number,
  browserToolsImage: string | null,
  binding: unknown,
) {
  const validBrowserImage =
    browserToolsImage && /^[a-zA-Z0-9.:/-]+@sha256:[a-f0-9]{64}$/.test(browserToolsImage)
      ? browserToolsImage
      : null;
  if (changeID && !validBrowserImage)
    throw new Error(
      "Configure KABIRO_BROWSER_TOOLS_IMAGE with the pinned Build browser image before starting implementation",
    );
  const [admitted] = changeID
    ? await database.db
        .select({
          modelID: query<string | null>`${agentTurn.authority}->>'modelId'`,
          provider: modelConnectionVersion.provider,
          reasoningEffort: query<
            "medium" | "high" | "xhigh" | "max" | null
          >`${agentTurn.authority}->>'codingReasoning'`,
        })
        .from(agentTurn)
        .leftJoin(
          modelConnectionVersion,
          and(
            query`${modelConnectionVersion.connectionId}::text=${agentTurn.authority}->'modelConnection'->>'connectionID'`,
            query`${modelConnectionVersion.version}::text=${agentTurn.authority}->'modelConnection'->>'version'`,
          ),
        )
        .where(eq(agentTurn.changeId, changeID))
        .orderBy(asc(agentTurn.createdAt), asc(agentTurn.id))
        .limit(1)
    : [];
  const modelID = admitted?.modelID ?? agentModelID;
  return {
    modelBaseURL: substrateKabiroURL(`/internal/model/${attemptID}/v1`, binding),
    modelToken: runtimeModelToken(secret, attemptID, generation),
    modelID,
    modelIDs: admitted ? [modelID] : modelEnvironment().models,
    provider: admitted?.provider ?? "openai",
    ...(admitted?.reasoningEffort ? { reasoningEffort: admitted.reasoningEffort } : {}),
    browserToolsImage: validBrowserImage ?? "",
    browserURL: substrateKabiroURL(`/internal/build-browser/${attemptID}`, binding),
    browserToken: runtimeBuildBrowserToken(secret, attemptID, generation),
  };
}

async function advanceStoppedWorkspacePredecessor(options: {
  database: SubstrateDatabase;
  sql: SubstrateDatabase["client"];
  editor: SubstrateCall;
  workspaceID: string;
  userID: string;
  latest: { generation: number; intent: WorkspaceProvision["intent"] };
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
        atespace: substrateAtespaceName(attemptID, latest.intent.configuration.atespace),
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
      generation: substrateProvision.generation,
      intent: query<WorkspaceProvision["intent"]>`${substrateProvision.intent}`,
    })
    .from(substrateProvision)
    .where(
      and(eq(substrateProvision.ownerId, workspaceID), eq(substrateProvision.kind, "workspace")),
    )
    .orderBy(desc(substrateProvision.generation))
    .limit(1);
  const originalConfiguration = latest
    ? retainedSubstrateConfiguration(desiredConfiguration, latest.intent.configuration)
    : desiredConfiguration;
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
    ? retainedSubstrateConfiguration(desiredConfiguration, prior.intent.configuration)
    : await (async () => {
        const projectPolicy = await policyIn(sql, desiredConfiguration.projectID);
        return projectPolicy.effective.computeTier === "small"
          ? desiredConfiguration
          : {
              ...desiredConfiguration,
              resources: computeTierResources(projectPolicy.effective.computeTier, "workspace"),
            };
      })();
  const atespace = substrateAtespaceName(attemptID, config.atespace);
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
  if (prior && config.deployment === "fresh-workspaces") {
    const retained = await substrateBootstrapRetentionIn(sql, workspaceID, attemptID);
    const unsettled = await substrateUnsettledBootstrapIn(sql, workspaceID, attemptID);
    if (unsettled || (retained && ["failed", "pausing", "paused"].includes(retained.state)))
      throw new CommandError("conflict", substrateBootstrapContinuationBlocked);
  }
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
      revision: query<string>`coalesce((${db
        .select({ sha: changeCommitOperation.commitSha })
        .from(changeCommitOperation)
        .where(
          and(
            eq(changeCommitOperation.changeId, change.id),
            eq(changeCommitOperation.state, "succeeded"),
          ),
        )
        .orderBy(desc(changeCommitOperation.sequence))
        .limit(1)}), ${change.baseSha})`,
      branch: change.branchName,
      writerEpoch: change.writerEpoch,
      writerState: change.writerState,
    })
    .from(change)
    .innerJoin(ticketModel, eq(ticketModel.id, change.ticketId))
    .innerJoin(
      operationTable,
      and(
        eq(operationTable.kind, "delivery.branch_create"),
        eq(operationTable.scopeType, "change"),
        eq(operationTable.scopeId, query<string>`${change.id}::text`),
      ),
    )
    .where(
      and(
        eq(change.id, changeID),
        eq(change.projectId, projectID),
        inArray(change.state, ["starting", "active", "failed"]),
        isNull(change.cancelRequestedAt),
        isNull(ticketModel.trashedAt),
        eq(operationTable.state, "succeeded"),
        eq(query<string | null>`${operationTable.result}->>'observedHeadSha'`, change.baseSha),
      ),
    );
  if (!ticket) throw new CommandError("conflict", "Approved Ticket branch is not ready");
  return ticket;
}

async function loadValidatedStartupConfiguration(options: {
  prior: WorkspaceProvision | undefined;
  readConfiguration: ProjectConfigurationReader | undefined;
  repository: string;
  revision: string;
  actorTemplatePath: string;
}) {
  const { prior, readConfiguration, repository, revision, actorTemplatePath } = options;
  const startup = prior
    ? {
        systemContract: prior.intent.systemContract,
        actorTemplate: prior.intent.projectTemplate,
      }
    : await (() => {
        if (!readConfiguration)
          throw new Error("Native Workspace requires the normal Project configuration reader");
        return readConfiguration(repository, revision, actorTemplatePath);
      })();
  const { systemContract, actorTemplate: projectTemplate } = startup;
  if (!projectTemplate)
    throw new CommandError("invalid", `Saved ${actorTemplatePath} is required for Workspace Start`);
  if (
    projectTemplate.path !== actorTemplatePath ||
    createHash("sha256").update(projectTemplate.content).digest("hex") !== projectTemplate.sha256
  )
    throw new CommandError("unavailable", "Project ActorTemplate version is unconfirmed");
  let nativeProject: SubstrateProjectTemplate;
  try {
    nativeProject = parseSubstrateProjectTemplate(projectTemplate.content);
  } catch (cause) {
    if (cause instanceof SubstrateProjectTemplateError)
      throw new CommandError("invalid", cause.message);
    throw cause;
  }
  return { systemContract, projectTemplate, nativeProject };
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
  const revision = workspace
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
  if (!workspace && !changeID && recordStart) {
    await sql.begin(async (tx) => {
      await drizzleTransaction(tx).insert(developmentWorkspace).values({
        id: workspaceID,
        projectId: config.projectID,
        kind: "personal",
        ownerUserId: userID,
        sourceBranch: branch,
        sourceRevision: revision,
        createdBy: userID,
      });
      await recordStart(tx, workspaceID);
    });
    startRecorded = true;
    workspace = { owner: userID, changeID: null, branch };
  }
  const { systemContract, projectTemplate, nativeProject } =
    await loadValidatedStartupConfiguration({
      prior,
      readConfiguration: options.readConfiguration,
      repository: project.repository,
      revision,
      actorTemplatePath,
    });
  const environment = prior?.intent.environment ??
    (await readProjectEnvironmentIn(sql, config.projectID, "development")) ?? {
      version: 0,
      secretKey: null,
    };
  const agent = await agentConfiguration(
    database,
    changeID ?? null,
    options.secret,
    attemptID,
    generation,
    process.env["KABIRO_BROWSER_TOOLS_IMAGE"] ?? null,
    config,
  );
  const connectorURL = new URL(config.connectorURL);
  const publicOriginURL = new URL(process.env["KABIRO_BASE_URL"] || `https://${connectorURL.host}`);
  const origins =
    systemContract === null
      ? undefined
      : runtimeAppOrigins(publicOriginURL.origin, attemptID, systemContract);
  const channels: SubstrateAssignmentChannel[] = [
    { name: "ide", kind: "ide", target: "", healthPath: "" },
    ...(systemContract ? buildAppChannels(systemContract) : []),
    { name: "agent", kind: "agent", target: "http://127.0.0.1:4096", healthPath: "/api/info" },
  ];
  const processes: SubstrateAssignmentProcess[] = [
    ...(systemContract?.apps ?? []).map((app) => ({
      name: declaredAppName(app.id, systemContract?.primaryApp),
      label: app.label,
      command: app.command,
      ...(origins
        ? {
            env: {
              KABIRO_APP_ORIGINS: JSON.stringify(origins),
              __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: `.runtime.${publicOriginURL.hostname}`,
            },
          }
        : {}),
    })),
    runtimeAgentProcess(agent),
  ];
  const initialWriterEpoch =
    prior?.intent.initialWriterEpoch ?? (ticket ? Number(ticket.writerEpoch) : undefined);
  const initialReadOnly =
    prior?.intent.initialReadOnly ?? (ticket ? ticket.writerState !== "human" : undefined);
  const template = renderBoundSubstrateTemplate({
    config,
    secret: options.secret,
    attemptID,
    generation,
    revision,
    actorTemplatePath,
    projectTemplate,
    nativeProject,
    environmentVersion: environment.version,
    channels,
    processes,
    sourceWorkspaceID: workspaceID,
    branch,
    ...(agent.browserToolsImage ? { browserToolsImage: agent.browserToolsImage } : {}),
    ...(initialWriterEpoch !== undefined ? { initialWriterEpoch } : {}),
    ...(initialReadOnly !== undefined ? { initialReadOnly } : {}),
  });
  const intent: WorkspaceProvision["intent"] = {
    configuration: config,
    revision,
    repositoryURL: project.repository,
    branch,
    actorTemplatePath,
    projectTemplate,
    templateSHA256: substrateTemplateSHA256(template),
    environment,
    systemContract,
    ...(initialWriterEpoch !== undefined ? { initialWriterEpoch } : {}),
    ...(initialReadOnly !== undefined ? { initialReadOnly } : {}),
  };
  await sql.begin(async (tx) => {
    const transaction = drizzleTransaction(tx);
    if (!workspace)
      await transaction.insert(developmentWorkspace).values(
        ticket && changeID
          ? {
              id: workspaceID,
              projectId: config.projectID,
              kind: "ticket",
              ticketId: ticket.id,
              changeId: changeID,
              sourceBranch: branch,
              sourceRevision: revision,
              createdBy: userID,
            }
          : {
              id: workspaceID,
              projectId: config.projectID,
              kind: "personal",
              ownerUserId: userID,
              sourceBranch: branch,
              sourceRevision: revision,
              createdBy: userID,
            },
      );
    await substrateWorkspaceGrantIn(database, tx, workspaceID, userID, true, Boolean(sourceOnly));
    if ((await substrateWorkspaceRevisionIn(tx, workspaceID)) !== revision)
      throw new CommandError(
        "conflict",
        "Workspace execution revision changed before native provisioning",
      );
    if (!prior)
      await transaction
        .insert(substrateProvision)
        .values({ ownerId: workspaceID, kind: "workspace", generation, intent });
    if (recordStart && !startRecorded) await recordStart(tx, workspaceID);
  });
  return { template, intent, repository: project.repository, revision };
}

// Fresh personal and Ticket Workspaces. Native provisioning facts use the existing
// Workspace lock; Substrate, not Kabiro, owns the runtime's transitions.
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
  const config = substrateWorkspaceConfiguration(input);
  if (config.deployment === "owned-test" && !/^owned_[a-f0-9]{32}$/.test(config.database))
    throw new Error("Owned native proof requires its explicitly owned database");
  const editor = editorCall ?? createPersistentSubstrateControl(config.connection);
  const owner = provisionerCall ?? createPersistentSubstrateControl(config.provisioner);

  async function saved(
    workspaceID: string,
    generation: number,
    sql: typeof database.client | DatabaseTransaction = database.client,
  ): Promise<WorkspaceProvision> {
    const [row] = await drizzleTransaction(sql)
      .select({
        generation: substrateProvision.generation,
        intent: query<WorkspaceProvision["intent"]>`${substrateProvision.intent}`,
        resources: substrateProvision.resources,
      })
      .from(substrateProvision)
      .where(
        and(
          eq(substrateProvision.ownerId, workspaceID),
          eq(substrateProvision.kind, "workspace"),
          eq(substrateProvision.generation, generation),
        ),
      );
    if (!row) throw new Error("Native provisioning configuration differs from immutable intent");
    retainedSubstrateConfiguration(config, row.intent.configuration);
    return {
      generation: row.generation,
      intent: row.intent,
      ...readProvisionResources(row.resources),
    };
  }

  const boundConfiguration = (
    workspaceID: string,
    row: WorkspaceProvision,
  ): SubstrateConfiguration => {
    const retained = retainedSubstrateConfiguration(config, row.intent.configuration);
    const systemContract = row.intent.systemContract;
    return {
      ...buildBoundSubstrateBase(
        retained,
        { ...row, templateSHA256: row.intent.templateSHA256 },
        "Native provisioning outcome is unconfirmed",
      ),
      workspaceID,
      environment: row.intent.environment,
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
            const ctx = createSubstrateExecContext(
              database,
              hub,
              secret,
              bound,
              shutdownCoding,
              editor,
            );
            await stopIn(ctx, sql);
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
    return withAdvisoryLock(database, `runtime:${workspaceID}`, async (sql) => {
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
      if (!isDeepStrictEqual(persisted.intent, plan.intent))
        throw new Error("Native Workspace inputs differ from immutable provisioning intent");
      if (persisted.atespaceRejected || persisted.policyRejected || persisted.templateRejected)
        throw new Error(
          "Native provisioning Create was rejected; foreign resources are never adopted",
        );
      const provisioned = await provisionAndPrepareBoundResources(sql, {
        label: "Workspace",
        atespace: phase.atespace,
        ...(phase.config.atespace ? { sharedAtespace: true } : {}),
        editorPrincipal: phase.config.editorPrincipal,
        template: plan.template,
        templateSHA256: plan.intent.templateSHA256,
        identity: and(
          eq(substrateProvision.ownerId, workspaceID),
          eq(substrateProvision.kind, "workspace"),
          eq(substrateProvision.generation, phase.generation),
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
      return { provision: provisioned, reused: false as const };
    });
  }

  return {
    async forAttempt(
      attemptID: string,
      sql: typeof database.client | DatabaseTransaction = database.client,
    ) {
      const [attempt] = await drizzleTransaction(sql)
        .select({
          workspaceID: substrateProvision.ownerId,
          generation: runtimeAttempt.generation,
        })
        .from(runtimeAttempt)
        .innerJoin(
          substrateProvision,
          and(
            eq(substrateProvision.ownerId, runtimeAttempt.workspaceId),
            eq(substrateProvision.kind, "workspace"),
            eq(substrateProvision.generation, runtimeAttempt.generation),
          ),
        )
        .where(
          and(eq(runtimeAttempt.id, attemptID), eq(runtimeAttempt.projectId, config.projectID)),
        );
      return attempt
        ? execution(attempt.workspaceID, await saved(attempt.workspaceID, attempt.generation, sql))
        : undefined;
    },
    async recover() {
      const attempts = await database.db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .innerJoin(
          substrateProvision,
          and(
            eq(substrateProvision.ownerId, runtimeAttempt.workspaceId),
            eq(substrateProvision.kind, "workspace"),
            eq(substrateProvision.generation, runtimeAttempt.generation),
          ),
        )
        .where(eq(runtimeAttempt.projectId, config.projectID))
        .orderBy(runtimeAttempt.createdAt, runtimeAttempt.id);
      for (const attempt of attempts) {
        try {
          await (await this.forAttempt(attempt.id))?.recover();
        } catch (cause) {
          if (!(cause instanceof CommandError)) throw cause;
        }
      }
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
