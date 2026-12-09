import {
  gitCommitSha,
  nonEmpty,
  nonNegInt,
  posInt,
  sha1Hex,
  trimmed,
  trimmedOpt,
} from "./schema-primitives";
import { z } from "zod";

export type ProjectRole = "product-contributor" | "developer";

export function projectCapabilities(
  role: ProjectRole | "system-manager" | undefined,
  manageProject = false,
) {
  const develop = role === "developer" || role === "system-manager";
  return {
    contribute: develop || role === "product-contributor",
    develop,
    deliver: develop,
    manage: role === "system-manager" || (role !== undefined && manageProject),
  };
}

const repositoryPath = trimmed(500).refine(
  (value) => !value.startsWith("/") && !value.split("/").includes(".."),
  { message: "Path must stay within the Project repository" },
);

const projectInput = z.strictObject({
  slug: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9-]{1,62}$/),
  name: trimmed(200),
  repositoryUrl: z.url(),
  defaultBranch: trimmed(200).refine((v) => !v.startsWith("-") && !v.includes("..")),
  actorTemplatePath: repositoryPath,
});

export function createRegisterProjectInput(localRepositoryOrigin?: string) {
  return projectInput.extend({
    repositoryUrl: z.url().refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return (
        (url.protocol === "https:" ||
          url.protocol === "file:" ||
          url.origin === localRepositoryOrigin) &&
        !url.username &&
        !url.password
      );
    }, "Repository URL must use HTTPS, the configured local repository origin, or a local file URL without credentials"),
  });
}

export const registerProjectInput = createRegisterProjectInput();

export type RegisterProjectInput = z.infer<typeof registerProjectInput>;

export const projectEnvironment = z.enum(["development", "main-preview"]);

export type ProjectEnvironment = z.output<typeof projectEnvironment>;

const RESERVED_ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "BASH_ENV",
  "ENV",
  "SHELL",
  "IFS",
  "CDPATH",
  "ENV_SUPATH",
]);

const variableName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
  .refine(
    (name) =>
      !/^(KABIRO_|CODER_|KUBERNETES_|DOCKER_|BAO_|VAULT_)/.test(name) &&
      !RESERVED_ENV_NAMES.has(name),
    { message: "This variable is reserved for infrastructure" },
  );

const secretValue = z
  .string()
  .max(65_536)
  .refine((value) => !value.includes("\0"));

const variableMetadata = z.strictObject({
  runtime: z.boolean(),
  verification: z.boolean(),
  name: variableName,
});

export const environmentManifest = z.strictObject({
  variables: z.array(variableMetadata).max(128),
});

export type EnvironmentManifest = z.output<typeof environmentManifest>;

export const environmentWrite = z
  .strictObject({
    commandID: z.uuid(),
    version: nonNegInt.max(Number.MAX_SAFE_INTEGER - 1),
    variables: z
      .array(variableMetadata.extend({ value: secretValue.optional() }).strict())
      .max(128),
  })
  .superRefine((input, context) => {
    const names = input.variables.map((item) => item.name);
    if (new Set(names).size !== names.length)
      context.addIssue({ code: "custom", path: ["variables"], message: "Entries must be unique" });
  });

export type EnvironmentWrite = z.output<typeof environmentWrite>;

export type EnvironmentWriteInput = z.input<typeof environmentWrite>;

export const environmentBundle = z.strictObject({
  variables: z.array(variableMetadata.extend({ value: secretValue }).strict()).max(128),
});

export type EnvironmentBundle = z.output<typeof environmentBundle>;

export function environmentMetadata(bundle: EnvironmentBundle): EnvironmentManifest {
  return { variables: bundle.variables.map(({ value: _value, ...metadata }) => metadata) };
}

export function replaceEnvironment(
  input: EnvironmentWrite,
  previous: EnvironmentBundle,
): EnvironmentBundle {
  return environmentBundle.parse({
    variables: input.variables.map((variable) => {
      const value =
        variable.value ?? previous.variables.find((item) => item.name === variable.name)?.value;
      if (value === undefined) throw new Error("A new variable needs a value");
      return { ...variable, value };
    }),
  });
}

