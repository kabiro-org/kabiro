import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { z } from "zod";
import { environmentManifest } from "#domain/project";
import { canonicalJSON } from "#domain/schema-primitives";
import { type SystemContract, systemContract } from "#domain/system-contract";
import { type ComputeSize, computeTierResources } from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { runtimeSourceCapability } from "./git-http";

export const substrateBrowserResources = { cpuMilli: 1500, memoryMiB: 1536 } as const;
export const substrateResourceReservation = (config: {
  resources?: ComputeSize | undefined;
}): ComputeSize =>
  config.resources ? { ...config.resources } : computeTierResources("small", "workspace");

const nameSchema = z.string().regex(/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
export const substrateDigestImageSchema = z
  .string()
  .max(512)
  .regex(/^[a-zA-Z0-9._:/-]+@sha256:[a-f0-9]{64}$/, "Use an immutable OCI image digest");

const pathsOverlap = (a: string, b: string) =>
  a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
const noNul = (v: string) => !v.includes("\0");
const argumentsList = z.array(z.string().min(1).max(4096).refine(noNul)).min(1).max(64);
const RESERVED_NAMES = new Set([
  "kabiro-tools",
  "kabiro-trust",
  "kabiro-identity",
  "kabiro-skills",
]);
const RESERVED_PATHS = [
  "/opt/kabiro",
  "/opt/kabiro-tools",
  "/run/kabiro-skills",
  "/run/ate",
  "/proc",
  "/sys",
  "/dev",
];
const TRANSPORT_VARS = new Set([
  "SSL_CERT_FILE",
  "GIT_SSL_CAINFO",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);
export const isForbiddenTransportVar = (v: string): boolean =>
  v.startsWith("ATE_") || TRANSPORT_VARS.has(v.toUpperCase());

const mountPathSchema = z
  .string()
  .max(512)
  .refine(
    (v) =>
      v !== "/" &&
      !v.endsWith("/") &&
      posix.isAbsolute(v) &&
      posix.normalize(v) === v &&
      !/[\0\\]/.test(v) &&
      RESERVED_PATHS.every((p) => !pathsOverlap(v, p)),
    "Use a clean absolute mount path outside Kabiro and system paths",
  );
const variableNameSchema = environmentManifest.shape.variables.element.shape.name.refine(
  (v) => !isForbiddenTransportVar(v),
  "This variable belongs to Kabiro's native transport",
);

const containerSchema = z.strictObject({
  name: nameSchema,
  image: substrateDigestImageSchema,
  command: argumentsList.optional(),
  args: argumentsList.optional(),
  env: z
    .array(z.strictObject({ name: variableNameSchema, value: z.string().max(32768).refine(noNul) }))
    .max(32)
    .optional(),
  volumeMounts: z
    .array(z.strictObject({ name: nameSchema, mountPath: mountPathSchema }))
    .max(16)
    .optional(),
  wakeupProbe: z
    .strictObject({
      httpGet: z.strictObject({
        path: z
          .string()
          .max(256)
          .refine((v) => v.startsWith("/") && !v.startsWith("//") && !/[?#\0]/.test(v)),
        port: z.number().int().min(1024).max(65535),
      }),
      timeoutSeconds: z.number().int().min(1).max(3600).optional(),
    })
    .optional(),
});

const projectVolumeSchema = z.union([
  z.strictObject({ name: nameSchema, durableDir: z.strictObject({}) }),
  z.strictObject({
    name: nameSchema,
    image: z.strictObject({ reference: substrateDigestImageSchema }),
  }),
]);

type ParsedContainer = z.output<typeof containerSchema>;
type ValidateCtx = {
  vNames: Set<string>;
  workVolumes: Set<string>;
  mounted: Set<string>;
  ports: Set<number>;
  issue: (path: (string | number)[], message: string) => void;
};

function validateContainerMounts(index: number, item: ParsedContainer, ctx: ValidateCtx) {
  const [paths, seen] = [[] as string[], new Set<string>()];
  for (const [mi, m] of (item.volumeMounts ?? []).entries()) {
    const mp = ["containers", index, "volumeMounts", mi];
    if (item.name !== "work" && ctx.workVolumes.has(m.name))
      ctx.issue(
        mp,
        "Source and work directories must not be shared with native services; run source-based Apps in work",
      );
    if (!ctx.vNames.has(m.name)) ctx.issue(mp, "Mount names an undeclared volume");
    if (seen.has(m.name)) ctx.issue(mp, "Mount a volume once per container");
    if (paths.some((p) => pathsOverlap(p, m.mountPath)))
      ctx.issue(mp, "Native volume mounts must not overlap");
    seen.add(m.name);
    ctx.mounted.add(m.name);
    paths.push(m.mountPath);
  }
}

function validateTemplateContainer(index: number, item: ParsedContainer, ctx: ValidateCtx) {
  if (RESERVED_NAMES.has(item.name))
    ctx.issue(["containers", index, "name"], "Container name is reserved by Kabiro");
  if (item.name === "work") {
    if (item.wakeupProbe)
      ctx.issue(["containers", index], "Kabiro owns the work container readiness");
    if (item.args && !item.command)
      ctx.issue(
        ["containers", index, "args"],
        "Work arguments require an explicit preparation command",
      );
    if (item.volumeMounts?.filter((m) => m.name === "source").length !== 1)
      ctx.issue(
        ["containers", index, "volumeMounts"],
        "The work container must mount source exactly once",
      );
  } else if (!item.command) {
    ctx.issue(
      ["containers", index, "command"],
      "Native services need an explicit entrypoint command",
    );
  }
  const vars = item.env?.map((v) => v.name) ?? [];
  if (new Set(vars).size !== vars.length)
    ctx.issue(["containers", index, "env"], "Environment variable names must be unique");
  validateContainerMounts(index, item, ctx);
  const port = item.wakeupProbe?.httpGet.port;
  if (port === undefined) return;
  if (port === 18081 || port === 18082 || ctx.ports.has(port))
    ctx.issue(
      ["containers", index, "wakeupProbe"],
      "Readiness port conflicts inside the shared Actor network",
    );
  ctx.ports.add(port);
}

const substrateProjectTemplateSchema = z
  .strictObject({
    containers: z.array(containerSchema).min(1).max(8),
    volumes: z.array(projectVolumeSchema).min(1).max(8),
    snapshotConfig: z
      .strictObject({
        preferredFidelity: z.enum(["SNAPSHOT_FIDELITY_MEMORY", "SNAPSHOT_FIDELITY_ROOTFS"]),
        goldenSnapshotMode: z
          .enum(["GOLDEN_SNAPSHOT_MODE_DISABLED", "GOLDEN_SNAPSHOT_MODE_ENABLED"])
          .optional(),
      })
      .optional(),
  })
  .superRefine((value, zCtx) => {
    const issue: ValidateCtx["issue"] = (path, message) =>
      zCtx.addIssue({ code: "custom", path, message });
    const cNames = value.containers.map((c) => c.name);
    const vNames = new Set(value.volumes.map((v) => v.name));
    if (new Set(cNames).size !== cNames.length)
      issue(["containers"], "Container names must be unique");
    if (vNames.size !== value.volumes.length) issue(["volumes"], "Volume names must be unique");
    if (!cNames.includes("work")) issue(["containers"], "One native work container is required");
    const sourceVol = value.volumes.find((v) => v.name === "source");
    if (!sourceVol || !("durableDir" in sourceVol))
      issue(["volumes"], "One source durable directory is required");

    const durableNames = new Set(value.volumes.filter((v) => "durableDir" in v).map((v) => v.name));
    const ctx: ValidateCtx = {
      vNames,
      workVolumes: new Set(
        value.containers
          .find((c) => c.name === "work")
          ?.volumeMounts?.map((m) => m.name)
          .filter((n) => durableNames.has(n)),
      ),
      mounted: new Set(),
      ports: new Set(),
      issue,
    };
    for (const [i, item] of value.containers.entries()) validateTemplateContainer(i, item, ctx);
    for (const [i, vol] of value.volumes.entries()) {
      if (RESERVED_NAMES.has(vol.name))
        issue(["volumes", i, "name"], "Volume name is reserved by Kabiro");
      if (!ctx.mounted.has(vol.name))
        issue(["volumes", i], "Every declared volume must be mounted");
    }
  });

export type SubstrateProjectTemplate = z.output<typeof substrateProjectTemplateSchema>;
export class SubstrateProjectTemplateError extends Error {
  override readonly name = "SubstrateProjectTemplateError";
}

export function parseSubstrateProjectTemplate(content: string): SubstrateProjectTemplate {
  if (Buffer.byteLength(content) > 64 * 1024)
    throw new SubstrateProjectTemplateError("Project ActorTemplate exceeds 64 KiB");
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new SubstrateProjectTemplateError("Project ActorTemplate must be valid JSON");
  }
  const parsed = substrateProjectTemplateSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new SubstrateProjectTemplateError(
      `Project ActorTemplate is invalid at ${issue?.path.join(".") || "template"}: ${issue?.message}`,
    );
  }
  return parsed.data;
}

export function substrateProjectSource(template: SubstrateProjectTemplate) {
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
  bootstrap: {
    version: 2;
    projectId: string;
    controlUrl: string;
    kabiroCA: string;
    entryTokens: Record<string, string>;
  },
  project: SubstrateProjectTemplate,
  templateName?: string,
) {
  if (project.volumes.some((v) => RESERVED_NAMES.has(v.name)))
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
        mode: project.snapshotConfig?.goldenSnapshotMode ?? "GOLDEN_SNAPSHOT_MODE_DISABLED",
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
      name: templateName ?? `tpl-${substrateTemplateSHA256(spec).slice(0, 16)}`,
    },
    ...spec,
  };
}

