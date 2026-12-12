import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, desc, eq, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { projectEnvironment, runtimeAttempt, substrateProvision } from "#db/schema";
import { runtimeConnectorTokens, runtimeProjectEntryToken } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import {
  type ComputeSize,
  computeTierResources,
  type ExecutionPolicy,
  nextOomStepUp,
  tierOomCeiling,
} from "#domain/usage";
import {
  createPersistentSubstrateControl,
  nativeRuntime,
  type SubstrateCall,
  SubstrateRPCError,
  substrateConnection,
} from "#runtime-kubernetes/substrate-control";
import {
  parseSubstrateProjectTemplate,
  type SubstrateProjectTemplate,
  SubstrateProjectTemplateError,
} from "#runtime-kubernetes/substrate-project-template";
import { reportFailure } from "../../platform/server/failure-log";
import { policyIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { runtimeSourceCapability } from "./git-http";
import { substrateResources } from "./substrate-resources";
import {
  OOM_CRASH_PATTERN,
  renderSubstrateTemplate,
  substrateBootstrapCA,
} from "./substrate-template";

export type SubstrateDatabase = ReturnType<typeof createDatabase>;
type SubstrateSQL = SubstrateDatabase["client"] | DatabaseTransaction;
type ProjectStartupConfiguration = {
  systemContract: SystemContract | null;
  actorTemplate: { path: string; content: string; sha256: string } | null;
};
export type FrozenProjectTemplate = NonNullable<ProjectStartupConfiguration["actorTemplate"]>;
export type ProjectConfigurationReader = (
  repository: string,
  revision: string,
  actorTemplatePath: string,
) => Promise<ProjectStartupConfiguration>;
export type SubstrateAssignmentChannel = {
  name: string;
  kind: string;
  target: string;
  healthPath?: string | undefined;
};
export type SubstrateAssignmentProcess = {
  name: string;
  label?: string | undefined;
  command: readonly string[];
  env?: Record<string, string | undefined> | undefined;
};

export const VERIFICATION_CHANNEL: SubstrateAssignmentChannel[] = [
  {
    name: "verification",
    kind: "verification",
    target: "http://127.0.0.1:4500",
    healthPath: "/health",
  },
];
export const isNotFoundRPC = (error: unknown): boolean =>
  error instanceof SubstrateRPCError && error.code === "NotFound";
export const boundNativeCreateRejected = (error: unknown) =>
  error instanceof SubstrateRPCError && ["AlreadyExists", "InvalidArgument"].includes(error.code);
export const applyOomStepUp = (base: ComputeSize, prior: ComputeSize | null): ComputeSize =>
  prior && prior.memoryMiB > base.memoryMiB
    ? { cpuMilli: Math.max(base.cpuMilli, prior.cpuMilli), memoryMiB: prior.memoryMiB }
    : base;
export const declaredAppName = (id: string, primaryApp: string | undefined) =>
  id === primaryApp ? "app" : `app-${id}`;
export const substrateAtespaceName = (attemptID: string, sharedAtespace?: string) =>
  sharedAtespace ?? `fa-${attemptID.replaceAll("-", "")}`;
export const buildAppChannels = (contract: SystemContract) =>
  contract.apps.map((app) => ({
    name: declaredAppName(app.id, contract.primaryApp),
    kind: "app" as const,
    target: `http://127.0.0.1:${app.port}`,
    healthPath: app.healthPath,
  }));

export function runtimePublicKabiroOrigin(value: string | undefined) {
  if (value === undefined) return null;
  const parsed = new URL(value);
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== value)
    throw new Error("Runtime App publication requires an exact HTTP(S) Kabiro origin");
  return value;
}

export function runtimeAppOrigins(
  publicKabiroOrigin: string | null,
  attemptID: string,
  contract: SystemContract,
): Record<string, string> | undefined {
  if (!publicKabiroOrigin) return undefined;
  runtimePublicKabiroOrigin(publicKabiroOrigin);
  return Object.fromEntries(
    contract.apps.map((app) => [
      String(app.port),
      appRuntimeOrigin(publicKabiroOrigin, attemptID, declaredAppName(app.id, contract.primaryApp)),
    ]),
  );
}

