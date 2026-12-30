import { z } from "zod";
import {
  hasUnique,
  isPlainUrl,
  nonEmpty,
  nonNegInt,
  sha1Hex,
  trimmed,
  trimmedOpt,
  utf8Bytes,
} from "./schema-primitives";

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

export const projectEnvironment = z.enum(["development", "main-preview"]);
export type ProjectEnvironment = z.output<typeof projectEnvironment>;

const RESERVED_ENV_NAMES = new Set(
  "PATH HOME USER LOGNAME TERM PWD TMPDIR LD_PRELOAD LD_LIBRARY_PATH BASH_ENV ENV SHELL IFS CDPATH ENV_SUPATH".split(
    " ",
  ),
);
const variableName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
  .refine((n) => !/^(KABIRO_|KUBERNETES_|BAO_)/.test(n) && !RESERVED_ENV_NAMES.has(n), {
    message: "This variable is reserved for infrastructure",
  });
const secretValue = z
  .string()
  .max(65_536)
  .refine((v) => !v.includes("\0"));
const variableMetadata = z.strictObject({
  runtime: z.boolean(),
  verification: z.boolean(),
  name: variableName,
});

export const environmentManifest = z.strictObject({
  variables: z.array(variableMetadata).max(256),
});
type EnvironmentManifest = z.output<typeof environmentManifest>;

export const environmentWrite = z
  .strictObject({
    version: nonNegInt.max(Number.MAX_SAFE_INTEGER - 1),
    variables: z
      .array(variableMetadata.extend({ value: secretValue.optional() }).strict())
      .max(256),
  })
  .refine((i) => hasUnique(i.variables, (v) => v.name), {
    path: ["variables"],
    message: "Entries must be unique",
  });
export type EnvironmentWrite = z.output<typeof environmentWrite>;
export type EnvironmentWriteInput = z.input<typeof environmentWrite>;
export type EnvironmentBundle = {
  variables: Array<EnvironmentManifest["variables"][number] & { value: string }>;
};
export const environmentMetadata = (bundle: EnvironmentBundle): EnvironmentManifest => ({
  variables: bundle.variables.map(({ value: _v, ...m }) => m),
});

export function replaceEnvironment(
  input: EnvironmentWrite,
  previous: EnvironmentBundle,
): EnvironmentBundle {
  return {
    variables: input.variables.map((v) => {
      const value = v.value ?? previous.variables.find((i) => i.name === v.name)?.value;
      if (value === undefined) throw new Error("A new variable needs a value");
      return { ...v, value: secretValue.parse(value) };
    }),
  };
}

export type EnvironmentSettingsView = EnvironmentManifest & {
  environment: ProjectEnvironment;
  version: number;
  canManage: boolean;
  storeConfigured: boolean;
};

export function parseEnvironmentPaste(source: string): Array<{ name: string; value: string }> {
  if (source.length > 262_144) throw new Error("Environment paste is too large");
  const entries: Array<{ name: string; value: string }> = [];
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines.at(i)?.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) throw new Error(`Invalid variable on line ${i + 1}`);
    const name = variableName.parse(match[1]);
    let value = match[2] ?? "";
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      while (value.length < 2 || value.at(-1) !== quote) {
        if (++i >= lines.length) throw new Error("Unclosed quoted value");
        value += `\n${lines[i]}`;
      }
      value = value.slice(1, -1);
    } else value = value.replace(/\s+#.*$/, "").trimEnd();
    if (entries.some((item) => item.name === name)) throw new Error("Duplicate variable in paste");
    entries.push({ name, value: secretValue.parse(value) });
  }
  if (entries.length > 256) throw new Error("Too many variables");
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
  .superRefine((v, ctx) => {
    const names = [...v.images, ...(v.chart ? [v.chart] : []), ...v.files.map((f) => f.name)];
    if (!names.length)
      ctx.addIssue({
        code: "custom",
        message:
          "Declare at least one artifact or omit the release contract for source-only publication",
      });
    if (!hasUnique(names))
      ctx.addIssue({ code: "custom", message: "Release package names must be unique" });
  });

