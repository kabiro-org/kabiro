import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, sql as query, type SQL } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  projectEnvironment,
  runtimeAttempt,
  type SubstrateProvisionResources,
  substrateProvision,
} from "#db/schema";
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
  nativeMetadata,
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
import { policyIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { prepareRuntimeRepository, runtimeSourceCapability } from "./git-http";
import { substrateTemplateSHA256 } from "./substrate";
import { substrateResources } from "./substrate-resources";
import { renderSubstrateTemplate, substrateBootstrapCA } from "./substrate-template";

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
      appRuntimeOrigin(
        publicKabiroOrigin,
        attemptID,
        app.id === contract.primaryApp ? "app" : `app-${app.id}`,
      ),
    ]),
  );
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
    const url = new URL(value);
    return (
      url.protocol === "wss:" &&
      url.hostname !== "localhost" &&
      !url.hostname.endsWith(".localhost") &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/internal/runtime-connect"
    );
  }),
  kabiroCAFile: z.string().startsWith("/").optional(),
  workloadImage: z.string().regex(/^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$/),
  resources: substrateResources.optional(),
  browserResources: substrateResources.optional(),
  profile: z.string().min(1).max(63),
  runtime: nativeRuntime,
  workerSelector: z
    .record(z.string(), z.string())
    .refine((labels) => Object.keys(labels).length > 0),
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
  // Freeze current defaults before creating a new owner. Persisted configuration
  // without resources keeps its original implicit limits during continuation.
  return { ...parsed, resources: parsed.resources ?? { cpuMilli: 1500, memoryMiB: 3072 } };
}

export function substrateWorkspaceConfiguration(input: unknown) {
  return workspaceConfiguration.parse(input);
}

export function retainedSubstrateConfiguration(
  desired: SubstrateWorkspaceConfiguration,
  value: unknown,
  options: { allowRevokedEgress?: boolean } = {},
) {
  const retained = workspaceConfiguration.parse(value);
  // Allow installation-level upgrades of workloadImage, profile, runtime, and
  // workerSelector without bricking retained Workspaces, while keeping security
  // boundaries (project, database, cluster endpoint, egress) immutable.
  const selected = {
    ...desired,
    workloadImage: retained.workloadImage,
    profile: retained.profile,
    runtime: retained.runtime,
    workerSelector: retained.workerSelector,
  };
  // An operator may admit another download host for fresh generations. Keep
  // this owner's exact original policy; never add hosts to a retained Actor.
  // Observation/teardown paths pass allowRevokedEgress so removing an egress host
  // never bricks stop(), pause(), get(), or recover(); active start/resume paths
  // keep strict revocation enforcement.
  if (
    options.allowRevokedEgress ||
    retained.egressHosts.every((host) => desired.egressHosts.includes(host))
  )
    selected.egressHosts = retained.egressHosts;
  // An operator may broaden openRegistryEgress (false/undefined -> true) for fresh
  // generations without bricking retained Actors, but revoking it (true -> false/undefined)
  // must invalidate continuation so the retained Actor cannot keep broader egress.
  if (
    options.allowRevokedEgress ||
    retained.openRegistryEgress !== true ||
    desired.openRegistryEgress === true
  ) {
    if (retained.openRegistryEgress !== undefined)
      selected.openRegistryEgress = retained.openRegistryEgress;
    else delete selected.openRegistryEgress;
  }
  if (retained.resources) selected.resources = retained.resources;
  else delete selected.resources;
  if (retained.browserResources) selected.browserResources = retained.browserResources;
  else delete selected.browserResources;
  if (retained.atespace) selected.atespace = retained.atespace;
  else delete selected.atespace;
  if (!isDeepStrictEqual(retained, selected))
    throw new Error("Native provisioning configuration differs from immutable intent");
  return retained;
}