export function renderSubstrateBrowserTemplate(v: {
  atespace: string;
  actorName?: string | undefined;
  image: string;
  workerSelector: Record<string, string>;
  resources?: ComputeSize | undefined;
  runtimeAttemptId: string;
  sessionId: string;
  turnId: string;
  agentSessionId: string;
  ownerId: string;
  token: string;
  appProxyUrl: string;
  kabiroCA?: string | undefined;
  apps: ReadonlyArray<{
    name: string;
    kind: "app";
    target: string;
    healthPath?: string | undefined;
  }>;
}) {
  if (!/@sha256:[a-f0-9]{64}$/.test(v.image) || !v.apps.length || v.apps.length > 8)
    throw new Error("Native Browser requires a digest-pinned image and unique declared local Apps");
  const [names, ports] = [new Set<string>(), new Set<string>()];
  for (const app of v.apps) {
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
              generation: 1, // Required >= 1 by Go protocol.Assignment.Validate()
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

type FrozenProjectTemplate = { path: string; content: string };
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
    `${parsed.protocol === "http:" ? "http:" : "https:"}//${parsed.host}`,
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

export function readStoredProjectTemplate(
  template: FrozenProjectTemplate | null | undefined,
  options?: { expectedPath?: string; errorCode?: "invalid" | "forbidden" },
): SubstrateProjectTemplate {
  const code = options?.errorCode;
  if (!template?.path || !template.content)
    throw code
      ? new CommandError(code, "Native Project ActorTemplate is invalid")
      : new Error("Native Project ActorTemplate is invalid");
  if (options?.expectedPath !== undefined && template.path !== options.expectedPath)
    throw code
      ? new CommandError("unavailable", "Project ActorTemplate version is unconfirmed")
      : new Error("Project ActorTemplate version is unconfirmed");
  try {
    return parseSubstrateProjectTemplate(template.content);
  } catch (cause) {
    if (code && cause instanceof SubstrateProjectTemplateError)
      throw new CommandError(code, cause.message);
    throw cause;
  }
}

export const substrateActorSelector = (secret: string, attemptID: string) => ({
  "kabiro.dev/binding": createHmac("sha256", secret)
    .update(`substrate-create:${attemptID}`)
    .digest("hex")
    .slice(0, 48),
});
