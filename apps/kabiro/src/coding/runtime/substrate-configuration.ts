import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, desc, eq, isNotNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { project, runtimeAttempt } from "#db/schema";
import { runtimeProjectEntryTokenV2, runtimeProjectParentBootstrapToken } from "#domain/runtime";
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
  createSubstrateControl,
  type NativeTagRef,
  nativeMetadata,
  nativeRuntime,
  type SubstrateCall,
  type SubstrateControl,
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
import { substrateResources } from "./substrate-resources";
import {
  canonicalSubstrateJSON,
  OOM_CRASH_PATTERN,
  renderSubstrateTemplate,
  substrateBootstrapCA,
  substrateTemplateSHA256,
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
export const isSourceTagFallbackRPC = (error: unknown): boolean =>
  error instanceof SubstrateRPCError &&
  ["NotFound", "FailedPrecondition", "InvalidArgument"].includes(error.code);
export const boundNativeCreateRejected = (error: unknown) =>
  error instanceof SubstrateRPCError && ["AlreadyExists", "InvalidArgument"].includes(error.code);
export const applyOomStepUp = (base: ComputeSize, prior: ComputeSize | null): ComputeSize =>
  prior && prior.memoryMiB > base.memoryMiB
    ? { cpuMilli: Math.max(base.cpuMilli, prior.cpuMilli), memoryMiB: prior.memoryMiB }
    : base;
export const declaredAppName = (id: string, primaryApp: string | undefined) =>
  id === primaryApp ? "app" : `app-${id}`;
export const projectAtespaceName = (projectID: string) => `proj-${projectID.replaceAll("-", "")}`;
export const substrateAtespaceName = (projectID: string, sharedAtespace?: string) =>
  sharedAtespace ?? projectAtespaceName(projectID);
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
  return {
    ...parsed,
    resources: parsed.resources ?? computeTierResources("small", "workspace"),
  };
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
  options: {
    applyTier?: boolean;
    kind?: "workspace" | "preview";
    oomStepFrom?: ComputeSize | null;
  } = {},
): SubstrateWorkspaceConfiguration {
  const egressHosts = [...new Set([...base.egressHosts, ...policy.egressHosts])];
  let resources = base.resources;
  if (options.applyTier) {
    const kind = options.kind ?? "workspace";
    const tierBase =
      kind === "preview"
        ? computeTierResources(policy.computeTier, "preview")
        : policy.computeTier === "small"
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
  const ownerWhere =
    kind === "workspace"
      ? eq(runtimeAttempt.workspaceId, ownerID)
      : kind === "verification"
        ? and(
            eq(runtimeAttempt.verificationId, ownerID),
            eq(runtimeAttempt.isolatedKind, "verification"),
          )
        : and(eq(runtimeAttempt.isolatedOwnerId, ownerID), eq(runtimeAttempt.isolatedKind, kind));
  const [row] = await drizzleTransaction(sql)
    .select({
      failure: runtimeAttempt.failure,
      observation: runtimeAttempt.observation,
      resources: query<ComputeSize | null>`${runtimeAttempt.provisionIntent}->'configuration'->'resources'`,
    })
    .from(runtimeAttempt)
    .where(and(ownerWhere, isNotNull(runtimeAttempt.provisionIntent)))
    .orderBy(desc(runtimeAttempt.generation))
    .limit(1);
  if (!row?.resources?.memoryMiB || !row.resources.cpuMilli) return null;
  const isOomOrCrash =
    OOM_CRASH_PATTERN.test(row.failure ?? "") ||
    row.observation?.state === "ACTOR_STATE_CRASHED" ||
    OOM_CRASH_PATTERN.test(row.observation?.crashMessage ?? "");
  return isOomOrCrash
    ? { cpuMilli: Number(row.resources.cpuMilli), memoryMiB: Number(row.resources.memoryMiB) }
    : null;
}

export const resolveProjectSubstrateConfig = async (
  sql: SubstrateSQL,
  base: SubstrateWorkspaceConfiguration,
  options: {
    applyTier?: boolean;
    kind?: "workspace" | "preview";
    oomStepFrom?: ComputeSize | null;
  } = {},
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

export const verifiedSubstrateTemplateSchema = z
  .object({
    metadata: nativeMetadata,
    snapshotConfig: z
      .object({
        preferredFidelity: z.enum(["SNAPSHOT_FIDELITY_ROOTFS", "SNAPSHOT_FIDELITY_MEMORY"]),
        goldenSnapshotConfig: z
          .object({
            mode: z.enum(["GOLDEN_SNAPSHOT_MODE_DISABLED", "GOLDEN_SNAPSHOT_MODE_ENABLED"]),
          })
          .loose(),
      })
      .loose(),
  })
  .loose();

type VerifiedSubstrateTemplate = z.infer<typeof verifiedSubstrateTemplateSchema>;

const VERIFIED_SUBSTRATE_METADATA_TTL_MS = 30_000;
const VERIFIED_SUBSTRATE_METADATA_MAX_ENTRIES = 1024;

type VerifiedProfileKey = {
  atespace: string;
  templateName: string;
  templateVersion: string;
  atespaceUID: string;
  templateUID: string;
  templateSHA256: string;
};

type VerifiedEgressKey = {
  atespace: string;
  actorName: string;
  templateName: string;
  templateVersion: string;
  templateUID: string;
  rulesDigest: string;
};

type TimedCacheEntry<T> = {
  atespace: string;
  name: string;
  templateName: string;
  expiresAt: number;
  value: T;
};

const verifiedProfileCache = new Map<string, TimedCacheEntry<VerifiedSubstrateTemplate>>();
const verifiedEgressCache = new Map<string, TimedCacheEntry<true>>();
const baseTagCache = new Map<string, { expiresAt: number; actorTemplateUid: string | undefined }>();
const BASE_TAG_CACHE_TTL_MS = 15_000;

export function baseTagName(templateName: string, envVersion: number): string | null {
  if (!/^tpl-[a-f0-9]{8,58}$/.test(templateName)) return null;
  if (!Number.isInteger(envVersion) || envVersion < 0) return null;
  const digest = createHash("sha256")
    .update(`development:${templateName}:${envVersion}`)
    .digest("hex")
    .slice(0, 12);
  return `base-${digest}`;
}

const baseTagCacheKey = (atespace: string, name: string) => `${atespace}\0${name}`;

function markCachedBaseTag(
  atespace: string,
  name: string,
  actorTemplateUid: string | undefined,
  now = Date.now(),
) {
  const key = baseTagCacheKey(atespace, name);
  if (baseTagCache.has(key)) baseTagCache.delete(key);
  else if (baseTagCache.size >= VERIFIED_SUBSTRATE_METADATA_MAX_ENTRIES) {
    const oldest = baseTagCache.keys().next().value;
    if (oldest !== undefined) baseTagCache.delete(oldest);
  }
  baseTagCache.set(key, { expiresAt: now + BASE_TAG_CACHE_TTL_MS, actorTemplateUid });
}

function getCachedBaseTag(
  atespace: string,
  name: string,
  now = Date.now(),
): { actorTemplateUid: string | undefined } | undefined {
  const key = baseTagCacheKey(atespace, name);
  const entry = baseTagCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    baseTagCache.delete(key);
    return undefined;
  }
  return entry;
}

export function invalidateCachedBaseTag(atespace: string, name?: string) {
  for (const key of baseTagCache.keys()) {
    if (
      name === undefined ? key.startsWith(`${atespace}\0`) : key === baseTagCacheKey(atespace, name)
    )
      baseTagCache.delete(key);
  }
}

export async function ensureProjectBaseTag(
  control: SubstrateCall | SubstrateControl,
  input: { atespace: string; templateName: string; envVersion: number; actorName: string },
): Promise<NativeTagRef | null> {
  if (!input.atespace.startsWith("proj-")) return null;
  const name = baseTagName(input.templateName, input.envVersion);
  if (!name) return null;
  const client = typeof control === "function" ? createSubstrateControl(control) : control;
  const tagRef: NativeTagRef = { atespace: input.atespace, name };
  try {
    const existing = await client.getTag(tagRef);
    if (existing.status?.snapshot?.durableSnapshot?.state === "SNAPSHOT_STORAGE_STATE_COMPLETED") {
      markCachedBaseTag(input.atespace, name, existing.status.actorTemplateUid);
    }
    return tagRef;
  } catch (error) {
    if (!isNotFoundRPC(error)) return null;
  }
  try {
    const created = await client.createTag({
      tag: {
        metadata: tagRef,
        scope: "TAG_SCOPE_ATESPACE",
        sourceActor: { atespace: input.atespace, name: input.actorName },
      },
    });
    if (created.status?.snapshot?.durableSnapshot?.state === "SNAPSHOT_STORAGE_STATE_COMPLETED") {
      markCachedBaseTag(input.atespace, name, created.status.actorTemplateUid);
    }
    return tagRef;
  } catch (error) {
    if (error instanceof SubstrateRPCError && error.code === "AlreadyExists") {
      return tagRef;
    }
    return null;
  }
}

export async function resolveProjectBaseTag(
  control: SubstrateCall | SubstrateControl,
  atespace: string,
  templateName: string,
  envVersion: number,
  expectedTemplateUid?: string,
): Promise<NativeTagRef | undefined> {
  if (!atespace.startsWith("proj-")) return undefined;
  const name = baseTagName(templateName, envVersion);
  if (!name) return undefined;
  const tagRef: NativeTagRef = { atespace, name };
  const cached = getCachedBaseTag(atespace, name);
  if (cached) {
    if (expectedTemplateUid !== undefined && cached.actorTemplateUid !== expectedTemplateUid)
      return undefined;
    return tagRef;
  }
  const client = typeof control === "function" ? createSubstrateControl(control) : control;
  try {
    const tag = await client.getTag(tagRef);
    if (tag.status?.snapshot?.durableSnapshot?.state !== "SNAPSHOT_STORAGE_STATE_COMPLETED")
      return undefined;
    const actorTemplateUid = tag.status.actorTemplateUid;
    markCachedBaseTag(atespace, name, actorTemplateUid);
    if (expectedTemplateUid !== undefined && actorTemplateUid !== expectedTemplateUid)
      return undefined;
    return tagRef;
  } catch {
    return undefined;
  }
}

const profileCacheKey = (k: VerifiedProfileKey) =>
  `${k.atespace}\0${k.templateName}\0${k.templateVersion}\0${k.atespaceUID}\0${k.templateUID}\0${k.templateSHA256}`;

const egressCacheKey = (k: VerifiedEgressKey) =>
  `${k.atespace}\0${k.actorName}\0${k.templateName}\0${k.templateVersion}\0${k.templateUID}\0${k.rulesDigest}`;

function setBoundedEntry<T>(
  map: Map<string, TimedCacheEntry<T>>,
  key: string,
  entry: TimedCacheEntry<T>,
) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= VERIFIED_SUBSTRATE_METADATA_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, entry);
}

