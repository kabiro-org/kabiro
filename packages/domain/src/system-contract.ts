import { z } from "zod";
import { environmentManifest, releaseContract } from "./project";
import { nonEmpty, trimmed, trimmedOpt, utf8Bytes } from "./schema-primitives";

export const SYSTEM_CONTRACT_PATH = ".kabiro/system.json";

const appID = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,26}$/)
  .refine((v) => !["agent", "ide", "terminal", "verification"].includes(v), {
    message: "App id is reserved by Kabiro",
  });
const healthPath = nonEmpty(256).refine(
  (v) => v.startsWith("/") && !v.startsWith("//") && !v.includes("?") && !v.includes("#"),
  { message: "Health path must be one absolute path without query or fragment" },
);
const commandArgv = z
  .array(
    nonEmpty(1_024).refine((v) => !v.includes("\0"), { message: "Command contains a null byte" }),
  )
  .min(1)
  .max(32);
const componentId = (msg: string) => z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, msg);
const safeRepoPath = trimmed(240).refine((raw) => {
  const clean = raw.replace(/\/+$/, "");
  if (!clean || clean.length > 240 || clean.startsWith("/") || /[\\\0]/.test(clean)) return false;
  const parts = clean.split("/");
  return (
    parts.length <= 16 &&
    parts.every(
      (seg) => Boolean(seg) && !/^\.+$/.test(seg) && /^[a-zA-Z0-9._@$[\]()+-]+$/.test(seg),
    )
  );
}, "Path must be a clean repository-relative path without traversal");

