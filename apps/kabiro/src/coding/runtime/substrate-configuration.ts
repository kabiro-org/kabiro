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
  autoStart?: boolean | undefined;
};

export const VERIFICATION_CHANNEL: SubstrateAssignmentChannel[] = [
  {
    name: "verification",
    kind: "verification",
    target: "http://127.0.0.1:4500",
    healthPath: "/health",
  },
];
const isNotFoundRPC = (error: unknown): boolean =>
  error instanceof SubstrateRPCError && error.code === "NotFound";
export const isSourceTagFallbackRPC = (error: unknown): boolean =>
  error instanceof SubstrateRPCError &&
  ["NotFound", "FailedPrecondition", "InvalidArgument"].includes(error.code);
export const applyOomStepUp = (base: ComputeSize, prior: ComputeSize | null): ComputeSize =>
  prior && prior.memoryMiB > base.memoryMiB
    ? { cpuMilli: Math.max(base.cpuMilli, prior.cpuMilli), memoryMiB: prior.memoryMiB }
    : base;
export const declaredAppName = (id: string, primaryApp: string | undefined) =>
  id === primaryApp ? "app" : `app-${id}`;
export const projectAtespaceName = (projectID: string) => `proj-${projectID.replaceAll("-", "")}`;
export function buildRuntimeSourceURL(connectorURL: string, attemptID: string) {
  const parsed = new URL(connectorURL);
  const scheme = parsed.protocol === "ws:" ? "http:" : "https:";
  return new URL(
    `/internal/runtime-source/${attemptID}/${runtimeSourceCapability(attemptID)}`,
    `${scheme}//${parsed.host}`,
  ).href;
}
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
      ...(app.autoStart === false && app.id !== contract.primaryApp ? { autoStart: false } : {}),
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
): SubstrateWorkspaceConfiguration {
  const retained = workspaceConfiguration.parse(value);
  if (retained.projectID !== desired.projectID)
    throw new Error("Native provisioning configuration differs from Project");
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

export function parseVerifiedProjectTemplate(
  template: FrozenProjectTemplate,
  expectedPath?: string,
  commandErrors = false,
) {
  if (
    (expectedPath !== undefined && template.path !== expectedPath) ||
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

const BASE_TAG_CACHE_TTL_MS = 15_000;
const SUBSTRATE_CACHE_MAX_ENTRIES = 1024;

function createTTLCache<V>(ttlMS: number, maxEntries = SUBSTRATE_CACHE_MAX_ENTRIES) {
  const entries = new Map<string, { expiresAt: number; value: V }>();
  return {
    get(key: string, now = Date.now()): V | undefined {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key: string, value: V, now = Date.now()) {
      if (entries.has(key)) entries.delete(key);
      else if (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(key, { expiresAt: now + ttlMS, value });
    },
    deleteWhere(predicate: (key: string, value: V) => boolean) {
      for (const [key, entry] of entries) {
        if (predicate(key, entry.value)) entries.delete(key);
      }
    },
    clear() {
      entries.clear();
    },
  };
}

const baseTagCache = createTTLCache<{ actorTemplateUid: string | undefined }>(
  BASE_TAG_CACHE_TTL_MS,
);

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

export function invalidateCachedBaseTag(atespace: string, name?: string) {
  baseTagCache.deleteWhere((key) =>
    name === undefined ? key.startsWith(`${atespace}\0`) : key === baseTagCacheKey(atespace, name),
  );
}

export function clearBaseTagCache() {
  baseTagCache.clear();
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
  const cacheCompletedTag = (tag: Awaited<ReturnType<SubstrateControl["getTag"]>>) => {
    if (tag.status?.snapshot?.durableSnapshot?.state === "SNAPSHOT_STORAGE_STATE_COMPLETED") {
      baseTagCache.set(baseTagCacheKey(input.atespace, name), {
        actorTemplateUid: tag.status.actorTemplateUid,
      });
    }
  };
  try {
    cacheCompletedTag(await client.getTag(tagRef));
    return tagRef;
  } catch (error) {
    if (!isNotFoundRPC(error)) return null;
  }
  try {
    cacheCompletedTag(
      await client.createTag({
        tag: {
          metadata: tagRef,
          scope: "TAG_SCOPE_ATESPACE",
          sourceActor: { atespace: input.atespace, name: input.actorName },
        },
      }),
    );
    return tagRef;
  } catch (error) {
    return error instanceof SubstrateRPCError && error.code === "AlreadyExists" ? tagRef : null;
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
  const cacheKey = baseTagCacheKey(atespace, name);
  const cached = baseTagCache.get(cacheKey);
  if (cached) {
    return expectedTemplateUid !== undefined && cached.actorTemplateUid !== expectedTemplateUid
      ? undefined
      : tagRef;
  }
  const client = typeof control === "function" ? createSubstrateControl(control) : control;
  try {
    const tag = await client.getTag(tagRef);
    if (tag.status?.snapshot?.durableSnapshot?.state !== "SNAPSHOT_STORAGE_STATE_COMPLETED")
      return undefined;
    const actorTemplateUid = tag.status.actorTemplateUid;
    baseTagCache.set(cacheKey, { actorTemplateUid });
    return expectedTemplateUid !== undefined && actorTemplateUid !== expectedTemplateUid
      ? undefined
      : tagRef;
  } catch {
    return undefined;
  }
}

export async function ensureActorEgressPolicy(
  call: SubstrateCall,
  ref: { atespace: string; name: string },
  rules: Array<{ tlsPassthrough: { hostnames: string[]; ports: { numbers: number[] } } }>,
): Promise<void> {
  const existing = await absentBoundNativeResource(call, "GetActorEgressPolicy", {
    actor: ref,
    name: "default",
  });
  if (existing) return;
  try {
    await call("CreateActorEgressPolicy", {
      actor: ref,
      egressPolicy: {
        metadata: { atespace: ref.atespace, name: "default" },
        rules,
      },
    });
  } catch (error) {
    if (error instanceof SubstrateRPCError && error.code === "AlreadyExists") return;
    throw error;
  }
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
    if (isNotFoundRPC(cause)) return true;
    return false;
  }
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
  const atespace = projectAtespaceName(options.config.projectID);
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
