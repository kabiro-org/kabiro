import { and, eq, sql as expression, isNotNull, isNull } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import {
  modelConnection,
  project,
  projectRelease,
  verification,
  type WorkspaceSpec,
  workspace,
} from "#db/schema";
import type { ModelProvider } from "#domain/models";
import type { EnvironmentBundle } from "#domain/project";
import {
  runtimeBuildBrowserToken,
  runtimeConnectorToken,
  runtimeModelToken,
  runtimePublicationToken,
} from "#domain/runtime";
import { activeRuns } from "../../agents/active-runs";
import { createModelsController, modelEnvironment, readModelEnv } from "../../agents/models/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { type EnvironmentSecrets, emptyEnvironment } from "../environments/openbao";
import { runtimeAgentProcess, runtimeVerificationProcess } from "./agent-process";
import { forgeActorOrigin, kabiroCallbackURL } from "./app-headers";
import { authorizedCompanionIn } from "./companion-repositories";
import { resolveRepositoryRevision } from "./git-http";
import {
  configuredSubstrateInstallation,
  type SubstrateInstallationConfiguration,
} from "./substrate-config";
import {
  buildDeclaredAppAssignment,
  buildCompanionSourceURL,
  buildRuntimeSourceURL,
  isForbiddenTransportVar,
  parseSpecSystemContract,
  type SubstrateAssignmentChannel,
  type SubstrateAssignmentProcess,
  substrateBootstrapCA,
  substrateProjectSource,
} from "./substrate-template";

type Database = ReturnType<typeof createDatabase>;
type ActorAssignmentRecord = {
  id: string;
  projectID: string;
  kind: "personal" | "ticket" | "staging" | "verification" | "publication";
  ticketID: string | null;
  branch: string | null;
  revision: string;
  repository: string;
  spec: WorkspaceSpec;
  ownerUserId?: string | null;
  createdBy?: string;
};

const AGENT_CHANNEL: SubstrateAssignmentChannel = {
  name: "agent",
  kind: "agent",
  target: "http://127.0.0.1:4096",
  healthPath: "/api/info",
};

async function loadSelectedBundle(
  secrets: EnvironmentSecrets,
  isVerification: boolean,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ version: number; selected: EnvironmentBundle } | null> {
  const secretKey = typeof payload["secretKey"] === "string" ? payload["secretKey"] : null;
  const rawEnv = payload["environment"];
  const version = Number(payload["version"]);
  const filter = (b: EnvironmentBundle): EnvironmentBundle => ({
    variables: b.variables.filter((v) => v.runtime && (!isVerification || v.verification)),
  });
  if (!secretKey) return { version, selected: filter(emptyEnvironment) };
  if (rawEnv !== "development" && rawEnv !== "main-preview") return null;
  const stored = await secrets.read(secretKey, signal);
  return stored ? { version, selected: filter(stored.bundle) } : null;
}

export async function workspaceAgentConfigIn(
  tx: DbExecutor,
  row: ActorAssignmentRecord,
  secret: string,
  installation: SubstrateInstallationConfiguration,
  models: ReturnType<typeof createModelsController>,
) {
  const activeRun = row.ticketID ? activeRuns.byTicket(row.ticketID) : undefined;
  let admittedProvider: ModelProvider | null = null;
  if (activeRun?.modelConnection) {
    const [conn] = await tx
      .select({ provider: modelConnection.provider })
      .from(modelConnection)
      .where(eq(modelConnection.id, activeRun.modelConnection.connectionID))
      .limit(1);
    admittedProvider = conn?.provider ?? null;
  }
  const fallback =
    activeRun?.modelId && admittedProvider
      ? undefined
      : await models.resolveRole("build", tx).then((r) => ({
          modelID: r.modelConnection ? r.modelId : undefined,
          provider: r.provider,
          reasoningEffort: r.reasoning.build,
        }));
  const modelID = activeRun?.modelId ?? fallback?.modelID ?? readModelEnv().buildModelId;
  const reasoningEffort = activeRun?.codingReasoning ?? fallback?.reasoningEffort;
  // Single authoritative model catalog + provider ownership owned by the models domain.
  const [catalog, subagent] = await Promise.all([
    models.nativeModelCatalog(tx),
    models.resolveRole("subagent", tx),
  ]);
  const provider = admittedProvider ?? fallback?.provider ?? "openai";
  const nativeModels = new Map(catalog.models.map((entry) => [entry.id, entry]));
  nativeModels.set(modelID, { id: modelID, provider });
  const subagentModelID = activeRun?.subagentModelId ?? subagent.modelId;
  if (subagentModelID)
    nativeModels.set(subagentModelID, {
      id: subagentModelID,
      provider:
        (activeRun?.subagentModelConnection
          ? catalog.connectionProviders.get(activeRun.subagentModelConnection.connectionID)
          : undefined) ?? subagent.provider,
    });
  const contract = parseSpecSystemContract(row.spec.systemContract);
  return runtimeAgentProcess({
    languageServers: contract?.languageServers,
    companionRepos: contract?.companionRepos,
    ...(contract?.runtime ? { companionRoot: substrateProjectSource(contract.runtime) } : {}),
    modelBaseURL: kabiroCallbackURL(installation, `/internal/model/${row.id}/v1`),
    modelToken: runtimeModelToken(secret, row.id),
    browserURL: kabiroCallbackURL(installation, `/internal/build-browser/${row.id}`),
    browserToken: runtimeBuildBrowserToken(secret, row.id),
    modelID,
    ...(subagentModelID ? { subagentModelID } : {}),
    modelIDs: activeRun?.modelId || fallback?.modelID ? [modelID] : modelEnvironment().models,
    models: [...nativeModels.values()],
    provider,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  });
}

