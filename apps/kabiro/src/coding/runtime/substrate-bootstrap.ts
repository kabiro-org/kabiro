import { sql as expression } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import type { WorkspaceSpec } from "#db/schema";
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
import { substrateProjectSource } from "#runtime-kubernetes/substrate-project-template";
import { activeRuns, timingSafeEqualString } from "../../agents/active-runs";
import {
  codingReasoningIn,
  modelEnvironment,
  resolveRoleModelConnection,
} from "../../agents/models/api";
import { json } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { ephemeralActors } from "./substrate";
import {
  buildDeclaredAppAssignment,
  buildRuntimeSourceURL,
  parseVerifiedProjectTemplate,
  type SubstrateAssignmentChannel,
  type SubstrateAssignmentProcess,
  VERIFICATION_CHANNEL,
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
};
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

async function workspaceAgentConfigIn(tx: DbExecutor, row: ActorAssignmentRecord, secret: string) {
  const activeRun = row.ticketID ? activeRuns.byTicket(row.ticketID) : undefined;
  let admittedProvider: ModelProvider | null = null;
  if (activeRun?.modelConnection) {
    const [conn] = await tx.execute<{ provider: ModelProvider }>(expression`
      SELECT provider FROM kabiro.model_connection
      WHERE id = ${activeRun.modelConnection.connectionID}::uuid
        AND version = ${activeRun.modelConnection.version}
      LIMIT 1`);
    admittedProvider = conn?.provider ?? null;
  }
  const fallback =
    activeRun?.modelId && admittedProvider
      ? undefined
      : await Promise.all([resolveRoleModelConnection(tx, "build"), codingReasoningIn(tx)]).then(
          ([r, reasoningEffort]) => ({
            modelID: r.defaultModelId ?? undefined,
            provider: r.provider ?? ("openai" as ModelProvider),
            reasoningEffort,
          }),
        );
  const modelID =
    activeRun?.modelId ??
    fallback?.modelID ??
    (process.env["KABIRO_AGENT_MODEL_ID"]?.trim() || "kabiro-coding-model");
  const reasoningEffort = activeRun?.codingReasoning ?? fallback?.reasoningEffort;
  return runtimeAgentProcess({
    modelBaseURL: substrateKabiroURL(`/internal/model/${row.id}/v1`, row.spec),
    modelToken: runtimeModelToken(secret, row.id, 1),
    browserURL: substrateKabiroURL(`/internal/build-browser/${row.id}`, row.spec),
    browserToken: runtimeBuildBrowserToken(secret, row.id, 1),
    modelID,
    modelIDs: activeRun?.modelId || fallback?.modelID ? [modelID] : modelEnvironment().models,
    provider: admittedProvider ?? fallback?.provider ?? "openai",
    ...(reasoningEffort ? { reasoningEffort } : {}),
  });
}