const OOM_CRASH_PATTERN =
  /oom|out of memory|cannot allocate memory|memory limit|exit code 137|sigkill|gvisor sandbox exited|actor_state_crashed/i;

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
      const tierCeiling = tierOomCeiling(policy.computeTier);
      const ceiling = {
        cpuMilli:
          policy.cpuMilli !== null
            ? Math.min(tierCeiling.cpuMilli, policy.cpuMilli)
            : tierCeiling.cpuMilli,
        memoryMiB:
          policy.memoryMiB !== null
            ? Math.min(tierCeiling.memoryMiB, policy.memoryMiB)
            : tierCeiling.memoryMiB,
      };
      const stepped = nextOomStepUp(options.oomStepFrom, ceiling);
      if (stepped && stepped.memoryMiB > tierBase.memoryMiB) {
        resources = {
          cpuMilli: Math.max(tierBase.cpuMilli, stepped.cpuMilli),
          memoryMiB: stepped.memoryMiB,
        };
      }
    }
  }
  return {
    ...base,
    egressHosts,
    ...(resources ? { resources } : {}),
  };
}

export async function previousCrashedOomResources(
  sql: ProvisionSQL,
  ownerID: string,
  kind: "workspace" | "staging" | "publication" | "verification",
): Promise<ComputeSize | null> {
  const db = drizzleTransaction(sql);
  const [row] = await db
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
  const crashed = OOM_CRASH_PATTERN.test(row.failure ?? "") || OOM_CRASH_PATTERN.test(obsText);
  return crashed
    ? { cpuMilli: Number(row.resources.cpuMilli), memoryMiB: Number(row.resources.memoryMiB) }
    : null;
}

export async function resolveProjectSubstrateConfig(
  sql: ProvisionSQL,
  base: SubstrateWorkspaceConfiguration,
  options: { applyTier?: boolean; oomStepFrom?: ComputeSize | null } = {},
): Promise<SubstrateWorkspaceConfiguration> {
  const projectPolicy = await policyIn(sql, base.projectID);
  return applyProjectExecutionPolicy(base, projectPolicy.effective, options);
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
  const { systemContract, actorTemplate: projectTemplate } = startup;
  if (!projectTemplate)
    throw new CommandError("invalid", `Saved ${actorTemplatePath} is required for Workspace Start`);
  if (
    projectTemplate.path !== actorTemplatePath ||
    createHash("sha256").update(projectTemplate.content).digest("hex") !== projectTemplate.sha256
  )
    throw new CommandError("unavailable", "Project ActorTemplate version is unconfirmed");
  try {
    return {
      systemContract,
      projectTemplate,
      nativeProject: parseSubstrateProjectTemplate(projectTemplate.content),
    };
  } catch (cause) {
    if (cause instanceof SubstrateProjectTemplateError)
      throw new CommandError("invalid", cause.message);
    throw cause;
  }
}

export function applyActorEdgeConfiguration(
  raw: Record<string, unknown>,
  environment: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const actorConnectorURL = environment["KABIRO_ACTOR_CONNECTOR_URL"];
  const actorForgeURL = environment["KABIRO_FORGEJO_ACTOR_URL"];
  const actorCAFile = environment["KABIRO_ACTOR_CA_FILE"];
  if (!actorConnectorURL && !actorForgeURL && !actorCAFile) return raw;
  const existingEgress = Array.isArray(raw["egressHosts"])
    ? raw["egressHosts"].filter((entry): entry is string => typeof entry === "string")
    : [];
  const addedHosts = [
    ...(actorConnectorURL ? [new URL(actorConnectorURL).hostname] : []),
    ...(actorForgeURL ? [new URL(actorForgeURL).hostname] : []),
  ];
  const egressHosts = [...new Set([...existingEgress, ...addedHosts])];
  return {
    ...raw,
    ...(actorConnectorURL ? { connectorURL: actorConnectorURL } : {}),
    ...(actorCAFile ? { kabiroCAFile: actorCAFile } : {}),
    egressHosts,
  };
}

export function configuredSubstrateInstallation() {
  const file = process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
  if (!file) return undefined;
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  return substrateInstallationConfiguration({
    openRegistryEgress: true,
    ...applyActorEdgeConfiguration(raw),
  });
}

