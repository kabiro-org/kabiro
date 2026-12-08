import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, sql as query } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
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
import { computeTierResources } from "#domain/conversation/execution-policy";
import { substrateKabiroURL } from "#domain/runtime/endpoints";
import {
  runtimeBuildBrowserToken,
  runtimeIdentity,
  runtimeModelToken,
} from "#domain/runtime/identity";
import type { SystemContract } from "#domain/system-contract/system-contract";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/workspace/workspace";
import { runtimeAgentProcess } from "#runtime-kubernetes/agent-process";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import {
  parseSubstrateProjectTemplate,
  type SubstrateProjectTemplate,
  SubstrateProjectTemplateError,
} from "#runtime-kubernetes/substrate-project-template";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../access/authority";
import { workspaceWriteAuthorityIn } from "../access/change-writer";
import { CommandError } from "../command-error";
import { modelEnvironment } from "../models/api";
import { policyIn } from "../usage/api";
import type { SourceStartupConfiguration, SubstrateSourceHandoff } from "../workspace/api";
import { runtimeAppOrigins } from "./app-origins";
import { resolveRepositoryRevision } from "./git-http";
import { admitInitialSourceSeedIn } from "./source-seed";
import { substrateTemplateSHA256 } from "./substrate";
import {
  absentBoundNativeResource,
  type BoundNativeProvisioningFacts,
} from "./substrate-bound-provisioning";
import {
  retainedSubstrateConfiguration,
  type SubstrateWorkspaceConfiguration,
} from "./substrate-configuration";
import {
  substrateBootstrapContinuationBlocked,
  substrateBootstrapRetentionIn,
  substrateUnsettledBootstrapIn,
  substrateWorkspaceGrantIn,
  substrateWorkspaceRevisionIn,
} from "./substrate-grant";
import {
  assertCurrentSubstrateDatabase,
  buildAppChannels,
  declaredAppName,
  readProjectEnvironmentIn,
  renderBoundSubstrateTemplate,
  type SubstrateAssignmentChannel,
  type SubstrateAssignmentProcess,
  type SubstrateDatabase,
  substrateAtespaceName,
} from "./substrate-provisioning-shared";