export const publishRelease = z.strictObject({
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

export type ReleaseSettingsView = {
  canPublish: boolean;
  configured: boolean;
  candidateSHA: string | null;
  lastVersion: string | null;
  suggestions: { patch: string; minor: string; major: string };
  repositoryURL: string;
  registryURL: string;
  packageOwner: string;
  contract: z.output<typeof releaseContract> | null;
  configurationError: string | null;
  releases: Array<{
    id: string;
    version: string;
    commitSHA: string;
    state: "running" | "published" | "failed";
    notes: string;
    createdAt: string;
    publishedAt: string | null;
    endedAt: string | null;
    runURL: string | null;
    releaseURL: string | null;
    failure: string | null;
    artifacts: ReleaseArtifact[];
  }>;
};

export function versionSuggestions(previous: string | null) {
  const [major, minor, patch] = (
    previous !== null && releaseVersion.safeParse(previous).success ? previous : "0.0.0"
  )
    .split(".")
    .map(Number) as [number, number, number];
  return {
    patch: `${major}.${minor}.${patch + 1}`,
    minor: `${major}.${minor + 1}.0`,
    major: `${major + 1}.0.0`,
  };
}
export const releasePackageOwner = (projectID: string) =>
  `frp-${z.uuid().parse(projectID).replaceAll("-", "")}`;
export const workImagePackageOwner = (projectID: string) =>
  `fwi-${z.uuid().parse(projectID).replaceAll("-", "")}`;

export const repositoryMirrorCreate = z.strictObject({
  targetURL: trimmed(2048),
  username: trimmed(200).regex(/^[^\s:@/\\]+$/),
  token: nonEmpty(4096).regex(/^[^\r\n\0]+$/),
  confirmOverwrite: z.literal(true),
});
export const repositoryMirrorRemove = z.strictObject({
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
export type RepositoryMirrorView = { projectID: string; mirrors: RepositoryMirror[] };

const unsafeChars = (v: string) =>
  [...v].some((ch) => ch.charCodeAt(0) <= 32 || ch.charCodeAt(0) === 127 || ch === "\\");
const isCleanHttpsUrl = (url: URL, raw: string) => isPlainUrl(url, "https:") && !unsafeChars(raw);
export const isStarterProjectKind = (kind: string | null | undefined): kind is "starter" =>
  kind === "starter";

const sourceURLSchema = trimmedOpt(2000)
  .transform((v) => (v ? normalizeSshCloneURL(v) : v))
  .refine((v) => {
    if (!v) return true;
    try {
      return isCleanHttpsUrl(new URL(v), v);
    } catch {
      return false;
    }
  }, "Use an HTTPS Git URL without credentials or query parameters.");

export const projectSetupCreate = z.strictObject({
  name: trimmed(200),
  slug: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9-]{1,62}$/, "Use 2-63 lowercase letters, numbers, or hyphens."),
  kind: z.enum(["starter", "import"]),
  sourceURL: sourceURLSchema.default(""),
  importToken: nonEmpty(8192)
    .refine((v) => !unsafeChars(v))
    .optional(),
  autoSetup: z.boolean().optional(),
});
export type ProjectSetupFields = {
  name: string;
  slug: string;
  kind: "starter" | "import";
  sourceURL: string;
  autoSetup?: boolean | undefined;
};
export type GitHostingProvider = "github" | "gitlab" | "azure-devops" | "bitbucket" | "git";
export type ParsedGitRepositoryURL = {
  provider: GitHostingProvider;
  origin: string;
  normalizedURL: string;
  repoPath: string;
  suggestedName: string;
  suggestedSlug: string;
  tokenURL: string | null;
};
type ProjectImportProbeStatus =
  "public" | "auth-required" | "authenticated" | "not-found" | "host-not-allowed" | "unreachable";
export type ProjectImportProbeResult = {
  status: ProjectImportProbeStatus;
  provider: GitHostingProvider;
  origin: string;
  normalizedURL: string;
  tokenURL: string | null;
  defaultBranch?: string | undefined;
  suggestedName: string;
  suggestedSlug: string;
  message?: string | undefined;
};
export const projectImportProbeInput = z.strictObject({
  sourceURL: sourceURLSchema.refine((v) => Boolean(v), "Enter a valid HTTPS Git URL."),
  importToken: nonEmpty(8192)
    .refine((v) => !unsafeChars(v))
    .optional(),
});
export const gitImportHostsSave = z.strictObject({
  origins: z.array(trimmed(512)).max(64),
});
export type GitImportHostsView = {
  defaults: string[];
  custom: string[];
  allowed: string[];
};
export type ProjectReadinessStage = "planning" | "configured" | "factory-native";
export type ProjectReadinessView = {
  ready: boolean;
  stage: ProjectReadinessStage;
  detectedLanguages: string[];
  runtimes: string[];
  factoryFiles: { present: string[]; missing: string[] };
  configErrors: Array<{ path: string; message: string }>;
  envTemplates: string[];
  missingSecretNames: string[];
  hasWorkDockerfile?: boolean | undefined;
  workImageBuildAvailable?: boolean | undefined;
  workImageBuilding?: boolean | undefined;
  setupTicket: {
    id: string;
    title: string;
    state: string;
    active: boolean;
    startError?: string | undefined;
  } | null;
  recommendations: string[];
};
export type ProjectWorkImageBuildView = {
  digest: string;
  image: string;
  branch: string;
  commitSha: string;
  pullRequestUrl: string;
};
export type ProjectSetupView = {
  projectID: string;
  name: string;
  slug: string;
  kind: "starter" | "import";
  setupTicketID?: string | undefined;
  setupStarted?: boolean | undefined;
};

function sanitizeSlug(raw: string): string {
  const base = raw
    .toLowerCase()
    .replace(/\.git$/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  if (!base) return "";
  const prefixed = /^[a-z]/.test(base) ? base : `p-${base}`.slice(0, 63);
  return prefixed.length >= 2 ? prefixed : `${prefixed}-app`;
}

function titleFromSegment(raw: string): string {
  const cleaned = raw
    .replace(/\.git$/i, "")
    .replace(/[-_]+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned
    .split(/\s+/)
    .map((word) => (word.length ? word[0]?.toUpperCase() + word.slice(1) : ""))
    .join(" ")
    .slice(0, 200);
}

function detectGitProvider(
  host: string,
  origin: string,
  rawSegments: readonly string[],
): { provider: GitHostingProvider; repoSegments: string[]; tokenURL: string | null } {
  const repoSegments = [...rawSegments];
  if (host === "github.com") {
    return {
      provider: "github",
      repoSegments: repoSegments.length >= 2 ? repoSegments.slice(0, 2) : repoSegments,
      tokenURL: "https://github.com/settings/personal-access-tokens/new",
    };
  }
  if (host === "gitlab.com" || host.startsWith("gitlab.")) {
    const dashIdx = repoSegments.indexOf("-");
    const trimmedSegs = dashIdx > 0 ? repoSegments.slice(0, dashIdx) : repoSegments;
    const cleanPath = trimmedSegs.join("/").replace(/\.git$/i, "");
    return {
      provider: "gitlab",
      repoSegments: trimmedSegs,
      tokenURL: trimmedSegs.length >= 2 ? `${origin}/${cleanPath}/-/settings/access_tokens` : null,
    };
  }
  if (host === "dev.azure.com" || host.endsWith(".visualstudio.com")) {
    const gitIdx = repoSegments.indexOf("_git");
    const azureSegs =
      gitIdx >= 0 && repoSegments[gitIdx + 1] ? repoSegments.slice(0, gitIdx + 2) : repoSegments;
    const tokenURL =
      host === "dev.azure.com"
        ? repoSegments[0]
          ? `https://dev.azure.com/${repoSegments[0]}/_usersSettings/tokens`
          : null
        : `${origin}/_usersSettings/tokens`;
    return { provider: "azure-devops", repoSegments: azureSegs, tokenURL };
  }
  if (host === "bitbucket.org" && repoSegments.length >= 2) {
    const bbSegs = repoSegments.slice(0, 2);
    const cleanRepo = (bbSegs[1] ?? "").replace(/\.git$/i, "");
    return {
      provider: "bitbucket",
      repoSegments: bbSegs,
      tokenURL: `https://bitbucket.org/${bbSegs[0]}/${cleanRepo}/admin/access-tokens`,
    };
  }
  if (host === "codeberg.org") {
    return {
      provider: "git",
      repoSegments: repoSegments.length >= 2 ? repoSegments.slice(0, 2) : repoSegments,
      tokenURL: "https://codeberg.org/user/settings/applications",
    };
  }
  return { provider: "git", repoSegments, tokenURL: null };
}

function normalizeSshCloneURL(raw: string): string {
  // Support common SSH clone URLs copied from `git remote -v` or Git hosting UIs:
  // e.g. git@github.com:owner/repo.git or git@ssh.dev.azure.com:v3/org/project/repo
  const scp = raw.match(/^git@([a-z0-9.-]+):\/?([^\s?#]+)$/i);
  if (scp?.[1] && scp[2]) {
    const host = scp[1].toLowerCase();
    const path = scp[2].replace(/^\/+/, "");
    if (host === "ssh.dev.azure.com") {
      const m = path.match(/^v3\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?$/i);
      if (m?.[1] && m[2] && m[3]) return `https://dev.azure.com/${m[1]}/${m[2]}/_git/${m[3]}`;
    }
    return `https://${host}/${path}`;
  }
  return raw;
}

function decodeSafeSegments(pathname: string): string[] | null {
  const segments = pathname.split("/").filter(Boolean);
  if (!segments.length) return null;
  for (const seg of segments) {
    try {
      const dec = decodeURIComponent(seg);
      if (dec === "." || dec === "..") return null;
    } catch {
      return null;
    }
  }
  return segments;
}

export function parseGitRepositoryURL(raw: string): ParsedGitRepositoryURL | null {
  const trimmedValue = normalizeSshCloneURL(raw.trim());
  if (
    !trimmedValue ||
    unsafeChars(trimmedValue) ||
    /\/(?:\.|\.\.)(?:\/|$)|%2e|%2f|%5c/i.test(trimmedValue)
  )
    return null;
  let url: URL;
  try {
    url = new URL(trimmedValue);
  } catch {
    return null;
  }
  if (!isCleanHttpsUrl(url, trimmedValue) || url.pathname === "/") return null;
  const rawSegments = decodeSafeSegments(url.pathname);
  if (!rawSegments) return null;

  const { provider, repoSegments, tokenURL } = detectGitProvider(
    url.hostname.toLowerCase(),
    url.origin,
    rawSegments,
  );
  const repoNameSeg = repoSegments.at(-1) ?? "";
  let decodedName = repoNameSeg;
  try {
    decodedName = decodeURIComponent(repoNameSeg);
  } catch {
    // Keep raw segment when percent-encoding is partial.
  }

  return {
    provider,
    origin: url.origin,
    normalizedURL: `${url.origin}/${repoSegments.join("/")}`,
    repoPath: repoSegments.join("/").replace(/\.git$/i, ""),
    suggestedName: titleFromSegment(decodedName),
    suggestedSlug: sanitizeSlug(decodedName),
    tokenURL,
  };
}

export const setupFile = z.strictObject({
  path: z
    .string()
    .regex(
      /^(?:\.kabiro\/(?:actor-template|system)\.json|\.forgejo\/workflows\/kabiro-(?:verification|work-image)\.yml|\.kabiro\/images\/[a-z][a-z0-9-]{0,62}\/Dockerfile)$/,
    ),
  content: nonEmpty(64_000).refine((v) => utf8Bytes(v) <= 64_000, {
    message: "Setup file exceeds its 64000-byte size bound",
  }),
});

export function projectImportOrigins(
  value = "https://github.com,https://gitlab.com,https://codeberg.org,https://bitbucket.org,https://dev.azure.com",
) {
  return [
    ...new Set(
      value
        .split(",")
        .map((p) => p.trim())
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
  if (unsafeChars(value) || /\/(?:\.|\.\.)(?:\/|$)|%2e|%2f|%5c/i.test(value))
    throw new Error("Use an HTTPS Git URL without credentials.");
  const url = new URL(value);
  if (
    !isCleanHttpsUrl(url, value) ||
    !allowedOrigins.includes(url.origin) ||
    url.pathname === "/" ||
    url.pathname.split("/").some((p) => [".", ".."].includes(decodeURIComponent(p)))
  )
    throw new Error("Use a Git URL from an approved HTTPS repository host, without credentials.");
  return url.toString();
}