const nameSchema = z.string().regex(/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
export const substrateDigestImageSchema = z
  .string()
  .max(512)
  .regex(/^[a-zA-Z0-9._:/-]+@sha256:[a-f0-9]{64}$/, "Use an immutable OCI image digest");

export const pathsOverlap = (a: string, b: string) =>
  a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
const noNul = (v: string) => !v.includes("\0");
const runtimeArgumentsList = z.array(z.string().min(1).max(4096).refine(noNul)).min(1).max(64);
export const RESERVED_NAMES = new Set([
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
      v.startsWith("/") &&
      !v.endsWith("/") &&
      !v.includes("//") &&
      !/[\0\\]/.test(v) &&
      v
        .split("/")
        .slice(1)
        .every((seg) => seg !== "" && seg !== "." && seg !== "..") &&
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
  command: runtimeArgumentsList.optional(),
  args: runtimeArgumentsList.optional(),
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
type ValidateRuntimeCtx = {
  vNames: Set<string>;
  workVolumes: Set<string>;
  mounted: Set<string>;
  ports: Set<number>;
  issue: (path: (string | number)[], message: string) => void;
};

function validateContainerMounts(index: number, item: ParsedContainer, ctx: ValidateRuntimeCtx) {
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

function validateTemplateContainer(index: number, item: ParsedContainer, ctx: ValidateRuntimeCtx) {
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

export const systemRuntimeSchema = z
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
    const issue: ValidateRuntimeCtx["issue"] = (path, message) =>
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
    const ctx: ValidateRuntimeCtx = {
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
export type SystemRuntime = z.output<typeof systemRuntimeSchema>;

export const defaultSystemRuntime = (workloadImage: string): SystemRuntime => ({
  containers: [
    {
      name: "work",
      image: workloadImage,
      volumeMounts: [{ name: "source", mountPath: "/workspace" }],
    },
  ],
  volumes: [{ name: "source", durableDir: {} }],
});

const systemArchitectureSchema = z.strictObject({
  summary: trimmed(240),
  components: z
    .array(
      z.strictObject({
        id: componentId("Component id must be lowercase kebab-case"),
        name: trimmed(100),
        kind: z.enum(["app", "service", "worker", "datastore", "external", "pipeline"]),
        tier: z.enum(["edge", "compute", "data", "delivery"]),
        role: trimmed(240),
        tech: trimmedOpt(80).optional(),
        appId: appID.optional(),
        paths: z.array(safeRepoPath).max(8).default([]),
      }),
    )
    .min(1)
    .max(24),
  connections: z
    .array(
      z.strictObject({
        from: componentId("Connection source must be a valid component id"),
        to: componentId("Connection target must be a valid component id"),
        label: trimmed(80),
        protocol: trimmedOpt(40).optional(),
      }),
    )
    .max(48)
    .default([]),
});
export type SystemArchitecture = z.output<typeof systemArchitectureSchema>;

function validateArchitecture(
  arch: SystemArchitecture,
  appIds: ReadonlySet<string>,
  fail: (msg: string, path: (string | number)[]) => void,
) {
  const compIds = new Set<string>();
  arch.components.forEach((c, i) => {
    if (compIds.has(c.id))
      fail(`Architecture component id "${c.id}" is duplicated`, [
        "architecture",
        "components",
        i,
        "id",
      ]);
    if (c.appId && !appIds.has(c.appId))
      fail(`Architecture component "${c.id}" references unknown appId "${c.appId}"`, [
        "architecture",
        "components",
        i,
        "appId",
      ]);
    compIds.add(c.id);
  });
  arch.connections.forEach((c, i) => {
    if (c.from === c.to)
      fail(`Architecture connection "${c.from}" cannot target itself`, [
        "architecture",
        "connections",
        i,
        "to",
      ]);
    if (!compIds.has(c.from))
      fail(`Architecture connection references unknown source "${c.from}"`, [
        "architecture",
        "connections",
        i,
        "from",
      ]);
    if (!compIds.has(c.to))
      fail(`Architecture connection references unknown target "${c.to}"`, [
        "architecture",
        "connections",
        i,
        "to",
      ]);
  });
}

const systemAppSchema = z.strictObject({
  id: appID,
  label: trimmed(64),
  command: commandArgv,
  port: z.int().min(1_024).max(65_535),
  healthPath,
  autoStart: z.boolean().optional(),
});

const companionRepoSchema = z.strictObject({
  alias: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
  projectSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  branch: z.string().trim().min(1).max(120).optional(),
  readOnly: z.literal(true).default(true),
});

export const systemContract = z
  .strictObject({
    version: z.literal(1),
    runtime: systemRuntimeSchema.optional(),
    primaryApp: appID.optional(),
    apps: z.array(systemAppSchema).max(8).default([]),
    architecture: systemArchitectureSchema.optional(),
    release: releaseContract.optional(),
    companionRepos: z.array(companionRepoSchema).max(8).optional(),
    languageServers: z
      .record(
        z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
        z.union([
          z.strictObject({ disabled: z.literal(true) }),
          z.strictObject({
            command: commandArgv,
            extensions: z
              .array(z.string().regex(/^\.[a-z0-9]{1,12}$/))
              .min(1)
              .max(16)
              .optional(),
            disabled: z.literal(false).optional(),
          }),
        ]),
      )
      .refine(
        (r) => Object.keys(r).length <= 16,
        "At most 16 language server overrides are allowed",
      )
      .optional(),
  })
  .superRefine((value, ctx) => {
    const fail = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", message, path });
    if (
      !value.runtime &&
      !value.apps.length &&
      !value.architecture &&
      !value.release &&
      !value.languageServers &&
      !value.companionRepos?.length
    )
      fail(
        "Declare at least one section (runtime, apps, architecture, release, languageServers, or companionRepos)",
        [],
      );
    const [ids, ports] = [new Set<string>(), new Set<number>()];
    const [aliases, slugs] = [new Set<string>(), new Set<string>()];
    value.companionRepos?.forEach((repo, i) => {
      if (aliases.has(repo.alias))
        fail(`Companion alias ${repo.alias} is duplicated`, ["companionRepos", i, "alias"]);
      if (slugs.has(repo.projectSlug))
        fail(`Companion project ${repo.projectSlug} is duplicated`, [
          "companionRepos",
          i,
          "projectSlug",
        ]);
      aliases.add(repo.alias);
      slugs.add(repo.projectSlug);
    });
    value.apps.forEach((app, i) => {
      if (ids.has(app.id)) fail(`App id ${app.id} is duplicated`, ["apps", i, "id"]);
      if (ports.has(app.port)) fail(`App port ${app.port} is duplicated`, ["apps", i, "port"]);
      ids.add(app.id);
      ports.add(app.port);
    });
    if (value.apps.length > 0 && (!value.primaryApp || !ids.has(value.primaryApp)))
      fail("Primary App must name one declared App", ["primaryApp"]);
    if (value.apps.length === 0 && value.primaryApp !== undefined)
      fail("Primary App requires at least one declared App", ["primaryApp"]);
    if (value.architecture) validateArchitecture(value.architecture, ids, fail);
  });

export type SystemContract = z.output<typeof systemContract>;
export class SystemContractError extends Error {
  override readonly name = "SystemContractError";
}

export function parseSystemContract(content: string): SystemContract {
  if (utf8Bytes(content) > 64 * 1_024)
    throw new SystemContractError(`${SYSTEM_CONTRACT_PATH} exceeds 64 KiB`);
  let decoded: unknown;
  try {
    decoded = JSON.parse(content);
  } catch {
    throw new SystemContractError(`${SYSTEM_CONTRACT_PATH} is not valid JSON`);
  }
  const parsed = systemContract.safeParse(decoded);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const loc = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    throw new SystemContractError(
      `${SYSTEM_CONTRACT_PATH} is invalid${loc}: ${issue?.message ?? "unknown error"}`,
    );
  }
  return parsed.data;
}

export type WorkspaceEnvironmentDrift = {
  readonly drifted: boolean;
  readonly addedServices: readonly string[];
  readonly removedServices: readonly string[];
  readonly changedImages: readonly string[];
  readonly appsChanged: boolean;
  readonly environmentChanged?: boolean | undefined;
  readonly targetBranch: string;
};

function diffContainerMaps(
  current: SystemContract["runtime"] | undefined,
  latest: SystemContract["runtime"] | undefined,
) {
  const currentContainers = new Map((current?.containers ?? []).map((c) => [c.name, c]));
  const latestContainers = new Map((latest?.containers ?? []).map((c) => [c.name, c]));
  const addedServices: string[] = [];
  const removedServices: string[] = [];
  const changedImages: string[] = [];
  for (const [name, c] of latestContainers) {
    const prev = currentContainers.get(name);
    if (!prev) {
      if (name !== "work") addedServices.push(name);
    } else if (prev.image !== c.image) {
      changedImages.push(name);
    }
  }
  for (const name of currentContainers.keys()) {
    if (!latestContainers.has(name) && name !== "work") removedServices.push(name);
  }
  return {
    addedServices: addedServices.sort(),
    removedServices: removedServices.sort(),
    changedImages: changedImages.sort(),
  };
}

export function compareSystemContractDrift(
  current: SystemContract | null | undefined,
  latest: SystemContract | null | undefined,
  targetBranch: string,
  environmentChanged = false,
): WorkspaceEnvironmentDrift {
  if (!latest) {
    return {
      drifted: environmentChanged,
      addedServices: [],
      removedServices: [],
      changedImages: [],
      appsChanged: false,
      ...(environmentChanged ? { environmentChanged: true } : {}),
      targetBranch,
    };
  }
  const { addedServices, removedServices, changedImages } = diffContainerMaps(
    current?.runtime,
    latest.runtime,
  );
  const runtimeChanged =
    Boolean(latest.runtime) &&
    JSON.stringify(current?.runtime ?? null) !== JSON.stringify(latest.runtime);
  const appsChanged =
    JSON.stringify(current?.apps ?? []) !== JSON.stringify(latest.apps ?? []) ||
    (current?.primaryApp ?? null) !== (latest?.primaryApp ?? null);
  const drifted =
    addedServices.length > 0 ||
    removedServices.length > 0 ||
    changedImages.length > 0 ||
    runtimeChanged ||
    appsChanged ||
    environmentChanged;
  return {
    drifted,
    addedServices,
    removedServices,
    changedImages,
    appsChanged,
    ...(environmentChanged ? { environmentChanged: true } : {}),
    targetBranch,
  };
}
