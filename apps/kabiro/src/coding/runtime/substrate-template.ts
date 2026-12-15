import { createHash, createHmac } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import type { DatabaseTransaction } from "#db/client";
import type { SystemContract } from "#domain/system-contract";
import type { NativeRuntime, SubstrateConnection } from "#runtime-kubernetes/substrate-control";
import {
  parseSubstrateProjectTemplate,
  type SubstrateProjectTemplate,
  SubstrateProjectTemplateError,
  substrateProjectSource,
} from "#runtime-kubernetes/substrate-project-template";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { runtimeSourceCapability } from "./git-http";
import { substrateResourceReservation, substrateResources } from "./substrate-resources";

export const OOM_CRASH_PATTERN =
  /oom|out of memory|cannot allocate memory|memory limit|exit code 137|sigkill|gvisor sandbox exited|actor_state_crashed|crashed/i;

export const isOomOrMemoryCrash = (cause: unknown, actorState?: string): boolean => {
  const msg = cause instanceof Error ? cause.message : String(cause ?? "");
  return (
    !/resourceexhausted|no worker has room/i.test(msg) &&
    (actorState === "ACTOR_STATE_CRASHED" || OOM_CRASH_PATTERN.test(msg))
  );
};

function canonicalSubstrateJSON(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalSubstrateJSON);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonicalSubstrateJSON(v)]),
    );
  return value;
}

export function substrateTemplateSHA256(value: unknown) {
  const { metadata: _m, status: _s, ...spec } = z.record(z.string(), z.unknown()).parse(value);
  return createHash("sha256")
    .update(JSON.stringify(canonicalSubstrateJSON(spec)))
    .digest("hex");
}

const actorResourceLimits = (r: { cpuMilli: number; memoryMiB: number }) => ({
  limits: { cpuMillicores: String(r.cpuMilli), memoryBytes: String(r.memoryMiB * 1024 ** 2) },
});
const actorIdentityVolume = (name: string) => ({
  name,
  systemInfo: {
    dataSources: [
      { actorMetadata: { items: [{ field: "ACTOR_METADATA_FIELD_UID", path: "uid" }] } },
    ],
  },
});

export type SubstrateDynamicBootstrap = {
  version: 2;
  projectId: string;
  controlUrl: string;
  bootstrapToken: string;
  kabiroCA: string;
  entryTokens: Record<string, string>;
};

const bootstrapCACache = new Map<string, string>();
const fileStatKey = (file: string | undefined) => {
  if (!file) return "";
  const st = statSync(file);
  return `${file}:${st.ino}:${st.size}:${st.mtimeMs}`;
};

export function substrateBootstrapCA(kabiroCAFile?: string) {
  const registryCAFile = process.env["KABIRO_REGISTRY_CA_FILE"];
  const useRegistryCA =
    Boolean(registryCAFile) &&
    registryCAFile !== "/etc/ssl/certs/ca-certificates.crt" &&
    registryCAFile !== kabiroCAFile;
  const cacheKey = `${fileStatKey(kabiroCAFile)}\0${useRegistryCA ? fileStatKey(registryCAFile) : ""}`;
  const cached = bootstrapCACache.get(cacheKey);
  if (cached !== undefined) return cached;
  const publicCA = (file: string) => {
    const pem = readFileSync(file, "utf8");
    if (!pem.includes("-----BEGIN CERTIFICATE-----") || pem.includes("PRIVATE KEY"))
      throw new Error("Native bootstrap trust must contain public certificates only");
    return pem;
  };
  const kabiroCA = kabiroCAFile ? publicCA(kabiroCAFile) : "";
  let bundle = kabiroCA;
  if (useRegistryCA && registryCAFile) {
    const registryCA = publicCA(registryCAFile).trim();
    bundle = !kabiroCA
      ? `${registryCA}\n`
      : kabiroCA.includes(registryCA)
        ? kabiroCA
        : `${kabiroCA.trimEnd()}\n${registryCA}\n`;
  }
  if (bootstrapCACache.size >= 16) bootstrapCACache.clear();
  bootstrapCACache.set(cacheKey, bundle);
  return bundle;
}

const RESERVED_VOLUMES = new Set([
  "kabiro-state",
  "kabiro-public",
  "kabiro-skills",
  "kabiro-tools",
  "kabiro-trust",
  "kabiro-identity",
]);

