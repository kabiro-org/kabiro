import { readFileSync, statSync } from "node:fs";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "#db/client";
import { project, ticket as ticketTable, workspace } from "#db/schema";
import { runtimeIdentity } from "#domain/runtime";
import { substrateDigestImageSchema } from "#domain/system-contract";
import { computeTierResources, type ExecutionPolicy } from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import {
  createSubstrateControl,
  SUBSTRATE_CONTROL_DEFAULTS,
  type SubstrateControl,
} from "./substrate-control";

const substrateConnection = z.strictObject({
  bridge: z.string().startsWith("/"),
  endpoint: z.string().min(1),
  caFile: z.string().startsWith("/"),
  tokenFile: z.string().startsWith("/"),
});

export const nativeRuntime = z.object({
  sandboxClass: z.enum(["gvisor", "microvm"]),
  version: z.object({
    schemaVersion: z.literal("v1"),
    attributes: z.array(z.object({ key: z.string(), value: z.string() })).min(1),
  }),
});

export const substrateBrowserInstallationSchema = z.strictObject({
  image: substrateDigestImageSchema,
  routerURL: z.url(),
  caFile: z.string().startsWith("/"),
  credentialFile: z.string().startsWith("/"),
});
export type SubstrateBrowserInstallation = z.infer<typeof substrateBrowserInstallationSchema>;

const substrateResources = z.strictObject({
  cpuMilli: z.number().int().positive().max(1_000_000),
  memoryMiB: z.number().int().positive().max(10_000_000),
});

const installationConfiguration = z.strictObject({
  connection: substrateConnection,
  provisioner: substrateConnection,
  editorPrincipal: z.string().regex(/^user:system:serviceaccount:[a-z0-9-]+:[a-z0-9-]+$/),
  connectorURL: z.url(),
  publicOrigin: z.url().optional(),
  kabiroCAFile: z.string().startsWith("/").optional(),
  workloadImage: substrateDigestImageSchema,
  resources: substrateResources.optional(),
  browserResources: substrateResources.optional(),
  router: z
    .strictObject({
      url: z.url().optional(),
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
  return {
    ...raw,
    connection,
    provisioner: {
      ...connection,
      tokenFile: SUBSTRATE_CONTROL_DEFAULTS.provisionerTokenFile,
      ...objectRecord(raw["provisioner"]),
    },
    ...(raw["editorPrincipal"] === undefined && derivedPrincipal
      ? { editorPrincipal: derivedPrincipal }
      : {}),
    ...(raw["workloadImage"] === undefined && derivedWorkloadImage
      ? { workloadImage: derivedWorkloadImage }
      : {}),
    ...(conn ? { connectorURL: conn } : {}),
    ...(publicOrigin ? { publicOrigin } : {}),
    ...(ca ? { kabiroCAFile: ca } : {}),
    egressHosts,
  };
}

const CONFIG_ENV_KEYS = [
  "KABIRO_ACTOR_CONNECTOR_URL",
  "KABIRO_FORGEJO_ACTOR_URL",
  "KABIRO_ACTOR_CA_FILE",
  "KABIRO_BASE_URL",
  "KABIRO_NAMESPACE",
  "KABIRO_SERVICE_ACCOUNT",
  "KABIRO_RUNTIME_ARTIFACTS",
] as const;

let cachedInstallation:
  | {
      readonly key: string;
      readonly value: SubstrateInstallationConfiguration;
    }
  | undefined;

export function configuredSubstrateInstallation() {
  const file = process.env["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"];
  if (!file) return undefined;
  const stat = statSync(file);
  const envKey = CONFIG_ENV_KEYS.map((k) => process.env[k] ?? "").join("\0");
  const key = `${file}\0${stat.mtimeMs}\0${stat.size}\0${stat.ino}\0${envKey}`;
  if (cachedInstallation?.key === key) return cachedInstallation.value;
  const value = substrateInstallationConfiguration({
    openRegistryEgress: true,
    ...applyActorEdgeConfiguration(JSON.parse(readFileSync(file, "utf8"))),
  });
  cachedInstallation = { key, value };
  return value;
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

const inFlightOperations = new Set<Promise<unknown>>();
export const projectAtespaceName = (projectID: string) => `proj-${projectID.replaceAll("-", "")}`;

export function trackNativeOperation<T>(operation: Promise<T>) {
  inFlightOperations.add(operation);
  const done = () => void inFlightOperations.delete(operation);
  operation.then(done, done);
  return operation;
}

export async function drainNativeOperations(timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (inFlightOperations.size && Date.now() < deadline) {
    await Promise.race([
      Promise.allSettled([...inFlightOperations]),
      Bun.sleep(Math.max(1, deadline - Date.now())),
    ]);
  }
  return inFlightOperations.size;
}

const persistentControlCache = new Map<string, SubstrateControl>();
export function cachedPersistentControl(
  connection: SubstrateInstallationConfiguration["connection"],
): SubstrateControl {
  const key = `${connection.bridge}\0${connection.endpoint}\0${connection.tokenFile}\0${connection.caFile}`;
  let client = persistentControlCache.get(key);
  if (!client) {
    client = createSubstrateControl(connection);
    persistentControlCache.set(key, client);
    if (persistentControlCache.size > 64) {
      const oldest = persistentControlCache.keys().next().value;
      if (oldest !== undefined) persistentControlCache.delete(oldest);
    }
  }
  return client;
}

export const substrateStagingOwner = (projectID: string) =>
  runtimeIdentity(`staging:${projectID}`).attemptID;

export async function authorizeRuntimeSourceIn(
  tx: DbExecutor,
  workspaceID: string,
): Promise<string> {
  const [ws] = await tx
    .select({ repository: project.repositoryUrl })
    .from(workspace)
    .innerJoin(project, eq(project.id, workspace.projectId))
    .leftJoin(ticketTable, eq(ticketTable.id, workspace.ticketId))
    .where(
      and(
        eq(workspace.id, workspaceID),
        isNotNull(workspace.spec),
        isNotNull(workspace.actorUid),
        or(
          isNull(workspace.ticketId),
          and(isNotNull(ticketTable.id), isNull(ticketTable.trashedAt)),
        ),
      ),
    );
  if (!ws) throw new CommandError("forbidden", "Current native Source grant required");
  return ws.repository;
}
