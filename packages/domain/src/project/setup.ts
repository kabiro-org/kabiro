import { z } from "zod";
import { gitCommitSha, nonEmpty, posInt, trimmed, trimmedOpt } from "../schema-primitives";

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