export function renderSubstrateTemplate(
  atespace: string,
  config: {
    workloadImage: string;
    workerSelector: Record<string, string>;
    resources?: { cpuMilli: number; memoryMiB: number } | undefined;
  },
  bootstrap: SubstrateDynamicBootstrap,
  projectTemplate: SubstrateProjectTemplate,
  templateName?: string,
) {
  const resources = substrateResourceReservation(config);
  const project = structuredClone(projectTemplate);
  if (project.volumes.some((v) => RESERVED_VOLUMES.has(v.name)))
    throw new Error("Kabiro state and public trust volumes belong to Kabiro control");
  const sourceVolume = project.volumes.find((v) => v.name === "source");
  if (!sourceVolume || !("durableDir" in sourceVolume))
    throw new Error("Project source volume must be a durable directory");
  const toolsPath = "/opt/kabiro-tools";
  const publicTrustPath = "/run/kabiro-public";
  const skillsPath = "/run/kabiro-skills";
  const projectTransportEnv = [
    ...["SSL_CERT_FILE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS"].map((name) => ({
      name,
      value: `${publicTrustPath}/trust.pem`,
    })),
    { name: "NODE_USE_ENV_PROXY", value: "1" },
  ];
  const reservedEnv = new Set(["KABIRO_NATIVE_PROJECT", ...projectTransportEnv.map((e) => e.name)]);
  const nativeMounts = [
    { name: "kabiro-public", mountPath: publicTrustPath },
    { name: "kabiro-trust", mountPath: "/run/ate/egress-trust-bundle" },
    { name: "kabiro-identity", mountPath: "/run/ate/identity" },
  ];
  const projectCheckout = `${substrateProjectSource(project)}/project`;
  const controlBootstrap = {
    version: 2 as const,
    projectId: bootstrap.projectId,
    controlUrl: bootstrap.controlUrl,
    bootstrapToken: bootstrap.bootstrapToken,
    kabiroCA: bootstrap.kabiroCA,
    workspaceFolder: "/var/lib/kabiro/source/project",
    connectorStateDir: "/var/lib/kabiro/control",
  };
  const containers = project.containers.map(
    ({ command, args, env, volumeMounts, ...container }) => {
      const entryToken = bootstrap.entryTokens[container.name];
      if (!entryToken) throw new Error(`Native Project entry token is missing: ${container.name}`);
      if (
        volumeMounts?.some(({ mountPath }) =>
          [toolsPath, publicTrustPath, skillsPath].some(
            (p) =>
              mountPath === p || mountPath.startsWith(`${p}/`) || p.startsWith(`${mountPath}/`),
          ),
        )
      )
        throw new Error("Project volumes must not overlap Kabiro tools, public trust or Skills");
      const work = container.name === "work";
      const argv = [...(command ?? []), ...(args ?? [])];
      const nativeProject = {
        version: 2 as const,
        projectId: bootstrap.projectId,
        container: container.name,
        controlUrl: bootstrap.controlUrl,
        entryToken,
        kabiroCA: bootstrap.kabiroCA,
        ...(work
          ? {
              workspaceFolder: projectCheckout,
              ...(command ? { preparation: { command: argv } } : {}),
            }
          : { command: argv }),
      };
      return {
        ...container,
        command: [`${toolsPath}/usr/local/bin/kabiro-runtime-connector`, "native-project"],
        env: [
          ...(env ?? []).filter(({ name }) => !reservedEnv.has(name)),
          { name: "KABIRO_NATIVE_PROJECT", value: JSON.stringify(nativeProject) },
          ...structuredClone(projectTransportEnv),
        ],
        securityContext: { capabilities: { drop: ["ALL"] } },
        volumeMounts: [
          ...(volumeMounts ?? []),
          { name: "kabiro-tools", mountPath: toolsPath },
          ...(work ? [{ name: "kabiro-skills", mountPath: skillsPath }] : []),
          ...structuredClone(nativeMounts),
        ],
      };
    },
  );
  const spec = {
    containers: [
      {
        name: "kabiro-control",
        image: config.workloadImage,
        command: ["/usr/local/bin/kabiro-runtime-connector", "native-parent"],
        env: [{ name: "KABIRO_SUBSTRATE_BOOTSTRAP", value: JSON.stringify(controlBootstrap) }],
        securityContext: {
          capabilities: {
            drop: ["ALL"],
            add: ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER", "KILL"],
          },
        },
        volumeMounts: [
          { name: "source", mountPath: "/var/lib/kabiro/source" },
          { name: "kabiro-state", mountPath: "/var/lib/kabiro/control" },
          { name: "kabiro-skills", mountPath: "/var/lib/kabiro/skills" },
          ...structuredClone(nativeMounts),
        ],
        wakeupProbe: { httpGet: { path: "/readyz", port: 18081 }, timeoutSeconds: 300 },
      },
      ...containers,
    ],
    resources: actorResourceLimits(resources),
    snapshotConfig: {
      preferredFidelity: project.snapshotConfig?.preferredFidelity ?? "SNAPSHOT_FIDELITY_MEMORY",
      goldenSnapshotConfig: {
        mode: project.snapshotConfig?.goldenSnapshotMode ?? "GOLDEN_SNAPSHOT_MODE_DISABLED",
      },
    },
    volumes: [
      ...project.volumes,
      { name: "kabiro-state", durableDir: {} },
      { name: "kabiro-public", durableDir: {} },
      { name: "kabiro-skills", durableDir: {} },
      { name: "kabiro-tools", image: { reference: config.workloadImage } },
      {
        name: "kabiro-trust",
        systemInfo: {
          dataSources: [
            {
              trustBundle: {
                names: ["egress-mitm.ate.dev", "system-roots.ate.dev"],
                path: "trust-bundle.pem",
              },
            },
          ],
        },
      },
      actorIdentityVolume("kabiro-identity"),
    ],
    workerSelector: { matchLabels: { ...config.workerSelector } },
  };
  return {
    metadata: {
      atespace,
      name: templateName ?? `tpl-${substrateTemplateSHA256(spec).slice(0, 16)}`,
    },
    ...spec,
  };
}

