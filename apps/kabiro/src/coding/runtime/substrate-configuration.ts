import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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

export function runtimePublicKabiroOrigin(value: string | undefined) {
  if (value === undefined) return null;
  const parsed = new URL(value);
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== value)
    throw new Error("Runtime App publication requires an exact HTTP(S) Kabiro origin");
  return value;
}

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
    retained.editorPrincipal !== desired.editorPrincipal
  )
    throw new Error("Native provisioning configuration differs from immutable intent");
  if (!options.allowRevokedEgress) {
    if (!retained.egressHosts.every((host) => desired.egressHosts.includes(host)))
      throw new Error("Native provisioning configuration differs from immutable intent");
    if (retained.openRegistryEgress === true && desired.openRegistryEgress !== true)
      throw new Error("Native provisioning configuration differs from immutable intent");
  }
  // Preserve retained workloadImage, connectorURL, publicOrigin, profile, runtime,
  // workerSelector, resources, browserResources, atespace, and egress policy so
  // installation upgrades and CA/connector rotations never brick recovery or Resume.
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
      const tc = tierOomCeiling(policy.computeTier);
      const stepped = nextOomStepUp(options.oomStepFrom, {
        cpuMilli: policy.cpuMilli !== null ? Math.min(tc.cpuMilli, policy.cpuMilli) : tc.cpuMilli,
        memoryMiB:
          policy.memoryMiB !== null ? Math.min(tc.memoryMiB, policy.memoryMiB) : tc.memoryMiB,
      });
      if (stepped && stepped.memoryMiB > tierBase.memoryMiB)
        resources = {
          cpuMilli: Math.max(tierBase.cpuMilli, stepped.cpuMilli),
          memoryMiB: stepped.memoryMiB,
        };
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

export async function resolveProjectSubstrateConfig(
  sql: SubstrateSQL,
  base: SubstrateWorkspaceConfiguration,
  options: { applyTier?: boolean; oomStepFrom?: ComputeSize | null } = {},
) {
  const projectPolicy = await policyIn(sql, base.projectID);
  return applyProjectExecutionPolicy(base, projectPolicy.effective, options);
}

function verifyProjectTemplateDigest(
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
  verifyProjectTemplateDigest(projectTemplate, actorTemplatePath, true);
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
  verifyProjectTemplateDigest(frozen, path, false);
  return { frozen, template: parseSubstrateProjectTemplate(frozen.content) };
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

export const boundNativeProvisioningResource = z.object({ metadata: nativeMetadata }).loose();
type Resource = z.infer<typeof boundNativeProvisioningResource>;
export const boundNativeProvisioningKinds = ["atespace", "policy", "template"] as const;
type Kind = (typeof boundNativeProvisioningKinds)[number];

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
  const ts = (k: Kind) =>
    typeof resources?.[k]?.attemptedAt === "string" ? new Date(resources[k].attemptedAt) : null;
  const val = (k: Kind) => (resources?.[k]?.value ? (resources[k].value as Resource) : null);
  return {
    atespace: val("atespace"),
    policy: val("policy"),
    template: val("template"),
    atespaceAttemptedAt: ts("atespace"),
    policyAttemptedAt: ts("policy"),
    templateAttemptedAt: ts("template"),
    atespaceRejected: resources?.atespace?.rejected === true,
    policyRejected: resources?.policy?.rejected === true,
    templateRejected: resources?.template?.rejected === true,
  };
}

