import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import {
  type SubstrateProjectTemplate,
  substrateProjectSource,
} from "#runtime-kubernetes/substrate-project-template";
import { substrateResourceReservation, substrateResources } from "./substrate-resources";

export const OOM_CRASH_PATTERN =
  /oom|out of memory|cannot allocate memory|memory limit|exit code 137|sigkill|gvisor sandbox exited|actor_state_crashed|crashed/i;

export const isOomOrMemoryCrash = (cause: unknown, actorState?: string): boolean => {
  const msg = cause instanceof Error ? cause.message : String(cause ?? "");
  if (/resourceexhausted|no worker has room/i.test(msg)) return false;
  return actorState === "ACTOR_STATE_CRASHED" || OOM_CRASH_PATTERN.test(msg);
};

export function canonicalSubstrateJSON(value: unknown): unknown {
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
  const {
    metadata: _metadata,
    status: _status,
    ...spec
  } = z.record(z.string(), z.unknown()).parse(value);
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

function fileStatKey(file: string | undefined): string {
  if (!file) return "";
  const st = statSync(file);
  return `${file}:${st.ino}:${st.size}:${st.mtimeMs}`;
}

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
  let bundle: string;
  if (!useRegistryCA || !registryCAFile) {
    bundle = kabiroCA;
  } else {
    const registryCA = publicCA(registryCAFile).trim();
    if (!kabiroCA) bundle = `${registryCA}\n`;
    else
      bundle = kabiroCA.includes(registryCA) ? kabiroCA : `${kabiroCA.trimEnd()}\n${registryCA}\n`;
  }
  if (bootstrapCACache.size >= 16) bootstrapCACache.clear();
  bootstrapCACache.set(cacheKey, bundle);
  return bundle;
}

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
  if (
    project.volumes.some((v) =>
      [
        "kabiro-state",
        "kabiro-public",
        "kabiro-skills",
        "kabiro-tools",
        "kabiro-trust",
        "kabiro-identity",
      ].includes(v.name),
    )
  )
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
      const nativeProject = work
        ? {
            version: 2 as const,
            projectId: bootstrap.projectId,
            container: container.name,
            controlUrl: bootstrap.controlUrl,
            entryToken,
            kabiroCA: bootstrap.kabiroCA,
            workspaceFolder: projectCheckout,
            ...(command ? { preparation: { command: argv } } : {}),
          }
        : {
            version: 2 as const,
            projectId: bootstrap.projectId,
            container: container.name,
            controlUrl: bootstrap.controlUrl,
            entryToken,
            kabiroCA: bootstrap.kabiroCA,
            command: argv,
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
  const resolvedTemplateName = templateName ?? `tpl-${substrateTemplateSHA256(spec).slice(0, 16)}`;
  return {
    metadata: { atespace, name: resolvedTemplateName },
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
  workerSelector: z.record(z.string(), z.string()).refine((value) => Object.keys(value).length > 0),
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
