import { readFileSync } from "node:fs";
import { sql as expression } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "#db/client";
import { runtimeIdentity } from "#domain/runtime";
import { type ComputeSize, computeTierResources, type ExecutionPolicy } from "#domain/usage";
import {
  createPersistentSubstrateControl,
  createSubstrateControl,
  nativeRuntime,
  routerURLSchema,
  SUBSTRATE_CONTROL_DEFAULTS,
  type SubstrateControl,
  substrateConnection,
} from "./substrate-control";
import { SUBSTRATE_RESERVED_NAMES, substrateDigestImageSchema } from "./substrate-project-template";
import { withRuntimeSingleflight } from "../../shared/singleflight";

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
export const projectAtespaceName = (projectID: string) => `proj-${projectID.replaceAll("-", "")}`;
export const freshActorName = (id: string) =>
  `ws-${id.slice(0, 8)}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;
export const warmBaseTagName = (templateName: string, templateUID?: string) => {
  const suffix = templateUID ? `-${templateUID.replaceAll("-", "").slice(0, 8)}` : "";
  const maxBase = 63 - 5 - suffix.length;
  const base = templateName.slice(0, maxBase).replace(/-+$/, "");
  return `warm-${base}${suffix}`;
};
export function canWarmForkTemplate(template: Record<string, unknown>): boolean {
  const snap = template["snapshotConfig"] as { preferredFidelity?: unknown } | undefined;
  if (snap?.preferredFidelity !== "SNAPSHOT_FIDELITY_ROOTFS") return false;
  const volumes = Array.isArray(template["volumes"])
    ? (template["volumes"] as Array<{ name?: unknown; durableDir?: unknown }>)
    : [];
  const statefulVolumes = new Set(
    volumes
      .filter(
        (v) =>
          typeof v?.name === "string" &&
          !SUBSTRATE_RESERVED_NAMES.has(v.name) &&
          v.durableDir !== undefined,
      )
      .map((v) => v.name as string),
  );
  const containers = Array.isArray(template["containers"])
    ? (template["containers"] as Array<{
        name?: unknown;
        volumeMounts?: Array<{ name?: unknown }>;
      }>)
    : [];
  return !containers.some(
    (c) =>
      typeof c?.name === "string" &&
      c.name !== "work" &&
      Array.isArray(c.volumeMounts) &&
      c.volumeMounts.some((m) => typeof m?.name === "string" && statefulVolumes.has(m.name)),
  );
}
export const substrateStagingOwner = (projectID: string) =>
  runtimeIdentity(`staging:${projectID}`, 1).attemptID;
export const substrateBrowserResources = { cpuMilli: 1500, memoryMiB: 1536 } as const;

const installationConfiguration = z.strictObject({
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
  router: z
    .strictObject({
      url: routerURLSchema.optional(),
      caFile: z.string().startsWith("/").optional(),
      credentialFile: z.string().startsWith("/").optional(),
      browserImage: substrateDigestImageSchema.optional(),
    })
    .optional(),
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
  const connection = {
    bridge: SUBSTRATE_CONTROL_DEFAULTS.bridge,
    endpoint: SUBSTRATE_CONTROL_DEFAULTS.endpoint,
    caFile: SUBSTRATE_CONTROL_DEFAULTS.caFile,
    tokenFile: SUBSTRATE_CONTROL_DEFAULTS.tokenFile,
    ...objectRecord(raw["connection"]),
  };
  const [ns, sa] = [env["KABIRO_NAMESPACE"], env["KABIRO_SERVICE_ACCOUNT"]];
  const derivedPrincipal = ns && sa ? `user:system:serviceaccount:${ns}:${sa}` : undefined;
  let derivedWorkloadImage: string | undefined;
  try {
    const parsed = JSON.parse(env["KABIRO_RUNTIME_ARTIFACTS"]?.trim() || "null") as Record<
      string,
      unknown
    > | null;
    if (typeof parsed?.["runtime-host"] === "string") derivedWorkloadImage = parsed["runtime-host"];
  } catch {}
  const { deployment: _d, database: _db, ...rest } = raw;
  return {
    ...rest,
    connection,
    provisioner: {
      ...connection,
      tokenFile: SUBSTRATE_CONTROL_DEFAULTS.provisionerTokenFile,
      ...objectRecord(raw["provisioner"]),
    },
    ...(rest["editorPrincipal"] === undefined && derivedPrincipal
      ? { editorPrincipal: derivedPrincipal }
      : {}),
    ...(rest["workloadImage"] === undefined && derivedWorkloadImage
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
  editor: SubstrateControl;
  owner: SubstrateControl;
  projectID?: string;
}): Promise<string | undefined> {
  await withRuntimeSingleflight(`project-atespace:${input.projectID ?? input.atespace}`, () =>
    input.owner.ensureAtespace(input.atespace, input.editorPrincipal),
  );
  const ensured = await withRuntimeSingleflight(
    `project-template:${input.atespace}:${input.template.metadata.name}`,
    () =>
      input.editor.ensureActorTemplate(
        { atespace: input.atespace, name: input.template.metadata.name },
        input.template,
      ),
  );
  return typeof ensured?.metadata?.uid === "string" ? ensured.metadata.uid : undefined;
}

export async function deleteNativeActorAndTemplate(
  control: SubstrateControl,
  ref: { atespace: string; actorName: string },
): Promise<boolean> {
  if (!ref.atespace || !ref.actorName) return true;
  const target = { atespace: ref.atespace, name: ref.actorName };
  return (await control.deleteActor(target)) && (await control.deleteActorTemplate(target));
}

export function applyProjectExecutionPolicy(
  base: SubstrateInstallationConfiguration,
  policy: Pick<ExecutionPolicy, "computeTier" | "egressHosts">,
  options: { applyTier?: boolean; kind?: "workspace" | "preview" } = {},
): SubstrateInstallationConfiguration {
  const egressHosts = [...new Set([...base.egressHosts, ...policy.egressHosts])];
  let resources = base.resources;
  if (options.applyTier) {
    const tierBase = computeTierResources(policy.computeTier, options.kind ?? "workspace");
    resources = base.resources
      ? {
          cpuMilli: Math.min(tierBase.cpuMilli, base.resources.cpuMilli),
          memoryMiB: Math.min(tierBase.memoryMiB, base.resources.memoryMiB),
        }
      : tierBase;
  }
  return { ...base, egressHosts, ...(resources ? { resources } : {}) };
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
