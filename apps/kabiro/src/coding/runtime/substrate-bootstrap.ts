import { createHash, timingSafeEqual } from "node:crypto";
import { and, asc, eq, sql as expression, gt, inArray, isNotNull, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, modelSettings, runtimeAttempt } from "#db/schema";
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
  parseSubstrateProjectTemplate,
  substrateProjectSource,
} from "#runtime-kubernetes/substrate-project-template";
import { modelEnvironment } from "../../agents/models/api";
import { json } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { runtimeSourceCapability } from "./git-http";
import {
  buildDeclaredAppAssignment,
  type SubstrateAssignmentChannel,
  type SubstrateAssignmentProcess,
  VERIFICATION_CHANNEL,
} from "./substrate-configuration";
import {
  latestWorkspaceAttemptWhere,
  liveNativeActorWhere,
  substrateRetainedSourceIn,
  substrateRuntimePrincipalIn,
  substrateWorkspaceGrantIn,
} from "./substrate-grant";
import {
  substrateIsolatedAuthorityIn,
  substrateIsolatedGrantIn,
  substrateIsolatedPrincipalIn,
} from "./substrate-isolated-grant";
import {
  substrateVerificationAuthorityIn,
  substrateVerificationGrantIn,
  substrateVerificationPrincipalIn,
} from "./substrate-verification-grant";

type Database = ReturnType<typeof createDatabase>;

const uuidSchema = z.uuid();