export const boundNativeProvisioningResource = z.object({ metadata: nativeMetadata }).loose();
type Resource = z.infer<typeof boundNativeProvisioningResource>;
export const boundNativeProvisioningKinds = ["atespace", "policy", "template"] as const;
type Kind = (typeof boundNativeProvisioningKinds)[number];
type ProvisionSQL = ReturnType<typeof createDatabase>["client"] | DatabaseTransaction;
export type BoundNativeProvisioningFacts = {
  atespace: Resource | null;
  policy: Resource | null;
  template: Resource | null;
  atespaceAttemptedAt: Date | null;
  policyAttemptedAt: Date | null;
  templateAttemptedAt: Date | null;
  atespaceRejected: boolean;
  policyRejected: boolean;
  templateRejected: boolean;
};

export function readProvisionResources(
  resources: SubstrateProvisionResources | null | undefined,
): BoundNativeProvisioningFacts {
  const entry = (kind: Kind) => resources?.[kind];
  const timestamp = (kind: Kind) => {
    const value = entry(kind)?.attemptedAt;
    return typeof value === "string" ? new Date(value) : null;
  };
  const resourceValue = (kind: Kind) => {
    const value = entry(kind)?.value;
    return value ? (value as Resource) : null;
  };
  return {
    atespace: resourceValue("atespace"),
    policy: resourceValue("policy"),
    template: resourceValue("template"),
    atespaceAttemptedAt: timestamp("atespace"),
    policyAttemptedAt: timestamp("policy"),
    templateAttemptedAt: timestamp("template"),
    atespaceRejected: entry("atespace")?.rejected === true,
    policyRejected: entry("policy")?.rejected === true,
    templateRejected: entry("template")?.rejected === true,
  };
}

function patchProvisionResourceIn(
  sql: ProvisionSQL,
  where: SQL | undefined,
  kind: Kind,
  patch: SQL,
) {
  return drizzleTransaction(sql)
    .update(substrateProvision)
    .set({
      resources: query`jsonb_set(${substrateProvision.resources}, ARRAY[${kind}::text], COALESCE(${substrateProvision.resources} -> ${kind}::text, '{}'::jsonb) || ${patch}, true)`,
    })
    .where(where);
}

function dispatchProvisionResourceIn(sql: ProvisionSQL, where: SQL | undefined, kind: Kind) {
  return patchProvisionResourceIn(
    sql,
    where,
    kind,
    query`jsonb_build_object('attemptedAt', to_jsonb(now()))`,
  );
}

function rejectProvisionResourceIn(sql: ProvisionSQL, where: SQL | undefined, kind: Kind) {
  return patchProvisionResourceIn(sql, where, kind, query`'{"rejected":true}'::jsonb`);
}

function rememberProvisionResourceIn(
  sql: ProvisionSQL,
  where: SQL | undefined,
  kind: Kind,
  value: Resource,
) {
  return patchProvisionResourceIn(
    sql,
    where,
    kind,
    query`jsonb_build_object('value', ${JSON.stringify(value)}::text::jsonb)`,
  );
}

// Requests and identity checks for these three concrete native resources only.
// The caller retains authorization, locks, durable intent and dispatch/outcome writes.
export function boundNativeProvisioningChecks(
  label: "Workspace" | "Verification" | "isolated",
  atespace: string,
  editorPrincipal: string,
  template: { metadata: { name: string } } & Record<string, unknown>,
  templateSHA256: string,
  sharedAtespace = false,
) {
  const bindings = [{ role: "editor", members: [editorPrincipal] }];
  const declarations = {
    atespace: {
      name: atespace,
      getMethod: "GetAtespace",
      createMethod: "CreateAtespace",
      getRequest: { atespace: { name: atespace } },
      createRequest: { atespace: { metadata: { name: atespace } } },
    },
    policy: {
      name: "default",
      getMethod: "GetAtespaceAccessPolicy",
      createMethod: "CreateAtespaceAccessPolicy",
      getRequest: { atespace: { name: atespace }, name: "default" },
      createRequest: {
        atespace: { name: atespace },
        accessPolicy: { metadata: { name: "default" }, bindings },
      },
    },
    template: {
      name: template.metadata.name,
      getMethod: "GetActorTemplate",
      createMethod: "CreateActorTemplate",
      getRequest: { actorTemplate: { atespace, name: template.metadata.name } },
      createRequest: { actorTemplate: template },
    },
  };
  return (kind: (typeof boundNativeProvisioningKinds)[number]) => ({
    ...declarations[kind],
    requireOriginal(value: Resource, original: Resource | null, attempted: Date | null) {
      const preExistingShared = sharedAtespace && kind !== "template";
      if (
        !attempted ||
        value.metadata.name !== declarations[kind].name ||
        value.metadata.atespace !== (kind === "template" ? atespace : undefined) ||
        (!preExistingShared &&
          Date.parse(value.metadata.createTime) < attempted.getTime() - 30_000) ||
        (original &&
          (original.metadata.uid !== value.metadata.uid ||
            original.metadata.version !== value.metadata.version))
      )
        throw new Error(`Native ${label} provisioning resource differs from its original identity`);
      if (kind === "template" && substrateTemplateSHA256(value) !== templateSHA256)
        throw new Error(`Native ${label} template differs from its frozen intent`);
      if (kind === "policy" && !isDeepStrictEqual(value["bindings"], bindings))
        throw new Error(`Native ${label} editor grant differs from intent`);
    },
  });
}

