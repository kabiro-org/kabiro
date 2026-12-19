import { sql as expression } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import type { RuntimeAttemptSpec } from "#db/schema";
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
import {
  codingReasoningIn,
  modelEnvironment,
  resolveRoleModelConnection,
} from "../../agents/models/api";
import { timingSafeEqualString } from "../../agents/turn-authority/api";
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
  repository: string;
  spec: RuntimeAttemptSpec;
};
type ParsedTemplate = { frozen: FrozenProjectTemplate; template: SubstrateProjectTemplate };
type WorkloadResult = {
  channels: SubstrateAssignmentChannel[];
  processes: SubstrateAssignmentProcess[];
  sourceWorkspaceID: string;
  branch: string | undefined;
};

const uuidSchema = z.uuid();
const containerNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const noStoreText = (body: string, status: number) =>
  new Response(body, { status, headers: { "cache-control": "no-store" } });
const AGENT_CHANNEL: SubstrateAssignmentChannel = {
  name: "agent",
  kind: "agent",
  target: "http://127.0.0.1:4096",
  healthPath: "/api/info",
};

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
  try {
    const expected = expectedToken(projectID, requireContainer ? container : undefined);
    return expected && timingSafeEqualString(token, expected)
      ? { projectID, actorUID, container }
      : null;
  } catch {
    return null;
  }
}

async function loadLiveAttemptByActorIn(
  tx: DbExecutor,
  projectID: string,
  actorUID: string,
  requireEnvironment: boolean,
): Promise<AttemptRecord | undefined> {
  const [row] = await tx.execute<AttemptRecord>(expression`
    SELECT a.id, a.project_id AS "projectID", a.workspace_id AS "workspaceID", a.change_id AS "changeID",
      a.verification_id AS "verificationID", a.isolated_kind AS "isolatedKind", a.isolated_owner_id AS "isolatedOwnerID",
      a.generation::int AS generation, a.revision, p.repository_url AS repository, a.spec
    FROM kabiro.runtime_attempt a JOIN kabiro.project p ON p.id=a.project_id
    WHERE a.project_id=${projectID} AND a.actor_uid=${actorUID}
      AND a.state IN ('starting','ready') AND a.spec IS NOT NULL
      AND (${!requireEnvironment} OR NULLIF(a.spec->'environment', 'null'::jsonb) IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n WHERE n.workspace_id=a.workspace_id AND n.generation>a.generation)
    LIMIT 1`);
  return row?.spec ? row : undefined;
}

function parseFrozenTemplate(raw: RuntimeAttemptSpec["projectTemplate"]): ParsedTemplate | null {
  if (
    !raw ||
    typeof raw.path !== "string" ||
    typeof raw.content !== "string" ||
    typeof raw.sha256 !== "string"
  )
    return null;
  try {
    return { frozen: raw, template: parseVerifiedProjectTemplate(raw) };
  } catch {
    return null;
  }
}

async function workspaceAgentConfigIn(tx: DbExecutor, row: AttemptRecord, secret: string) {
  const [admitted] = row.changeID
    ? await tx.execute<{
        modelID: string | null;
        provider: ModelProvider | null;
        reasoningEffort: "medium" | "high" | "xhigh" | "max" | null;
      }>(expression`SELECT t.authority->>'modelId' AS "modelID", m.provider AS provider, t.authority->>'codingReasoning' AS "reasoningEffort"
        FROM kabiro.agent_turn t
        LEFT JOIN kabiro.model_connection m ON m.id::text=t.authority->'modelConnection'->>'connectionID'
          AND m.version::text=t.authority->'modelConnection'->>'version'
        WHERE t.change_id=${row.changeID} ORDER BY t.created_at ASC, t.id ASC LIMIT 1`)
    : [];
  const personal = row.changeID
    ? undefined
    : await Promise.all([resolveRoleModelConnection(tx, "build"), codingReasoningIn(tx)]).then(
        ([roleModel, reasoningEffort]) => ({
          modelID: roleModel.defaultModelId ?? undefined,
          provider: roleModel.provider ?? ("openai" as ModelProvider),
          reasoningEffort,
        }),
      );
  const modelID =
    admitted?.modelID ??
    personal?.modelID ??
    (process.env["KABIRO_AGENT_MODEL_ID"]?.trim() || "kabiro-coding-model");
  const reasoningEffort = admitted?.reasoningEffort ?? personal?.reasoningEffort;
  return runtimeAgentProcess({
    modelBaseURL: substrateKabiroURL(`/internal/model/${row.id}/v1`, row.spec),
    modelToken: runtimeModelToken(secret, row.id, row.generation),
    browserURL: substrateKabiroURL(`/internal/build-browser/${row.id}`, row.spec),
    browserToken: runtimeBuildBrowserToken(secret, row.id, row.generation),
    modelID,
    modelIDs: admitted || personal?.modelID ? [modelID] : modelEnvironment().models,
    provider: admitted?.provider ?? personal?.provider ?? "openai",
    ...(reasoningEffort ? { reasoningEffort } : {}),
  });
}

