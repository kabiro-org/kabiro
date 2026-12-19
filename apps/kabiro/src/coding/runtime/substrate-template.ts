import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { runtimeProjectEntryTokenV2, runtimeProjectParentBootstrapToken } from "#domain/runtime";
import type { SystemContract } from "#domain/system-contract";
import {
  parseSubstrateProjectTemplate,
  pathsOverlap,
  type SubstrateProjectTemplate,
  SubstrateProjectTemplateError,
  substrateDigestImageSchema,
  substrateProjectSource,
} from "#runtime-kubernetes/substrate-project-template";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { runtimeSourceCapability } from "./git-http";
import {
  projectAtespaceName,
  substrateBrowserResources,
  substrateResourceReservation,
  substrateResources,
} from "./substrate-config";

const canonicalJSON = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canonicalJSON)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, val]) => [k, canonicalJSON(val)]),
        )
      : v;

export function substrateTemplateSHA256(value: unknown) {
  const { metadata: _m, status: _s, ...spec } = z.record(z.string(), z.unknown()).parse(value);
  return createHash("sha256")
    .update(JSON.stringify(canonicalJSON(spec)))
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
const capDropAll = (add: string[]) => ({ capabilities: { drop: ["ALL"], add } });

type SubstrateDynamicBootstrap = {
  version: 2;
  projectId: string;
  controlUrl: string;
  bootstrapToken: string;
  kabiroCA: string;
  entryTokens: Record<string, string>;
};

export function substrateBootstrapCA(kabiroCAFile?: string) {
  const publicCA = (file: string) => {
    const pem = readFileSync(file, "utf8");
    if (!pem.includes("-----BEGIN CERTIFICATE-----") || pem.includes("PRIVATE KEY"))
      throw new Error("Native bootstrap trust must contain public certificates only");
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

const RESERVED_VOLUMES = new Set([
  "kabiro-state",
  "kabiro-public",
  "kabiro-skills",
  "kabiro-tools",
  "kabiro-trust",
  "kabiro-identity",
]);
const [TOOLS_PATH, PUBLIC_TRUST_PATH, SKILLS_PATH] = [
  "/opt/kabiro-tools",
  "/run/kabiro-public",
  "/run/kabiro-skills",
];
const NATIVE_MOUNTS = [
  { name: "kabiro-public", mountPath: PUBLIC_TRUST_PATH },
  { name: "kabiro-trust", mountPath: "/run/ate/egress-trust-bundle" },
  { name: "kabiro-identity", mountPath: "/run/ate/identity" },
];
const TRANSPORT_ENV = [
  ...["SSL_CERT_FILE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS"].map((name) => ({
    name,
    value: `${PUBLIC_TRUST_PATH}/trust.pem`,
  })),
  { name: "NODE_USE_ENV_PROXY", value: "1" },
];
const RESERVED_ENV = new Set(["KABIRO_NATIVE_PROJECT", ...TRANSPORT_ENV.map((e) => e.name)]);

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
  const project = structuredClone(projectTemplate);
  if (project.volumes.some((v) => RESERVED_VOLUMES.has(v.name)))
    throw new Error("Kabiro state and public trust volumes belong to Kabiro control");
  const sourceVol = project.volumes.find((v) => v.name === "source");
  if (!sourceVol || !("durableDir" in sourceVol))
    throw new Error("Project source volume must be a durable directory");
  const projectCheckout = `${substrateProjectSource(project)}/project`;
  const containers = project.containers.map(({ command, args, env, volumeMounts, ...c }) => {
    const entryToken = bootstrap.entryTokens[c.name];
    if (!entryToken) throw new Error(`Native Project entry token is missing: ${c.name}`);
    if (
      volumeMounts?.some(({ mountPath }) =>
        [TOOLS_PATH, PUBLIC_TRUST_PATH, SKILLS_PATH].some((p) => pathsOverlap(mountPath, p)),
      )
    )
      throw new Error("Project volumes must not overlap Kabiro tools, public trust or Skills");
    const work = c.name === "work";
    const argv = [...(command ?? []), ...(args ?? [])];
    const nativeProject = {
      version: 2 as const,
      projectId: bootstrap.projectId,
      container: c.name,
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
      ...c,
      command: [`${TOOLS_PATH}/usr/local/bin/kabiro-runtime-connector`, "native-project"],
      env: [
        ...(env ?? []).filter(({ name }) => !RESERVED_ENV.has(name)),
        { name: "KABIRO_NATIVE_PROJECT", value: JSON.stringify(nativeProject) },
        ...structuredClone(TRANSPORT_ENV),
      ],
      securityContext: capDropAll(work ? ["SETUID", "SETGID"] : ["CHOWN", "SETUID", "SETGID"]),
      volumeMounts: [
        ...(volumeMounts ?? []),
        { name: "kabiro-tools", mountPath: TOOLS_PATH },
        ...(work ? [{ name: "kabiro-skills", mountPath: SKILLS_PATH }] : []),
        ...structuredClone(NATIVE_MOUNTS),
      ],
    };
  });
  const spec = {
    containers: [
      {
        name: "kabiro-control",
        image: config.workloadImage,
        command: ["/usr/local/bin/kabiro-runtime-connector", "native-parent"],
        env: [
          {
            name: "KABIRO_SUBSTRATE_BOOTSTRAP",
            value: JSON.stringify({
              version: 2,
              projectId: bootstrap.projectId,
              controlUrl: bootstrap.controlUrl,
              bootstrapToken: bootstrap.bootstrapToken,
              kabiroCA: bootstrap.kabiroCA,
              workspaceFolder: "/var/lib/kabiro/source/project",
              connectorStateDir: "/var/lib/kabiro/control",
            }),
          },
        ],
        securityContext: capDropAll([
          "CHOWN",
          "SETUID",
          "SETGID",
          "DAC_OVERRIDE",
          "FOWNER",
          "KILL",
        ]),
        volumeMounts: [
          { name: "source", mountPath: "/var/lib/kabiro/source" },
          { name: "kabiro-state", mountPath: "/var/lib/kabiro/control" },
          { name: "kabiro-skills", mountPath: "/var/lib/kabiro/skills" },
          ...structuredClone(NATIVE_MOUNTS),
        ],
        wakeupProbe: { httpGet: { path: "/readyz", port: 18081 }, timeoutSeconds: 300 },
      },
      ...containers,
    ],
    resources: actorResourceLimits(substrateResourceReservation(config)),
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

export const renderBoundSubstrateTemplate = (options: {
  projectID: string;
  config: {
    workloadImage: string;
    workerSelector: Record<string, string>;
    connectorURL: string;
    kabiroCAFile?: string | undefined;
    resources?: { cpuMilli: number; memoryMiB: number } | undefined;
  };
  secret: string;
  nativeProject: SubstrateProjectTemplate;
}) =>
  renderSubstrateTemplate(
    projectAtespaceName(options.projectID),
    options.config,
    {
      version: 2,
      projectId: options.projectID,
      controlUrl: options.config.connectorURL,
      bootstrapToken: runtimeProjectParentBootstrapToken(options.secret, options.projectID),
      kabiroCA: substrateBootstrapCA(options.config.kabiroCAFile),
      entryTokens: Object.fromEntries(
        options.nativeProject.containers.map(({ name }) => [
          name,
          runtimeProjectEntryTokenV2(options.secret, options.projectID, name),
        ]),
      ),
    },
    options.nativeProject,
  );

const browserInput = z.strictObject({
  atespace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  actorName: z
    .string()
    .regex(/^(?:browser|preview-browser)-[a-f0-9]{32}$/)
    .optional(),
  image: substrateDigestImageSchema,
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
  const v = browserInput.parse(input);
  const [names, ports] = [new Set<string>(), new Set<string>()];
  for (const app of v.apps) {
    const t = new URL(app.target);
    if (
      t.protocol !== "http:" ||
      !["127.0.0.1", "localhost"].includes(t.hostname) ||
      !t.port ||
      t.username ||
      t.password ||
      t.search ||
      t.hash ||
      t.pathname !== "/" ||
      names.has(app.name) ||
      ports.has(t.port)
    )
      throw new Error("Native Browser requires unique declared local Apps");
    names.add(app.name);
    ports.add(t.port);
  }
  const bootstrap = {
    version: 1,
    runtimeAttemptId: v.runtimeAttemptId,
    generation: v.generation,
    scope: {
      sessionId: v.sessionId,
      turnId: v.turnId,
      agentSessionId: v.agentSessionId,
      ownerId: v.ownerId,
    },
    apps: v.apps,
    token: v.token,
  };
  return {
    metadata: {
      atespace: v.atespace,
      name: v.actorName ?? `browser-${v.sessionId.replaceAll("-", "")}`,
    },
    workerSelector: { matchLabels: { ...v.workerSelector } },
    resources: actorResourceLimits(v.resources ?? substrateBrowserResources),
    snapshotConfig: {
      preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS",
      goldenSnapshotConfig: { mode: "GOLDEN_SNAPSHOT_MODE_DISABLED" },
    },
    containers: [
      {
        name: "browser",
        image: v.image,
        command: ["/usr/local/bin/kabiro-native-browser"],
        env: [{ name: "KABIRO_NATIVE_BROWSER_BOOTSTRAP", value: JSON.stringify(bootstrap) }],
        securityContext: capDropAll(["SETUID", "SETGID", "CHOWN", "KILL", "NET_BIND_SERVICE"]),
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
  config: { publicOrigin?: string | null | undefined; connectorURL: string },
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
  if (expectedPath !== undefined && template.path !== expectedPath)
    throw commandErrors
      ? new CommandError("unavailable", "Project ActorTemplate version is unconfirmed")
      : new Error("Project ActorTemplate version is unconfirmed");
  try {
    return parseSubstrateProjectTemplate(template.content);
  } catch (cause) {
    if (commandErrors && cause instanceof SubstrateProjectTemplateError)
      throw new CommandError("invalid", cause.message);
    throw cause;
  }
}

export const substrateActorSelector = (secret: string, attemptID: string) => ({
  "kabiro.dev/binding": createHmac("sha256", secret)
    .update(`substrate-create:${attemptID}`)
    .digest("hex")
    .slice(0, 48),
});
