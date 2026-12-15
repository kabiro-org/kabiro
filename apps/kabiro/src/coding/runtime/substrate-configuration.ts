import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, desc, eq, sql as expression, inArray, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, project, type RuntimeActorObservation, runtimeAttempt } from "#db/schema";
import {
  runtimeIdentity,
  runtimeProjectEntryTokenV2,
  runtimeProjectParentBootstrapToken,
} from "#domain/runtime";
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
  type NativeActor,
  type NativeTagRef,
  nativeRuntime,
  nativeSnapshot,
  type SubstrateCall,
  type SubstrateControl,
  SubstrateRPCError,
  substrateConnection,
} from "#runtime-kubernetes/substrate-control";
import type { SubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import {
  currentAuthorityIn,
  LIVE_TURN_STATES,
  toTurnRecord,
} from "../../agents/turn-authority/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import {
  lockChangeIn,
  workspaceAuthorityIn,
  workspaceWriteAuthorityIn,
} from "../../platform/access/workspace";
import { withRuntimeSingleflight } from "../../platform/installation/maintenance";
import { policyIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { substrateResources } from "./substrate-resources";
import {
  type FrozenProjectTemplate,
  nativeProjectConfiguration,
  OOM_CRASH_PATTERN,
  type ProjectConfigurationReader,
  renderSubstrateTemplate,
  substrateBootstrapCA,
  substrateTemplateSHA256,
} from "./substrate-template";

export type { FrozenProjectTemplate, ProjectConfigurationReader };
export type SubstrateDatabase = ReturnType<typeof createDatabase>;
type Tx = DatabaseTransaction;
type SubstrateSQL = SubstrateDatabase["client"] | Tx;
type Cols<K extends string> = Record<K, AnyPgColumn>;

export type SubstrateIsolatedOwner = {
  isolatedKind: "staging" | "publication" | "learning";
  isolatedID: string;
  promotionID: string | null;
};

const isNotFoundRPC = (e: unknown) => e instanceof SubstrateRPCError && e.code === "NotFound";
export const isSourceTagFallbackRPC = (e: unknown) =>
  e instanceof SubstrateRPCError &&
  ["NotFound", "FailedPrecondition", "InvalidArgument"].includes(e.code);
export const applyOomStepUp = (base: ComputeSize, prior: ComputeSize | null): ComputeSize =>
  prior && prior.memoryMiB > base.memoryMiB
    ? { cpuMilli: Math.max(base.cpuMilli, prior.cpuMilli), memoryMiB: prior.memoryMiB }
    : base;
export const projectAtespaceName = (projectID: string) => `proj-${projectID.replaceAll("-", "")}`;

export const substrateDigestImageSchema = z
  .string()
  .regex(/^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$/);

const installationConfiguration = z.strictObject({
  deployment: z.string().optional(),
  database: z.string().optional(),
  atespace: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
    .optional(),
  connection: substrateConnection,
  provisioner: substrateConnection,
  editorPrincipal: z.string().regex(/^user:system:serviceaccount:[a-z0-9-]+:[a-z0-9-]+$/),
  connectorURL: z.url().refine((v) => {
    const u = new URL(v);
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
  }, "Native Connector requires an exact WSS Kabiro endpoint"),
  publicOrigin: z
    .url()
    .refine((v) => ["http:", "https:"].includes(new URL(v).protocol) && new URL(v).origin === v)
    .optional(),
  kabiroCAFile: z.string().startsWith("/").optional(),
  workloadImage: substrateDigestImageSchema,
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
  return { ...parsed, resources: parsed.resources ?? computeTierResources("small", "workspace") };
}
export const substrateWorkspaceConfiguration = (input: unknown) =>
  workspaceConfiguration.parse(input);

type ControlResourceCache = { atespaces: Set<string>; templates: Set<string> };
const controlResourceCaches = new WeakMap<SubstrateCall, ControlResourceCache>();
const persistentControlCache = new Map<string, SubstrateCall>();

export function cachedPersistentControl(
  connection: SubstrateWorkspaceConfiguration["connection"],
): SubstrateCall {
  const key = `${connection.bridge}\0${connection.endpoint}\0${connection.tokenFile}\0${connection.caFile ?? ""}`;
  let fn = persistentControlCache.get(key);
  if (!fn) {
    fn = createPersistentSubstrateControl(connection);
    persistentControlCache.set(key, fn);
  }
  return fn;
}

function resourceCacheFor(call: SubstrateCall): ControlResourceCache {
  let cache = controlResourceCaches.get(call);
  if (!cache) {
    cache = { atespaces: new Set(), templates: new Set() };
    controlResourceCaches.set(call, cache);
  }
  return cache;
}

export function evictSubstrateResourceCache(
  call: SubstrateCall,
  atespace: string,
  templateName?: string,
) {
  const cache = controlResourceCaches.get(call);
  if (!cache) return;
  cache.atespaces.delete(atespace);
  if (templateName) cache.templates.delete(`${atespace}:${templateName}`);
  else {
    for (const key of cache.templates)
      if (key.startsWith(`${atespace}:`)) cache.templates.delete(key);
  }
}

export function createSubstrateControls(
  input: SubstrateWorkspaceConfiguration,
  editorCall?: SubstrateCall,
  provisionerCall?: SubstrateCall,
) {
  const config = substrateWorkspaceConfiguration(input);
  return {
    config,
    editor: editorCall ?? cachedPersistentControl(config.connection),
    owner: provisionerCall ?? cachedPersistentControl(config.provisioner),
  };
}

export function retainedSubstrateConfiguration(
  desired: SubstrateWorkspaceConfiguration,
  value: unknown,
): SubstrateWorkspaceConfiguration {
  const retained = value as SubstrateWorkspaceConfiguration;
  if (!retained || retained.projectID !== desired.projectID)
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
  kind: "workspace" | "staging" | "publication" | "verification" | "learning",
): Promise<ComputeSize | null> {
  const [row] = await sql<
    {
      failure: string | null;
      observation: { state?: string; crashMessage?: string } | null;
      resources: ComputeSize | null;
    }[]
  >`
    SELECT failure, observation, provision_intent->'configuration'->'resources' AS resources
    FROM kabiro.runtime_attempt
    WHERE provision_intent IS NOT NULL AND ${
      kind === "workspace"
        ? sql`workspace_id=${ownerID}`
        : kind === "verification"
          ? sql`verification_id=${ownerID} AND isolated_kind='verification'`
          : sql`isolated_owner_id=${ownerID} AND isolated_kind=${kind}`
    }
    ORDER BY generation DESC LIMIT 1`;
  if (!row?.resources?.memoryMiB || !row.resources.cpuMilli) return null;
  const isOom =
    OOM_CRASH_PATTERN.test(row.failure ?? "") ||
    row.observation?.state === "ACTOR_STATE_CRASHED" ||
    OOM_CRASH_PATTERN.test(row.observation?.crashMessage ?? "");
  return isOom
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
  return file
    ? substrateInstallationConfiguration({
        openRegistryEgress: true,
        ...applyActorEdgeConfiguration(JSON.parse(readFileSync(file, "utf8"))),
      })
    : undefined;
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

export function baseTagName(templateName: string, envVersion: number): string | null {
  if (!/^tpl-[a-f0-9]{8,58}$/.test(templateName) || !Number.isInteger(envVersion) || envVersion < 0)
    return null;
  return `base-${createHash("sha256").update(`development:${templateName}:${envVersion}`).digest("hex").slice(0, 12)}`;
}

function baseTagTarget(
  control: SubstrateCall | SubstrateControl,
  atespace: string,
  templateName: string,
  envVersion: number,
) {
  const name = atespace.startsWith("proj-") ? baseTagName(templateName, envVersion) : null;
  return name
    ? {
        client: typeof control === "function" ? createSubstrateControl(control) : control,
        tagRef: { atespace, name } as NativeTagRef,
      }
    : null;
}

export async function ensureProjectBaseTag(
  control: SubstrateCall | SubstrateControl,
  input: { atespace: string; templateName: string; envVersion: number; actorName: string },
): Promise<NativeTagRef | null> {
  const target = baseTagTarget(control, input.atespace, input.templateName, input.envVersion);
  if (!target) return null;
  try {
    await target.client.createTag({
      tag: {
        metadata: target.tagRef,
        scope: "TAG_SCOPE_ATESPACE",
        sourceActor: { atespace: input.atespace, name: input.actorName },
      },
    });
    return target.tagRef;
  } catch (error) {
    return error instanceof SubstrateRPCError && error.code === "AlreadyExists"
      ? target.tagRef
      : null;
  }
}

export async function resolveProjectBaseTag(
  control: SubstrateCall | SubstrateControl,
  atespace: string,
  templateName: string,
  envVersion: number,
  expectedTemplateUid?: string,
): Promise<NativeTagRef | undefined> {
  const target = baseTagTarget(control, atespace, templateName, envVersion);
  if (!target) return undefined;
  try {
    const tag = await target.client.getTag(target.tagRef);
    if (tag.status?.snapshot?.durableSnapshot?.state !== "SNAPSHOT_STORAGE_STATE_COMPLETED")
      return undefined;
    return expectedTemplateUid && tag.status.actorTemplateUid !== expectedTemplateUid
      ? undefined
      : target.tagRef;
  } catch {
    return undefined;
  }
}

async function createIdempotent(call: SubstrateCall, method: string, request: unknown) {
  try {
    await call(method, request);
  } catch (error) {
    if (error instanceof SubstrateRPCError && error.code === "AlreadyExists") return;
    throw error;
  }
}

export async function ensureSubstrateResources(input: {
  atespace: string;
  editorPrincipal: string;
  template: { metadata: { name: string } } & Record<string, unknown>;
  editor: SubstrateCall;
  owner: SubstrateCall;
  projectID?: string;
}): Promise<void> {
  const cache = resourceCacheFor(input.editor);
  const { atespace, editorPrincipal, template } = input;
  if (!cache.atespaces.has(atespace)) {
    await withRuntimeSingleflight(`project-atespace:${input.projectID ?? atespace}`, async () => {
      if (cache.atespaces.has(atespace)) return;
      await createIdempotent(input.owner, "CreateAtespace", {
        atespace: { metadata: { name: atespace } },
      });
      await createIdempotent(input.owner, "CreateAtespaceAccessPolicy", {
        atespace: { name: atespace },
        accessPolicy: {
          metadata: { name: "default" },
          bindings: [{ role: "editor", members: [editorPrincipal] }],
        },
      });
      cache.atespaces.add(atespace);
    });
  }
  const templateKey = `${atespace}:${template.metadata.name}`;
  if (!cache.templates.has(templateKey)) {
    await withRuntimeSingleflight(`project-template:${templateKey}`, async () => {
      if (cache.templates.has(templateKey)) return;
      try {
        await createIdempotent(input.editor, "CreateActorTemplate", { actorTemplate: template });
      } catch (cause) {
        if (cause instanceof SubstrateRPCError && cause.code === "NotFound")
          evictSubstrateResourceCache(input.editor, atespace);
        throw cause;
      }
      cache.templates.add(templateKey);
    });
  }
}

export async function ensureActorEgressPolicy(
  call: SubstrateCall,
  ref: { atespace: string; name: string },
  rules: Array<{ tlsPassthrough: { hostnames: string[]; ports: { numbers: number[] } } }>,
): Promise<void> {
  await createIdempotent(call, "CreateActorEgressPolicy", {
    actor: ref,
    egressPolicy: { metadata: { atespace: ref.atespace, name: "default" }, rules },
  });
}

export type SubstrateActorObservation = {
  engine: "substrate";
  actorUID?: string;
  state: string;
  version?: string;
};

export const substrateActorView = (actor: {
  metadata: { uid: string; version: string };
  status: { state: string };
}): SubstrateActorObservation => ({
  engine: "substrate",
  actorUID: actor.metadata.uid,
  state: actor.status.state,
  version: actor.metadata.version,
});

export async function deleteNativeResource(
  call: SubstrateCall,
  kind: "actor" | "template",
  ref: { atespace: string; name: string },
  expectedUid?: string,
  expectedVersion?: string,
): Promise<boolean> {
  const isActor = kind === "actor";
  const req = isActor ? { actor: ref } : { actorTemplate: ref };
  const delMethod = isActor ? "DeleteActor" : "DeleteActorTemplate";
  const getMethod = isActor ? "GetActor" : "GetActorTemplate";
  const tryDelete = (uid: string, version: string) =>
    call(delMethod, { ...req, options: { uid, version } });
  try {
    if (expectedUid && expectedVersion) {
      try {
        await tryDelete(expectedUid, expectedVersion);
        return true;
      } catch (cause) {
        if (isNotFoundRPC(cause)) return true;
        if (!(cause instanceof SubstrateRPCError && cause.code === "FailedPrecondition"))
          return false;
      }
    }
    const existing = await absentBoundNativeResource(call, getMethod, req);
    if (!existing) return true;
    const meta = (existing as { metadata?: { uid?: unknown; version?: unknown } }).metadata;
    if (typeof meta?.uid !== "string" || typeof meta?.version !== "string") return false;
    if (expectedUid && meta.uid !== expectedUid) return true;
    await tryDelete(meta.uid, meta.version);
    return true;
  } catch (cause) {
    return isNotFoundRPC(cause);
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
  return renderSubstrateTemplate(
    projectAtespaceName(options.config.projectID),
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

export async function renderOwnedProjectTemplate(opts: {
  sql: SubstrateDatabase["client"];
  secret: string;
  config: SubstrateWorkspaceConfiguration;
  envName: "development" | "main-preview" | null;
  priorTemplate?: FrozenProjectTemplate | undefined;
  readConfiguration?: ProjectConfigurationReader | undefined;
  repository: string;
  revision: string;
  actorTemplatePath: string;
}) {
  const [envRow, nativeProject] = await Promise.all([
    opts.envName
      ? readProjectEnvironmentIn(opts.sql, opts.config.projectID, opts.envName)
      : Promise.resolve(undefined),
    nativeProjectConfiguration(
      opts.priorTemplate,
      opts.readConfiguration,
      opts.repository,
      opts.revision,
      opts.actorTemplatePath,
    ),
  ]);
  const template = renderBoundSubstrateTemplate({
    config: opts.config,
    secret: opts.secret,
    nativeProject: nativeProject.template,
  });
  return {
    envRow,
    projectTemplate: nativeProject.frozen,
    template,
    templateSHA256: substrateTemplateSHA256(template),
  };
}

// --- Native Actor observation & pause snapshot helpers ---

const recordedPauseSnapshot = nativeSnapshot.extend({
  durableSnapshot: nativeSnapshot.shape.durableSnapshot.extend({
    state: z.enum(["SNAPSHOT_STORAGE_STATE_PENDING", "SNAPSHOT_STORAGE_STATE_COMPLETED"]),
  }),
});

const currentGenerationSnapshot = (actor: NativeActor) =>
  actor.status.lastAssignedGeneration === undefined
    ? undefined
    : (actor.status.snapshots ?? []).find(
        (s) =>
          typeof s === "object" &&
          s !== null &&
          (s as { generation?: unknown }).generation === actor.status.lastAssignedGeneration,
      );

export function extractPauseSnapshot(
  actor: NativeActor,
): NonNullable<RuntimeActorObservation["pauseSnapshot"]> | null {
  const parsed = recordedPauseSnapshot.safeParse(currentGenerationSnapshot(actor));
  if (!parsed.success) return null;
  const { uuid, generation, durableSnapshot } = parsed.data;
  return {
    uuid,
    generation,
    state: durableSnapshot.state,
    snapshotUri: durableSnapshot.object.snapshotUri,
  };
}

export function extractPauseCheckpoint(actor: NativeActor): Record<string, unknown> {
  const raw = currentGenerationSnapshot(actor);
  if (raw && typeof raw === "object")
    return { actorUID: actor.metadata.uid, ...(raw as Record<string, unknown>) };
  return { actorUID: actor.metadata.uid, generation: actor.status.lastAssignedGeneration ?? 0 };
}

export function toRuntimeActorObservation(actor: NativeActor): RuntimeActorObservation {
  const pauseSnapshot = extractPauseSnapshot(actor);
  return {
    state: actor.status.state,
    version: actor.metadata.version,
    hasWorkerAssignment: Boolean(actor.status.workerAssignment),
    ...(actor.status.crash?.message !== undefined
      ? { crashMessage: actor.status.crash.message }
      : {}),
    ...(actor.status.lastAssignedGeneration !== undefined
      ? { lastAssignedGeneration: actor.status.lastAssignedGeneration }
      : {}),
    ...(pauseSnapshot !== null ? { pauseSnapshot } : {}),
  };
}

// --- Command-boundary authority & SQL predicates ---

export const substrateStagingOwner = (projectID: string) =>
  runtimeIdentity(`staging:${projectID}`, 1).attemptID;
export const liveNativeActorWhere = (
  t: Cols<"actorUid" | "meta" | "state" | "deletedAt"> = runtimeAttempt,
): SQL =>
  expression`(${t.actorUid} IS NOT NULL AND ${t.state} <> 'stopped' AND ${t.deletedAt} IS NULL)`;
export const latestWorkspaceAttemptWhere = (
  t: Cols<"workspaceId" | "generation"> = runtimeAttempt,
  ws: AnyPgColumn | SQL | string = t.workspaceId,
): SQL =>
  expression`NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer WHERE newer.workspace_id=${ws} AND newer.generation>${t.generation})`;

export async function runtimePrincipalIn(sql: Tx, attemptID: string, retained = false) {
  const [row] = await sql<{ userID: string | null }[]>`
    SELECT COALESCE(CASE WHEN w.kind='personal' THEN w.owner_user_id END,
      (SELECT turn.created_by FROM kabiro.agent_turn turn WHERE turn.change_id=c.id AND turn.state IN ('pending','dispatching','running') ORDER BY turn.created_at DESC LIMIT 1),
      a.created_by, c.created_by) AS "userID"
    FROM kabiro.runtime_attempt a
    JOIN kabiro.development_workspace w ON w.id=a.workspace_id AND w.project_id=a.project_id
    LEFT JOIN kabiro.change c ON c.id=w.change_id AND c.runtime_attempt_id=a.id
    WHERE a.id=${attemptID}
      AND (a.state IN ('starting','ready') OR (${retained} AND a.state='failed' AND w.kind='personal' AND a.actor_uid IS NOT NULL))
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n WHERE n.workspace_id=w.id AND n.generation>a.generation)`;
  if (!row?.userID)
    throw new CommandError("forbidden", "Current native execution principal is unavailable");
  return row.userID;
}

export async function retainedSourceIn(sql: Tx, workspaceID: string, attemptID: string) {
  const [source] = await sql<{ projectID: string }[]>`
    SELECT a.project_id AS "projectID" FROM kabiro.runtime_attempt a
    JOIN kabiro.development_workspace w ON w.id=a.workspace_id AND w.project_id=a.project_id
    LEFT JOIN kabiro.change c ON c.id=w.change_id LEFT JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.trashed_at IS NULL
    WHERE w.id=${workspaceID} AND a.id=${attemptID} AND a.ready_at IS NOT NULL AND a.actor_uid IS NOT NULL AND a.deleted_at IS NULL
      AND a.state IN ('paused','starting','ready')
      AND (w.kind='personal' OR (t.id IS NOT NULL AND (c.cancel_requested_at IS NULL OR c.state='delivered')))
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n WHERE n.workspace_id=w.id AND n.generation>a.generation)`;
  return source ?? null;
}

export async function isolatedPrincipalIn(
  sql: Tx,
  id: string,
  kinds: readonly ("verification" | "staging" | "publication" | "learning")[],
) {
  const [a] = await sql<{ userID: string }[]>`
    SELECT created_by AS "userID" FROM kabiro.runtime_attempt
    WHERE id=${id} AND isolated_kind IN ${sql(kinds)} AND workspace_id IS NULL AND state IN ('starting','ready')`;
  if (!a)
    throw new CommandError(
      "forbidden",
      "Current native isolated execution principal is unavailable",
    );
  return a.userID;
}

export async function substrateWorkspaceGrantIn(
  _database: SubstrateDatabase,
  sql: Tx,
  workspaceID: string,
  userID: string,
  newExecution = false,
  sourceOnly = false,
) {
  const [ws] = await sql<
    { projectID: string; kind: string; ownerID: string | null; changeID: string | null }[]
  >`
    SELECT project_id AS "projectID", kind, owner_user_id AS "ownerID", change_id AS "changeID"
    FROM kabiro.development_workspace WHERE id=${workspaceID}`;
  if (!ws) throw new CommandError("forbidden", "Current native Workspace grant required");
  if (ws.kind === "personal") {
    await workspaceWriteAuthorityIn(sql, workspaceID, userID);
    return ws;
  }
  if (!ws.changeID) throw new CommandError("forbidden", "Ticket Workspace identity missing");
  if (!(await lockChangeIn(sql, ws.changeID)).available)
    throw new CommandError("conflict", "Ticket execution is no longer active");
  if (
    newExecution &&
    (await sql`SELECT id FROM kabiro.change WHERE id=${ws.changeID} AND session_stop_pending`)
      .length
  )
    throw new CommandError(
      "conflict",
      "Confirm the recorded Agent Stop before restarting Ticket compute",
    );
  if (sourceOnly) {
    await workspaceAuthorityIn(sql, workspaceID, userID, true);
    return ws;
  }
  const [activeTurn] = await drizzleTransaction(sql)
    .select({
      row: agentTurn,
      leaseLive: expression<boolean>`${agentTurn.ownerToken} IS NOT NULL AND ${agentTurn.ownerExpiresAt} > clock_timestamp()`,
    })
    .from(agentTurn)
    .where(and(eq(agentTurn.changeId, ws.changeID), inArray(agentTurn.state, LIVE_TURN_STATES)))
    .orderBy(desc(agentTurn.createdAt))
    .limit(1);
  if (activeTurn) {
    await projectAuthorityIn(sql, userID, ws.projectID);
    if (
      activeTurn.row.createdBy !== userID ||
      (newExecution &&
        (!activeTurn.leaseLive ||
          !(await currentAuthorityIn(sql, toTurnRecord(activeTurn.row), ws.changeID))))
    )
      throw new CommandError("forbidden", "Ticket execution requires its current admitted turn");
    return ws;
  }
  const [integration] = await sql<{ id: string }[]>`
    SELECT c.id FROM kabiro.change c JOIN kabiro.project p ON p.id=c.project_id AND p.delivery_queue_change_id=c.id
    WHERE c.id=${ws.changeID} AND c.state='active' AND c.cancel_requested_at IS NULL AND NOT c.session_stop_pending AND c.created_by=${userID} AND c.session_state='committed'`;
  if (integration) {
    await projectAuthorityIn(sql, userID, ws.projectID);
    return ws;
  }
  await workspaceWriteAuthorityIn(sql, workspaceID, userID);
  return ws;
}

export async function substrateWorkspaceRevisionIn(sql: SubstrateSQL, workspaceID: string) {
  const [ws] = await sql<{ revision: string }[]>`
    SELECT COALESCE(c.head_sha, c.base_sha, w.source_revision) AS revision
    FROM kabiro.development_workspace w LEFT JOIN kabiro.change c ON c.id=w.change_id WHERE w.id=${workspaceID}`;
  if (!ws) throw new CommandError("not-found", "Native Workspace not found");
  return ws.revision;
}

type IsolatedScope = {
  revision: string;
  repository: string;
  actorTemplatePath: string;
  runnerUUID: string | null;
  runnerToken: string | null;
  jobHandle: string | null;
  version: string | null;
};

export async function substrateIsolatedAuthorityIn(
  sql: Tx,
  projectID: string,
  owner: SubstrateIsolatedOwner,
  userID: string,
  attemptID: string,
): Promise<IsolatedScope & { projectID: string; changeID: null }> {
  if (owner.isolatedKind === "learning") {
    if (owner.promotionID) throw new CommandError("conflict", "Learning owner is invalid");
    await projectDevelopmentAuthorityIn(sql, userID, projectID);
    const [scope] = await sql<IsolatedScope[]>`
      SELECT r.commit_sha AS revision, p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath",
        NULL::text AS "runnerUUID", NULL::text AS "runnerToken", NULL::text AS "jobHandle", NULL::text AS version
      FROM kabiro.learning_review r JOIN kabiro.project p ON p.id=r.project_id
      WHERE r.id=${owner.isolatedID} AND r.project_id=${projectID} AND r.state='running'
        AND r.commit_sha IS NOT NULL AND r.owner_expires_at > clock_timestamp()`;
    if (!scope) throw new CommandError("conflict", "Active learning review authority is required");
    return { ...scope, projectID, changeID: null };
  }
  if (owner.isolatedKind === "publication") {
    if (owner.promotionID) throw new CommandError("conflict", "Publication owner is invalid");
    await projectDevelopmentAuthorityIn(sql, userID, projectID);
    const [scope] = await sql<IsolatedScope[]>`
      SELECT r.commit_sha AS revision, p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath",
        r.attempt->>'runnerUuid' AS "runnerUUID", r.attempt->>'runnerToken' AS "runnerToken", r.attempt->>'jobHandle' AS "jobHandle", r.version
      FROM kabiro.project_release r JOIN kabiro.project p ON p.id=r.project_id
      WHERE (r.id=${owner.isolatedID} OR r.attempt->>'id'=${owner.isolatedID}) AND r.attempt IS NOT NULL
        AND r.project_id=${projectID} AND r.created_by=${userID} AND r.state='running' AND r.attempt->>'state'='running'
        AND (r.attempt->>'runId') IS NOT NULL AND (r.attempt->>'runnerUuid') IS NOT NULL
        AND (r.attempt->>'runnerToken') IS NOT NULL AND (r.attempt->>'jobHandle') IS NOT NULL
        AND ((r.attempt->>'runtimeAttemptId') IS NULL OR r.attempt->>'runtimeAttemptId'=${attemptID})`;
    if (!scope)
      throw new CommandError("conflict", "Current exact native publication job is required");
    return { ...scope, projectID, changeID: null };
  }
  await projectAuthorityIn(sql, userID, projectID);
  if (owner.promotionID) {
    const [scope] = await sql<IsolatedScope[]>`
      SELECT c.staging_promotion->>'commitSha' AS revision, p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath",
        NULL::text AS "runnerUUID", NULL::text AS "runnerToken", NULL::text AS "jobHandle", NULL::text AS version
      FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.trashed_at IS NULL JOIN kabiro.project p ON p.id=c.project_id
      WHERE c.project_id=${projectID} AND c.staging_promotion->>'id'=${owner.promotionID}
        AND c.meta->'merge'->>'state'='succeeded' AND c.meta->'merge'->>'commitSha'=c.staging_promotion->>'commitSha'
        AND (((c.staging_promotion->>'state') IN ('pending','starting') AND c.state='delivering' AND c.cancel_requested_at IS NULL)
          OR (c.staging_promotion->>'state'='succeeded' AND c.state='delivered' AND p.staging_preview->>'runtimeAttemptId'=${attemptID}))
        AND ((${owner.isolatedID === owner.promotionID} AND (c.staging_promotion->>'replacementRuntimeAttemptId') IS NULL) OR c.staging_promotion->>'replacementRuntimeAttemptId'=${attemptID})`;
    if (!scope)
      throw new CommandError(
        "conflict",
        "Current approved exact-commit native promotion is required",
      );
    return { ...scope, projectID, changeID: null };
  }
  if (owner.isolatedID !== substrateStagingOwner(projectID))
    throw new CommandError("conflict", "Initial Staging execution identity is invalid");
  const [scope] = await sql<IsolatedScope[]>`
    SELECT p.staging_preview->>'revision' AS revision, p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath",
      NULL::text AS "runnerUUID", NULL::text AS "runnerToken", NULL::text AS "jobHandle", NULL::text AS version
    FROM kabiro.project p WHERE p.id=${projectID} AND p.staging_preview IS NOT NULL
      AND ((p.staging_preview->>'runtimeAttemptId') IS NULL OR (p.staging_preview->>'runtimeAttemptId')=${attemptID}
        OR EXISTS(SELECT 1 FROM kabiro.runtime_attempt pred WHERE pred.id=(p.staging_preview->>'runtimeAttemptId')::uuid AND pred.state='stopped'))`;
  if (!scope)
    throw new CommandError("conflict", "Current native Staging Preview intent is required");
  return { ...scope, projectID, changeID: null };
}

export async function substrateVerificationAuthorityIn(
  sql: Tx,
  projectID: string,
  verificationID: string,
  userID: string,
  attemptID?: string,
) {
  await projectAuthorityIn(sql, userID, projectID);
  const [row] = await sql<
    {
      revision: string;
      repository: string;
      actorTemplatePath: string;
      attemptID: string | null;
      runnerUUID: string;
      runnerToken: string;
      jobHandle: string;
    }[]
  >`
    SELECT v.commit_sha AS revision, p.repository_url AS repository, p.actor_template_path AS "actorTemplatePath",
      v.runtime_attempt_id AS "attemptID", v.meta->>'runnerUuid' AS "runnerUUID", v.meta->>'runnerToken' AS "runnerToken", v.meta->>'runnerJobHandle' AS "jobHandle"
    FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id AND t.trashed_at IS NULL
    JOIN kabiro.project p ON p.id=c.project_id JOIN kabiro.verification v ON v.change_id=c.id AND v.id=${verificationID}
    WHERE c.project_id=${projectID} AND c.state='active' AND c.cancel_requested_at IS NULL
      AND NOT c.session_stop_pending AND c.session_state IS DISTINCT FROM 'stopped'
      AND v.created_by=${userID} AND v.state IN ('pending','runner-starting','running') AND v.action_run_id IS NOT NULL
      AND (v.meta->>'runnerUuid') IS NOT NULL AND (v.meta->>'runnerToken') IS NOT NULL AND (v.meta->>'runnerJobHandle') IS NOT NULL
      AND (${attemptID ? sql`(v.runtime_attempt_id IS NULL OR v.runtime_attempt_id=${attemptID})` : sql`v.runtime_attempt_id IS NULL`})`;
  if (!row)
    throw new CommandError("conflict", "Current exact native Verification authority is required");
  return { ...row, projectID, changeID: null };
}

export async function authorizeRuntimeSourceIn(
  _database: SubstrateDatabase,
  sql: Tx,
  attemptID: string,
): Promise<string> {
  const [a] = await sql<{ repository: string }[]>`
    SELECT p.repository_url AS repository
    FROM kabiro.runtime_attempt a
    JOIN kabiro.project p ON p.id=a.project_id
    LEFT JOIN kabiro.change c ON c.id=a.change_id
    LEFT JOIN kabiro.ticket t ON t.id=c.ticket_id
    WHERE a.id=${attemptID} AND a.provision_intent IS NOT NULL AND a.actor_uid IS NOT NULL
      AND a.state IN ('starting','ready') AND a.deleted_at IS NULL AND a.ready_at IS NULL
      AND (a.change_id IS NULL OR (c.id IS NOT NULL AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL))
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n
        WHERE n.generation>a.generation
          AND ((a.workspace_id IS NOT NULL AND n.workspace_id=a.workspace_id)
            OR (a.isolated_owner_id IS NOT NULL AND n.isolated_owner_id=a.isolated_owner_id)))`;
  if (!a) throw new CommandError("forbidden", "Current native Source grant required");
  return a.repository;
}

export async function bindStagingPromotionAttemptIn(
  tx: Tx,
  projectID: string,
  promotionID: string,
  attemptID: string,
) {
  const [linked] = await tx<{ id: string }[]>`
    UPDATE kabiro.change
    SET staging_promotion = staging_promotion || jsonb_build_object('replacementRuntimeAttemptId', ${attemptID}::text, 'state', 'starting', 'updatedAt', now())
    WHERE project_id=${projectID} AND staging_promotion->>'id'=${promotionID}
      AND (staging_promotion->>'replacementRuntimeAttemptId') IS NULL AND staging_promotion->>'state'='pending' RETURNING id`;
  if (!linked) throw new Error("Promotion execution owner changed before binding");
  return linked.id;
}
