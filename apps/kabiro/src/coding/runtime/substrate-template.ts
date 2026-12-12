import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  type SubstrateProjectTemplate,
  substrateProjectSource,
} from "#runtime-kubernetes/substrate-project-template";
import { substrateResourceReservation, substrateResources } from "./substrate-resources";

type SubstrateBootstrap = {
  assignment: {
    version: number;
    runtimeAttemptId: string;
    generation: number;
    controlUrl: string;
    environmentVersion: number;
    actorTemplatePath: string;
    workspaceFolder: string;
    remoteWorkspaceFolder: string;
    checkoutFolder?: string;
    connectorStateDir?: string;
    [key: string]: unknown;
  };
  source: unknown;
  projectTemplate?: { path: string; sha256: string };
  parentToken: string;
  childToken: string;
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
  const registryCAFile = process.env["KABIRO_REGISTRY_CA_FILE"];
  // The chart's default is not extra trust: Substrate already supplies system roots.
  // Keep the original bytes (and template hash) when no additional CA is admitted.
  if (
    !registryCAFile ||
    registryCAFile === "/etc/ssl/certs/ca-certificates.crt" ||
    registryCAFile === kabiroCAFile
  )
    return kabiroCA;
  const registryCA = publicCA(registryCAFile).trim();
  if (!kabiroCA) return `${registryCA}\n`;
  return kabiroCA.includes(registryCA) ? kabiroCA : `${kabiroCA.trimEnd()}\n${registryCA}\n`;
}

// The trusted control and direct Project containers share Source, not control
// state or Parent authority. The Project fragment has already passed admission.
export function renderSubstrateTemplate(
  atespace: string,
  config: {
    workloadImage: string;
    workerSelector: Record<string, string>;
    resources?: { cpuMilli: number; memoryMiB: number } | undefined;
  },
  bootstrap: SubstrateBootstrap,
  projectTemplate: SubstrateProjectTemplate,
  templateName = "runtime",
) {
  const resources = substrateResourceReservation(config);
  const project = structuredClone(projectTemplate);
  if (
    project.volumes.some(
      (volume) =>
        volume.name === "kabiro-state" ||
        volume.name === "kabiro-public" ||
        volume.name === "kabiro-skills",
    )
  )
    throw new Error("Kabiro state and public trust volumes belong to Kabiro control");
  const toolsPath = "/opt/kabiro-tools";
  const publicTrustPath = "/run/kabiro-public";
  const skillsPath = "/run/kabiro-skills";
  const projectTransportEnv = [
    ...["SSL_CERT_FILE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS"].map((name) => ({
      name,
      value: `${publicTrustPath}/trust.pem`,
    })),
    // Node.js 24+ native fetch/undici ignores HTTP_PROXY/HTTPS_PROXY unless NODE_USE_ENV_PROXY=1
    // is set; Substrate Actors route all allowed external HTTPS traffic through atenet-egress.
    { name: "NODE_USE_ENV_PROXY", value: "1" },
  ];
  const reservedEnv = new Set([
    "KABIRO_NATIVE_PROJECT",
    ...projectTransportEnv.map(({ name }) => name),
  ]);
  const nativeMounts = [
    { name: "kabiro-public", mountPath: publicTrustPath },
    { name: "kabiro-trust", mountPath: "/run/ate/egress-trust-bundle" },
    { name: "kabiro-identity", mountPath: "/run/ate/identity" },
  ];
  const controlCheckout = "/var/lib/kabiro/source/project";
  const projectCheckout = `${substrateProjectSource(project)}/project`;
  const { entryTokens, ...controlBootstrap } = structuredClone(bootstrap);
  const assignmentAt = (checkout: string, connectorStateDir: string) => ({
    ...structuredClone(bootstrap.assignment),
    workspaceFolder: checkout,
    remoteWorkspaceFolder: checkout,
    ...(bootstrap.assignment.checkoutFolder === undefined ? {} : { checkoutFolder: checkout }),
    connectorStateDir,
  });
  controlBootstrap.assignment = assignmentAt(controlCheckout, "/var/lib/kabiro/control");
  const containers = project.containers.map(
    ({ command, args, env, volumeMounts, ...container }) => {
      const entryToken = entryTokens[container.name];
      if (!entryToken) throw new Error(`Native Project entry token is missing: ${container.name}`);
      if (
        volumeMounts?.some(({ mountPath }) =>
          [toolsPath, publicTrustPath, skillsPath].some(
            (path) =>
              mountPath === path ||
              mountPath.startsWith(`${path}/`) ||
              path.startsWith(`${mountPath}/`),
          ),
        )
      )
        throw new Error("Project volumes must not overlap Kabiro tools, public trust or Skills");
      const work = container.name === "work";
      const argv = [...(command ?? []), ...(args ?? [])];
      const nativeProject = {
        container: container.name,
        entryToken,
        kabiroCA: bootstrap.kabiroCA,
        assignment: work
          ? assignmentAt(projectCheckout, "/tmp/kabiro-connector")
          : {
              version: bootstrap.assignment.version,
              runtimeAttemptId: bootstrap.assignment.runtimeAttemptId,
              generation: bootstrap.assignment.generation,
              controlUrl: bootstrap.assignment.controlUrl,
              environmentVersion: bootstrap.assignment.environmentVersion,
            },
        ...(work
          ? {
              childToken: bootstrap.childToken,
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
  return {
    metadata: { atespace, name: templateName },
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
    resources: {
      limits: {
        cpuMillicores: String(resources.cpuMilli),
        memoryBytes: String(resources.memoryMiB * 1024 ** 2),
      },
    },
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
      {
        name: "kabiro-identity",
        systemInfo: {
          dataSources: [
            { actorMetadata: { items: [{ field: "ACTOR_METADATA_FIELD_UID", path: "uid" }] } },
          ],
        },
      },
    ],
    workerSelector: { matchLabels: { ...config.workerSelector } },
  };
}

export const substrateBrowserResources = { cpuMilli: 1500, memoryMiB: 1536 } as const;
export const substratePreviewDesktopResources = { cpuMilli: 1000, memoryMiB: 1024 } as const;

const browserInput = z.strictObject({
  atespace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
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

// A Browser has no Project checkout, global credentials or Project containers.
// Placement and lifecycle remain ordinary pinned native Substrate operations.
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
  const allocated = value.resources ?? substrateBrowserResources;
  return {
    metadata: {
      atespace: value.atespace,
      name: `browser-${value.sessionId.replaceAll("-", "")}`,
    },
    workerSelector: { matchLabels: { ...value.workerSelector } },
    resources: {
      limits: {
        cpuMillicores: String(allocated.cpuMilli),
        memoryBytes: String(allocated.memoryMiB * 1024 ** 2),
      },
    },
    // Browser state is ephemeral per execution owner. Kabiro deletes this
    // Actor; it never promises to resume cookies or replay a Browser operation.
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
    volumes: [
      {
        name: "identity",
        systemInfo: {
          dataSources: [
            { actorMetadata: { items: [{ field: "ACTOR_METADATA_FIELD_UID", path: "uid" }] } },
          ],
        },
      },
    ],
  };
}