type ProvisionBoundInput<T extends BoundNativeProvisioningFacts> = {
  label: string;
  checks: ReturnType<typeof boundNativeProvisioningChecks>;
  editor: SubstrateCall;
  owner: SubstrateCall;
  sharedAtespace?: boolean;
  read(): Promise<T>;
  authorize(): Promise<unknown>;
  dispatch(kind: Kind): Promise<unknown>;
  reject(kind: Kind): Promise<unknown>;
  remember(kind: Kind, value: Resource): Promise<unknown>;
};

async function provisionSharedAtespaceResource<T extends BoundNativeProvisioningFacts>(
  input: ProvisionBoundInput<T>,
  kind: Kind,
  check: ReturnType<ReturnType<typeof boundNativeProvisioningChecks>>,
  currentRow: T,
): Promise<T> {
  let row = currentRow;
  // Shared installation Atespace and its Editor policy are bootstrapped once at pod startup.
  if (!row[`${kind}AttemptedAt`]) {
    await input.authorize();
    await input.dispatch(kind);
    row = await input.read();
  }
  const actual = boundNativeProvisioningResource.parse(
    await input.editor(check.getMethod, check.getRequest),
  );
  check.requireOriginal(actual, row[kind], row[`${kind}AttemptedAt`]);
  if (!row[kind]) {
    await input.remember(kind, actual);
    row = await input.read();
  }
  return row;
}

async function provisionOwnedBoundResource<T extends BoundNativeProvisioningFacts>(
  input: ProvisionBoundInput<T>,
  kind: Kind,
  check: ReturnType<ReturnType<typeof boundNativeProvisioningChecks>>,
  currentRow: T,
): Promise<T> {
  let row = currentRow;
  const call = kind === "template" ? input.editor : input.owner;
  const rememberValue = (value: Resource) =>
    kind === "template" ? { metadata: value.metadata } : value;
  if (!row[`${kind}AttemptedAt`]) {
    if (await absentBoundNativeResource(call, check.getMethod, check.getRequest))
      throw new Error(`Preexisting native ${input.label} resource was not adopted`);
    await input.authorize();
    await input.dispatch(kind);
    row = await input.read();
    try {
      const created = boundNativeProvisioningResource.parse(
        await call(check.createMethod, check.createRequest),
      );
      check.requireOriginal(created, row[kind], row[`${kind}AttemptedAt`]);
      await input.remember(kind, rememberValue(created));
    } catch (error) {
      if (boundNativeCreateRejected(error)) await input.reject(kind);
      throw error;
    }
    row = await input.read();
  }
  // Once the grant is confirmed, even Atespace observations use the Editor.
  const observer = kind === "template" || row.policy ? input.editor : input.owner;
  const actual = boundNativeProvisioningResource.parse(
    await observer(check.getMethod, check.getRequest),
  );
  check.requireOriginal(actual, row[kind], row[`${kind}AttemptedAt`]);
  if (!row[kind]) {
    await input.remember(kind, rememberValue(actual));
    row = await input.read();
  }
  return row;
}

