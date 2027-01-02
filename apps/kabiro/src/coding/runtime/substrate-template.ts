import { createHash, createHmac } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { canonicalJSON } from "#domain/schema-primitives";
import {
  isForbiddenTransportVar,
  pathsOverlap,
  RESERVED_NAMES,
  type SystemContract,
  type SystemRuntime,
  systemContract,
} from "#domain/system-contract";
import { type ComputeSize, computeTierResources } from "#domain/usage";
import { appRuntimeOrigin, configuredPreviewDomain } from "../../shared/runtime-origins";
import { runtimeSourceCapability } from "./git-http";

export { isForbiddenTransportVar };
export const substrateBrowserResources = { cpuMilli: 1500, memoryMiB: 1536 } as const;
export const substrateResourceReservation = (config: {
  resources?: ComputeSize | undefined;
}): ComputeSize =>
  config.resources ? { ...config.resources } : computeTierResources("small", "workspace");

export function substrateProjectSource(template: SystemRuntime) {
  const source = template.containers
    .find((c) => c.name === "work")
    ?.volumeMounts?.find((m) => m.name === "source");
  if (!source) throw new Error("The native work Source mount is unavailable");
  return source.mountPath;
}

export function parseSpecSystemContract(raw: unknown): SystemContract | null {
  if (!raw || typeof raw !== "object") return null;
  const parsed = systemContract.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function substrateTemplateSHA256(value: unknown) {
  const { metadata: _m, status: _s, ...spec } = value as Record<string, unknown>;
  return createHash("sha256").update(canonicalJSON(spec)).digest("hex");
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
const capDropAll = (add: string[]) => ({ capabilities: { drop: ["ALL"], add } });
const caFileCache = new Map<string, { sig: string; pem: string }>();

export function substrateBootstrapCA(kabiroCAFile?: string) {
  const publicCA = (file: string) => {
    const s = statSync(file);
    const sig = `${s.ino}:${s.size}:${s.mtimeMs}`;
    const cached = caFileCache.get(file);
    if (cached && cached.sig === sig) return cached.pem;
    const pem = readFileSync(file, "utf8");
    if (!pem.includes("-----BEGIN CERTIFICATE-----") || pem.includes("PRIVATE KEY"))
      throw new Error("Native bootstrap trust must contain public certificates only");
    if (caFileCache.size >= 16) caFileCache.clear();
    caFileCache.set(file, { sig, pem });
    return pem;
  };
  const kabiroCA = kabiroCAFile ? publicCA(kabiroCAFile) : "";
  const regFile = process.env["KABIRO_REGISTRY_CA_FILE"];
  if (!regFile || regFile === "/etc/ssl/certs/ca-certificates.crt" || regFile === kabiroCAFile)
    return kabiroCA;
  const regCA = publicCA(regFile).trim();
  return !kabiroCA
    ? `${regCA}\n`
    : kabiroCA.includes(regCA)
      ? kabiroCA
      : `${kabiroCA.trimEnd()}\n${regCA}\n`;
}

const [TOOLS_PATH, SKILLS_PATH, RUNTIME_TRUST_FILE] = [
  "/opt/kabiro-tools",
  "/run/kabiro-skills",
  "/tmp/kabiro-trust/trust.pem",
];
const NATIVE_MOUNTS = [
  { name: "kabiro-trust", mountPath: "/run/ate/egress-trust-bundle" },
  { name: "kabiro-identity", mountPath: "/run/ate/identity" },
] as const;
const TRANSPORT_ENV = [
  ...["SSL_CERT_FILE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS"].map((name) => ({
    name,
    value: RUNTIME_TRUST_FILE,
  })),
  { name: "NODE_USE_ENV_PROXY", value: "1" },
];
const RESERVED_ENV = new Set(["KABIRO_NATIVE_PROJECT", ...TRANSPORT_ENV.map((e) => e.name)]);

export function renderSubstrateTemplate(
  atespace: string,
  config: {
    workloadImage: string;
    workerSelector: Record<string, string>;
    resources?: ComputeSize | undefined;
  },
  project: SystemRuntime,
) {
  if (project.volumes.some((v) => RESERVED_NAMES.has(v.name)))
    throw new Error("Kabiro tools and Skills volumes belong to Kabiro control");
  const sourceVol = project.volumes.find((v) => v.name === "source");
  if (!sourceVol || !("durableDir" in sourceVol))
    throw new Error("Project source volume must be a durable directory");
  const projectCheckout = `${substrateProjectSource(project)}/project`;
  const sidecars = project.containers.filter((c) => c.name !== "work").map((c) => c.name);
  const hasSidecars = sidecars.length > 0;
  const containers = project.containers.map(({ command, args, env, volumeMounts, ...c }) => {
    if (
      volumeMounts?.some(({ mountPath }) =>
        [TOOLS_PATH, SKILLS_PATH].some((p) => pathsOverlap(mountPath, p)),
      )
    )
      throw new Error("Project volumes must not overlap Kabiro tools or Skills");
    const work = c.name === "work";
    const argv = [...(command ?? []), ...(args ?? [])];
    return {
      ...c,
      command: [`${TOOLS_PATH}/usr/local/bin/kabiro-runtime-connector`, "native-project"],
      env: [
        ...(env ?? []).filter(({ name }) => !RESERVED_ENV.has(name)),
        {
          name: "KABIRO_NATIVE_PROJECT",
          value: JSON.stringify({
            version: 1 as const,
            container: c.name,
            ...(work
              ? {
                  workspaceFolder: projectCheckout,
                  ...(command ? { preparation: { command: argv } } : {}),
                  ...(hasSidecars ? { sidecars } : {}),
                }
              : { command: argv }),
          }),
        },
        ...TRANSPORT_ENV.map((e) => ({ ...e })),
      ],
      securityContext: capDropAll(
        work ? ["CHOWN", "SETUID", "SETGID", "NET_BIND_SERVICE"] : ["CHOWN", "SETUID", "SETGID"],
      ),
      ...(work
        ? { wakeupProbe: { httpGet: { path: "/readyz", port: 80 }, timeoutSeconds: 300 } }
        : {}),
      volumeMounts: [
        ...(volumeMounts ?? []).map((m) => ({ ...m })),
        { name: "kabiro-tools", mountPath: TOOLS_PATH },
        ...(work ? [{ name: "kabiro-skills", mountPath: SKILLS_PATH }] : []),
        ...NATIVE_MOUNTS.map((m) => ({ ...m })),
      ],
    };
  });
  const spec = {
    containers,
    resources: actorResourceLimits(substrateResourceReservation(config)),
    snapshotConfig: {
      preferredFidelity: project.snapshotConfig?.preferredFidelity ?? "SNAPSHOT_FIDELITY_MEMORY",
      goldenSnapshotConfig: {
        mode: project.snapshotConfig?.goldenSnapshotMode ?? "GOLDEN_SNAPSHOT_MODE_ENABLED",
      },
    },
    volumes: [
      ...structuredClone(project.volumes),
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
      name: `tpl-${substrateTemplateSHA256(spec).slice(0, 16)}`,
    },
    ...spec,
  };
}

export function validateSubstrateBrowserApps(
  apps: ReadonlyArray<{
    name: string;
    kind: "app";
    target: string;
    healthPath?: string | undefined;
  }>,
) {
  if (!apps.length || apps.length > 8)
    throw new Error("Native Browser requires unique declared local Apps");
  const [names, ports] = [new Set<string>(), new Set<string>()];
  for (const app of apps) {
    const t = new URL(app.target);
    if (
      t.protocol !== "http:" ||
      !["127.0.0.1", "localhost"].includes(t.hostname) ||
      !t.port ||
      t.pathname !== "/" ||
      names.has(app.name) ||
      ports.has(t.port)
    )
      throw new Error("Native Browser requires unique declared local Apps");
    names.add(app.name);
    ports.add(t.port);
  }
}

export function renderSubstrateBrowserTemplate(v: {
  atespace: string;
  image: string;
  workerSelector: Record<string, string>;
  resources?: ComputeSize | undefined;
}) {
  if (!/@sha256:[a-f0-9]{64}$/.test(v.image))
    throw new Error("Native Browser requires a digest-pinned image");
  const spec = {
    workerSelector: { matchLabels: { ...v.workerSelector } },
    resources: actorResourceLimits(v.resources ?? substrateBrowserResources),
    snapshotConfig: {
      preferredFidelity: "SNAPSHOT_FIDELITY_MEMORY",
      goldenSnapshotConfig: { mode: "GOLDEN_SNAPSHOT_MODE_ENABLED" },
    },
    containers: [
      {
        name: "browser",
        image: v.image,
        command: ["/usr/local/bin/kabiro-native-browser"],
        securityContext: capDropAll(["SETUID", "SETGID", "CHOWN", "KILL", "NET_BIND_SERVICE"]),
        wakeupProbe: { httpGet: { path: "/readyz", port: 80 }, timeoutSeconds: 120 },
        volumeMounts: [{ name: "identity", mountPath: "/run/ate/identity" }],
      },
    ],
    volumes: [actorIdentityVolume("identity")],
  };
  return {
    metadata: {
      atespace: v.atespace,
      name: `browser-tpl-${substrateTemplateSHA256(spec).slice(0, 16)}`,
    },
    ...spec,
  };
}

export type ProjectConfigurationReader = (
  repository: string,
  revision: string,
) => Promise<SystemContract | null>;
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

export const declaredAppName = (id: string, primaryApp: string | undefined) =>
  id === primaryApp ? "app" : `app-${id}`;

export function buildRuntimeSourceURL(connectorURL: string, attemptID: string) {
  const parsed = new URL(connectorURL);
  return new URL(
    `/internal/runtime-source/${attemptID}/${runtimeSourceCapability(attemptID)}`,
    `${parsed.protocol === "http:" ? "http:" : "https:"}//${parsed.host}`,
  ).href;
}

export function buildCompanionSourceURL(connectorURL: string, attemptID: string, alias: string) {
  return `${buildRuntimeSourceURL(connectorURL, attemptID)}/companion/${alias}`;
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
  config: { publicOrigin?: string | null | undefined; connectorURL: string },
  attemptID: string,
) {
  const originURL = new URL(config.publicOrigin ?? `https://${new URL(config.connectorURL).host}`);
  const origins = runtimeAppOrigins(originURL.origin, attemptID, contract);
  const preview = configuredPreviewDomain();
  const env = origins
    ? {
        KABIRO_APP_ORIGINS: JSON.stringify(origins),
        __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: `.${preview ?? `runtime.${originURL.hostname}`}`,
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

export const substrateActorSelector = (secret: string, attemptID: string) => ({
  "kabiro.dev/binding": createHmac("sha256", secret)
    .update(`substrate-create:${attemptID}`)
    .digest("hex")
    .slice(0, 48),
});
