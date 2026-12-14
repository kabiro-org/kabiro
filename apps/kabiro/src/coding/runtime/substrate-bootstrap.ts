import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { createDatabase, DatabaseTransaction } from "#db/client";
import type { ModelProvider } from "#domain/models";
import {
  runtimeBuildBrowserToken,
  runtimeConnectorTokens,
  runtimeModelToken,
  runtimeProjectParentBootstrapToken,
  runtimePublicationToken,
  substrateKabiroURL,
  substrateRepositoryCloneURL,
} from "#domain/runtime";
import { systemContract } from "#domain/system-contract";
import { runtimeAgentProcess, runtimeVerificationProcess } from "#runtime-kubernetes/agent-process";
import {
  type SubstrateProjectTemplate,
  substrateProjectSource,
} from "#runtime-kubernetes/substrate-project-template";
import { codingReasoningIn, modelEnvironment } from "../../agents/models/api";
import { json } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import {
  ensureLatestIsolatedAttemptIn,
  substrateIsolatedGrantIn,
  substrateIsolatedPrincipalIn,
  substrateRetainedSourceIn,
  substrateRuntimePrincipalIn,
  substrateVerificationGrantIn,
  substrateVerificationPrincipalIn,
  substrateWorkspaceGrantIn,
} from "./substrate-authority";
import {
  buildDeclaredAppAssignment,
  buildRuntimeSourceURL,
  type FrozenProjectTemplate,
  parseVerifiedProjectTemplate,
  type SubstrateAssignmentChannel,
  type SubstrateAssignmentProcess,
  VERIFICATION_CHANNEL,
} from "./substrate-configuration";

type Database = ReturnType<typeof createDatabase>;
type ProvisionConfig = { connectorURL: string; publicOrigin?: string; egressHosts?: string[] };
type DynamicRuntimeAssignment = {
  version: 1;
  runtimeAttemptId: string;
  generation: number;
  workspaceFolder?: string;
  repositoryUrl?: string;
  repositoryIdentity?: string;
  revision?: string;
  actorTemplatePath?: string;
  controlUrl: string;
  connectorStateDir?: string;
  channels?: SubstrateAssignmentChannel[];
  processes?: Array<{
    name: string;
    label?: string;
    command: string[];
    env?: Record<string, string>;
    autoStart?: boolean;
  }>;
  environmentVersion: number;
};
type ResolvedActorEnvironmentEntry =
  | {
      ok: true;
      attemptID: string;
      projectID: string;
      generation: number;
      verification: boolean;
      environmentPayload: Record<string, unknown>;
      assignment: DynamicRuntimeAssignment;
      childToken?: string;
    }
  | { ok: false; status: 403 | 404 };
type AttemptRecord = {
  id: string;
  projectID: string;
  workspaceID: string | null;
  changeID: string | null;
  verificationID: string | null;
  isolatedKind: "staging" | "verification" | "publication" | null;
  isolatedOwnerID: string | null;
  generation: number;
  revision: string;
  state: string;
  createdBy: string;
  sourceOnlyStart: boolean;
  provisionIntent: Record<string, unknown>;
  environmentPayload: Record<string, unknown> | null;
};
type WorkloadBase = {
  actorTemplatePath: string;
  config: ProvisionConfig;
  environmentVersion: number;
  projectTemplate: { frozen: FrozenProjectTemplate; template: SubstrateProjectTemplate };
};
type WorkloadResult = WorkloadBase & {
  channels: SubstrateAssignmentChannel[];
  processes: SubstrateAssignmentProcess[];
  sourceWorkspaceID: string;
  branch: string | undefined;
};

const uuidSchema = z.uuid();
const noStoreText = (body: string, status: number) =>
  new Response(body, { status, headers: { "cache-control": "no-store" } });

function cleanProcesses(processes: readonly SubstrateAssignmentProcess[]) {
  return processes.map((proc) => {
    const cleanEnv = proc.env
      ? Object.fromEntries(
          Object.entries(proc.env).filter((e): e is [string, string] => typeof e[1] === "string"),
        )
      : undefined;
    return {
      name: proc.name,
      ...(proc.label !== undefined ? { label: proc.label } : {}),
      command: [...proc.command],
      ...(cleanEnv && Object.keys(cleanEnv).length > 0 ? { env: cleanEnv } : {}),
      ...(proc.autoStart === false ? { autoStart: false } : {}),
    };
  });
}