const frozenTemplateSchema = z.object({
  path: z.string().min(1),
  content: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

const provisionConfigSchema = z
  .object({
    connectorURL: z.url(),
    publicOrigin: z.url().optional(),
    egressHosts: z.array(z.string()).default([]),
  })
  .loose();

const stagingDeclarationSchema = z.object({
  actorTemplatePath: z.string(),
  channels: z.array(
    z.object({
      name: z.string(),
      kind: z.string(),
      target: z.string(),
      healthPath: z.string(),
    }),
  ),
  processes: z.array(
    z.object({
      name: z.string(),
      label: z.string(),
      command: z.array(z.string()),
    }),
  ),
});

type DynamicRuntimeAssignment = {
  version: 1;
  runtimeAttemptId: string;
  generation: number;
  workspaceFolder?: string;
  remoteWorkspaceFolder?: string;
  repositoryUrl?: string;
  repositoryIdentity?: string;
  preserveWorkspace?: boolean;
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
  }>;
  environmentVersion: number;
};

type DynamicRuntimeSource = {
  workspaceId: string;
  projectId: string;
  revision: string;
  repositoryUrl: string;
  originUrl: string;
  branch?: string;
};

type DynamicRuntimeBootstrapResponse = {
  attemptId: string;
  generation: number;
  parentToken: string;
  assignment: DynamicRuntimeAssignment;
  source: DynamicRuntimeSource;
  projectTemplate?: { path: string; sha256: string };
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

const unauthorizedResponse = () =>
  new Response("Unauthorized", { status: 401, headers: { "cache-control": "no-store" } });
const forbiddenResponse = () =>
  new Response("Forbidden", { status: 403, headers: { "cache-control": "no-store" } });
const notFoundResponse = () =>
  new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
const unavailableResponse = () =>
  json({ error: "Runtime bootstrap is unavailable" }, 503, { "cache-control": "no-store" });

function cleanProcesses(processes: readonly SubstrateAssignmentProcess[]) {
  return processes.map((proc) => {
    const cleanEnv = proc.env
      ? Object.fromEntries(
          Object.entries(proc.env).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : undefined;
    return {
      name: proc.name,
      ...(proc.label !== undefined ? { label: proc.label } : {}),
      command: [...proc.command],
      ...(cleanEnv && Object.keys(cleanEnv).length > 0 ? { env: cleanEnv } : {}),
    };
  });
}

function parseVerifiedTemplate(raw: unknown) {
  const parsed = frozenTemplateSchema.safeParse(raw);
  if (!parsed.success) return null;
  if (createHash("sha256").update(parsed.data.content).digest("hex") !== parsed.data.sha256)
    return null;
  try {
    return {
      frozen: parsed.data,
      template: parseSubstrateProjectTemplate(parsed.data.content),
    };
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
    ? await drizzleTransaction(sql)
        .select({
          modelID: expression<string | null>`${agentTurn.authority}->>'modelId'`,
          provider: expression<ModelProvider | null>`${modelSettings.settings}->>'provider'`,
          reasoningEffort: expression<
            "medium" | "high" | "xhigh" | "max" | null
          >`${agentTurn.authority}->>'codingReasoning'`,
        })
        .from(agentTurn)
        .leftJoin(
          modelSettings,
          and(
            eq(modelSettings.scopeType, "connection"),
            expression`${modelSettings.connectionId}::text=${agentTurn.authority}->'modelConnection'->>'connectionID'`,
            expression`${modelSettings.connectionVersion}::text=${agentTurn.authority}->'modelConnection'->>'version'`,
          ),
        )
        .where(eq(agentTurn.changeId, changeID))
        .orderBy(asc(agentTurn.createdAt), asc(agentTurn.id))
        .limit(1)
    : [];
  const defaultAgentModelID = process.env["KABIRO_AGENT_MODEL_ID"]?.trim() || "kabiro-coding-model";
  const modelID = admitted?.modelID ?? defaultAgentModelID;
  return {
    modelBaseURL: substrateKabiroURL(`/internal/model/${attemptID}/v1`, binding),
    modelToken: runtimeModelToken(secret, attemptID, generation),
    modelID,
    modelIDs: admitted ? [modelID] : modelEnvironment().models,
    provider: admitted?.provider ?? "openai",
    ...(admitted?.reasoningEffort ? { reasoningEffort: admitted.reasoningEffort } : {}),
    browserURL: substrateKabiroURL(`/internal/build-browser/${attemptID}`, binding),
    browserToken: runtimeBuildBrowserToken(secret, attemptID, generation),
  };
}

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

async function loadLiveAttemptByActorIn(
  sql: DatabaseTransaction,
  projectID: string,
  actorUID: string,
  states: readonly ("create-intended" | "starting" | "ready" | "resuming")[],
  requireEnvironmentIntent: boolean,
): Promise<AttemptRecord | undefined> {
  const db = drizzleTransaction(sql);
  const attempt = alias(runtimeAttempt, "attempt");
  const [row] = await db
    .select({
      id: attempt.id,
      projectID: attempt.projectId,
      workspaceID: attempt.workspaceId,
      changeID: attempt.changeId,
      verificationID: attempt.verificationId,
      isolatedKind: attempt.isolatedKind,
      isolatedOwnerID: attempt.isolatedOwnerId,
      generation: attempt.generation,
      revision: attempt.revision,
      state: attempt.state,
      createdBy: attempt.createdBy,
      sourceOnlyStart: expression<boolean>`COALESCE((${attempt.meta}->>'sourceOnlyStart')::boolean, false)`,
      provisionIntent: expression<Record<string, unknown> | null>`${attempt.provisionIntent}`,
      environmentPayload: expression<Record<
        string,
        unknown
      > | null>`NULLIF(${attempt.meta}->'environmentIntent', 'null'::jsonb)`,
    })
    .from(attempt)
    .where(
      and(
        eq(attempt.projectId, projectID),
        eq(attempt.actorUid, actorUID),
        isNull(attempt.deletedAt),
        inArray(attempt.state, [...states]),
        liveNativeActorWhere(attempt),
        isNotNull(attempt.provisionIntent),
        latestWorkspaceAttemptWhere(attempt),
        ...(requireEnvironmentIntent
          ? [expression`NULLIF(${attempt.meta}->'environmentIntent', 'null'::jsonb) IS NOT NULL`]
          : []),
      ),
    )
    .for("share", { of: attempt })
    .limit(1);
  if (!row?.provisionIntent) return undefined;
  return { ...row, provisionIntent: row.provisionIntent };
}

type WorkloadResult = {
  channels: SubstrateAssignmentChannel[];
  processes: SubstrateAssignmentProcess[];
  sourceWorkspaceID: string;
  branch: string | undefined;
  actorTemplatePath: string;
  config: z.infer<typeof provisionConfigSchema>;
  environmentVersion: number;
  projectTemplate: NonNullable<ReturnType<typeof parseVerifiedTemplate>>;
};

type WorkloadBase = Pick<
  WorkloadResult,
  "actorTemplatePath" | "config" | "environmentVersion" | "projectTemplate"
>;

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
    const principal =
      row.state === "starting" || row.state === "ready"
        ? await substrateRuntimePrincipalIn(sql, row.id, true)
        : row.createdBy;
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

async function buildVerificationWorkloadIn(
  sql: DatabaseTransaction,
  row: AttemptRecord & { verificationID: string },
  base: WorkloadBase,
): Promise<WorkloadResult> {
  const db = drizzleTransaction(sql);
  const newer = alias(runtimeAttempt, "newer");
  const [hasNewer] = await db
    .select({ id: newer.id })
    .from(newer)
    .where(
      and(
        eq(newer.verificationId, row.verificationID),
        eq(newer.isolatedKind, "verification"),
        gt(newer.generation, row.generation),
      ),
    )
    .limit(1);
  if (hasNewer) throw new CommandError("forbidden", "Verification attempt is superseded");
  const principal =
    row.state === "starting" || row.state === "ready"
      ? await substrateVerificationPrincipalIn(sql, row.id)
      : row.createdBy;
  const scope = await substrateVerificationAuthorityIn(
    sql,
    row.projectID,
    row.verificationID,
    principal,
    row.id,
  );
  await substrateVerificationGrantIn(sql, row.projectID, row.verificationID, row.id, principal);
  const forgeURL = new URL(substrateRepositoryCloneURL(scope.repository, base.config)).origin;
  return {
    ...base,
    channels: VERIFICATION_CHANNEL,
    processes: [
      runtimeVerificationProcess({
        forgeURL,
        runnerUUID: scope.runnerUUID,
        runnerToken: scope.runnerToken,
        runnerLabel: "kabiro-verification",
        handle: scope.jobHandle,
      }),
    ],
    sourceWorkspaceID: row.id,
    branch: undefined,
  };
}

function buildStagingProcesses(
  intent: Record<string, unknown>,
  config: z.infer<typeof provisionConfigSchema>,
  attemptID: string,
): { channels: SubstrateAssignmentChannel[]; processes: SubstrateAssignmentProcess[] } {
  const parsedContract = systemContract.safeParse(intent["systemContract"]);
  if (parsedContract.success)
    return buildDeclaredAppAssignment(parsedContract.data, config, attemptID);
  const parsedDecl = stagingDeclarationSchema.safeParse(intent["declaration"]);
  if (!parsedDecl.success) return { channels: VERIFICATION_CHANNEL, processes: [] };
  const publicOriginURL = new URL(
    config.publicOrigin ?? `https://${new URL(config.connectorURL).host}`,
  );
  const origins = Object.fromEntries(
    parsedDecl.data.channels.map((ch) => [
      new URL(ch.target).port,
      appRuntimeOrigin(publicOriginURL.origin, attemptID, ch.name),
    ]),
  );
  const env = {
    KABIRO_APP_ORIGINS: JSON.stringify(origins),
    __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: `.runtime.${publicOriginURL.hostname}`,
  };
  return {
    channels: parsedDecl.data.channels,
    processes: parsedDecl.data.processes.map((proc) => ({ ...proc, env })),
  };
}

async function buildIsolatedWorkloadIn(
  sql: DatabaseTransaction,
  secret: string,
  row: AttemptRecord & { isolatedKind: "staging" | "publication"; isolatedOwnerID: string },
  base: WorkloadBase,
): Promise<WorkloadResult> {
  const db = drizzleTransaction(sql);
  const newer = alias(runtimeAttempt, "newer");
  const [hasNewer] = await db
    .select({ id: newer.id })
    .from(newer)
    .where(
      and(
        eq(newer.isolatedOwnerId, row.isolatedOwnerID),
        eq(newer.isolatedKind, row.isolatedKind),
        gt(newer.generation, row.generation),
      ),
    )
    .limit(1);
  if (hasNewer) throw new CommandError("forbidden", "Isolated attempt is superseded");
  const promotionID =
    typeof row.provisionIntent["promotionID"] === "string"
      ? row.provisionIntent["promotionID"]
      : null;
  const owner = {
    isolatedKind: row.isolatedKind,
    isolatedID: row.isolatedOwnerID,
    promotionID,
  };
  const principal =
    row.state === "starting" || row.state === "ready"
      ? await substrateIsolatedPrincipalIn(sql, row.id)
      : row.createdBy;
  const scope = await substrateIsolatedAuthorityIn(sql, row.projectID, owner, principal, row.id);
  await substrateIsolatedGrantIn(sql, row.projectID, owner, row.id, principal);

  if (row.isolatedKind === "staging") {
    return {
      ...base,
      ...buildStagingProcesses(row.provisionIntent, base.config, row.id),
      sourceWorkspaceID: row.id,
      branch: undefined,
    };
  }

  const forgeURL = new URL(substrateRepositoryCloneURL(scope.repository, base.config)).origin;
  if (!scope.runnerUUID || !scope.runnerToken || !scope.jobHandle || !scope.version)
    throw new CommandError("forbidden", "Native publication runner credentials are unavailable");
  return {
    ...base,
    channels: VERIFICATION_CHANNEL,
    processes: [
      runtimeVerificationProcess({
        forgeURL,
        runnerUUID: scope.runnerUUID,
        runnerToken: scope.runnerToken,
        runnerLabel: "kabiro-publication",
        handle: scope.jobHandle,
        publication: {
          id: row.isolatedOwnerID,
          version: scope.version,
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

async function authorizeAndBuildWorkloadIn(
  database: Database,
  sql: DatabaseTransaction,
  secret: string,
  row: AttemptRecord,
): Promise<WorkloadResult> {
  const intent = row.provisionIntent;
  const config = provisionConfigSchema.parse(intent["configuration"]);
  const projectTemplate = parseVerifiedTemplate(intent["projectTemplate"]);
  if (!projectTemplate)
    throw new CommandError("forbidden", "Native Project ActorTemplate is invalid");
  const actorTemplatePath =
    typeof intent["actorTemplatePath"] === "string"
      ? intent["actorTemplatePath"]
      : projectTemplate.frozen.path;
  const envFromIntent =
    intent["environment"] && typeof intent["environment"] === "object"
      ? (intent["environment"] as Record<string, unknown>)["version"]
      : undefined;
  const environmentVersion = Number(row.environmentPayload?.["version"] ?? envFromIntent ?? 0);
  if (!Number.isInteger(environmentVersion) || environmentVersion < 0)
    throw new CommandError("forbidden", "Runtime environment version is invalid");
  const base: WorkloadBase = {
    actorTemplatePath,
    config,
    environmentVersion,
    projectTemplate,
  };

  if (row.workspaceID)
    return buildWorkspaceWorkloadIn(
      database,
      sql,
      secret,
      { ...row, workspaceID: row.workspaceID },
      base,
    );
  if (row.isolatedKind === "verification" && row.verificationID)
    return buildVerificationWorkloadIn(sql, { ...row, verificationID: row.verificationID }, base);
  if (
    (row.isolatedKind === "staging" || row.isolatedKind === "publication") &&
    row.isolatedOwnerID
  ) {
    return buildIsolatedWorkloadIn(
      sql,
      secret,
      { ...row, isolatedKind: row.isolatedKind, isolatedOwnerID: row.isolatedOwnerID },
      base,
    );
  }
  throw new CommandError("forbidden", "Native runtime attempt owner is invalid");
}

function buildRepositoryURL(connectorURL: string, attemptID: string) {
  const parsed = new URL(connectorURL);
  const scheme = parsed.protocol === "ws:" ? "http:" : "https:";
  return new URL(
    `/internal/runtime-source/${attemptID}/${runtimeSourceCapability(attemptID)}`,
    `${scheme}//${parsed.host}`,
  ).href;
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
  if (!workload.projectTemplate.template.containers.some((entry) => entry.name === container)) {
    return { ok: false, status: 403 };
  }

  const tokens = runtimeConnectorTokens(secret, row.id, row.generation);
  const isWork = container === "work";
  const workCheckout = `${substrateProjectSource(workload.projectTemplate.template)}/project`;
  const repositoryURL = buildRepositoryURL(workload.config.connectorURL, row.id);

  const assignment: DynamicRuntimeAssignment = isWork
    ? {
        version: 1,
        runtimeAttemptId: row.id,
        generation: row.generation,
        workspaceFolder: workCheckout,
        remoteWorkspaceFolder: workCheckout,
        repositoryUrl: repositoryURL,
        repositoryIdentity: row.projectID,
        preserveWorkspace: true,
        revision: row.revision,
        actorTemplatePath: workload.actorTemplatePath,
        controlUrl: workload.config.connectorURL,
        connectorStateDir: "/tmp/kabiro-connector",
        channels: workload.channels,
        processes: cleanProcesses(workload.processes),
        environmentVersion: workload.environmentVersion,
      }
    : {
        version: 1,
        runtimeAttemptId: row.id,
        generation: row.generation,
        controlUrl: workload.config.connectorURL,
        environmentVersion: workload.environmentVersion,
      };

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
  let expected: string;
  try {
    expected = runtimeProjectParentBootstrapToken(secret, projectID);
  } catch {
    return false;
  }
  return (
    presented.length === expected.length &&
    timingSafeEqual(Buffer.from(presented), Buffer.from(expected))
  );
}

export function createRuntimeBootstrapEndpoint(database: Database, secret: string) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET") return unauthorizedResponse();
    const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1];
    const projectID = request.headers.get("X-Kabiro-Project-ID") ?? "";
    const actorUID = request.headers.get("X-Kabiro-Runtime-Actor-UID") ?? "";
    if (
      !token ||
      !uuidSchema.safeParse(projectID).success ||
      !uuidSchema.safeParse(actorUID).success ||
      !verifyProjectParentBootstrapToken(secret, projectID, token)
    ) {
      return unauthorizedResponse();
    }

    return database.client
      .begin(async (sql) => {
        const row = await loadLiveAttemptByActorIn(
          sql,
          projectID,
          actorUID,
          ["create-intended", "starting", "ready", "resuming"],
          false,
        );
        if (!row) return notFoundResponse();

        const workload = await authorizeAndBuildWorkloadIn(database, sql, secret, row);
        const tokens = runtimeConnectorTokens(secret, row.id, row.generation);
        const repositoryURL = buildRepositoryURL(workload.config.connectorURL, row.id);
        const payload: DynamicRuntimeBootstrapResponse = {
          attemptId: row.id,
          generation: row.generation,
          parentToken: tokens.parent,
          assignment: {
            version: 1,
            runtimeAttemptId: row.id,
            generation: row.generation,
            workspaceFolder: "/var/lib/kabiro/source/project",
            remoteWorkspaceFolder: "/var/lib/kabiro/source/project",
            repositoryUrl: repositoryURL,
            repositoryIdentity: row.projectID,
            preserveWorkspace: true,
            revision: row.revision,
            actorTemplatePath: workload.actorTemplatePath,
            controlUrl: workload.config.connectorURL,
            connectorStateDir: "/var/lib/kabiro/control",
            channels: workload.channels,
            processes: cleanProcesses(workload.processes),
            environmentVersion: workload.environmentVersion,
          },
          source: {
            workspaceId: workload.sourceWorkspaceID,
            projectId: row.projectID,
            revision: row.revision,
            ...(workload.branch !== undefined ? { branch: workload.branch } : {}),
            repositoryUrl: repositoryURL,
            originUrl: repositoryURL,
          },
          projectTemplate: {
            path: workload.projectTemplate.frozen.path,
            sha256: workload.projectTemplate.frozen.sha256,
          },
        };
        return json(payload, 200, { "cache-control": "no-store" });
      })
      .catch((cause) => {
        if (
          cause instanceof CommandError &&
          ["forbidden", "not-found", "conflict", "invalid"].includes(cause.code)
        ) {
          return forbiddenResponse();
        }
        return unavailableResponse();
      });
  };
}
