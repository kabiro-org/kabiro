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
  buildDeclaredAppAssignment,
  buildRuntimeSourceURL,
  type FrozenProjectTemplate,
  parseVerifiedProjectTemplate,
  type SubstrateAssignmentChannel,
  type SubstrateAssignmentProcess,
  VERIFICATION_CHANNEL,
} from "./substrate-template";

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
type AttemptRecord = {
  id: string;
  projectID: string;
  workspaceID: string | null;
  changeID: string | null;
  verificationID: string | null;
  isolatedKind: "staging" | "verification" | "publication" | "learning" | null;
  isolatedOwnerID: string | null;
  generation: number;
  revision: string;
  state: string;
  repository: string;
  provisionIntent: Record<string, unknown>;
  environmentPayload: Record<string, unknown> | null;
};
type WorkloadResult = {
  actorTemplatePath: string;
  config: ProvisionConfig;
  environmentVersion: number;
  projectTemplate: { frozen: FrozenProjectTemplate; template: SubstrateProjectTemplate };
  channels: SubstrateAssignmentChannel[];
  processes: SubstrateAssignmentProcess[];
  sourceWorkspaceID: string;
  branch: string | undefined;
};

const uuidSchema = z.uuid();
const containerNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const noStoreText = (body: string, status: number) =>
  new Response(body, { status, headers: { "cache-control": "no-store" } });

export function parseActorAuthHeaders(
  request: Request,
  expectedToken: (projectID: string, container?: string) => string,
  requireContainer = false,
): { projectID: string; actorUID: string; container: string } | null {
  if (request.method !== "GET") return null;
  const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1];
  const projectID = request.headers.get("X-Kabiro-Project-ID") ?? "";
  const actorUID = request.headers.get("X-Kabiro-Runtime-Actor-UID") ?? "";
  const container = request.headers.get("X-Kabiro-Runtime-Container") ?? "";
  if (
    !token ||
    !uuidSchema.safeParse(projectID).success ||
    !uuidSchema.safeParse(actorUID).success ||
    (requireContainer && !containerNameSchema.safeParse(container).success)
  )
    return null;
  let expected: string;
  try {
    expected = expectedToken(projectID, requireContainer ? container : undefined);
  } catch {
    return null;
  }
  if (
    !expected ||
    token.length !== expected.length ||
    !timingSafeEqual(Buffer.from(token), Buffer.from(expected))
  )
    return null;
  return { projectID, actorUID, container };
}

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
  states: readonly ("starting" | "ready")[],
  requireEnvironmentIntent: boolean,
): Promise<AttemptRecord | undefined> {
  const [row] = await sql<AttemptRecord[]>`
    SELECT a.id, a.project_id AS "projectID", a.workspace_id AS "workspaceID", a.change_id AS "changeID",
      a.verification_id AS "verificationID", a.isolated_kind AS "isolatedKind", a.isolated_owner_id AS "isolatedOwnerID",
      a.generation::int AS generation, a.revision, a.state, p.repository_url AS repository,
      a.provision_intent AS "provisionIntent", NULLIF(a.meta->'environmentIntent', 'null'::jsonb) AS "environmentPayload"
    FROM kabiro.runtime_attempt a JOIN kabiro.project p ON p.id=a.project_id
    WHERE a.project_id=${projectID} AND a.actor_uid=${actorUID} AND a.deleted_at IS NULL
      AND a.state IN ${sql(states)} AND a.provision_intent IS NOT NULL
      AND (${!requireEnvironmentIntent} OR NULLIF(a.meta->'environmentIntent', 'null'::jsonb) IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n
        WHERE n.workspace_id=a.workspace_id AND n.generation>a.generation)
    LIMIT 1`;
  return row?.provisionIntent ? row : undefined;
}