export function buildDeclaredAppAssignment(
  contract: SystemContract,
  config: Pick<SubstrateWorkspaceConfiguration, "publicOrigin" | "connectorURL">,
  attemptID: string,
) {
  const publicOriginURL = new URL(
    config.publicOrigin ?? `https://${new URL(config.connectorURL).host}`,
  );
  const origins = runtimeAppOrigins(publicOriginURL.origin, attemptID, contract);
  const env = origins
    ? {
        KABIRO_APP_ORIGINS: JSON.stringify(origins),
        __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: `.runtime.${publicOriginURL.hostname}`,
      }
    : undefined;
  return {
    channels: buildAppChannels(contract),
    processes: contract.apps.map((app) => ({
      name: declaredAppName(app.id, contract.primaryApp),
      label: app.label,
      command: app.command,
      ...(env ? { env } : {}),
    })),
  };
}

const installationConfiguration = z.strictObject({
  deployment: z.enum(["owned-test", "fresh-workspaces"]),
  database: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
  atespace: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
    .optional(),
  connection: substrateConnection,
  provisioner: substrateConnection,
  editorPrincipal: z.string().regex(/^user:system:serviceaccount:[a-z0-9-]+:[a-z0-9-]+$/),
  connectorURL: z.url().refine((value) => {
    const u = new URL(value);
    return (
      u.protocol === "wss:" &&
      u.hostname !== "localhost" &&
      !u.hostname.endsWith(".localhost") &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      u.pathname === "/internal/runtime-connect"
    );
  }),
  publicOrigin: z
    .url()
    .refine((v) => {
      const u = new URL(v);
      return ["http:", "https:"].includes(u.protocol) && u.origin === v;
    })
    .optional(),
  kabiroCAFile: z.string().startsWith("/").optional(),
  workloadImage: z.string().regex(/^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$/),
  resources: substrateResources.optional(),
  browserResources: substrateResources.optional(),
  profile: z.string().min(1).max(63),
  runtime: nativeRuntime,
  workerSelector: z.record(z.string(), z.string()).refine((l) => Object.keys(l).length > 0),
  egressHosts: z.array(z.string().regex(/^[a-z0-9.-]+$/)),
  openRegistryEgress: z.boolean().optional(),
});
const workspaceConfiguration = installationConfiguration.extend({ projectID: z.uuid() });

export type SubstrateInstallationConfiguration = z.infer<typeof installationConfiguration>;
export type SubstrateWorkspaceConfiguration = z.infer<typeof workspaceConfiguration>;

export function substrateInstallationConfiguration(
  input: unknown,
): SubstrateInstallationConfiguration {
  const parsed = installationConfiguration.parse(input);
  return { ...parsed, resources: parsed.resources ?? { cpuMilli: 1500, memoryMiB: 3072 } };
}
export const substrateWorkspaceConfiguration = (input: unknown) =>
  workspaceConfiguration.parse(input);

export function createSubstrateControls(
  input: SubstrateWorkspaceConfiguration,
  editorCall?: SubstrateCall,
  provisionerCall?: SubstrateCall,
) {
  const config = substrateWorkspaceConfiguration(input);
  return {
    config,
    editor: editorCall ?? createPersistentSubstrateControl(config.connection),
    owner: provisionerCall ?? createPersistentSubstrateControl(config.provisioner),
  };
}

export function retainedSubstrateConfiguration(
  desired: SubstrateWorkspaceConfiguration,
  value: unknown,
  options: { allowRevokedEgress?: boolean } = {},
) {
  const retained = workspaceConfiguration.parse(value);
  if (
    retained.projectID !== desired.projectID ||
    retained.deployment !== desired.deployment ||
    retained.database !== desired.database ||
    retained.connection.endpoint !== desired.connection.endpoint ||
    retained.connection.serverName !== desired.connection.serverName ||
    retained.provisioner.endpoint !== desired.provisioner.endpoint ||
    retained.provisioner.serverName !== desired.provisioner.serverName ||
    retained.editorPrincipal !== desired.editorPrincipal ||
    (!options.allowRevokedEgress &&
      (!retained.egressHosts.every((host) => desired.egressHosts.includes(host)) ||
        (retained.openRegistryEgress === true && desired.openRegistryEgress !== true)))
  )
    throw new Error("Native provisioning configuration differs from immutable intent");
  const selected: SubstrateWorkspaceConfiguration = {
    ...desired,
    connectorURL: retained.connectorURL,
    workloadImage: retained.workloadImage,
    profile: retained.profile,
    runtime: retained.runtime,
    workerSelector: retained.workerSelector,
    egressHosts: retained.egressHosts,
  };
  for (const key of [
    "openRegistryEgress",
    "resources",
    "browserResources",
    "atespace",
    "publicOrigin",
  ] as const) {
    if (retained[key] !== undefined) (selected as Record<string, unknown>)[key] = retained[key];
    else delete selected[key];
  }
  return selected;
}

