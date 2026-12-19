import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql as expression } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "#db/client";
import { runtimeIdentity } from "#domain/runtime";
import {
  type ComputeSize,
  computeTierResources,
  type ExecutionPolicy,
  nextOomStepUp,
  tierOomCeiling,
} from "#domain/usage";
import {
  asSubstrateControl,
  createPersistentSubstrateControl,
  createSubstrateControl,
  isSubstrateRPCError,
  type NativeTagRef,
  nativeRuntime,
  routerURLSchema,
  SUBSTRATE_CONTROL_DEFAULTS,
  type SubstrateCall,
  type SubstrateControl,
  substrateConnection,
} from "#runtime-kubernetes/substrate-control";
import { substrateDigestImageSchema } from "#runtime-kubernetes/substrate-project-template";
import { withRuntimeSingleflight } from "../../platform/installation/maintenance";
import { policyIn } from "../../platform/usage/api";

const inFlightOperations = new Set<Promise<unknown>>();

export function trackNativeOperation<T>(operation: Promise<T>) {
  inFlightOperations.add(operation);
  const done = () => void inFlightOperations.delete(operation);
  operation.then(done, done);
  return operation;
}

export async function drainNativeOperations(timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (inFlightOperations.size && Date.now() < deadline) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...inFlightOperations]),
        new Promise<void>((r) => {
          timer = setTimeout(r, Math.max(1, deadline - Date.now()));
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return inFlightOperations.size;
}

export const substrateResources = z.strictObject({
  cpuMilli: z.number().int().positive().max(1_000_000),
  memoryMiB: z.number().int().positive().max(10_000_000),
});

export const substrateResourceReservation = (config: {
  resources?: ComputeSize | undefined;
}): ComputeSize =>
  config.resources ? { ...config.resources } : computeTierResources("small", "workspace");

export const maxComputeSize = (sizes: readonly (ComputeSize | null)[]): ComputeSize | null =>
  sizes.reduce<ComputeSize | null>(
    (m, s) => (s && (!m || s.memoryMiB > m.memoryMiB) ? s : m),
    null,
  );

const OOM_CRASH_PATTERN =
  /oom|out of memory|cannot allocate memory|memory limit|exit code 137|sigkill|gvisor sandbox exited|actor_state_crashed|crashed/i;

export const isOomOrMemoryCrash = (cause: unknown, actorState?: string): boolean => {
  const msg = cause instanceof Error ? cause.message : String(cause ?? "");
  return (
    !/resourceexhausted|no worker has room/i.test(msg) &&
    (actorState === "ACTOR_STATE_CRASHED" || OOM_CRASH_PATTERN.test(msg))
  );
};

export const isSourceTagFallbackRPC = (e: unknown) =>
  isSubstrateRPCError(e) && ["NotFound", "FailedPrecondition", "InvalidArgument"].includes(e.code);

export const projectAtespaceName = (projectID: string) => `proj-${projectID.replaceAll("-", "")}`;
export const actorNameForAttempt = (attemptID: string) =>
  `runtime-${attemptID.replaceAll("-", "")}`;
export const substrateStagingOwner = (projectID: string) =>
  runtimeIdentity(`staging:${projectID}`, 1).attemptID;

const routerConfiguration = z.strictObject({
  url: routerURLSchema.optional(),
  caFile: z.string().startsWith("/").optional(),
  credentialFile: z.string().startsWith("/").optional(),
  browserImage: substrateDigestImageSchema.optional(),
});

const installationConfiguration = z.strictObject({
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
      !(u.username || u.password || u.search || u.hash) &&
      u.pathname === "/internal/runtime-connect"
    );
  }, "Native Connector requires an exact WSS Kabiro endpoint"),
  publicOrigin: z
    .url()
    .refine((v) => {
      const u = new URL(v);
      return ["http:", "https:"].includes(u.protocol) && u.origin === v;
    })
    .optional(),
  kabiroCAFile: z.string().startsWith("/").optional(),
  workloadImage: substrateDigestImageSchema,
  resources: substrateResources.optional(),
  browserResources: substrateResources.optional(),
  router: routerConfiguration.optional(),
  profile: z.string().min(1).max(63),
  runtime: nativeRuntime,
  workerSelector: z.record(z.string(), z.string()).refine((l) => Object.keys(l).length > 0),
  egressHosts: z.array(z.string().regex(/^[a-z0-9.-]+$/)),
  openRegistryEgress: z.boolean().optional(),
});

export type SubstrateInstallationConfiguration = z.infer<typeof installationConfiguration>;

export function substrateInstallationConfiguration(
  input: unknown,
): SubstrateInstallationConfiguration {
  const parsed = installationConfiguration.parse(input);
  return { ...parsed, resources: parsed.resources ?? computeTierResources("small", "workspace") };
}

const objectRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function defaultWorkloadImage(env: Record<string, string | undefined>): string | undefined {
  const raw = env["KABIRO_RUNTIME_ARTIFACTS"]?.trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return typeof parsed["runtime-host"] === "string" ? parsed["runtime-host"] : undefined;
  } catch {
    return undefined;
  }
}