function parseFrozenTemplate(raw: unknown) {
  const t = raw as Partial<FrozenProjectTemplate> | null;
  if (
    !t ||
    typeof t.path !== "string" ||
    typeof t.content !== "string" ||
    typeof t.sha256 !== "string"
  )
    return null;
  try {
    const frozen: FrozenProjectTemplate = { path: t.path, content: t.content, sha256: t.sha256 };
    return { frozen, template: parseVerifiedProjectTemplate(frozen) };
  } catch {
    return null;
  }
}

async function agentConfigurationIn(
  sql: DatabaseTransaction,
  changeID: string | null,
  secret: string,
  attemptID: string,
  generation: number,
  binding: unknown,
) {
  const [admitted] = changeID
    ? await sql<
        {
          modelID: string | null;
          provider: ModelProvider | null;
          reasoningEffort: "medium" | "high" | "xhigh" | "max" | null;
        }[]
      >`
        SELECT t.authority->>'modelId' AS "modelID", m.settings->>'provider' AS provider, t.authority->>'codingReasoning' AS "reasoningEffort"
        FROM kabiro.agent_turn t
        LEFT JOIN kabiro.model_settings m ON m.scope_type='connection'
          AND m.connection_id::text=t.authority->'modelConnection'->>'connectionID'
          AND m.connection_version::text=t.authority->'modelConnection'->>'version'
        WHERE t.change_id=${changeID} ORDER BY t.created_at ASC, t.id ASC LIMIT 1`
    : [];
  let personal:
    | {
        modelID?: string | undefined;
        provider: ModelProvider;
        reasoningEffort?: "medium" | "high" | "xhigh" | "max" | undefined;
      }
    | undefined;
  if (!changeID) {
    const [[roleConn], [defaults], reasoningEffort] = await Promise.all([
      sql<{ provider: ModelProvider | null }[]>`
        SELECT c.settings->>'provider' AS provider FROM kabiro.model_settings ms
        LEFT JOIN kabiro.model_settings c ON c.scope_type='connection'
          AND c.connection_id=ms.connection_id AND c.connection_version=ms.connection_version
        WHERE ms.scope_type='role_connection' AND ms.scope_key='build' LIMIT 1`,
      sql<{ buildModelId: string | null }[]>`
        SELECT settings->>'buildModelId' AS "buildModelId" FROM kabiro.model_settings
        WHERE scope_type='default' AND scope_key='default' LIMIT 1`,
      codingReasoningIn(sql),
    ]);
    personal = {
      modelID: defaults?.buildModelId?.trim() || undefined,
      provider: roleConn?.provider ?? "openai",
      reasoningEffort,
    };
  }
  const modelID =
    admitted?.modelID ??
    personal?.modelID ??
    (process.env["KABIRO_AGENT_MODEL_ID"]?.trim() || "kabiro-coding-model");
  const provider = admitted?.provider ?? personal?.provider ?? "openai";
  const reasoningEffort = admitted?.reasoningEffort ?? personal?.reasoningEffort;
  return {
    modelBaseURL: substrateKabiroURL(`/internal/model/${attemptID}/v1`, binding),
    modelToken: runtimeModelToken(secret, attemptID, generation),
    modelID,
    modelIDs: admitted || personal?.modelID ? [modelID] : modelEnvironment().models,
    provider,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    browserURL: substrateKabiroURL(`/internal/build-browser/${attemptID}`, binding),
    browserToken: runtimeBuildBrowserToken(secret, attemptID, generation),
  };
}