async function buildWorkloadIn(
  tx: DbExecutor,
  secret: string,
  row: ActorAssignmentRecord,
  installation: SubstrateInstallationConfiguration,
  models: ReturnType<typeof createModelsController>,
): Promise<{
  interactive?: boolean;
  channels: SubstrateAssignmentChannel[];
  processes: SubstrateAssignmentProcess[];
  branch: string | undefined;
}> {
  const spec = {
    ...row.spec,
    connectorURL: installation.connectorURL,
    ...(installation.publicOrigin ? { publicOrigin: installation.publicOrigin } : {}),
  };
  if (row.kind === "personal" || row.kind === "ticket") {
    const contract = parseSpecSystemContract(spec.systemContract);
    const appSpec = contract ? buildDeclaredAppAssignment(contract, spec, row.id) : null;
    return {
      interactive: true,
      channels: [...(appSpec?.channels ?? []), AGENT_CHANNEL],
      processes: [
        ...(appSpec?.processes ?? []),
        {
          ...(await workspaceAgentConfigIn(tx, row, secret, installation, models)),
          ...(row.kind === "personal" ? { autoStart: false } : {}),
        },
      ],
      branch: row.branch ?? undefined,
    };
  }
  if (row.kind === "staging") {
    const contract = parseSpecSystemContract(spec.systemContract);
    return {
      ...(contract
        ? buildDeclaredAppAssignment(contract, spec, row.id)
        : { channels: [], processes: [] }),
      branch: undefined,
    };
  }
  const forgeURL = forgeActorOrigin(row.repository);
  const isVerification = row.kind === "verification";
  const [creds] = isVerification
    ? await tx
        .select({
          runnerUUID: verification.runnerUuid,
          runnerToken: verification.runnerToken,
          jobHandle: verification.runnerJobHandle,
        })
        .from(verification)
        .where(
          and(
            eq(verification.id, row.id),
            isNull(verification.cancelledAt),
            isNull(verification.completedAt),
          ),
        )
    : await tx
        .select({
          runnerUUID: projectRelease.runnerUuid,
          runnerToken: projectRelease.runnerToken,
          jobHandle: projectRelease.jobHandle,
          version: projectRelease.version,
        })
        .from(projectRelease)
        .where(
          and(
            eq(projectRelease.id, row.id),
            eq(projectRelease.state, "running"),
            isNull(projectRelease.endedAt),
          ),
        );
  if (!creds?.runnerUUID || !creds.runnerToken || !creds.jobHandle)
    throw new CommandError(
      "forbidden",
      isVerification
        ? "Verification runner credentials are unavailable"
        : "Native publication runner credentials are unavailable",
    );
  const releaseVersion =
    "version" in creds && typeof creds.version === "string" ? creds.version : undefined;
  return {
    channels: [],
    processes: [
      runtimeVerificationProcess({
        forgeURL,
        runnerUUID: creds.runnerUUID,
        runnerToken: creds.runnerToken,
        runnerLabel: isVerification ? "kabiro-verification" : "kabiro-publication",
        handle: creds.jobHandle,
        ...(!isVerification && releaseVersion
          ? {
              publication: {
                id: row.id,
                version: releaseVersion,
                credentialURL: kabiroCallbackURL(spec, `/internal/releases/${row.id}/credentials`),
                credentialToken: runtimePublicationToken(secret, row.id),
                registryURL: forgeURL,
              },
            }
          : {}),
      }),
    ],
    branch: undefined,
  };
}

