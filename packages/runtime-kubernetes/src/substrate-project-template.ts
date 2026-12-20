import { posix } from "node:path";
import { z } from "zod";
import { environmentManifest } from "#domain/project";

// Project-authored subset of the pinned official ActorTemplate wire format.
// Placement, credentials, Kabiro containers/tools and golden snapshot policy
// belong to Kabiro's admitted Attempt; Projects may select snapshot fidelity.
const name = z.string().regex(/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
export const substrateDigestImageSchema = z
  .string()
  .max(512)
  .regex(/^[a-zA-Z0-9._:/-]+@sha256:[a-f0-9]{64}$/, "Use an immutable OCI image digest");

export const pathsOverlap = (first: string, second: string): boolean =>
  first === second || first.startsWith(`${second}/`) || second.startsWith(`${first}/`);

const argument = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => !v.includes("\0"));
const argumentsList = z.array(argument).min(1).max(64);
export const SUBSTRATE_RESERVED_NAMES = new Set([
  "kabiro-control",
  "kabiro-tools",
  "kabiro-trust",
  "kabiro-identity",
  "kabiro-state",
  "kabiro-public",
  "kabiro-skills",
]);
const RESERVED_PATHS = [
  "/opt/kabiro",
  "/opt/kabiro-tools",
  "/run/kabiro-public",
  "/run/kabiro-skills",
  "/run/ate",
  "/proc",
  "/sys",
  "/dev",
];
const SUBSTRATE_TRANSPORT_VARS = new Set([
  "SSL_CERT_FILE",
  "GIT_SSL_CAINFO",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);
export const isForbiddenTransportVar = (value: string): boolean =>
  value.startsWith("ATE_") || SUBSTRATE_TRANSPORT_VARS.has(value.toUpperCase());
const mountPath = z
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
const variableName = environmentManifest.shape.variables.element.shape.name.refine(
  (v) => !isForbiddenTransportVar(v),
  "This variable belongs to Kabiro's native transport",
);
const container = z.strictObject({
  name,
  image: substrateDigestImageSchema,
  command: argumentsList.optional(),
  args: argumentsList.optional(),
  env: z
    .array(
      z.strictObject({
        name: variableName,
        value: z
          .string()
          .max(32768)
          .refine((v) => !v.includes("\0")),
      }),
    )
    .max(32)
    .optional(),
  volumeMounts: z.array(z.strictObject({ name, mountPath })).max(16).optional(),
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

const projectVolume = z.union([
  z.strictObject({ name, durableDir: z.strictObject({}) }),
  z.strictObject({ name, image: z.strictObject({ reference: substrateDigestImageSchema }) }),
]);

const validateContainerMounts = (
  item: z.infer<typeof container>,
  index: number,
  volumeNames: ReadonlySet<string>,
  workVolumes: ReadonlySet<string>,
  mounted: Set<string>,
  issue: (path: (string | number)[], message: string) => void,
) => {
  const [paths, seen] = [[] as string[], new Set<string>()];
  for (const [mi, m] of (item.volumeMounts ?? []).entries()) {
    const mp = ["containers", index, "volumeMounts", mi];
    if (item.name !== "work" && workVolumes.has(m.name))
      issue(
        mp,
        "Source and work directories must not be shared with native services; run source-based Apps in work",
      );
    if (!volumeNames.has(m.name)) issue(mp, "Mount names an undeclared volume");
    if (seen.has(m.name)) issue(mp, "Mount a volume once per container");
    if (paths.some((p) => pathsOverlap(p, m.mountPath)))
      issue(mp, "Native volume mounts must not overlap");
    seen.add(m.name);
    mounted.add(m.name);
    paths.push(m.mountPath);
  }
};

const validateTemplateContainer = (
  item: z.infer<typeof container>,
  index: number,
  volumeNames: ReadonlySet<string>,
  workVolumes: ReadonlySet<string>,
  mounted: Set<string>,
  ports: Set<number>,
  issue: (path: (string | number)[], message: string) => void,
) => {
  if (SUBSTRATE_RESERVED_NAMES.has(item.name))
    issue(["containers", index, "name"], "Container name is reserved by Kabiro");
  if (item.name === "work") {
    if (item.wakeupProbe) issue(["containers", index], "Kabiro owns the work container readiness");
    if (item.args && !item.command)
      issue(
        ["containers", index, "args"],
        "Work arguments require an explicit preparation command",
      );
    if (item.volumeMounts?.filter((m) => m.name === "source").length !== 1)
      issue(
        ["containers", index, "volumeMounts"],
        "The work container must mount source exactly once",
      );
  } else if (!item.command) {
    issue(["containers", index, "command"], "Native services need an explicit entrypoint command");
  }
  const vars = item.env?.map((v) => v.name) ?? [];
  if (new Set(vars).size !== vars.length)
    issue(["containers", index, "env"], "Environment variable names must be unique");
  validateContainerMounts(item, index, volumeNames, workVolumes, mounted, issue);
  const port = item.wakeupProbe?.httpGet.port;
  if (port !== undefined) {
    if (port === 18081 || port === 18082 || ports.has(port))
      issue(
        ["containers", index, "wakeupProbe"],
        "Readiness port conflicts inside the shared Actor network",
      );
    ports.add(port);
  }
};

const substrateProjectTemplate = z
  .strictObject({
    containers: z.array(container).min(1).max(8),
    volumes: z.array(projectVolume).min(1).max(8),
    snapshotConfig: z
      .strictObject({
        preferredFidelity: z.enum(["SNAPSHOT_FIDELITY_MEMORY", "SNAPSHOT_FIDELITY_ROOTFS"]),
        goldenSnapshotMode: z
          .enum(["GOLDEN_SNAPSHOT_MODE_DISABLED", "GOLDEN_SNAPSHOT_MODE_ENABLED"])
          .optional(),
      })
      .optional(),
  })
  .superRefine((value, context) => {
    const issue = (path: (string | number)[], message: string) =>
      context.addIssue({ code: "custom", path, message });
    const containerNames = value.containers.map((c) => c.name);
    const volumeNames = new Set(value.volumes.map((v) => v.name));
    if (new Set(containerNames).size !== containerNames.length)
      issue(["containers"], "Container names must be unique");
    if (volumeNames.size !== value.volumes.length)
      issue(["volumes"], "Volume names must be unique");
    if (!containerNames.includes("work"))
      issue(["containers"], "One native work container is required");
    const sourceVol = value.volumes.find((v) => v.name === "source");
    if (!sourceVol || !("durableDir" in sourceVol))
      issue(["volumes"], "One source durable directory is required");

    const [mounted, ports] = [new Set<string>(), new Set<number>()];
    const durableNames = new Set(value.volumes.filter((v) => "durableDir" in v).map((v) => v.name));
    const workVolumes = new Set(
      value.containers
        .find((c) => c.name === "work")
        ?.volumeMounts?.map((m) => m.name)
        .filter((n) => durableNames.has(n)),
    );
    for (const [index, item] of value.containers.entries())
      validateTemplateContainer(item, index, volumeNames, workVolumes, mounted, ports, issue);
    for (const [index, vol] of value.volumes.entries()) {
      if (SUBSTRATE_RESERVED_NAMES.has(vol.name))
        issue(["volumes", index, "name"], "Volume name is reserved by Kabiro");
      if (!mounted.has(vol.name))
        issue(["volumes", index], "Every declared volume must be mounted");
    }
  });

export type SubstrateProjectTemplate = z.output<typeof substrateProjectTemplate>;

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
  const parsed = substrateProjectTemplate.safeParse(value);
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