export const substrateBrowserResources = { cpuMilli: 1500, memoryMiB: 1536 } as const;
export const substratePreviewDesktopResources = { cpuMilli: 1000, memoryMiB: 1024 } as const;

const browserInput = z.strictObject({
  atespace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  actorName: z
    .string()
    .regex(/^(?:browser|preview-browser)-[a-f0-9]{32}$/)
    .optional(),
  image: z.string().regex(/^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$/),
  workerSelector: z.record(z.string(), z.string()).refine((v) => Object.keys(v).length > 0),
  resources: substrateResources.optional(),
  runtimeAttemptId: z.uuid(),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  sessionId: z.uuid(),
  turnId: z.uuid(),
  agentSessionId: z.string().startsWith("ses").max(200),
  ownerId: z.string().regex(/^[a-f0-9]{64}$/),
  token: z.string().regex(/^[a-f0-9]{64}$/),
  apps: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
        kind: z.literal("app"),
        target: z.url(),
        healthPath: z.string().optional(),
      }),
    )
    .min(1)
    .max(8),
});

export function renderSubstrateBrowserTemplate(input: z.infer<typeof browserInput>) {
  const value = browserInput.parse(input);
  const names = new Set<string>();
  const targets = new Set<string>();
  for (const app of value.apps) {
    const target = new URL(app.target);
    if (
      target.protocol !== "http:" ||
      !["127.0.0.1", "localhost"].includes(target.hostname) ||
      !target.port ||
      target.username ||
      target.password ||
      target.search ||
      target.hash ||
      target.pathname !== "/" ||
      names.has(app.name) ||
      targets.has(target.port)
    )
      throw new Error("Native Browser requires unique declared local Apps");
    names.add(app.name);
    targets.add(target.port);
  }
  const bootstrap = {
    version: 1,
    runtimeAttemptId: value.runtimeAttemptId,
    generation: value.generation,
    scope: {
      sessionId: value.sessionId,
      turnId: value.turnId,
      agentSessionId: value.agentSessionId,
      ownerId: value.ownerId,
    },
    apps: value.apps,
    token: value.token,
  };
  return {
    metadata: {
      atespace: value.atespace,
      name: value.actorName ?? `browser-${value.sessionId.replaceAll("-", "")}`,
    },
    workerSelector: { matchLabels: { ...value.workerSelector } },
    resources: actorResourceLimits(value.resources ?? substrateBrowserResources),
    snapshotConfig: {
      preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS",
      goldenSnapshotConfig: { mode: "GOLDEN_SNAPSHOT_MODE_DISABLED" },
    },
    containers: [
      {
        name: "browser",
        image: value.image,
        command: ["/usr/local/bin/kabiro-native-browser"],
        env: [{ name: "KABIRO_NATIVE_BROWSER_BOOTSTRAP", value: JSON.stringify(bootstrap) }],
        securityContext: {
          capabilities: {
            drop: ["ALL"],
            add: ["SETUID", "SETGID", "CHOWN", "KILL", "NET_BIND_SERVICE"],
          },
        },
        wakeupProbe: { httpGet: { path: "/readyz", port: 80 }, timeoutSeconds: 120 },
        volumeMounts: [{ name: "identity", mountPath: "/run/ate/identity" }],
      },
    ],
    volumes: [actorIdentityVolume("identity")],
  };
}

