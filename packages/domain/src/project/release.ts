import { z } from "zod";
import { sha1Hex, trimmed, trimmedOpt } from "../schema-primitives";

export const releaseVersion = z
  .string()
  .regex(
    /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/,
    "Use a stable version such as 1.4.0",
  );
const packageName = z
  .string()
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/)
  .max(100);
const fileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/);

export const releaseContract = z
  .strictObject({
    schemaVersion: z.literal(1),
    images: z.array(packageName).max(16).default([]),
    chart: packageName.optional(),
    files: z
      .array(z.strictObject({ name: packageName, filename: fileName }))
      .max(16)
      .default([]),
  })
  .superRefine((value, context) => {
    const names = [
      ...value.images,
      ...(value.chart ? [value.chart] : []),
      ...value.files.map((file) => file.name),
    ];
    if (!names.length)
      context.addIssue({
        code: "custom",
        message:
          "Declare at least one artifact or omit the release contract for source-only publication",
      });
    if (new Set(names).size !== names.length)
      context.addIssue({ code: "custom", message: "Release package names must be unique" });
  });

export const publishRelease = z.strictObject({
  commandID: z.uuid(),
  commitSHA: sha1Hex,
  version: releaseVersion,
  notes: trimmedOpt(10_000),
});

export const releaseArtifact = z.strictObject({
  kind: z.enum(["image", "chart", "file"]),
  name: packageName,
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  filename: fileName.optional(),
});
export type ReleaseArtifact = z.output<typeof releaseArtifact>;

const releaseView = z.strictObject({
  id: z.uuid(),
  version: releaseVersion,
  commitSHA: sha1Hex,
  state: z.enum([
    "pending",
    "dispatching",
    "running",
    "checking",
    "publishing",
    "published",
    "failed",
    "uncertain",
  ]),
  notes: z.string(),
  createdAt: z.string(),
  publishedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  runURL: z.string().nullable(),
  releaseURL: z.string().nullable(),
  failure: z.string().nullable(),
  artifacts: z.array(releaseArtifact),
});

export const externalAccessInput = z.strictObject({
  commandID: z.uuid(),
  name: trimmed(100),
  scope: z.enum(["git", "packages"]),
});

export const releaseSettingsView = z.strictObject({
  canPublish: z.boolean(),
  canManageAccess: z.boolean(),
  configured: z.boolean(),
  candidateSHA: sha1Hex.nullable(),
  lastVersion: releaseVersion.nullable(),
  suggestions: z.object({ patch: releaseVersion, minor: releaseVersion, major: releaseVersion }),
  repositoryURL: z.string(),
  registryURL: z.string(),
  packageOwner: z.string(),
  contract: releaseContract.nullable(),
  configurationError: z.string().nullable(),
  releases: z.array(releaseView),
  access: z.array(
    z.strictObject({
      id: z.uuid(),
      name: z.string(),
      scope: z.enum(["git", "packages"]),
      state: z.enum(["pending", "active", "revoking", "revoked", "uncertain"]),
      createdAt: z.string(),
      username: z.string(),
    }),
  ),
});
export type ReleaseSettingsView = z.output<typeof releaseSettingsView>;

export function versionSuggestions(previous: string | null) {
  const source =
    previous !== null && releaseVersion.safeParse(previous).success ? previous : "0.0.0";
  const [major, minor, patch] = source.split(".").map(Number) as [number, number, number];
  return {
    patch: `${major}.${minor}.${patch + 1}`,
    minor: `${major}.${minor + 1}.0`,
    major: `${major + 1}.0.0`,
  };
}

export const releasePackageOwner = (projectID: string) =>
  `frp-${z.uuid().parse(projectID).replaceAll("-", "")}`;