export function applyProjectExecutionPolicy(
  base: SubstrateWorkspaceConfiguration,
  policy: Pick<ExecutionPolicy, "computeTier" | "egressHosts" | "cpuMilli" | "memoryMiB">,
  options: { applyTier?: boolean; oomStepFrom?: ComputeSize | null } = {},
): SubstrateWorkspaceConfiguration {
  const egressHosts = [...new Set([...base.egressHosts, ...policy.egressHosts])];
  let resources = base.resources;
  if (options.applyTier) {
    const tierBase =
      policy.computeTier === "small"
        ? (base.resources ?? computeTierResources("small", "workspace"))
        : computeTierResources(policy.computeTier, "workspace");
    resources = tierBase;
    if (options.oomStepFrom) {
      const tc = tierOomCeiling(policy.computeTier);
      resources = applyOomStepUp(
        tierBase,
        nextOomStepUp(options.oomStepFrom, {
          cpuMilli: policy.cpuMilli !== null ? Math.min(tc.cpuMilli, policy.cpuMilli) : tc.cpuMilli,
          memoryMiB:
            policy.memoryMiB !== null ? Math.min(tc.memoryMiB, policy.memoryMiB) : tc.memoryMiB,
        }),
      );
    }
  }
  return { ...base, egressHosts, ...(resources ? { resources } : {}) };
}

export async function previousCrashedOomResources(
  sql: SubstrateSQL,
  ownerID: string,
  kind: "workspace" | "staging" | "publication" | "verification",
): Promise<ComputeSize | null> {
  const [row] = await drizzleTransaction(sql)
    .select({
      failure: runtimeAttempt.failure,
      observation: runtimeAttempt.observation,
      resources: query<ComputeSize | null>`${substrateProvision.intent}->'configuration'->'resources'`,
    })
    .from(substrateProvision)
    .innerJoin(
      runtimeAttempt,
      kind === "workspace"
        ? and(
            eq(runtimeAttempt.workspaceId, substrateProvision.ownerId),
            eq(runtimeAttempt.generation, substrateProvision.generation),
          )
        : eq(runtimeAttempt.id, substrateProvision.runtimeAttemptId),
    )
    .where(and(eq(substrateProvision.ownerId, ownerID), eq(substrateProvision.kind, kind)))
    .orderBy(desc(substrateProvision.generation))
    .limit(1);
  if (!row?.resources?.memoryMiB || !row.resources.cpuMilli) return null;
  const obsText = row.observation ? JSON.stringify(row.observation) : "";
  return OOM_CRASH_PATTERN.test(row.failure ?? "") || OOM_CRASH_PATTERN.test(obsText)
    ? { cpuMilli: Number(row.resources.cpuMilli), memoryMiB: Number(row.resources.memoryMiB) }
    : null;
}

export const resolveProjectSubstrateConfig = async (
  sql: SubstrateSQL,
  base: SubstrateWorkspaceConfiguration,
  options: { applyTier?: boolean; oomStepFrom?: ComputeSize | null } = {},
) => applyProjectExecutionPolicy(base, (await policyIn(sql, base.projectID)).effective, options);

function parseVerifiedProjectTemplate(
  template: FrozenProjectTemplate,
  expectedPath: string,
  commandErrors: boolean,
) {
  if (
    template.path !== expectedPath ||
    createHash("sha256").update(template.content).digest("hex") !== template.sha256
  ) {
    throw commandErrors
      ? new CommandError("unavailable", "Project ActorTemplate version is unconfirmed")
      : new Error("Project ActorTemplate version is unconfirmed");
  }
  try {
    return parseSubstrateProjectTemplate(template.content);
  } catch (cause) {
    if (commandErrors && cause instanceof SubstrateProjectTemplateError)
      throw new CommandError("invalid", cause.message);
    throw cause;
  }
}