async function buildRunnerWorkloadIn(
  tx: DbExecutor,
  secret: string,
  row: AttemptRecord,
): Promise<WorkloadResult> {
  const forgeURL = new URL(substrateRepositoryCloneURL(row.repository, row.spec)).origin;
  const isVerification = row.isolatedKind === "verification" && row.verificationID;
  const isPublication = row.isolatedKind === "publication" && row.isolatedOwnerID;
  if (!isVerification && !isPublication)
    throw new CommandError("forbidden", "Native runtime attempt owner is invalid");
  const [creds] = isVerification
    ? await tx.execute<{
        runnerUUID: string;
        runnerToken: string;
        jobHandle: string;
        version?: string;
      }>(
        expression`SELECT meta->>'runnerUuid' AS "runnerUUID", meta->>'runnerToken' AS "runnerToken", meta->>'runnerJobHandle' AS "jobHandle"
          FROM kabiro.verification WHERE id=${row.verificationID} AND state IN ('pending','runner-starting','running')`,
      )
    : await tx.execute<{
        runnerUUID: string;
        runnerToken: string;
        jobHandle: string;
        version: string;
      }>(
        expression`SELECT runner_uuid AS "runnerUUID", runner_token AS "runnerToken", job_handle AS "jobHandle", version
          FROM kabiro.project_release WHERE (id=${row.isolatedOwnerID} OR attempt_id=${row.isolatedOwnerID}) AND state='running' AND ended_at IS NULL`,
      );
  if (!creds?.runnerUUID || !creds.runnerToken || !creds.jobHandle)
    throw new CommandError(
      "forbidden",
      isVerification
        ? "Verification runner credentials are unavailable"
        : "Native publication runner credentials are unavailable",
    );
  return {
    channels: VERIFICATION_CHANNEL,
    processes: [
      runtimeVerificationProcess({
        forgeURL,
        runnerUUID: creds.runnerUUID,
        runnerToken: creds.runnerToken,
        runnerLabel: isVerification ? "kabiro-verification" : "kabiro-publication",
        handle: creds.jobHandle,
        ...(isPublication && row.isolatedOwnerID && creds.version
          ? {
              publication: {
                id: row.isolatedOwnerID,
                version: creds.version,
                credentialURL: substrateKabiroURL(
                  `/internal/releases/${row.isolatedOwnerID}/credentials`,
                  row.spec,
                ),
                credentialToken: runtimePublicationToken(secret, row.isolatedOwnerID),
                registryURL: forgeURL,
              },
            }
          : {}),
      }),
    ],
    sourceWorkspaceID: row.id,
    branch: undefined,
  };
}

async function buildWorkloadIn(
  tx: DbExecutor,
  secret: string,
  row: AttemptRecord,
): Promise<WorkloadResult> {
  const { spec } = row;
  if (row.workspaceID) {
    const parsedContract = systemContract.safeParse(spec.systemContract);
    const appAssignment = parsedContract.success
      ? buildDeclaredAppAssignment(parsedContract.data, spec, row.id)
      : undefined;
    return {
      channels: [
        { name: "ide", kind: "ide", target: "", healthPath: "" },
        ...(appAssignment?.channels ?? []),
        AGENT_CHANNEL,
      ],
      processes: [
        ...(appAssignment?.processes ?? []),
        {
          ...(await workspaceAgentConfigIn(tx, row, secret)),
          ...(!row.changeID ? { autoStart: false } : {}),
        },
      ],
      sourceWorkspaceID: row.workspaceID,
      branch: spec.branch ?? undefined,
    };
  }
  if (row.isolatedKind === "staging" && row.isolatedOwnerID) {
    const parsedContract = systemContract.safeParse(spec.systemContract);
    const appSpec = parsedContract.success
      ? buildDeclaredAppAssignment(parsedContract.data, spec, row.id)
      : { channels: VERIFICATION_CHANNEL, processes: [] };
    return { ...appSpec, sourceWorkspaceID: row.id, branch: undefined };
  }
  return buildRunnerWorkloadIn(tx, secret, row);
}