async function buildWorkloadIn(
  tx: DbExecutor,
  secret: string,
  row: ActorAssignmentRecord,
): Promise<WorkloadResult> {
  const { spec } = row;
  if (row.kind === "personal" || row.kind === "ticket") {
    const parsed = systemContract.safeParse(spec.systemContract);
    const appSpec = parsed.success ? buildDeclaredAppAssignment(parsed.data, spec, row.id) : null;
    return {
      channels: [
        { name: "ide", kind: "ide", target: "", healthPath: "" },
        ...(appSpec?.channels ?? []),
        AGENT_CHANNEL,
      ],
      processes: [
        ...(appSpec?.processes ?? []),
        {
          ...(await workspaceAgentConfigIn(tx, row, secret)),
          ...(row.kind === "personal" ? { autoStart: false } : {}),
        },
      ],
      sourceWorkspaceID: row.id,
      branch: spec.branch ?? row.branch ?? undefined,
    };
  }
  if (row.kind === "staging") {
    const parsed = systemContract.safeParse(spec.systemContract);
    return {
      ...(parsed.success
        ? buildDeclaredAppAssignment(parsed.data, spec, row.id)
        : { channels: VERIFICATION_CHANNEL, processes: [] }),
      sourceWorkspaceID: row.id,
      branch: undefined,
    };
  }
  const forgeURL = new URL(substrateRepositoryCloneURL(row.repository, spec)).origin;
  const isVerification = row.kind === "verification";
  const [creds] = isVerification
    ? await tx.execute<{
        runnerUUID: string;
        runnerToken: string;
        jobHandle: string;
        version?: string;
      }>(expression`
        SELECT runner_uuid AS "runnerUUID", runner_token AS "runnerToken", runner_job_handle AS "jobHandle"
        FROM kabiro.verification WHERE id = ${row.id} AND state IN ('pending', 'runner-starting', 'running')`)
    : await tx.execute<{
        runnerUUID: string;
        runnerToken: string;
        jobHandle: string;
        version: string;
      }>(expression`
        SELECT runner_uuid AS "runnerUUID", runner_token AS "runnerToken", job_handle AS "jobHandle", version
        FROM kabiro.project_release WHERE id = ${row.id} AND state = 'running' AND ended_at IS NULL`);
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
        ...(!isVerification && creds.version
          ? {
              publication: {
                id: row.id,
                version: creds.version,
                credentialURL: substrateKabiroURL(`/internal/releases/${row.id}/credentials`, spec),
                credentialToken: runtimePublicationToken(secret, row.id),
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

async function resolveActorRecordIn(
  tx: DbExecutor,
  projectID: string,
  actorUID: string,
  requireEnv: boolean,
): Promise<ActorAssignmentRecord | null> {
  const [ws] = await tx.execute<ActorAssignmentRecord>(expression`
    SELECT w.id, w.project_id AS "projectID", w.kind, w.ticket_id AS "ticketID",
      w.branch, w.revision, p.repository_url AS repository, w.spec
    FROM kabiro.workspace w JOIN kabiro.project p ON p.id = w.project_id
    WHERE w.project_id = ${projectID}
      AND w.actor_uid = ${actorUID}
      AND w.state IN ('starting', 'ready')
      AND w.spec IS NOT NULL
      AND (${!requireEnv} OR NULLIF(w.spec->'environment', 'null'::jsonb) IS NOT NULL)
    LIMIT 1`);
  if (ws) return ws;
  const ephemeral = ephemeralActors.findByActorUID(projectID, actorUID);
  if (!ephemeral || (requireEnv && !ephemeral.spec.environment)) return null;
  return {
    id: ephemeral.id,
    projectID: ephemeral.projectID,
    kind: ephemeral.kind,
    ticketID: null,
    branch: null,
    revision: ephemeral.revision,
    repository: ephemeral.repository,
    spec: ephemeral.spec,
  };
}

async function buildActorAssignmentIn(
  tx: DbExecutor,
  secret: string,
  input: { projectID: string; actorUID: string; role: "parent" | "container"; container?: string },
) {
  const row = await resolveActorRecordIn(
    tx,
    input.projectID,
    input.actorUID,
    input.role === "container",
  );
  if (!row?.spec || (input.role === "container" && !row.spec.environment))
    return { ok: false as const, status: 404 as const };
  if (!row.spec.connectorURL)
    throw new CommandError("forbidden", "Native runtime configuration is missing");
  const rawTpl = row.spec.projectTemplate;
  let template: ReturnType<typeof parseVerifiedProjectTemplate>;
  try {
    if (
      !rawTpl ||
      typeof rawTpl.path !== "string" ||
      typeof rawTpl.content !== "string" ||
      typeof rawTpl.sha256 !== "string"
    )
      throw new Error();
    template = parseVerifiedProjectTemplate(rawTpl);
  } catch {
    throw new CommandError("forbidden", "Native Project ActorTemplate is invalid");
  }
  if (input.role === "container" && !template.containers.some((e) => e.name === input.container))
    return { ok: false as const, status: 403 as const };
  const baseAssignment = {
    version: 1 as const,
    runtimeAttemptId: row.id,
    generation: 1,
    controlUrl: row.spec.connectorURL,
    environmentVersion: Number(row.spec.environment?.version ?? 0),
  };
  if (input.role === "container" && input.container !== "work")
    return { ok: true as const, row, assignment: baseAssignment };
  const workload = await buildWorkloadIn(tx, secret, row);
  const repositoryURL = buildRuntimeSourceURL(row.spec.connectorURL, row.id);
  return {
    ok: true as const,
    row,
    workload,
    repositoryURL,
    tokens: runtimeConnectorTokens(secret, row.id, 1),
    assignment: {
      ...baseAssignment,
      workspaceFolder:
        input.role === "parent"
          ? "/var/lib/kabiro/source/project"
          : `${substrateProjectSource(template)}/project`,
      repositoryUrl: repositoryURL,
      repositoryIdentity: row.projectID,
      revision: row.revision,
      actorTemplatePath: rawTpl.path,
      connectorStateDir:
        input.role === "parent" ? "/var/lib/kabiro/control" : "/tmp/kabiro-connector",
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

export async function resolveActorEnvironmentEntryIn(
  tx: DbExecutor,
  secret: string,
  projectID: string,
  actorUID: string,
  container: string,
) {
  const built = await buildActorAssignmentIn(tx, secret, {
    projectID,
    actorUID,
    role: "container",
    container,
  });
  if (!built.ok) return built;
  const { row } = built;
  if (!row.spec.environment) return { ok: false as const, status: 403 as const };
  return {
    ok: true as const,
    attemptID: row.id,
    projectID: row.projectID,
    generation: 1,
    verification: row.kind === "verification",
    environmentPayload: row.spec.environment,
    assignment: built.assignment,
    ...(built.tokens ? { childToken: built.tokens.child } : {}),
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
        const built = await buildActorAssignmentIn(tx, secret, {
          projectID: auth.projectID,
          actorUID: auth.actorUID,
          role: "parent",
        });
        if (!built.ok) return noStoreText("Not found", built.status);
        const { row, workload, repositoryURL, tokens, assignment } = built;
        if (!tokens || !workload) return noStoreText("Not found", 403);
        return json(
          {
            attemptId: row.id,
            generation: 1,
            parentToken: tokens.parent,
            assignment,
            source: {
              workspaceId: workload.sourceWorkspaceID,
              projectId: row.projectID,
              revision: row.revision,
              ...(workload.branch !== undefined ? { branch: workload.branch } : {}),
              repositoryUrl: repositoryURL,
              originUrl: repositoryURL,
              ...(row.kind === "staging" || row.kind === "verification" ? { shallow: true } : {}),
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