export function getCachedVerifiedProfile(
  key: VerifiedProfileKey,
  now = Date.now(),
): VerifiedSubstrateTemplate | undefined {
  const k = profileCacheKey(key);
  const entry = verifiedProfileCache.get(k);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    verifiedProfileCache.delete(k);
    return undefined;
  }
  return entry.value;
}

const egressRuleSchema = z.object({
  tlsPassthrough: z.object({
    hostnames: z.array(z.string()),
    ports: z.object({ numbers: z.array(z.number()) }),
  }),
});

export async function verifySubstrateProfile(input: {
  call: SubstrateCall;
  atespace: string;
  templateName: string;
  atespaceUID: string;
  templateUID: string;
  templateVersion: string;
  templateSHA256: string;
}): Promise<VerifiedSubstrateTemplate> {
  const key: VerifiedProfileKey = {
    atespace: input.atespace,
    templateName: input.templateName,
    templateVersion: input.templateVersion,
    atespaceUID: input.atespaceUID,
    templateUID: input.templateUID,
    templateSHA256: input.templateSHA256,
  };
  const cached = getCachedVerifiedProfile(key);
  if (cached) return cached;
  const [rawSpace, rawTemplate] = await Promise.all([
    input.call("GetAtespace", { atespace: { name: input.atespace } }),
    input.call("GetActorTemplate", {
      actorTemplate: { atespace: input.atespace, name: input.templateName },
    }),
  ]);
  const space = z.object({ metadata: nativeMetadata }).parse(rawSpace);
  const template = verifiedSubstrateTemplateSchema.parse(rawTemplate);
  if (
    space.metadata.name !== input.atespace ||
    space.metadata.uid !== input.atespaceUID ||
    template.metadata.atespace !== input.atespace ||
    template.metadata.name !== input.templateName ||
    template.metadata.uid !== input.templateUID ||
    template.metadata.version !== input.templateVersion ||
    substrateTemplateSHA256(template) !== input.templateSHA256
  )
    throw new Error("Native Atespace/template/profile binding changed");
  setCachedVerifiedProfile(key, template);
  return template;
}