function buildAssignment(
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

async function buildIsolatedRunnerWorkloadIn(
  sql: DatabaseTransaction,
  secret: string,
  row: AttemptRecord,
  base: Omit<WorkloadResult, "channels" | "processes" | "sourceWorkspaceID" | "branch">,
): Promise<WorkloadResult> {
  const forgeURL = new URL(substrateRepositoryCloneURL(row.repository, base.config)).origin;
  if (row.isolatedKind === "verification" && row.verificationID) {
    const [v] = await sql<{ runnerUUID: string; runnerToken: string; jobHandle: string }[]>`
      SELECT meta->>'runnerUuid' AS "runnerUUID", meta->>'runnerToken' AS "runnerToken", meta->>'runnerJobHandle' AS "jobHandle"
      FROM kabiro.verification WHERE id=${row.verificationID} AND state IN ('pending','runner-starting','running')`;
    if (!v?.runnerUUID || !v.runnerToken || !v.jobHandle)
      throw new CommandError("forbidden", "Verification runner credentials are unavailable");
    return {
      ...base,
      channels: VERIFICATION_CHANNEL,
      processes: [
        runtimeVerificationProcess({
          forgeURL,
          runnerUUID: v.runnerUUID,
          runnerToken: v.runnerToken,
          runnerLabel: "kabiro-verification",
          handle: v.jobHandle,
        }),
      ],
      sourceWorkspaceID: row.id,
      branch: undefined,
    };
  }
  if (row.isolatedKind === "publication" && row.isolatedOwnerID) {
    const [r] = await sql<
      { runnerUUID: string; runnerToken: string; jobHandle: string; version: string }[]
    >`
      SELECT attempt->>'runnerUuid' AS "runnerUUID", attempt->>'runnerToken' AS "runnerToken", attempt->>'jobHandle' AS "jobHandle", version
      FROM kabiro.project_release
      WHERE (id=${row.isolatedOwnerID} OR attempt->>'id'=${row.isolatedOwnerID}) AND state='running' AND ended_at IS NULL`;
    if (!r?.runnerUUID || !r.runnerToken || !r.jobHandle)
      throw new CommandError("forbidden", "Native publication runner credentials are unavailable");
    return {
      ...base,
      channels: VERIFICATION_CHANNEL,
      processes: [
        runtimeVerificationProcess({
          forgeURL,
          runnerUUID: r.runnerUUID,
          runnerToken: r.runnerToken,
          runnerLabel: "kabiro-publication",
          handle: r.jobHandle,
          publication: {
            id: row.isolatedOwnerID,
            version: r.version,
            credentialURL: substrateKabiroURL(
              `/internal/releases/${row.isolatedOwnerID}/credentials`,
              base.config,
            ),
            credentialToken: runtimePublicationToken(secret, row.isolatedOwnerID),
            registryURL: forgeURL,
          },
        }),
      ],
      sourceWorkspaceID: row.id,
      branch: undefined,
    };
  }
  throw new CommandError("forbidden", "Native runtime attempt owner is invalid");
}

async function learningAgentConfigurationIn(
  sql: DatabaseTransaction,
  reviewID: string,
  secret: string,
  attemptID: string,
  generation: number,
  binding: unknown,
) {
  const [review] = await sql<{ modelID: string; provider: ModelProvider | null }[]>`
    SELECT r.model_id AS "modelID", m.settings->>'provider' AS provider
    FROM kabiro.learning_review r
    LEFT JOIN kabiro.model_settings m ON m.scope_type='connection'
      AND m.connection_id::text=r.model_connection->>'connectionID'
      AND m.connection_version::text=r.model_connection->>'version'
    WHERE r.id=${reviewID} AND r.state='running'`;
  if (!review) throw new CommandError("forbidden", "Active learning review is unavailable");
  return {
    modelBaseURL: substrateKabiroURL(`/internal/model/${attemptID}/v1`, binding),
    modelToken: runtimeModelToken(secret, attemptID, generation),
    modelID: review.modelID,
    modelIDs: [review.modelID],
    provider: review.provider ?? "openai",
    browserURL: substrateKabiroURL(`/internal/build-browser/${attemptID}`, binding),
    browserToken: "",
  };
}

async function buildWorkloadIn(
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
  const envVersion = Number(
    row.environmentPayload?.["version"] ??
      (intent["environment"] as { version?: unknown } | undefined)?.version ??
      0,
  );
  if (!Number.isInteger(envVersion) || envVersion < 0)
    throw new CommandError("forbidden", "Runtime environment version is invalid");
  const base = { actorTemplatePath, config, environmentVersion: envVersion, projectTemplate };

  if (row.workspaceID) {
    const parsedContract = systemContract.safeParse(intent["systemContract"]);
    const appAssignment = parsedContract.success
      ? buildDeclaredAppAssignment(parsedContract.data, config, row.id)
      : undefined;
    const agent = await agentConfigurationIn(
      sql,
      row.changeID,
      secret,
      row.id,
      row.generation,
      config,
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
      branch: typeof intent["branch"] === "string" ? intent["branch"] : undefined,
    };
  }
  if (row.isolatedKind === "learning" && row.isolatedOwnerID) {
    const agent = await learningAgentConfigurationIn(
      sql,
      row.isolatedOwnerID,
      secret,
      row.id,
      row.generation,
      config,
    );
    return {
      ...base,
      channels: [
        { name: "agent", kind: "agent", target: "http://127.0.0.1:4096", healthPath: "/api/info" },
      ],
      processes: [runtimeAgentProcess(agent)],
      sourceWorkspaceID: row.id,
      branch: undefined,
    };
  }
  if (row.isolatedKind === "staging" && row.isolatedOwnerID) {
    const parsedContract = systemContract.safeParse(intent["systemContract"]);
    const appSpec = parsedContract.success
      ? buildDeclaredAppAssignment(parsedContract.data, config, row.id)
      : { channels: VERIFICATION_CHANNEL, processes: [] };
    return { ...base, ...appSpec, sourceWorkspaceID: row.id, branch: undefined };
  }
  return buildIsolatedRunnerWorkloadIn(sql, secret, row, base);
}

export async function resolveActorEnvironmentEntryIn(
  _database: Database,
  sql: DatabaseTransaction,
  secret: string,
  projectID: string,
  actorUID: string,
  container: string,
): Promise<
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
  | { ok: false; status: 403 | 404 }
> {
  const row = await loadLiveAttemptByActorIn(sql, projectID, actorUID, ["starting", "ready"], true);
  if (!row?.environmentPayload) return { ok: false, status: 404 };
  const workload = await buildWorkloadIn(sql, secret, row);
  if (!workload.projectTemplate.template.containers.some((entry) => entry.name === container))
    return { ok: false, status: 403 };
  const tokens = runtimeConnectorTokens(secret, row.id, row.generation);
  const isWork = container === "work";
  return {
    ok: true,
    attemptID: row.id,
    projectID: row.projectID,
    generation: row.generation,
    verification: row.isolatedKind === "verification",
    environmentPayload: row.environmentPayload,
    assignment: buildAssignment(
      row,
      workload,
      buildRuntimeSourceURL(workload.config.connectorURL, row.id),
      isWork
        ? {
            workspaceFolder: `${substrateProjectSource(workload.projectTemplate.template)}/project`,
            connectorStateDir: "/tmp/kabiro-connector",
          }
        : undefined,
    ),
    ...(isWork ? { childToken: tokens.child } : {}),
  };
}

export function createRuntimeBootstrapEndpoint(database: Database, secret: string) {
  return async (request: Request): Promise<Response> => {
    const auth = parseActorAuthHeaders(request, (pid) =>
      runtimeProjectParentBootstrapToken(secret, pid),
    );
    if (!auth) return noStoreText("Unauthorized", 401);
    const { projectID, actorUID } = auth;

    return database.client
      .begin(async (sql) => {
        const row = await loadLiveAttemptByActorIn(
          sql,
          projectID,
          actorUID,
          ["starting", "ready"],
          false,
        );
        if (!row) return noStoreText("Not found", 404);
        const workload = await buildWorkloadIn(sql, secret, row);
        const tokens = runtimeConnectorTokens(secret, row.id, row.generation);
        const repositoryURL = buildRuntimeSourceURL(workload.config.connectorURL, row.id);
        return json(
          {
            attemptId: row.id,
            generation: row.generation,
            parentToken: tokens.parent,
            assignment: buildAssignment(row, workload, repositoryURL, {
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