async function resolveWorkspaceAssignmentIn(
  tx: DbExecutor,
  secret: string,
  workspaceID: string,
  models: ReturnType<typeof createModelsController>,
  providedInstallation?: SubstrateInstallationConfiguration,
) {
  const [ws] = await tx
    .select({
      id: workspace.id,
      projectID: workspace.projectId,
      kind: workspace.kind,
      ticketID: workspace.ticketId,
      branch: workspace.branch,
      revision: workspace.revision,
      repository: project.repositoryUrl,
      spec: workspace.spec,
      ownerUserId: workspace.ownerUserId,
      createdBy: workspace.createdBy,
    })
    .from(workspace)
    .innerJoin(project, eq(project.id, workspace.projectId))
    .where(
      and(
        eq(workspace.id, workspaceID),
        isNotNull(workspace.actorUid),
        isNotNull(workspace.spec),
        expression`NULLIF(${workspace.spec}->'environment', 'null'::jsonb) IS NOT NULL`,
      ),
    )
    .limit(1);
  if (!ws?.spec?.environment) return null;
  const environment = ws.spec.environment;
  const row: ActorAssignmentRecord = { ...ws, spec: ws.spec };
  const installation = providedInstallation ?? configuredSubstrateInstallation();
  if (!installation) throw new CommandError("forbidden", "Native runtime configuration is missing");
  const tpl = parseSpecSystemContract(row.spec.systemContract)?.runtime;
  if (!tpl) throw new CommandError("forbidden", "Native Project runtime contract is invalid");
  const baseAssignment = {
    version: 1 as const,
    runtimeAttemptId: row.id,
    controlUrl: installation.connectorURL,
    environmentVersion: Number(environment.version ?? 0),
  };
  const sourceMount = substrateProjectSource(tpl);
  const workload = await buildWorkloadIn(tx, secret, row, installation, models);
  const repositoryURL = buildRuntimeSourceURL(installation.connectorURL, row.id);
  const declaredCompanions = ["personal", "ticket", "verification"].includes(row.kind)
    ? (parseSpecSystemContract(row.spec.systemContract)?.companionRepos ?? [])
    : [];
  const companions: Array<{
    alias: string;
    projectId: string;
    revision: string;
    repositoryUrl: string;
    originUrl: string;
    branch: string;
  }> = [];
  await runBounded(declaredCompanions, 4, async (companion, index) => {
    const repo = await authorizedCompanionIn(tx, row, companion);
    const branch = companion.branch ?? repo.defaultBranch;
    companions[index] = {
      alias: companion.alias,
      projectId: repo.id,
      revision: await resolveRepositoryRevision(repo.repositoryUrl, branch),
      repositoryUrl: buildCompanionSourceURL(installation.connectorURL, row.id, companion.alias),
      originUrl: repo.repositoryUrl,
      branch,
    };
  });
  const kabiroCA = substrateBootstrapCA(installation.kabiroCAFile);
  return {
    verification: row.kind === "verification",
    environmentPayload: environment,
    token: runtimeConnectorToken(secret, row.id),
    ...(kabiroCA ? { kabiroCA } : {}),
    source: {
      workspaceId: row.id,
      projectId: row.projectID,
      revision: row.revision,
      ...(workload.branch !== undefined ? { branch: workload.branch } : {}),
      repositoryUrl: repositoryURL,
      originUrl: repositoryURL,
      ...(companions.length ? { companions } : {}),
      ...(row.kind === "staging" || row.kind === "verification" ? { shallow: true } : {}),
    },
    assignment: {
      ...baseAssignment,
      languageServers: parseSpecSystemContract(row.spec.systemContract)?.languageServers,
      workspaceFolder: `${sourceMount}/project`,
      repositoryUrl: repositoryURL,
      revision: row.revision,
      ...(workload.interactive ? { interactive: true } : {}),
      channels: workload.channels,
      processes: workload.processes.map((p) => {
        const env = p.env
          ? Object.fromEntries(
              Object.entries(p.env).filter((e): e is [string, string] => typeof e[1] === "string"),
            )
          : undefined;
        return {
          name: p.name,
          ...(p.label !== undefined ? { label: p.label } : {}),
          command: [...p.command],
          ...(env && Object.keys(env).length ? { env } : {}),
          ...(p.autoStart === false ? { autoStart: false } : {}),
        };
      }),
    },
  };
}

export function createRuntimeAssignmentResolver(
  database: Database,
  secrets: EnvironmentSecrets,
  secret: string,
  installation?: SubstrateInstallationConfiguration,
  models = createModelsController(database),
) {
  return async (
    workspaceID: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> => {
    const entry = await resolveWorkspaceAssignmentIn(
      database.db,
      secret,
      workspaceID,
      models,
      installation,
    );
    if (!entry) return null;
    const timeout = AbortSignal.timeout(5_000);
    const resolved = await loadSelectedBundle(
      secrets,
      entry.verification,
      entry.environmentPayload,
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    if (!resolved)
      throw new CommandError("unavailable", "Runtime environment bundle is unavailable");
    if (resolved.selected.variables.some((v) => isForbiddenTransportVar(v.name)))
      throw new CommandError("forbidden", "Forbidden transport variable in runtime environment");
    return {
      environment: { version: resolved.version, bundle: resolved.selected },
      assignment: entry.assignment,
      token: entry.token,
      source: entry.source,
      ...(entry.kabiroCA ? { kabiroCA: entry.kabiroCA } : {}),
    };
  };
}