export async function verifySubstrateEgress(input: {
  call: SubstrateCall;
  atespace: string;
  actorName: string;
  templateName: string;
  templateVersion: string;
  templateUID: string;
  ref: { atespace: string; name: string };
  egressRules: Array<{ tlsPassthrough: { hostnames: string[]; ports: { numbers: number[] } } }>;
}): Promise<void> {
  const rulesDigest = JSON.stringify(canonicalSubstrateJSON(input.egressRules));
  const key: VerifiedEgressKey = {
    atespace: input.atespace,
    actorName: input.actorName,
    templateName: input.templateName,
    templateVersion: input.templateVersion,
    templateUID: input.templateUID,
    rulesDigest,
  };
  if (hasCachedVerifiedEgress(key)) return;
  let value: unknown;
  try {
    value = await input.call("GetActorEgressPolicy", { actor: input.ref, name: "default" });
  } catch (error) {
    if (!isNotFoundRPC(error)) throw error;
    value = await input.call("CreateActorEgressPolicy", {
      actor: input.ref,
      egressPolicy: {
        metadata: { atespace: input.atespace, name: "default" },
        rules: input.egressRules,
      },
    });
  }
  const policy = z.object({ metadata: nativeMetadata, rules: z.unknown() }).parse(value);
  const parsedRules = z.array(egressRuleSchema).safeParse(policy.rules);
  if (
    policy.metadata.atespace !== input.atespace ||
    policy.metadata.name !== "default" ||
    !parsedRules.success ||
    JSON.stringify(canonicalSubstrateJSON(parsedRules.data)) !== rulesDigest
  )
    throw new Error("Native Connector egress differs from its pinned restricted policy");
  setCachedVerifiedEgress(key);
}