async function loadLiveAttemptByActorIn(
  sql: DatabaseTransaction,
  projectID: string,
  actorUID: string,
  states: readonly ("create-intended" | "starting" | "ready" | "resuming")[],
  requireEnvironmentIntent: boolean,
): Promise<AttemptRecord | undefined> {
  const [row] = await sql<AttemptRecord[]>`
    SELECT a.id, a.project_id AS "projectID", a.workspace_id AS "workspaceID", a.change_id AS "changeID",
      a.verification_id AS "verificationID", a.isolated_kind AS "isolatedKind", a.isolated_owner_id AS "isolatedOwnerID",
      a.generation::int AS generation, a.revision, a.state, a.created_by AS "createdBy",
      COALESCE((a.meta->>'sourceOnlyStart')::boolean, false) AS "sourceOnlyStart",
      a.provision_intent AS "provisionIntent", NULLIF(a.meta->'environmentIntent', 'null'::jsonb) AS "environmentPayload"
    FROM kabiro.runtime_attempt a
    WHERE a.project_id=${projectID} AND a.actor_uid=${actorUID} AND a.deleted_at IS NULL
      AND a.state IN ${sql(states)} AND a.provision_intent IS NOT NULL
      AND (${!requireEnvironmentIntent} OR NULLIF(a.meta->'environmentIntent', 'null'::jsonb) IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n
        WHERE n.workspace_id=a.workspace_id AND n.generation>a.generation AND n.state<>'provisioning')
    FOR SHARE OF a LIMIT 1`;
  return row?.provisionIntent ? row : undefined;
}

function buildDynamicRuntimeAssignment(
  row: Pick<AttemptRecord, "id" | "projectID" | "generation" | "revision">,
  workload: WorkloadResult,
  repositoryURL: string,
  paths?: { workspaceFolder: string; connectorStateDir: string },
): DynamicRuntimeAssignment {
  const base: DynamicRuntimeAssignment = {
    version: 1,
    runtimeAttemptId: row.id,
    generation: row.generation,
    controlUrl: workload.config.connectorURL,
    environmentVersion: workload.environmentVersion,
  };
  return paths
    ? {
        ...base,
        workspaceFolder: paths.workspaceFolder,
        repositoryUrl: repositoryURL,
        repositoryIdentity: row.projectID,
        revision: row.revision,
        actorTemplatePath: workload.actorTemplatePath,
        connectorStateDir: paths.connectorStateDir,
        channels: workload.channels,
        processes: cleanProcesses(workload.processes),
      }
    : base;
}

const activePrincipal = (
  row: Pick<AttemptRecord, "state" | "createdBy">,
  lookup: () => Promise<string>,
) =>
  row.state === "starting" || row.state === "ready" ? lookup() : Promise.resolve(row.createdBy);

async function buildWorkspaceWorkloadIn(
  database: Database,
  sql: DatabaseTransaction,
  secret: string,
  row: AttemptRecord & { workspaceID: string },
  base: WorkloadBase,
): Promise<WorkloadResult> {
  if (row.sourceOnlyStart) {
    await substrateWorkspaceGrantIn(database, sql, row.workspaceID, row.createdBy, false, true);
  } else if (!(await substrateRetainedSourceIn(sql, row.workspaceID, row.id))) {
    const principal = await activePrincipal(row, () =>
      substrateRuntimePrincipalIn(sql, row.id, true),
    );
    await substrateWorkspaceGrantIn(database, sql, row.workspaceID, principal, false, false);
  }
  const parsedContract = systemContract.safeParse(row.provisionIntent["systemContract"]);
  const appAssignment = parsedContract.success
    ? buildDeclaredAppAssignment(parsedContract.data, base.config, row.id)
    : undefined;
  const agent = await agentConfigurationIn(
    sql,
    row.changeID,
    secret,
    row.id,
    row.generation,
    base.config,
  );
  return {
    ...base,
    channels: [
      { name: "ide", kind: "ide", target: "", healthPath: "" },
      ...(appAssignment?.channels ?? []),
      { name: "agent", kind: "agent", target: "http://127.0.0.1:4096", healthPath: "/api/info" },
    ],
    processes: [...(appAssignment?.processes ?? []), runtimeAgentProcess(agent)],
    sourceWorkspaceID: row.workspaceID,
    branch:
      typeof row.provisionIntent["branch"] === "string" ? row.provisionIntent["branch"] : undefined,
  };
}

