import { and, eq, sql as expression, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import {
  modelConnection,
  modelPreference,
  project,
  projectRelease,
  verification,
  type WorkspaceSpec,
  workspace,
} from "#db/schema";
import { type ModelProvider, modelRoles } from "#domain/models";
import type { EnvironmentBundle } from "#domain/project";
import {
  runtimeBuildBrowserToken,
  runtimeConnectorToken,
  runtimeModelToken,
  runtimeProjectEntryToken,
  runtimePublicationToken,
} from "#domain/runtime";
import { activeRuns, timingSafeEqualString } from "../../agents/active-runs";
import { createModelsController, modelEnvironment, readModelEnv } from "../../agents/models/api";
import { providerCatalogue } from "../../agents/models/native";
import { json } from "../../platform/server/http";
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

const uuidSchema = z.uuid();
const containerNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const noStore = { "cache-control": "no-store" } as const;
const noStoreText = (body: string, status: number) =>
  new Response(body, { status, headers: noStore });
const AGENT_CHANNEL: SubstrateAssignmentChannel = {
  name: "agent",
  kind: "agent",
  target: "http://127.0.0.1:4096",
  healthPath: "/api/info",
};

function parseActorAuthHeaders(
  request: Request,
  expectedToken: (projectID: string, container: string) => string,
) {
  if (request.method !== "GET") return null;
  const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1];
  const projectID = request.headers.get("X-Kabiro-Project-ID") ?? "";
  const actorUID = request.headers.get("X-Kabiro-Runtime-Actor-UID") ?? "";
  const container = request.headers.get("X-Kabiro-Runtime-Container") ?? "";
  if (
    !token ||
    !uuidSchema.safeParse(projectID).success ||
    !uuidSchema.safeParse(actorUID).success ||
    !containerNameSchema.safeParse(container).success
  )
    return null;
  try {
    const expected = expectedToken(projectID, container);
    return expected && timingSafeEqualString(token, expected)
      ? { projectID, actorUID, container }
      : null;
  } catch {
    return null;
  }
}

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
  const modelID =
    activeRun?.modelId ??
    fallback?.modelID ??
    (process.env["KABIRO_AGENT_MODEL_ID"]?.trim() || "kabiro-coding-model");
  const reasoningEffort = activeRun?.codingReasoning ?? fallback?.reasoningEffort;
  // Model-specific packages keep Personal selections native even when the installation
  // default uses another provider. These are identities only; credentials stay in the relay.
  const [connections, roleModels, subagent] = await Promise.all([
    tx
      .select({
        id: modelConnection.id,
        provider: modelConnection.provider,
        models: modelConnection.discoveredModels,
      })
      .from(modelConnection),
    tx
      .select({
        modelID: expression<string>`${modelPreference.settings}->>'modelId'`,
        provider: modelConnection.provider,
      })
      .from(modelPreference)
      .innerJoin(modelConnection, eq(modelConnection.id, modelPreference.connectionId))
      .where(
        and(
          eq(modelPreference.scopeType, "role_connection"),
          inArray(modelPreference.scopeKey, modelRoles),
        ),
      ),
    models.resolveRole("subagent", tx),
  ]);
  const catalogue = providerCatalogue();
  const provider = admittedProvider ?? fallback?.provider ?? "openai";
  const nativeModels = new Map(
    modelEnvironment().models.map((id) => [id, { id, provider: readModelEnv().provider }]),
  );
  for (const connection of connections)
    for (const id of [
      ...(catalogue.find((entry) => entry.provider === connection.provider)?.models ?? []),
      ...connection.models,
    ])
      nativeModels.set(id, { id, provider: connection.provider });
  for (const role of roleModels)
    if (role.modelID) nativeModels.set(role.modelID, { id: role.modelID, provider: role.provider });
  nativeModels.set(modelID, { id: modelID, provider });
  const subagentModelID = activeRun?.subagentModelId ?? subagent.modelId;
  if (subagentModelID)
    nativeModels.set(subagentModelID, {
      id: subagentModelID,
      provider:
        connections.find(
          (connection) => connection.id === activeRun?.subagentModelConnection?.connectionID,
        )?.provider ?? subagent.provider,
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

async function resolveActorBootstrapIn(
  tx: DbExecutor,
  secret: string,
  projectID: string,
  actorUID: string,
  container: string,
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
        eq(workspace.projectId, projectID),
        eq(workspace.actorUid, actorUID),
        isNotNull(workspace.spec),
        expression`NULLIF(${workspace.spec}->'environment', 'null'::jsonb) IS NOT NULL`,
      ),
    )
    .limit(1);
  if (!ws?.spec?.environment) return { ok: false as const, status: 404 as const };
  const environment = ws.spec.environment;
  const row: ActorAssignmentRecord = { ...ws, spec: ws.spec };
  const installation = providedInstallation ?? configuredSubstrateInstallation();
  if (!installation) throw new CommandError("forbidden", "Native runtime configuration is missing");
  const tpl = parseSpecSystemContract(row.spec.systemContract)?.runtime;
  if (!tpl) throw new CommandError("forbidden", "Native Project runtime contract is invalid");
  if (!tpl.containers.some((e) => e.name === container))
    return { ok: false as const, status: 403 as const };
  const baseAssignment = {
    version: 1 as const,
    runtimeAttemptId: row.id,
    controlUrl: installation.connectorURL,
    environmentVersion: Number(environment.version ?? 0),
  };
  if (container !== "work")
    return {
      ok: true as const,
      verification: row.kind === "verification",
      environmentPayload: environment,
      assignment: baseAssignment,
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
  return {
    ok: true as const,
    verification: row.kind === "verification",
    environmentPayload: environment,
    token: runtimeConnectorToken(secret, row.id),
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

export function createRuntimeBootstrapEndpoint(
  database: Database,
  secrets: EnvironmentSecrets,
  secret: string,
  installation?: SubstrateInstallationConfiguration,
  models = createModelsController(database),
) {
  return async (request: Request): Promise<Response> => {
    const auth = parseActorAuthHeaders(request, (pid, container) =>
      runtimeProjectEntryToken(secret, pid, container),
    );
    if (!auth) return noStoreText("Unauthorized", 401);
    try {
      const entry = await database.db.transaction((tx) =>
        resolveActorBootstrapIn(
          tx,
          secret,
          auth.projectID,
          auth.actorUID,
          auth.container,
          models,
          installation,
        ),
      );
      if (!entry.ok)
        return noStoreText(entry.status === 404 ? "Not found" : "Forbidden", entry.status);
      const resolved = await loadSelectedBundle(
        secrets,
        entry.verification,
        entry.environmentPayload,
        AbortSignal.timeout(5_000),
      );
      if (!resolved) return json({ error: "Runtime bootstrap is unavailable" }, 503, noStore);
      if (resolved.selected.variables.some((v) => isForbiddenTransportVar(v.name)))
        return noStoreText("Forbidden", 403);
      return json(
        {
          environment: { version: resolved.version, bundle: resolved.selected },
          assignment: entry.assignment,
          ...(entry.token ? { token: entry.token } : {}),
          ...(entry.source ? { source: entry.source } : {}),
        },
        200,
        noStore,
      );
    } catch (cause) {
      return cause instanceof CommandError &&
        ["forbidden", "not-found", "conflict", "invalid"].includes(cause.code)
        ? noStoreText(cause.message, 403)
        : json({ error: "Runtime bootstrap is unavailable" }, 503, noStore);
    }
  };
}