export function applyActorEdgeConfiguration(
  raw: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const [conn, forge, ca] = [
    env["KABIRO_ACTOR_CONNECTOR_URL"],
    env["KABIRO_FORGEJO_ACTOR_URL"],
    env["KABIRO_ACTOR_CA_FILE"],
  ];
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
  const stripLegacyConn = (v: unknown) => {
    const { serverName: _s, ...c } = objectRecord(v);
    return c;
  };
  const connection = {
    bridge: SUBSTRATE_CONTROL_DEFAULTS.bridge,
    endpoint: SUBSTRATE_CONTROL_DEFAULTS.endpoint,
    caFile: SUBSTRATE_CONTROL_DEFAULTS.caFile,
    tokenFile: SUBSTRATE_CONTROL_DEFAULTS.tokenFile,
    ...stripLegacyConn(raw["connection"]),
  };
  const provisioner = {
    ...connection,
    tokenFile: SUBSTRATE_CONTROL_DEFAULTS.provisionerTokenFile,
    ...stripLegacyConn(raw["provisioner"]),
  };
  const ns = env["KABIRO_NAMESPACE"];
  const sa = env["KABIRO_SERVICE_ACCOUNT"];
  const derivedPrincipal = ns && sa ? `user:system:serviceaccount:${ns}:${sa}` : undefined;
  const derivedWorkloadImage = defaultWorkloadImage(env);
  const { deployment: _d, database: _db, ...rest } = raw;
  return {
    ...rest,
    connection,
    provisioner,
    ...(rest["editorPrincipal"] !== undefined
      ? {}
      : derivedPrincipal
        ? { editorPrincipal: derivedPrincipal }
        : {}),
    ...(rest["workloadImage"] !== undefined
      ? {}
      : derivedWorkloadImage
        ? { workloadImage: derivedWorkloadImage }
        : {}),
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

const persistentControlCache = new Map<string, SubstrateControl>();

export function cachedPersistentControl(
  connection: SubstrateInstallationConfiguration["connection"],
): SubstrateControl {
  const key = `${connection.bridge}\0${connection.endpoint}\0${connection.tokenFile}\0${connection.caFile}`;
  let client = persistentControlCache.get(key);
  if (!client) {
    client = createSubstrateControl(createPersistentSubstrateControl(connection));
    persistentControlCache.set(key, client);
  }
  return client;
}

export async function ensureSubstrateResources(input: {
  atespace: string;
  editorPrincipal: string;
  template: { metadata: { name: string } } & Record<string, unknown>;
  editor: SubstrateCall | SubstrateControl;
  owner: SubstrateCall | SubstrateControl;
  projectID?: string;
}): Promise<void> {
  const { atespace, editorPrincipal, template } = input;
  const editor = asSubstrateControl(input.editor);
  const owner = asSubstrateControl(input.owner);
  await withRuntimeSingleflight(`project-atespace:${input.projectID ?? atespace}`, () =>
    owner.ensureAtespace(atespace, editorPrincipal),
  );
  await withRuntimeSingleflight(`project-template:${atespace}:${template.metadata.name}`, () =>
    editor.ensureActorTemplateExists(template),
  );
}

export async function deleteNativeActorAndTemplate(
  control: SubstrateCall | SubstrateControl,
  ref: { atespace: string; actorName: string },
): Promise<boolean> {
  if (!ref.atespace || !ref.actorName) return true;
  const client = asSubstrateControl(control);
  const target = { atespace: ref.atespace, name: ref.actorName };
  return (await client.deleteActor(target)) && (await client.deleteActorTemplate(target));
}

const applyOomStepUp = (base: ComputeSize, prior: ComputeSize | null): ComputeSize =>
  prior && prior.memoryMiB > base.memoryMiB
    ? { cpuMilli: Math.max(base.cpuMilli, prior.cpuMilli), memoryMiB: prior.memoryMiB }
    : base;

export function applyProjectExecutionPolicy(
  base: SubstrateInstallationConfiguration,
  policy: Pick<ExecutionPolicy, "computeTier" | "egressHosts" | "cpuMilli" | "memoryMiB">,
  options: {
    applyTier?: boolean;
    kind?: "workspace" | "preview";
    oomStepFrom?: ComputeSize | null;
  } = {},
): SubstrateInstallationConfiguration {
  const egressHosts = [...new Set([...base.egressHosts, ...policy.egressHosts])];
  let resources = base.resources;
  if (options.applyTier) {
    const tierBase = computeTierResources(policy.computeTier, options.kind ?? "workspace");
    const tc = tierOomCeiling(policy.computeTier);
    const resolved = options.oomStepFrom
      ? applyOomStepUp(
          tierBase,
          nextOomStepUp(options.oomStepFrom, {
            cpuMilli:
              policy.cpuMilli !== null ? Math.min(tc.cpuMilli, policy.cpuMilli) : tc.cpuMilli,
            memoryMiB:
              policy.memoryMiB !== null ? Math.min(tc.memoryMiB, policy.memoryMiB) : tc.memoryMiB,
          }),
        )
      : tierBase;
    resources = base.resources
      ? {
          cpuMilli: Math.min(resolved.cpuMilli, base.resources.cpuMilli),
          memoryMiB: Math.min(resolved.memoryMiB, base.resources.memoryMiB),
        }
      : resolved;
  }
  return { ...base, egressHosts, ...(resources ? { resources } : {}) };
}

export async function previousCrashedOomResources(
  db: DbExecutor,
  ownerID: string,
  kind: "workspace" | "staging" | "publication" | "verification",
): Promise<ComputeSize | null> {
  const where =
    kind === "workspace"
      ? expression`workspace_id=${ownerID}`
      : kind === "verification"
        ? expression`verification_id=${ownerID} AND isolated_kind='verification'`
        : expression`isolated_owner_id=${ownerID} AND isolated_kind=${kind}`;
  const [row] = await db.execute<{
    failure: string | null;
    oomCrashed: boolean;
    cpuMilli: number;
    memoryMiB: number;
  }>(expression`SELECT failure, oom_crashed AS "oomCrashed", cpu_milli AS "cpuMilli", memory_mib AS "memoryMiB"
    FROM kabiro.runtime_attempt WHERE ${where} ORDER BY generation DESC LIMIT 1`);
  if (!row) return null;
  return row.oomCrashed || OOM_CRASH_PATTERN.test(row.failure ?? "")
    ? { cpuMilli: row.cpuMilli, memoryMiB: row.memoryMiB }
    : null;
}

export const substrateBrowserResources = { cpuMilli: 1500, memoryMiB: 1536 } as const;
const substratePreviewDesktopResources = { cpuMilli: 1000, memoryMiB: 1024 } as const;

export async function resolveBrowserComputeSize(
  db: DbExecutor,
  projectID: string,
  kind: "browser" | "preview",
  installation: SubstrateInstallationConfiguration,
  lastOom: ComputeSize | null,
): Promise<ComputeSize> {
  const { effective } = await policyIn(db, projectID);
  const br = installation.browserResources;
  const base: ComputeSize =
    effective.computeTier !== "small"
      ? computeTierResources(effective.computeTier, kind)
      : kind === "preview"
        ? br
          ? {
              cpuMilli: Math.min(br.cpuMilli, substratePreviewDesktopResources.cpuMilli),
              memoryMiB: Math.min(br.memoryMiB, substratePreviewDesktopResources.memoryMiB),
            }
          : computeTierResources("small", "preview")
        : (br ?? substrateBrowserResources);
  return applyOomStepUp(base, lastOom ? nextOomStepUp(lastOom) : null);
}

export const baseTagName = (
  templateName: string,
  envVersion: number,
  scope: "development" | "main-preview" = "development",
): string | null =>
  !/^tpl-[a-f0-9]{8,58}$/.test(templateName) || !Number.isInteger(envVersion) || envVersion < 0
    ? null
    : `base-${createHash("sha256").update(`${scope}:${templateName}:${envVersion}`).digest("hex").slice(0, 12)}`;

const baseTagTarget = (
  control: SubstrateCall | SubstrateControl,
  atespace: string,
  templateName: string,
  envVersion: number,
  scope: "development" | "main-preview" = "development",
) => {
  const name = atespace.startsWith("proj-") ? baseTagName(templateName, envVersion, scope) : null;
  return name ? { client: asSubstrateControl(control), tagRef: { atespace, name } } : null;
};

export async function ensureProjectBaseTag(
  control: SubstrateCall | SubstrateControl,
  input: {
    atespace: string;
    templateName: string;
    envVersion: number;
    actorName: string;
    scope?: "development" | "main-preview" | undefined;
  },
): Promise<NativeTagRef | null> {
  const target = baseTagTarget(
    control,
    input.atespace,
    input.templateName,
    input.envVersion,
    input.scope ?? "development",
  );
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
    return isSubstrateRPCError(error, "AlreadyExists") ? target.tagRef : null;
  }
}

export async function resolveProjectBaseTag(
  control: SubstrateCall | SubstrateControl,
  atespace: string,
  templateName: string,
  envVersion: number,
  expectedTemplateUid?: string,
  scope: "development" | "main-preview" = "development",
): Promise<NativeTagRef | undefined> {
  const target = baseTagTarget(control, atespace, templateName, envVersion, scope);
  if (!target) return undefined;
  try {
    const tag = await target.client.getTag(target.tagRef);
    return tag?.status?.snapshot?.durableSnapshot?.state === "SNAPSHOT_STORAGE_STATE_COMPLETED" &&
      (!expectedTemplateUid || tag.status.actorTemplateUid === expectedTemplateUid)
      ? target.tagRef
      : undefined;
  } catch {
    return undefined;
  }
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

export async function readProjectEnvironmentIn(
  db: DbExecutor,
  projectID: string,
  environmentName: "development" | "main-preview",
) {
  const [row] = await db.execute<{
    environments: Record<string, { version: number; secretKey?: string | null }> | null;
  }>(expression`SELECT environments FROM kabiro.project WHERE id=${projectID}`);
  const env = row?.environments?.[environmentName];
  return env ? { version: Number(env.version), secretKey: env.secretKey ?? null } : undefined;
}