export function setCachedVerifiedProfile(
  key: VerifiedProfileKey,
  value: VerifiedSubstrateTemplate,
  now = Date.now(),
) {
  setBoundedEntry(verifiedProfileCache, profileCacheKey(key), {
    atespace: key.atespace,
    name: key.templateName,
    templateName: key.templateName,
    expiresAt: now + VERIFIED_SUBSTRATE_METADATA_TTL_MS,
    value,
  });
}

function hasCachedVerifiedEgress(key: VerifiedEgressKey, now = Date.now()): boolean {
  const k = egressCacheKey(key);
  const entry = verifiedEgressCache.get(k);
  if (!entry) return false;
  if (entry.expiresAt <= now) {
    verifiedEgressCache.delete(k);
    return false;
  }
  return true;
}

function setCachedVerifiedEgress(key: VerifiedEgressKey, now = Date.now()) {
  setBoundedEntry(verifiedEgressCache, egressCacheKey(key), {
    atespace: key.atespace,
    name: key.actorName,
    templateName: key.templateName,
    expiresAt: now + VERIFIED_SUBSTRATE_METADATA_TTL_MS,
    value: true,
  });
}

export type SubstrateActorObservation = {
  engine: "substrate";
  actorUID?: string;
  state: string;
  version?: string;
  coldRestart: true;
  portable: false;
};

