import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { runtimeProjectEntryToken } from "#domain/runtime";
import { canonicalJSON } from "#domain/schema-primitives";
import type { SystemContract } from "#domain/system-contract";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { runtimeSourceCapability } from "./git-http";
import { substrateBrowserConfigSchema } from "./substrate-browser-relay";
import {
  projectAtespaceName,
  substrateBrowserResources,
  substrateResourceReservation,
  substrateResources,
} from "./substrate-config";
import {
  parseSubstrateProjectTemplate,
  pathsOverlap,
  SUBSTRATE_RESERVED_NAMES,
  type SubstrateProjectTemplate,
  SubstrateProjectTemplateError,
  substrateDigestImageSchema,
  substrateProjectSource,
} from "./substrate-project-template";

export function substrateTemplateSHA256(value: unknown) {
  const { metadata: _m, status: _s, ...spec } = z.record(z.string(), z.unknown()).parse(value);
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
const caFileCache = new Map<string, string>();

export function substrateBootstrapCA(kabiroCAFile?: string) {
  const publicCA = (file: string) => {
    const cached = caFileCache.get(file);
    if (cached !== undefined) return cached;
    const pem = readFileSync(file, "utf8");
    if (!pem.includes("-----BEGIN CERTIFICATE-----") || pem.includes("PRIVATE KEY"))
      throw new Error("Native bootstrap trust must contain public certificates only");
    if (caFileCache.size >= 16) caFileCache.clear();
    caFileCache.set(file, pem);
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
];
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
    resources?: { cpuMilli: number; memoryMiB: number } | undefined;
  },
  bootstrap: {
    version: 2;
    projectId: string;
    controlUrl: string;
    kabiroCA: string;
    entryTokens: Record<string, string>;
  },
  projectTemplate: SubstrateProjectTemplate,
  templateName?: string,
) {
  const project = structuredClone(projectTemplate);
  if (project.volumes.some((v) => SUBSTRATE_RESERVED_NAMES.has(v.name)))
    throw new Error("Kabiro tools and Skills volumes belong to Kabiro control");
  const sourceVol = project.volumes.find((v) => v.name === "source");
  if (!sourceVol || !("durableDir" in sourceVol))
    throw new Error("Project source volume must be a durable directory");
  const projectCheckout = `${substrateProjectSource(project)}/project`;
  const containers = project.containers.map(({ command, args, env, volumeMounts, ...c }) => {
    const entryToken = bootstrap.entryTokens[c.name];
    if (!entryToken) throw new Error(`Native Project entry token is missing: ${c.name}`);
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
          }),
        },
        ...structuredClone(TRANSPORT_ENV),
      ],
      securityContext: capDropAll(
        work ? ["CHOWN", "SETUID", "SETGID", "NET_BIND_SERVICE"] : ["CHOWN", "SETUID", "SETGID"],
      ),
      ...(work
        ? { wakeupProbe: { httpGet: { path: "/readyz", port: 80 }, timeoutSeconds: 300 } }
        : {}),
      volumeMounts: [
        ...(volumeMounts ?? []),
        { name: "kabiro-tools", mountPath: TOOLS_PATH },
        ...(work ? [{ name: "kabiro-skills", mountPath: SKILLS_PATH }] : []),
        ...structuredClone(NATIVE_MOUNTS),
      ],
    };
  });
  const spec = {
    containers,
    resources: actorResourceLimits(substrateResourceReservation(config)),
    snapshotConfig: {
      preferredFidelity: project.snapshotConfig?.preferredFidelity ?? "SNAPSHOT_FIDELITY_MEMORY",
      goldenSnapshotConfig: {
        mode: project.snapshotConfig?.goldenSnapshotMode ?? "GOLDEN_SNAPSHOT_MODE_DISABLED",
      },
    },
    volumes: [
      ...project.volumes,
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

export const renderBoundSubstrateTemplate = (o: {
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
    projectAtespaceName(o.projectID),
    o.config,
    {
      version: 2,
      projectId: o.projectID,
      controlUrl: o.config.connectorURL,
      kabiroCA: substrateBootstrapCA(o.config.kabiroCAFile),
      entryTokens: Object.fromEntries(
        o.nativeProject.containers.map(({ name }) => [
          name,
          runtimeProjectEntryToken(o.secret, o.projectID, name),
        ]),
      ),
    },
    o.nativeProject,
  );

const browserInput = z.strictObject({
  atespace: substrateBrowserConfigSchema.shape.atespace,
  actorName: substrateBrowserConfigSchema.shape.actorName.optional(),
  image: substrateDigestImageSchema,
  workerSelector: z.record(z.string(), z.string()).refine((v) => Object.keys(v).length > 0),
  resources: substrateResources.optional(),
  runtimeAttemptId: substrateBrowserConfigSchema.shape.runtimeAttemptId,
  generation: substrateBrowserConfigSchema.shape.generation,
  ...substrateBrowserConfigSchema.shape.scope.shape,
  token: substrateBrowserConfigSchema.shape.token,
  appProxyUrl: z.url(),
  kabiroCA: z.string().optional(),
  apps: z
    .array(
      z.strictObject({
        name: substrateBrowserConfigSchema.shape.apps.element,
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
        env: [
          {
            name: "KABIRO_NATIVE_BROWSER_BOOTSTRAP",
            value: JSON.stringify({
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
              appProxyUrl: v.appProxyUrl,
              ...(v.kabiroCA ? { kabiroCA: v.kabiroCA } : {}),
            }),
          },
        ],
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
