import { and, eq, inArray, isNotNull, isNull, sql as expression } from "drizzle-orm";
import { z } from "zod";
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
import type { EnvironmentBundle, ProjectEnvironment } from "#domain/project";
import {
  runtimeBuildBrowserToken,
  runtimeConnectorToken,
  runtimeModelToken,
  runtimeProjectEntryToken,
  runtimePublicationToken,
  substrateKabiroURL,
  substrateRepositoryCloneURL,
} from "#domain/runtime";
import { systemContract } from "#domain/system-contract";
import { activeRuns, timingSafeEqualString } from "../../agents/active-runs";
import {
  codingReasoningIn,
  modelEnvironment,
  resolveRoleModelConnection,
} from "../../agents/models/api";
import { json } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { type EnvironmentSecrets, emptyEnvironment } from "../environments/openbao";
import { runtimeAgentProcess, runtimeVerificationProcess } from "./agent-process";
import { isForbiddenTransportVar, substrateProjectSource } from "./substrate-project-template";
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
  verification: boolean,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ version: number; selected: EnvironmentBundle } | null> {
  const secretKey = typeof payload["secretKey"] === "string" ? payload["secretKey"] : null;
  const rawEnv = payload["environment"];
  const env: ProjectEnvironment | null =
    rawEnv === "development" || rawEnv === "main-preview" ? rawEnv : null;
  const version = Number(payload["version"]);
  const filter = (b: EnvironmentBundle): EnvironmentBundle => ({
    variables: b.variables.filter((v) => v.runtime && (!verification || v.verification)),
  });
  if (!secretKey) return { version, selected: filter(emptyEnvironment) };
  if (!env) return null;
  const stored = await secrets.read(secretKey, signal);
  return stored ? { version, selected: filter(stored.bundle) } : null;
}

async function workspaceAgentConfigIn(tx: DbExecutor, row: ActorAssignmentRecord, secret: string) {
  const activeRun = row.ticketID ? activeRuns.byTicket(row.ticketID) : undefined;
  let admittedProvider: ModelProvider | null = null;
  if (activeRun?.modelConnection) {
    const [conn] = await tx
      .select({ provider: modelConnection.provider })
      .from(modelConnection)
      .where(eq(modelConnection.id, activeRun.modelConnection.connectionID))
      .limit(1);
    admittedProvider = (conn?.provider as ModelProvider | undefined) ?? null;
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
            inArray(verification.state, ["pending", "runner-starting", "running"]),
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
    channels: VERIFICATION_CHANNEL,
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
): Promise<ActorAssignmentRecord | null> {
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
    })
    .from(workspace)
    .innerJoin(project, eq(project.id, workspace.projectId))
    .where(
      and(
        eq(workspace.projectId, projectID),
        eq(workspace.actorUid, actorUID),
        inArray(workspace.state, ["starting", "ready"]),
        isNotNull(workspace.spec),
        expression`NULLIF(${workspace.spec}->'environment', 'null'::jsonb) IS NOT NULL`,
      ),
    )
    .limit(1);
  return ws?.spec ? { ...ws, spec: ws.spec } : null;
}

async function resolveActorBootstrapIn(
  tx: DbExecutor,
  secret: string,
  projectID: string,
  actorUID: string,
  container: string,
) {
  const row = await resolveActorRecordIn(tx, projectID, actorUID);
  if (!row?.spec?.environment) return { ok: false as const, status: 404 as const };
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
  if (!template.containers.some((e) => e.name === container))
    return { ok: false as const, status: 403 as const };
  const baseAssignment = {
    version: 1 as const,
    runtimeAttemptId: row.id,
    generation: 1,
    controlUrl: row.spec.connectorURL,
    environmentVersion: Number(row.spec.environment.version ?? 0),
  };
  if (container !== "work")
    return {
      ok: true as const,
      verification: row.kind === "verification",
      environmentPayload: row.spec.environment,
      assignment: baseAssignment,
    };
  const workload = await buildWorkloadIn(tx, secret, row);
  const repositoryURL = buildRuntimeSourceURL(row.spec.connectorURL, row.id);
  return {
    ok: true as const,
    verification: row.kind === "verification",
    environmentPayload: row.spec.environment,
    token: runtimeConnectorToken(secret, row.id, 1),
    source: {
      workspaceId: workload.sourceWorkspaceID,
      projectId: row.projectID,
      revision: row.revision,
      ...(workload.branch !== undefined ? { branch: workload.branch } : {}),
      repositoryUrl: repositoryURL,
      originUrl: repositoryURL,
      ...(row.kind === "staging" || row.kind === "verification" ? { shallow: true } : {}),
    },
    assignment: {
      ...baseAssignment,
      workspaceFolder: `${substrateProjectSource(template)}/project`,
      repositoryUrl: repositoryURL,
      repositoryIdentity: row.projectID,
      revision: row.revision,
      actorTemplatePath: rawTpl.path,
      connectorStateDir: "/tmp/kabiro-connector",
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
) {
  return async (request: Request): Promise<Response> => {
    const auth = parseActorAuthHeaders(request, (pid, container) =>
      runtimeProjectEntryToken(secret, pid, container),
    );
    if (!auth) return noStoreText("Unauthorized", 401);
    try {
      const entry = await database.db.transaction((tx) =>
        resolveActorBootstrapIn(tx, secret, auth.projectID, auth.actorUID, auth.container),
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
        ? noStoreText("Forbidden", 403)
        : json({ error: "Runtime bootstrap is unavailable" }, 503, noStore);
    }
  };
}