export const environmentSettingsView = environmentManifest
  .extend({
    environment: projectEnvironment,
    version: nonNegInt,
    canManage: z.boolean(),
    storeConfigured: z.boolean(),
    pending: z.boolean(),
    pendingCommandID: z.uuid().nullable(),
  })
  .strict();

export type EnvironmentSettingsView = z.output<typeof environmentSettingsView>;

// Import literal values only. Never evaluate shell expansion or silently accept malformed lines.
export function parseEnvironmentPaste(source: string): Array<{ name: string; value: string }> {
  if (source.length > 262_144) throw new Error("Environment paste is too large");
  const entries: Array<{ name: string; value: string }> = [];
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines.at(index)?.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) throw new Error(`Invalid variable on line ${index + 1}`);
    const name = variableName.parse(match[1]);
    let value = match[2] ?? "";
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      while (value.length < 2 || value.at(-1) !== quote) {
        index += 1;
        if (index >= lines.length) throw new Error("Unclosed quoted value");
        value += `\n${lines[index]}`;
      }
      value = value.slice(1, -1);
    } else value = value.replace(/\s+#.*$/, "").trimEnd();
    if (entries.some((item) => item.name === name)) throw new Error("Duplicate variable in paste");
    entries.push({ name, value: secretValue.parse(value) });
  }
  if (entries.length > 128) throw new Error("Too many variables");
  return entries;
}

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

export const repositoryMirrorCreate = z.strictObject({
  commandID: z.uuid(),
  targetURL: trimmed(2048),
  username: trimmed(200).regex(/^[^\s:@/\\]+$/),
  token: nonEmpty(4096).regex(/^[^\r\n\0]+$/),
  confirmOverwrite: z.literal(true),
});

export const repositoryMirrorCommand = z.strictObject({ commandID: z.uuid() });

export const repositoryMirrorRemove = repositoryMirrorCommand.extend({
  remoteName: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/),
  targetURL: nonEmpty(2048),
});

export type RepositoryMirror = {
  remoteName: string;
  targetURL: string;
  syncOnCommit: boolean;
  interval: string;
  branchFilter: string;
  lastAttempt: string | null;
  failed: boolean;
};

export type RepositoryMirrorProject = { id: string; name: string };

export type RepositoryMirrorView = {
  projectID: string;
  mirrors: RepositoryMirror[];
  pending: { commandID: string; action: "create" | "remove" | "sync" } | null;
};

const unsafeCharacters = (value: string) =>
  [...value].some((ch) => ch.charCodeAt(0) <= 32 || ch.charCodeAt(0) === 127 || ch === "\\");

const isCleanHttpsUrl = (url: URL, raw: string) =>
  url.protocol === "https:" &&
  !url.username &&
  !url.password &&
  !url.search &&
  !url.hash &&
  !unsafeCharacters(raw);

export const isStarterProjectKind = (kind: string | null | undefined): kind is "starter" =>
  kind === "starter";

export const projectSetupFields = z.strictObject({
  name: trimmedOpt(200),
  slug: trimmedOpt(63).refine((value) => !value || /^[a-z][a-z0-9-]{1,62}$/.test(value)),
  kind: z.enum(["starter", "import"]),
  sourceURL: trimmedOpt(2000).refine((value) => {
    if (!value) return true;
    try {
      return isCleanHttpsUrl(new URL(value), value);
    } catch {
      return false;
    }
  }, "Use an HTTPS Git URL without credentials or query parameters."),
});

export const projectSetupSave = projectSetupFields
  .extend({ id: z.uuid(), version: posInt })
  .strict();

export const projectSetupCreate = z.strictObject({
  id: z.uuid(),
  version: posInt,
  commandID: z.uuid(),
  importToken: nonEmpty(8192)
    .refine((value) => !unsafeCharacters(value))
    .optional(),
});