export async function loadValidatedStartupConfiguration(options: {
  prior?:
    | { intent: { systemContract: SystemContract | null; projectTemplate: FrozenProjectTemplate } }
    | undefined;
  readConfiguration: ProjectConfigurationReader | undefined;
  preloaded?: Awaited<ReturnType<ProjectConfigurationReader>> | undefined;
  repository: string;
  revision: string;
  actorTemplatePath: string;
}) {
  const { prior, readConfiguration, preloaded, repository, revision, actorTemplatePath } = options;
  let startup = prior
    ? { systemContract: prior.intent.systemContract, actorTemplate: prior.intent.projectTemplate }
    : preloaded;
  if (!startup) {
    if (!readConfiguration)
      throw new Error("Native Workspace requires the normal Project configuration reader");
    startup = await readConfiguration(repository, revision, actorTemplatePath);
  }
  if (!startup.actorTemplate)
    throw new CommandError("invalid", `Saved ${actorTemplatePath} is required for Workspace Start`);
  return {
    systemContract: startup.systemContract,
    projectTemplate: startup.actorTemplate,
    nativeProject: parseVerifiedProjectTemplate(startup.actorTemplate, actorTemplatePath, true),
  };
}

export async function nativeProjectConfiguration(
  retained: FrozenProjectTemplate | undefined,
  read: ProjectConfigurationReader | undefined,
  repository: string,
  revision: string,
  path: string,
) {
  if (!retained && !read)
    throw new Error("Native execution requires the normal exact-revision Project reader");
  const frozen = retained ?? (await read?.(repository, revision, path))?.actorTemplate;
  if (!frozen) throw new Error(`Saved ${path} is required for native execution`);
  return { frozen, template: parseVerifiedProjectTemplate(frozen, path, false) };
}

export function applyActorEdgeConfiguration(
  raw: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const conn = env["KABIRO_ACTOR_CONNECTOR_URL"];
  const forge = env["KABIRO_FORGEJO_ACTOR_URL"];
  const ca = env["KABIRO_ACTOR_CA_FILE"];
  if (!conn && !forge && !ca) return raw;
  const existing = Array.isArray(raw["egressHosts"])
    ? raw["egressHosts"].filter((e): e is string => typeof e === "string")
    : [];
  const egressHosts = [
    ...new Set([
      ...existing,
      ...(conn ? [new URL(conn).hostname] : []),
      ...(forge ? [new URL(forge).hostname] : []),
    ]),
  ];
  const publicOrigin =
    typeof raw["publicOrigin"] === "string"
      ? raw["publicOrigin"]
      : conn && env["KABIRO_BASE_URL"]
        ? new URL(env["KABIRO_BASE_URL"]).origin
        : undefined;
  return {
    ...raw,
    ...(conn ? { connectorURL: conn } : {}),
    ...(publicOrigin ? { publicOrigin } : {}),
    ...(ca ? { kabiroCAFile: ca } : {}),
    egressHosts,
  };
}

export function configuredSubstrateInstallation() {
  const file = process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
  if (!file) return undefined;
  return substrateInstallationConfiguration({
    openRegistryEgress: true,
    ...applyActorEdgeConfiguration(JSON.parse(readFileSync(file, "utf8"))),
  });
}

export async function recoverProvisions<T>(
  rows: readonly T[],
  label: string,
  handler: (row: T) => Promise<void>,
  ignoreCommandError = false,
) {
  for (const row of rows) {
    try {
      await handler(row);
    } catch (cause) {
      if (!ignoreCommandError || !(cause instanceof CommandError)) reportFailure(label)(cause);
    }
  }
}

export async function absentBoundNativeResource(
  call: SubstrateCall,
  method: string,
  request: unknown,
) {
  try {
    return await call(method, request);
  } catch (error) {
    if (isNotFoundRPC(error)) return null;
    throw error;
  }
}