// The purpose owner holds its existing lock and supplies its durable writes and
// live authority. Only the mechanical sequence for these three resources is shared.
export async function provisionBoundNativeResources<T extends BoundNativeProvisioningFacts>(
  input: ProvisionBoundInput<T>,
): Promise<T> {
  let row = await input.read();
  for (const kind of boundNativeProvisioningKinds) {
    if (row[`${kind}Rejected`])
      throw new Error(
        `Native ${input.label} Create was rejected; foreign resources are never adopted`,
      );
    const check = input.checks(kind);
    row =
      input.sharedAtespace && kind !== "template"
        ? await provisionSharedAtespaceResource(input, kind, check, row)
        : await provisionOwnedBoundResource(input, kind, check, row);
  }
  return row;
}

export async function absentBoundNativeResource(
  call: SubstrateCall,
  method: string,
  request: unknown,
) {
  try {
    return await call(method, request);
  } catch (error) {
    if (error instanceof SubstrateRPCError && error.code === "NotFound") return null;
    throw error;
  }
}

export function boundNativeCreateRejected(error: unknown) {
  // Only permanent conflict/validation failures mark a create as rejected; transient
  // auth/token rotation errors (Unauthenticated/PermissionDenied) remain retryable.
  return (
    error instanceof SubstrateRPCError && ["AlreadyExists", "InvalidArgument"].includes(error.code)
  );
}

export type SubstrateDatabase = ReturnType<typeof createDatabase>;
export type SubstrateSQL = SubstrateDatabase["client"] | DatabaseTransaction;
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

export const substrateAtespaceName = (attemptID: string, sharedAtespace?: string) =>
  sharedAtespace ?? `fa-${attemptID.replaceAll("-", "")}`;

export const declaredAppName = (id: string, primaryApp: string | undefined) =>
  id === primaryApp ? "app" : `app-${id}`;

export function buildAppChannels(contract: SystemContract) {
  return contract.apps.map((app) => ({
    name: declaredAppName(app.id, contract.primaryApp),
    kind: "app" as const,
    target: `http://127.0.0.1:${app.port}`,
    healthPath: app.healthPath,
  }));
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
  if (
    frozen.path !== path ||
    createHash("sha256").update(frozen.content).digest("hex") !== frozen.sha256
  )
    throw new Error("Project ActorTemplate version is unconfirmed");
  return { frozen, template: parseSubstrateProjectTemplate(frozen.content) };
}

export async function assertCurrentSubstrateDatabase(
  sql: SubstrateDatabase["client"],
  expectedDatabase: string,
  errorMessage: string,
) {
  const [currentDatabase] = await sql<{ name: string }[]>`SELECT current_database() AS name`;
  if (currentDatabase?.name !== expectedDatabase) throw new Error(errorMessage);
}

export async function readProjectEnvironmentIn(
  sql: SubstrateSQL,
  projectID: string,
  environmentName: "development" | "main-preview",
) {
  const [row] = await drizzleTransaction(sql)
    .select({
      version: projectEnvironment.version,
      secretKey: projectEnvironment.secretKey,
    })
    .from(projectEnvironment)
    .where(
      and(
        eq(projectEnvironment.projectId, projectID),
        eq(projectEnvironment.environment, environmentName),
      ),
    );
  return row ? { version: Number(row.version), secretKey: row.secretKey ?? null } : undefined;
}