export const substrateActorView = (actor: {
  metadata: { uid: string; version: string };
  status: { state: string };
}) => ({
  engine: "substrate" as const,
  actorUID: actor.metadata.uid,
  state: actor.status.state,
  version: actor.metadata.version,
  coldRestart: true as const,
  portable: false as const,
});

export function invalidateVerifiedSubstrateMetadata(
  atespace: string,
  name?: string,
  kind: "actor" | "template" | "all" = "all",
) {
  const maps =
    kind === "actor" ? [verifiedEgressCache] : [verifiedProfileCache, verifiedEgressCache];
  for (const map of maps) {
    for (const [key, entry] of map) {
      if (
        entry.atespace === atespace &&
        (name === undefined || entry.name === name || entry.templateName === name)
      )
        map.delete(key);
    }
  }
}

export function clearVerifiedSubstrateMetadataCache() {
  verifiedProfileCache.clear();
  verifiedEgressCache.clear();
  baseTagCache.clear();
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
  if (observed === null) {
    invalidateVerifiedSubstrateMetadata(ref.atespace, ref.name, kind);
    return true;
  }
  const { uid, version } = observed?.metadata ?? {};
  if (!uid || !version) return false;
  if (expectedUid && uid !== expectedUid) return true;
  try {
    await call(isActor ? "DeleteActor" : "DeleteActorTemplate", {
      ...req,
      options: { uid, version },
    });
    invalidateVerifiedSubstrateMetadata(ref.atespace, ref.name, kind);
    return true;
  } catch (cause) {
    if (isNotFoundRPC(cause)) {
      invalidateVerifiedSubstrateMetadata(ref.atespace, ref.name, kind);
      return true;
    }
    return false;
  }
}

const currentDatabaseNameCache = new WeakMap<SubstrateDatabase["client"], string>();

export async function assertCurrentSubstrateDatabase(
  sql: SubstrateDatabase["client"],
  expectedDatabase: string,
  errorMessage: string,
) {
  let name = currentDatabaseNameCache.get(sql);
  if (name === undefined) {
    const [cur] = await sql<{ name: string }[]>`SELECT current_database() AS name`;
    name = cur?.name;
    if (name !== undefined) currentDatabaseNameCache.set(sql, name);
  }
  if (name !== expectedDatabase) throw new Error(errorMessage);
}

export async function readProjectEnvironmentIn(
  sql: SubstrateSQL,
  projectID: string,
  environmentName: "development" | "main-preview",
) {
  const [row] = await drizzleTransaction(sql)
    .select({ environments: project.environments })
    .from(project)
    .where(eq(project.id, projectID));
  const env = row?.environments?.[environmentName];
  return env ? { version: Number(env.version), secretKey: env.secretKey ?? null } : undefined;
}

export function renderBoundSubstrateTemplate(options: {
  config: SubstrateWorkspaceConfiguration;
  secret: string;
  nativeProject: SubstrateProjectTemplate;
}) {
  const atespace = substrateAtespaceName(options.config.projectID, options.config.atespace);
  return renderSubstrateTemplate(
    atespace,
    options.config,
    {
      version: 2,
      projectId: options.config.projectID,
      controlUrl: options.config.connectorURL,
      bootstrapToken: runtimeProjectParentBootstrapToken(options.secret, options.config.projectID),
      kabiroCA: substrateBootstrapCA(options.config.kabiroCAFile),
      entryTokens: Object.fromEntries(
        options.nativeProject.containers.map(({ name }) => [
          name,
          runtimeProjectEntryTokenV2(options.secret, options.config.projectID, name),
        ]),
      ),
    },
    options.nativeProject,
  );
}
