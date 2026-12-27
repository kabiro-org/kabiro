import { and, eq, sql as expression, inArray, isNotNull, isNull } from "drizzle-orm";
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
import type { EnvironmentBundle } from "#domain/project";
import {
  runtimeBuildBrowserToken,
  runtimeConnectorToken,
  runtimeModelToken,
  runtimeProjectEntryToken,
  runtimePublicationToken,
} from "#domain/runtime";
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
import { forgeActorOrigin, kabiroCallbackURL } from "./app-headers";
import { isForbiddenTransportVar } from "./substrate-project-template";
import {
  buildDeclaredAppAssignment,
  buildRuntimeSourceURL,
  parseSpecSystemContract,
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
type StoredTemplateShape = {
  containers?: Array<{
    name?: string;
    volumeMounts?: Array<{ name?: string; mountPath?: string }>;
  }>;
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
// Go runtime-connector uses the empty "ide" channel marker to enable SSH, LSP, and terminal capabilities.
const INTERACTIVE_CAPABILITY_CHANNEL: SubstrateAssignmentChannel = {
  name: "ide",
  kind: "ide",
  target: "",
  healthPath: "",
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

async function workspaceAgentConfigIn(tx: DbExecutor, row: ActorAssignmentRecord, secret: string) {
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
    modelBaseURL: kabiroCallbackURL(row.spec, `/internal/model/${row.id}/v1`),
    modelToken: runtimeModelToken(secret, row.id),
    browserURL: kabiroCallbackURL(row.spec, `/internal/build-browser/${row.id}`),
    browserToken: runtimeBuildBrowserToken(secret, row.id),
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
): Promise<{
  channels: SubstrateAssignmentChannel[];
  processes: SubstrateAssignmentProcess[];
  branch: string | undefined;
}> {
  const { spec } = row;
  if (row.kind === "personal" || row.kind === "ticket") {
    const contract = parseSpecSystemContract(spec.systemContract);
    const appSpec = contract ? buildDeclaredAppAssignment(contract, spec, row.id) : null;
    return {
      channels: [INTERACTIVE_CAPABILITY_CHANNEL, ...(appSpec?.channels ?? []), AGENT_CHANNEL],
      processes: [
        ...(appSpec?.processes ?? []),
        {
          ...(await workspaceAgentConfigIn(tx, row, secret)),
          ...(row.kind === "personal" ? { autoStart: false } : {}),
        },
      ],
      branch: spec.branch ?? row.branch ?? undefined,
    };
  }
  if (row.kind === "staging") {
    const contract = parseSpecSystemContract(spec.systemContract);
    return {
      ...(contract
        ? buildDeclaredAppAssignment(contract, spec, row.id)
        : { channels: VERIFICATION_CHANNEL, processes: [] }),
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
  if (!ws?.spec?.environment) return { ok: false as const, status: 404 as const };
  const environment = ws.spec.environment;
  const row: ActorAssignmentRecord = { ...ws, spec: ws.spec };
  if (!row.spec.connectorURL)
    throw new CommandError("forbidden", "Native runtime configuration is missing");
  const rawTpl = row.spec.projectTemplate;
  const tpl = rawTpl?.content ? (JSON.parse(rawTpl.content) as StoredTemplateShape) : null;
  if (!rawTpl?.path || !tpl?.containers)
    throw new CommandError("forbidden", "Native Project ActorTemplate is invalid");
  if (!tpl.containers.some((e) => e.name === container))
    return { ok: false as const, status: 403 as const };
  const baseAssignment = {
    version: 1 as const,
    runtimeAttemptId: row.id,
    generation: 1, // Required >= 1 by Go runtime-connector Assignment.Validate()
    controlUrl: row.spec.connectorURL,
    environmentVersion: Number(environment.version ?? 0),
  };
  if (container !== "work")
    return {
      ok: true as const,
      verification: row.kind === "verification",
      environmentPayload: environment,
      assignment: baseAssignment,
    };
  const sourceMount = tpl.containers
    .find((c) => c.name === "work")
    ?.volumeMounts?.find((m) => m.name === "source")?.mountPath;
  if (!sourceMount)
    throw new CommandError("forbidden", "The native work Source mount is unavailable");
  const workload = await buildWorkloadIn(tx, secret, row);
  const repositoryURL = buildRuntimeSourceURL(row.spec.connectorURL, row.id);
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
      ...(row.kind === "staging" || row.kind === "verification" ? { shallow: true } : {}),
    },
    assignment: {
      ...baseAssignment,
      workspaceFolder: `${sourceMount}/project`,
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