export type FrozenProjectTemplate = { path: string; content: string; sha256: string };
export type ProjectConfigurationReader = (
  repository: string,
  revision: string,
  actorTemplatePath: string,
) => Promise<{
  systemContract: SystemContract | null;
  actorTemplate: FrozenProjectTemplate | null;
}>;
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

export const declaredAppName = (id: string, primaryApp: string | undefined) =>
  id === primaryApp ? "app" : `app-${id}`;

export function buildRuntimeSourceURL(connectorURL: string, attemptID: string) {
  const parsed = new URL(connectorURL);
  return new URL(
    `/internal/runtime-source/${attemptID}/${runtimeSourceCapability(attemptID)}`,
    `${parsed.protocol === "ws:" ? "http:" : "https:"}//${parsed.host}`,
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
  config: { publicOrigin?: string | undefined; connectorURL: string },
  attemptID: string,
) {
  const originURL = new URL(config.publicOrigin ?? `https://${new URL(config.connectorURL).host}`);
  const origins = runtimeAppOrigins(originURL.origin, attemptID, contract);
  const env = origins
    ? {
        KABIRO_APP_ORIGINS: JSON.stringify(origins),
        __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: `.runtime.${originURL.hostname}`,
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

export function parseVerifiedProjectTemplate(
  template: FrozenProjectTemplate,
  expectedPath?: string,
  commandErrors = false,
) {
  if (expectedPath !== undefined && template.path !== expectedPath) {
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

export type SuspendDurability = "asynchronous" | "synchronous";
export type PreauthorizedSubstrateGrant = {
  projectID: string;
  changeID: string | null;
  ownerID?: string | null;
  revision?: string;
};
type BaseSubstrateExecutionConfig = {
  deployment?: string | undefined;
  database?: string | undefined;
  projectID: string;
  generation: number;
  connection: SubstrateConnection;
  connectorURL: string;
  atespace?: string | undefined;
  templateName?: string | undefined;
  sourceTag?: { atespace: string; name: string } | undefined;
  atespaceUID?: string | undefined;
  templateUID?: string | undefined;
  templateVersion?: string | undefined;
  templateSHA256?: string | undefined;
  profile: string;
  runtime: NativeRuntime;
  resources?: { cpuMilli: number; memoryMiB: number } | undefined;
  workerSelector?: Record<string, string> | undefined;
  egressHosts?: string[] | undefined;
  openRegistryEgress?: boolean | undefined;
  environment?: { version: number; secretKey: string | null } | undefined;
  declaredApps?: string[] | undefined;
};
export type SubstrateConfiguration = BaseSubstrateExecutionConfig & { workspaceID: string };
export type SubstrateVerificationConfiguration = BaseSubstrateExecutionConfig & {
  verificationID: string;
};
export type SubstrateIsolatedConfiguration = Omit<BaseSubstrateExecutionConfig, "environment"> & {
  isolatedID: string;
  isolatedKind: "staging" | "publication" | "learning";
  promotionID: string | null;
  environment: {
    environment: "development" | "main-preview";
    version: number;
    secretKey: string | null;
  };
};
export type SubstrateExecutionConfig =
  | SubstrateConfiguration
  | SubstrateVerificationConfiguration
  | SubstrateIsolatedConfiguration;
export type StartAttemptHooks = {
  provisionIntent?: unknown;
  beforeInsertInTx?: (tx: DatabaseTransaction) => Promise<void>;
  afterInsertInTx?: (tx: DatabaseTransaction) => Promise<void>;
  beforeCreate?: () => Promise<void>;
};
export const substrateActorSelector = (secret: string, attemptID: string) => ({
  "kabiro.dev/binding": createHmac("sha256", secret)
    .update(`substrate-create:${attemptID}`)
    .digest("hex")
    .slice(0, 48),
});