export async function deleteNativeResource(
  call: SubstrateCall,
  kind: "actor" | "template",
  ref: { atespace: string; name: string },
  expectedUid?: string,
): Promise<boolean> {
  const isActor = kind === "actor";
  const req = isActor ? { actor: ref } : { actorTemplate: ref };
  const observed = (await absentBoundNativeResource(
    call,
    isActor ? "GetActor" : "GetActorTemplate",
    req,
  ).catch(() => undefined)) as { metadata?: { uid?: string; version?: string } } | null | undefined;
  if (observed === null) return true;
  const { uid, version } = observed?.metadata ?? {};
  if (!uid || !version) return false;
  if (expectedUid && uid !== expectedUid) return true;
  try {
    await call(isActor ? "DeleteActor" : "DeleteActorTemplate", {
      ...req,
      options: { uid, version },
    });
    return true;
  } catch (cause) {
    return isNotFoundRPC(cause);
  }
}

export async function assertCurrentSubstrateDatabase(
  sql: SubstrateDatabase["client"],
  expectedDatabase: string,
  errorMessage: string,
) {
  const [cur] = await sql<{ name: string }[]>`SELECT current_database() AS name`;
  if (cur?.name !== expectedDatabase) throw new Error(errorMessage);
}

export async function readProjectEnvironmentIn(
  sql: SubstrateSQL,
  projectID: string,
  environmentName: "development" | "main-preview",
) {
  const [row] = await drizzleTransaction(sql)
    .select({ version: projectEnvironment.version, secretKey: projectEnvironment.secretKey })
    .from(projectEnvironment)
    .where(
      and(
        eq(projectEnvironment.projectId, projectID),
        eq(projectEnvironment.environment, environmentName),
      ),
    );
  return row ? { version: Number(row.version), secretKey: row.secretKey ?? null } : undefined;
}

export function renderBoundSubstrateTemplate(options: {
  config: SubstrateWorkspaceConfiguration;
  secret: string;
  attemptID: string;
  generation: number;
  revision: string;
  actorTemplatePath: string;
  projectTemplate: { path: string; sha256: string };
  nativeProject: SubstrateProjectTemplate;
  environmentVersion: number;
  channels: SubstrateAssignmentChannel[];
  processes: SubstrateAssignmentProcess[];
  sourceWorkspaceID: string;
  branch?: string;
  browserToolsImage?: string;
}) {
  const atespace = substrateAtespaceName(options.attemptID, options.config.atespace);
  const templateName = options.config.atespace
    ? `runtime-${options.attemptID.replaceAll("-", "")}`
    : "runtime";
  const repositoryURL = new URL(
    `/internal/runtime-source/${options.attemptID}/${runtimeSourceCapability(options.attemptID)}`,
    `https://${new URL(options.config.connectorURL).host}`,
  ).href;
  const tokens = runtimeConnectorTokens(options.secret, options.attemptID, options.generation);
  return renderSubstrateTemplate(
    atespace,
    options.config,
    {
      entryTokens: Object.fromEntries(
        options.nativeProject.containers.map(({ name }) => [
          name,
          runtimeProjectEntryToken(options.secret, options.attemptID, options.generation, name),
        ]),
      ),
      projectTemplate: {
        path: options.projectTemplate.path,
        sha256: options.projectTemplate.sha256,
      },
      assignment: {
        version: 1,
        runtimeAttemptId: options.attemptID,
        generation: options.generation,
        workspaceFolder: "/var/lib/kabiro/source/project",
        remoteWorkspaceFolder: "/workspace/project",
        repositoryUrl: repositoryURL,
        repositoryIdentity: options.config.projectID,
        preserveWorkspace: true,
        revision: options.revision,
        actorTemplatePath: options.actorTemplatePath,
        controlUrl: options.config.connectorURL,
        connectorStateDir: "/var/lib/kabiro/control",
        channels: options.channels,
        processes: options.processes,
        environmentVersion: options.environmentVersion,
        ...(options.browserToolsImage ? { browserToolsImage: options.browserToolsImage } : {}),
      },
      source: {
        workspaceId: options.sourceWorkspaceID,
        projectId: options.config.projectID,
        revision: options.revision,
        ...(options.branch !== undefined ? { branch: options.branch } : {}),
        repositoryUrl: repositoryURL,
        originUrl: repositoryURL,
      },
      parentToken: tokens.parent,
      childToken: tokens.child,
      kabiroCA: substrateBootstrapCA(options.config.kabiroCAFile),
    },
    options.nativeProject,
    templateName,
  );
}