const fullAssignment = (
  row: AttemptRecord,
  actorTemplatePath: string,
  workload: WorkloadResult,
  repositoryURL: string,
  paths: { workspaceFolder: string; connectorStateDir: string },
) => ({
  version: 1 as const,
  runtimeAttemptId: row.id,
  generation: row.generation,
  controlUrl: row.spec.connectorURL,
  environmentVersion: Number(row.spec.environment?.version ?? 0),
  workspaceFolder: paths.workspaceFolder,
  repositoryUrl: repositoryURL,
  repositoryIdentity: row.projectID,
  revision: row.revision,
  actorTemplatePath,
  connectorStateDir: paths.connectorStateDir,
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
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
      ...(p.autoStart === false ? { autoStart: false } : {}),
    };
  }),
});

export async function resolveActorEnvironmentEntryIn(
  tx: DbExecutor,
  secret: string,
  projectID: string,
  actorUID: string,
  container: string,
) {
  const row = await loadLiveAttemptByActorIn(tx, projectID, actorUID, true);
  if (!row?.spec.environment) return { ok: false as const, status: 404 as const };
  if (!row.spec.connectorURL)
    throw new CommandError("forbidden", "Native runtime configuration is missing");
  const projectTemplate = parseFrozenTemplate(row.spec.projectTemplate);
  if (!projectTemplate)
    throw new CommandError("forbidden", "Native Project ActorTemplate is invalid");
  if (!projectTemplate.template.containers.some((e) => e.name === container))
    return { ok: false as const, status: 403 as const };
  const isWork = container === "work";
  const base = {
    ok: true as const,
    attemptID: row.id,
    projectID: row.projectID,
    generation: row.generation,
    verification: row.isolatedKind === "verification",
    environmentPayload: row.spec.environment,
  };
  if (!isWork) {
    return {
      ...base,
      assignment: {
        version: 1 as const,
        runtimeAttemptId: row.id,
        generation: row.generation,
        controlUrl: row.spec.connectorURL,
        environmentVersion: Number(row.spec.environment.version),
      },
    };
  }
  const workload = await buildWorkloadIn(tx, secret, row);
  return {
    ...base,
    assignment: fullAssignment(
      row,
      projectTemplate.frozen.path,
      workload,
      buildRuntimeSourceURL(row.spec.connectorURL, row.id),
      {
        workspaceFolder: `${substrateProjectSource(projectTemplate.template)}/project`,
        connectorStateDir: "/tmp/kabiro-connector",
      },
    ),
    childToken: runtimeConnectorTokens(secret, row.id, row.generation).child,
  };
}

export function createRuntimeBootstrapEndpoint(database: Database, secret: string) {
  return async (request: Request): Promise<Response> => {
    const auth = parseActorAuthHeaders(request, (pid) =>
      runtimeProjectParentBootstrapToken(secret, pid),
    );
    if (!auth) return noStoreText("Unauthorized", 401);
    return database.db
      .transaction(async (tx) => {
        const row = await loadLiveAttemptByActorIn(tx, auth.projectID, auth.actorUID, false);
        if (!row) return noStoreText("Not found", 404);
        if (!row.spec.connectorURL)
          throw new CommandError("forbidden", "Native runtime configuration is missing");
        const projectTemplate = parseFrozenTemplate(row.spec.projectTemplate);
        if (!projectTemplate)
          throw new CommandError("forbidden", "Native Project ActorTemplate is invalid");
        const workload = await buildWorkloadIn(tx, secret, row);
        const repositoryURL = buildRuntimeSourceURL(row.spec.connectorURL, row.id);
        return json(
          {
            attemptId: row.id,
            generation: row.generation,
            parentToken: runtimeConnectorTokens(secret, row.id, row.generation).parent,
            assignment: fullAssignment(row, projectTemplate.frozen.path, workload, repositoryURL, {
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
              path: projectTemplate.frozen.path,
              sha256: projectTemplate.frozen.sha256,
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