export function buildBoundSubstrateBase(
  config: SubstrateWorkspaceConfiguration,
  row: BoundNativeProvisioningFacts & { generation: number; templateSHA256: string },
  unconfirmedMessage: string,
) {
  if (!row.atespace || !row.template || !row.policy) throw new Error(unconfirmedMessage);
  return {
    deployment: config.deployment,
    database: config.database,
    projectID: config.projectID,
    generation: row.generation,
    connection: config.connection,
    connectorURL: config.connectorURL,
    profile: config.profile,
    runtime: config.runtime,
    workerSelector: config.workerSelector,
    egressHosts: config.egressHosts,
    ...(config.openRegistryEgress !== undefined
      ? { openRegistryEgress: config.openRegistryEgress }
      : {}),
    ...(config.resources ? { resources: config.resources } : {}),
    ...(config.atespace
      ? { atespace: config.atespace, templateName: row.template.metadata.name }
      : {}),
    atespaceUID: row.atespace.metadata.uid,
    templateUID: row.template.metadata.uid,
    templateVersion: row.template.metadata.version,
    templateSHA256: row.templateSHA256,
  };
}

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
  initialWriterEpoch?: number;
  initialReadOnly?: boolean;
}) {
  const atespace = substrateAtespaceName(options.attemptID, options.config.atespace);
  const templateName = options.config.atespace
    ? `runtime-${options.attemptID.replaceAll("-", "")}`
    : "runtime";
  const kabiroOrigin = `https://${new URL(options.config.connectorURL).host}`;
  const repositoryURL = new URL(
    `/internal/runtime-source/${options.attemptID}/${runtimeSourceCapability(options.attemptID)}`,
    kabiroOrigin,
  ).href;
  const tokens = runtimeConnectorTokens(options.secret, options.attemptID, options.generation);
  const bootstrap = {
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
    ...(options.initialWriterEpoch !== undefined
      ? { initialWriterEpoch: options.initialWriterEpoch }
      : {}),
    ...(options.initialReadOnly !== undefined ? { initialReadOnly: options.initialReadOnly } : {}),
  };
  return renderSubstrateTemplate(
    atespace,
    options.config,
    bootstrap,
    options.nativeProject,
    templateName,
  );
}

export async function verifyRetainedWorkspaceResources(
  editor: SubstrateCall,
  atespace: string,
  editorPrincipal: string,
  templateSHA256: string,
  original: BoundNativeProvisioningFacts,
  options?: { sharedAtespace?: boolean; templateName?: string },
) {
  const checks = boundNativeProvisioningChecks(
    "Workspace",
    atespace,
    editorPrincipal,
    { metadata: { name: options?.templateName ?? original.template?.metadata.name ?? "runtime" } },
    templateSHA256,
    Boolean(options?.sharedAtespace),
  );
  await Promise.all(
    boundNativeProvisioningKinds.map(async (kind) => {
      const check = checks(kind);
      const actual = boundNativeProvisioningResource.parse(
        await editor(check.getMethod, check.getRequest),
      );
      check.requireOriginal(actual, original[kind], original[`${kind}AttemptedAt`]);
    }),
  );
}

export async function provisionAndPrepareBoundResources<T extends BoundNativeProvisioningFacts>(
  sql: SubstrateDatabase["client"],
  options: {
    label: "Workspace" | "Verification" | "isolated";
    atespace: string;
    sharedAtespace?: boolean;
    editorPrincipal: string;
    template: ReturnType<typeof renderSubstrateTemplate>;
    templateSHA256: string;
    identity: Parameters<typeof dispatchProvisionResourceIn>[1];
    editor: SubstrateCall;
    owner: SubstrateCall;
    authorize(): Promise<unknown>;
    read(): Promise<T>;
    attemptID?: string;
    repository?: string;
    revision?: string;
  },
): Promise<T> {
  const row = await provisionBoundNativeResources({
    label: options.label,
    checks: boundNativeProvisioningChecks(
      options.label,
      options.atespace,
      options.editorPrincipal,
      options.template,
      options.templateSHA256,
      options.sharedAtespace,
    ),
    editor: options.editor,
    owner: options.owner,
    ...(options.sharedAtespace ? { sharedAtespace: true } : {}),
    authorize: options.authorize,
    read: options.read,
    dispatch: (kind) => dispatchProvisionResourceIn(sql, options.identity, kind),
    reject: (kind) => rejectProvisionResourceIn(sql, options.identity, kind),
    remember: (kind, value) => rememberProvisionResourceIn(sql, options.identity, kind, value),
  });
  if (options.repository?.startsWith("file://") && options.attemptID && options.revision)
    await prepareRuntimeRepository(options.attemptID, options.repository, options.revision);
  return row;
}