function buildRunnerWorkload(
  base: WorkloadBase,
  attemptID: string,
  repository: string,
  runnerLabel: "kabiro-verification" | "kabiro-publication",
  runner: { runnerUUID: string; runnerToken: string; jobHandle: string },
  publication?: { id: string; version: string; secret: string },
): WorkloadResult {
  const forgeURL = new URL(substrateRepositoryCloneURL(repository, base.config)).origin;
  return {
    ...base,
    channels: VERIFICATION_CHANNEL,
    processes: [
      runtimeVerificationProcess({
        forgeURL,
        runnerUUID: runner.runnerUUID,
        runnerToken: runner.runnerToken,
        runnerLabel,
        handle: runner.jobHandle,
        ...(publication
          ? {
              publication: {
                id: publication.id,
                version: publication.version,
                credentialURL: substrateKabiroURL(
                  `/internal/releases/${publication.id}/credentials`,
                  base.config,
                ),
                credentialToken: runtimePublicationToken(publication.secret, publication.id),
                registryURL: forgeURL,
              },
            }
          : {}),
      }),
    ],
    sourceWorkspaceID: attemptID,
    branch: undefined,
  };
}

async function authorizeAndBuildWorkloadIn(
  database: Database,
  sql: DatabaseTransaction,
  secret: string,
  row: AttemptRecord,
): Promise<WorkloadResult> {
  const intent = row.provisionIntent;
  const config = intent["configuration"] as ProvisionConfig | undefined;
  if (!config?.connectorURL)
    throw new CommandError("forbidden", "Native runtime configuration is missing");
  const projectTemplate = parseFrozenTemplate(intent["projectTemplate"]);
  if (!projectTemplate)
    throw new CommandError("forbidden", "Native Project ActorTemplate is invalid");
  const actorTemplatePath =
    typeof intent["actorTemplatePath"] === "string"
      ? intent["actorTemplatePath"]
      : projectTemplate.frozen.path;
  const envFromIntent = (intent["environment"] as { version?: unknown } | undefined)?.version;
  const environmentVersion = Number(row.environmentPayload?.["version"] ?? envFromIntent ?? 0);
  if (!Number.isInteger(environmentVersion) || environmentVersion < 0)
    throw new CommandError("forbidden", "Runtime environment version is invalid");
  const base: WorkloadBase = { actorTemplatePath, config, environmentVersion, projectTemplate };

  if (row.workspaceID)
    return buildWorkspaceWorkloadIn(
      database,
      sql,
      secret,
      { ...row, workspaceID: row.workspaceID },
      base,
    );
  if (row.isolatedKind === "verification" && row.verificationID) {
    await ensureLatestIsolatedAttemptIn(
      sql,
      { kind: "verification", ownerID: row.verificationID, generation: row.generation },
      "Verification attempt is superseded",
    );
    const principal = await activePrincipal(row, () =>
      substrateVerificationPrincipalIn(sql, row.id),
    );
    const scope = await substrateVerificationGrantIn(
      sql,
      row.projectID,
      row.verificationID,
      row.id,
      principal,
    );
    return buildRunnerWorkload(base, row.id, scope.repository, "kabiro-verification", scope);
  }
  if (
    (row.isolatedKind === "staging" || row.isolatedKind === "publication") &&
    row.isolatedOwnerID
  ) {
    await ensureLatestIsolatedAttemptIn(
      sql,
      { kind: row.isolatedKind, ownerID: row.isolatedOwnerID, generation: row.generation },
      "Isolated attempt is superseded",
    );
    const promotionID = typeof intent["promotionID"] === "string" ? intent["promotionID"] : null;
    const principal = await activePrincipal(row, () => substrateIsolatedPrincipalIn(sql, row.id));
    const scope = await substrateIsolatedGrantIn(
      sql,
      row.projectID,
      { isolatedKind: row.isolatedKind, isolatedID: row.isolatedOwnerID, promotionID },
      row.id,
      principal,
    );
    if (row.isolatedKind === "staging") {
      const parsedContract = systemContract.safeParse(intent["systemContract"]);
      const appSpec = parsedContract.success
        ? buildDeclaredAppAssignment(parsedContract.data, base.config, row.id)
        : { channels: VERIFICATION_CHANNEL, processes: [] };
      return { ...base, ...appSpec, sourceWorkspaceID: row.id, branch: undefined };
    }
    if (!scope.runnerUUID || !scope.runnerToken || !scope.jobHandle || !scope.version)
      throw new CommandError("forbidden", "Native publication runner credentials are unavailable");
    return buildRunnerWorkload(
      base,
      row.id,
      scope.repository,
      "kabiro-publication",
      { runnerUUID: scope.runnerUUID, runnerToken: scope.runnerToken, jobHandle: scope.jobHandle },
      { id: row.isolatedOwnerID, version: scope.version, secret },
    );
  }
  throw new CommandError("forbidden", "Native runtime attempt owner is invalid");
}