function patchProvisionResourceIn(
  sql: SubstrateSQL,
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

export function boundNativeProvisioningChecks(
  label: "Workspace" | "Verification" | "isolated",
  atespace: string,
  editorPrincipal: string,
  template: { metadata: { name: string } } & Record<string, unknown>,
  templateSHA256: string,
  _sharedAtespace = false,
) {
  const bindings = [{ role: "editor", members: [editorPrincipal] }];
  const decl = {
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
  return (kind: Kind) => ({
    ...decl[kind],
    requireOriginal(value: Resource, original: Resource | null, attempted: Date | null) {
      if (
        !attempted ||
        value.metadata.name !== decl[kind].name ||
        value.metadata.atespace !== (kind === "template" ? atespace : undefined) ||
        (original &&
          (original.metadata.uid !== value.metadata.uid ||
            original.metadata.version !== value.metadata.version))
      )
        throw new Error(`Native ${label} provisioning resource differs from its original identity`);
      if (kind === "template" && substrateTemplateSHA256(value) !== templateSHA256)
        throw new Error(`Native ${label} template differs from its frozen intent`);
      if (kind === "policy") {
        const parsed = z
          .array(z.object({ role: z.string(), members: z.array(z.string()) }))
          .safeParse(value["bindings"]);
        if (
          !parsed.success ||
          parsed.data.length !== 1 ||
          parsed.data[0]?.role !== "editor" ||
          parsed.data[0].members.length !== 1 ||
          parsed.data[0].members[0] !== editorPrincipal
        )
          throw new Error(`Native ${label} editor grant differs from intent`);
      }
    },
  });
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

export const boundNativeCreateRejected = (error: unknown) =>
  error instanceof SubstrateRPCError && ["AlreadyExists", "InvalidArgument"].includes(error.code);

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

async function provisionOneBoundResource<T extends BoundNativeProvisioningFacts>(
  input: ProvisionBoundInput<T>,
  kind: Kind,
  initial: T,
): Promise<T> {
  let row = initial;
  const check = input.checks(kind);
  const isShared = Boolean(input.sharedAtespace && kind !== "template");
  const rememberVal = (v: Resource) => (kind === "template" ? { metadata: v.metadata } : v);
  if (!row[`${kind}AttemptedAt`]) {
    const creator = kind === "template" ? input.editor : input.owner;
    if (!isShared && (await absentBoundNativeResource(creator, check.getMethod, check.getRequest)))
      throw new Error(`Preexisting native ${input.label} resource was not adopted`);
    await input.authorize();
    await input.dispatch(kind);
    row = await input.read();
    if (!isShared) {
      try {
        const created = boundNativeProvisioningResource.parse(
          await creator(check.createMethod, check.createRequest),
        );
        check.requireOriginal(created, row[kind], row[`${kind}AttemptedAt`]);
        await input.remember(kind, rememberVal(created));
      } catch (error) {
        if (boundNativeCreateRejected(error)) await input.reject(kind);
        throw error;
      }
      row = await input.read();
    }
  }
  const observer = isShared || kind === "template" || row.policy ? input.editor : input.owner;
  const actual = boundNativeProvisioningResource.parse(
    await observer(check.getMethod, check.getRequest),
  );
  check.requireOriginal(actual, row[kind], row[`${kind}AttemptedAt`]);
  if (!row[kind]) {
    await input.remember(kind, rememberVal(actual));
    row = await input.read();
  }
  return row;
}

export async function provisionBoundNativeResources<T extends BoundNativeProvisioningFacts>(
  input: ProvisionBoundInput<T>,
): Promise<T> {
  let row = await input.read();
  for (const kind of boundNativeProvisioningKinds) {
    if (row[`${kind}Rejected`])
      throw new Error(
        `Native ${input.label} Create was rejected; foreign resources are never adopted`,
      );
    row = await provisionOneBoundResource(input, kind, row);
  }
  return row;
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
    identity: SQL | undefined;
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
    dispatch: (k) =>
      patchProvisionResourceIn(
        sql,
        options.identity,
        k,
        query`jsonb_build_object('attemptedAt', to_jsonb(now()))`,
      ),
    reject: (k) =>
      patchProvisionResourceIn(sql, options.identity, k, query`'{"rejected":true}'::jsonb`),
    remember: (k, v) =>
      patchProvisionResourceIn(
        sql,
        options.identity,
        k,
        query`jsonb_build_object('value', ${JSON.stringify(v)}::text::jsonb)`,
      ),
  });
  if (options.repository?.startsWith("file://") && options.attemptID && options.revision)
    await prepareRuntimeRepository(options.attemptID, options.repository, options.revision);
  return row;
}