export const projectSetupView = projectSetupFields
  .extend({
    id: z.uuid(),
    version: posInt,
    state: z.enum(["draft", "creating", "checking", "created", "failed"]),
    projectID: z.uuid().nullable(),
    commandID: z.uuid().nullable(),
    failure: z.string().nullable(),
  })
  .strict();

export type ProjectSetupFields = z.output<typeof projectSetupFields>;

export type ProjectSetupView = z.output<typeof projectSetupView>;

export const setupTask = z.enum([
  "configuration",
  "development-secrets",
  "preview-secrets",
  "protection",
  "hook",
  "wiki",
  "main-preview",
]);

export const setupReadiness = z.array(
  z.strictObject({
    task: setupTask,
    state: z.enum(["pending", "running", "ready", "failed"]),
    commandID: z.uuid(),
    operationID: z.uuid().nullable(),
    failure: z.string().nullable(),
  }),
);

export type SetupTask = z.output<typeof setupTask>;

export type SetupTaskView = z.output<typeof setupReadiness>[number];

export const setupFile = z.strictObject({
  path: z
    .string()
    .regex(
      /^(?:\.kabiro\/(?:actor-template|system)\.json|\.forgejo\/workflows\/kabiro-verification\.yml|\.kabiro\/images\/[a-z][a-z0-9-]{0,62}\/Dockerfile)$/,
    ),
  content: nonEmpty(64_000).refine(
    (value) => new TextEncoder().encode(value).byteLength <= 64_000,
    {
      message: "Setup file exceeds its 64000-byte size bound",
    },
  ),
});

export const setupFeedbackKey = "$feedback";

export const setupInspectionOutput = z.strictObject({
  purpose: nonEmpty(1000),
  services: z
    .array(
      z.strictObject({
        name: nonEmpty(80),
        description: z.string().max(400),
        port: z.int().min(1).max(65535).nullable(),
      }),
    )
    .max(8),
  uncertainty: z.array(z.string().max(500)).max(8),
  questions: z.array(z.strictObject({ id: nonEmpty(40), question: nonEmpty(500) })).max(5),
  files: z.array(setupFile).max(6),
});

export const setupInspectionView = z.strictObject({
  id: z.uuid(),
  projectID: z.uuid(),
  sourceCommit: gitCommitSha,
  state: z.enum([
    "inspecting",
    "complete",
    "proposal",
    "failed",
    "confirming",
    "confirmed",
    "superseded",
  ]),
  output: setupInspectionOutput.nullable(),
  failure: z.string().nullable(),
});

export type SetupInspectionOutput = z.output<typeof setupInspectionOutput>;

export type SetupInspectionView = z.output<typeof setupInspectionView>;

export const setupInspectionCommand = z.strictObject({
  id: z.uuid(),
  parentID: z.uuid().optional(),
  answers: z.record(z.string().max(40), trimmed(2000)).default({}),
});

// Restrict import origins, not providers. Enterprise installations can allow
// their own HTTPS forge; embedded credentials never reach its migration API.
export function projectImportOrigins(
  value = "https://github.com,https://gitlab.com,https://codeberg.org",
) {
  return [
    ...new Set(
      value
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const url = new URL(part);
          if (!isCleanHttpsUrl(url, part) || url.hostname.includes("*") || url.pathname !== "/")
            throw new Error("Git import hosts must be exact HTTPS origins without credentials.");
          return url.origin;
        }),
    ),
  ];
}

export function projectImportURL(value: string, allowedOrigins: readonly string[]) {
  if (unsafeCharacters(value) || /\/(?:\.|\.\.)(?:\/|$)|%2e|%2f|%5c/i.test(value))
    throw new Error("Use an HTTPS Git URL without credentials.");
  const url = new URL(value);
  if (
    !isCleanHttpsUrl(url, value) ||
    !allowedOrigins.includes(url.origin) ||
    url.pathname === "/" ||
    url.pathname.split("/").some((part) => [".", ".."].includes(decodeURIComponent(part)))
  )
    throw new Error("Use a Git URL from an approved HTTPS repository host, without credentials.");
  return url.toString();
}