export type WorkspaceProvision = BoundNativeProvisioningFacts & {
  generation: number;
  intent: {
    configuration: SubstrateWorkspaceConfiguration;
    revision: string;
    repositoryURL: string;
    branch: string;
    actorTemplatePath: string;
    projectTemplate: NonNullable<SourceStartupConfiguration["actorTemplate"]>;
    templateSHA256: string;
    environment: { version: number; secretKey: string | null };
    systemContract: SystemContract | null;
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

export async function resolveWorkspaceTarget(
  database: SubstrateDatabase,
  projectID: string,
  userID: string,
  changeID: string | undefined,
  selectedWorkspaceID: string | undefined,
  sources: SubstrateSourceHandoff | undefined,
): Promise<string> {
  if (changeID && !sources)
    throw new CommandError(
      "unavailable",
      "Native Ticket execution requires its Source writer owner",
    );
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

async function advanceStoppedWorkspacePredecessor(options: {
  database: SubstrateDatabase;
  sql: SubstrateDatabase["client"];
  editor: SubstrateCall;
  sources: SubstrateSourceHandoff;
  workspaceID: string;
  userID: string;
  latest: { generation: number; intent: WorkspaceProvision["intent"] };
  attemptID: string;
}) {
  const { database, sql, editor, sources, workspaceID, userID, latest, attemptID } = options;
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
  await sql.begin((tx) => substrateWorkspaceGrantIn(database, tx, workspaceID, userID, true));
  await sources.requireIndependent(workspaceID, predecessor.actorUID, sql);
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
  sources: SubstrateSourceHandoff | undefined;
  workspaceID: string;
  userID: string;
  changeID: string | undefined;
  recordStart: ((sql: DatabaseTransaction, workspaceID: string) => Promise<void>) | undefined;
  loadSaved(
    workspaceID: string,
    generation: number,
    sql: SubstrateDatabase["client"],
  ): Promise<WorkspaceProvision>;
}): Promise<WorkspaceProvisionPhase> {
  const { database, sql, desiredConfiguration, workspaceID, userID, changeID, recordStart } =
    options;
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
    options.sources &&
    originalConfiguration.deployment === "fresh-workspaces" &&
    (await advanceStoppedWorkspacePredecessor({
      database,
      sql,
      editor: options.editor,
      sources: options.sources,
      workspaceID,
      userID,
      latest,
      attemptID,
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
  database: SubstrateDatabase;
  sql: SubstrateDatabase["client"];
  prior: WorkspaceProvision | undefined;
  workspace: WorkspaceRecord | undefined;
  workspaceID: string;
  userID: string;
  sources: SubstrateSourceHandoff | undefined;
  readConfiguration:
    | ((
        repository: string,
        revision: string,
        actorTemplatePath: string,
      ) => Promise<SourceStartupConfiguration>)
    | undefined;
  repository: string;
  revision: string;
  actorTemplatePath: string;
}) {
  const {
    database,
    sql,
    prior,
    workspace,
    workspaceID,
    userID,
    sources,
    readConfiguration,
    repository,
    revision,
    actorTemplatePath,
  } = options;
  let startup: SourceStartupConfiguration;
  if (prior) {
    startup = {
      systemContract: prior.intent.systemContract,
      actorTemplate: prior.intent.projectTemplate,
    };
  } else {
    const sourceConfiguration =
      workspace && sources?.startupConfiguration
        ? await sql.begin(async (tx) => {
            await substrateWorkspaceGrantIn(database, tx, workspaceID, userID, true);
            return sources.startupConfiguration?.(workspaceID, actorTemplatePath, tx);
          })
        : undefined;
    if (sourceConfiguration !== undefined) startup = sourceConfiguration;
    else {
      if (!readConfiguration)
        throw new Error("Native Workspace requires the normal Project configuration reader");
      startup = await readConfiguration(repository, revision, actorTemplatePath);
    }
  }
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

export async function prepareWorkspaceProvisionPlan(options: {
  database: SubstrateDatabase;
  sql: SubstrateDatabase["client"];
  secret: string;
  phase: Extract<WorkspaceProvisionPhase, { phase: "resume-incomplete" | "fresh-generation" }>;
  workspaceID: string;
  userID: string;
  changeID: string | undefined;
  readConfiguration:
    | ((
        repository: string,
        revision: string,
        actorTemplatePath: string,
      ) => Promise<SourceStartupConfiguration>)
    | undefined;
  sources: SubstrateSourceHandoff | undefined;
  recordStart: ((sql: DatabaseTransaction, workspaceID: string) => Promise<void>) | undefined;
}) {
  const { database, sql, phase, workspaceID, userID, changeID, sources, recordStart } = options;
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
        await substrateWorkspaceGrantIn(database, tx, workspaceID, userID, true);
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
      database,
      sql,
      prior,
      workspace,
      workspaceID,
      userID,
      sources,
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
  const origins =
    systemContract === null
      ? undefined
      : runtimeAppOrigins(`https://${connectorURL.host}`, attemptID, systemContract);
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
              __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: `.runtime.${connectorURL.hostname}`,
            },
          }
        : {}),
    })),
    runtimeAgentProcess(agent),
  ];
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
    sourceHandoff: Boolean(sources),
    ...(agent.browserToolsImage ? { browserToolsImage: agent.browserToolsImage } : {}),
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
    const grant = await substrateWorkspaceGrantIn(database, tx, workspaceID, userID, true);
    if ((await substrateWorkspaceRevisionIn(tx, workspaceID)) !== revision)
      throw new CommandError(
        "conflict",
        "Workspace execution revision changed before native provisioning",
      );
    if (sources)
      await admitInitialSourceSeedIn(tx, {
        workspaceID,
        projectID: grant.projectID,
        repositoryURL: project.repository,
        revision,
        branch,
      });
    if (!prior)
      await transaction
        .insert(substrateProvision)
        .values({ ownerId: workspaceID, kind: "workspace", generation, intent });
    if (recordStart && !startRecorded) await recordStart(tx, workspaceID);
  });
  return { template, intent, repository: project.repository, revision };
}