export async function resolveActorEnvironmentEntryIn(
  database: Database,
  sql: DatabaseTransaction,
  secret: string,
  projectID: string,
  actorUID: string,
  container: string,
): Promise<ResolvedActorEnvironmentEntry> {
  const row = await loadLiveAttemptByActorIn(sql, projectID, actorUID, ["starting", "ready"], true);
  if (!row?.environmentPayload) return { ok: false, status: 404 };
  const workload = await authorizeAndBuildWorkloadIn(database, sql, secret, row);
  if (!workload.projectTemplate.template.containers.some((entry) => entry.name === container))
    return { ok: false, status: 403 };
  const tokens = runtimeConnectorTokens(secret, row.id, row.generation);
  const isWork = container === "work";
  const assignment = buildDynamicRuntimeAssignment(
    row,
    workload,
    buildRuntimeSourceURL(workload.config.connectorURL, row.id),
    isWork
      ? {
          workspaceFolder: `${substrateProjectSource(workload.projectTemplate.template)}/project`,
          connectorStateDir: "/tmp/kabiro-connector",
        }
      : undefined,
  );
  return {
    ok: true,
    attemptID: row.id,
    projectID: row.projectID,
    generation: row.generation,
    verification: row.isolatedKind === "verification",
    environmentPayload: row.environmentPayload,
    assignment,
    ...(isWork ? { childToken: tokens.child } : {}),
  };
}

function verifyProjectParentBootstrapToken(
  secret: string,
  projectID: string,
  presented: string,
): boolean {
  try {
    const expected = runtimeProjectParentBootstrapToken(secret, projectID);
    return (
      presented.length === expected.length &&
      timingSafeEqual(Buffer.from(presented), Buffer.from(expected))
    );
  } catch {
    return false;
  }
}

export function createRuntimeBootstrapEndpoint(database: Database, secret: string) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET") return noStoreText("Unauthorized", 401);
    const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1];
    const projectID = request.headers.get("X-Kabiro-Project-ID") ?? "";
    const actorUID = request.headers.get("X-Kabiro-Runtime-Actor-UID") ?? "";
    if (
      !token ||
      !uuidSchema.safeParse(projectID).success ||
      !uuidSchema.safeParse(actorUID).success ||
      !verifyProjectParentBootstrapToken(secret, projectID, token)
    )
      return noStoreText("Unauthorized", 401);

    return database.client
      .begin(async (sql) => {
        const row = await loadLiveAttemptByActorIn(
          sql,
          projectID,
          actorUID,
          ["create-intended", "starting", "ready", "resuming"],
          false,
        );
        if (!row) return noStoreText("Not found", 404);
        const workload = await authorizeAndBuildWorkloadIn(database, sql, secret, row);
        const tokens = runtimeConnectorTokens(secret, row.id, row.generation);
        const repositoryURL = buildRuntimeSourceURL(workload.config.connectorURL, row.id);
        return json(
          {
            attemptId: row.id,
            generation: row.generation,
            parentToken: tokens.parent,
            assignment: buildDynamicRuntimeAssignment(row, workload, repositoryURL, {
              workspaceFolder: "/var/lib/kabiro/source/project",
              connectorStateDir: "/var/lib/kabiro/control",
            }),
            source: {
              workspaceId: workload.sourceWorkspaceID,
              projectId: row.projectID,
              revision: row.revision,
              ...(workload.branch !== undefined ? { branch: workload.branch } : {}),
              repositoryUrl: repositoryURL,
              originUrl: repositoryURL,
              ...(row.isolatedKind === "staging" || row.verificationID !== null
                ? { shallow: true }
                : {}),
            },
            projectTemplate: {
              path: workload.projectTemplate.frozen.path,
              sha256: workload.projectTemplate.frozen.sha256,
            },
          },
          200,
          { "cache-control": "no-store" },
        );
      })
      .catch((cause) =>
        cause instanceof CommandError &&
        ["forbidden", "not-found", "conflict", "invalid"].includes(cause.code)
          ? noStoreText("Forbidden", 403)
          : json({ error: "Runtime bootstrap is unavailable" }, 503, {
              "cache-control": "no-store",
            }),
      );
  };
}
