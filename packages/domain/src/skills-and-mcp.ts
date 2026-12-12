import {
  fnv1a32,
  gitCommitSha,
  nonEmpty,
  nonNegInt,
  posInt,
  resolveScopedChoice,
  safeNonNegInt,
  sha256Hex,
  trimmed,
  trimmedOpt,
} from "./schema-primitives";
import { z } from "zod";

const COVER_KEYS = [
  "folded-planes",
  "woven-ribbons",
  "nested-arches",
  "branching-paths",
  "offset-windows",
  "interlocking-loops",
  "stacked-horizons",
  "river-confluence",
  "dovetail-joint",
  "open-folio",
  "balanced-blocks",
  "spiral-cut",
  "paired-conduits",
  "terraced-steps",
  "woven-lattice",
  "split-prism",
  "wave-rhythm",
  "joined-ends",
  "spanning-bridge",
  "root-system",
  "turning-planes",
  "orbital-bands",
  "braided-loop",
  "open-passage",
  "ascending-forms",
  "carved-aperture",
  "patchwork-fields",
  "converging-lines",
  "folded-triangles",
  "offset-discs",
] as const;

const libraryCoverKey = z.enum(COVER_KEYS);

export type LibraryCoverKey = z.infer<typeof libraryCoverKey>;

export const libraryCoverCatalog: readonly {
  readonly key: LibraryCoverKey;
  readonly name: string;
}[] = COVER_KEYS.map((key) => ({
  key,
  name: `${key.charAt(0).toUpperCase()}${key.slice(1).replaceAll("-", " ")}`,
}));

export const libraryCoverState = z.object({ key: libraryCoverKey, version: posInt });

export type LibraryCover = z.infer<typeof libraryCoverState>;

export const libraryCoverInput = z.strictObject({
  libraryId: z.uuid(),
  key: libraryCoverKey,
  expectedVersion: safeNonNegInt,
});

export const defaultLibraryCover = (libraryId: string): LibraryCoverKey =>
  COVER_KEYS[fnv1a32(libraryId) % COVER_KEYS.length] ?? COVER_KEYS[0];

export const skillRoleInput = z.enum(["planning", "build"]);

export type SkillRole = z.infer<typeof skillRoleInput>;

export const skillInvocationViewInput = z.object({
  skills: z
    .array(z.object({ id: z.uuid(), key: z.string(), name: z.string(), description: z.string() }))
    .max(16),
  conflicts: z.array(z.string()).max(16),
});

export const skillRevisionIDsInput = z
  .array(z.uuid())
  .max(16)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate Skill revision");

const referencePath = z
  .string()
  .max(200)
  .regex(/^references\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*\.(?:md|txt)$/);

export const skillContentInput = z
  .strictObject({
    key: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/),
    name: trimmed(100),
    description: trimmed(500),
    roles: z.array(skillRoleInput).min(1).max(2),
    instructions: trimmed(24_000),
    references: z.array(z.strictObject({ path: referencePath, body: nonEmpty(16_000) })).max(8),
    files: z
      .array(
        z.strictObject({
          path: z
            .string()
            .max(240)
            .regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/)
            .refine(
              (path) =>
                !path.split("/").some((part) => part === "." || part === "..") &&
                path !== "SKILL.md",
            ),
          body: z.string().max(1_000_000),
          encoding: z.enum(["utf8", "base64"]),
          executable: z.boolean().optional(),
        }),
      )
      .max(64)
      .optional(),
    sourceSkill: z.string().max(100_000).optional(),
    manualOnly: z.boolean().optional(),
    origin: z
      .strictObject({
        repository: z.url().refine((value) => {
          const url = new URL(value);
          return (
            url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
          );
        }, "Use a credential-free HTTPS repository URL"),
        commit: gitCommitSha,
        path: nonEmpty(240).regex(/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/SKILL\.md$/),
        licence: trimmed(100),
        licenceText: trimmed(16_000),
      })
      .optional(),
    review: z.strictObject({ trigger: trimmed(1_000), adaptations: trimmed(2_000) }).optional(),
  })
  .superRefine((value, context) => {
    const issue = (message: string, path?: string[]) =>
      context.addIssue({ code: "custom", message, ...(path ? { path } : {}) });
    const byteLen = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj)).byteLength;
    if (byteLen(value) > 2_000_000) issue("Skill package exceeds 2000000 bytes");
    const { files: _files, sourceSkill: _source, ...instructions } = value;
    if (byteLen(instructions) > 100_000) issue("Skill instruction text exceeds 100000 bytes");
    if (
      value.files?.some(
        (file) =>
          file.encoding === "base64" &&
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.body),
      )
    )
      issue("Binary resources need valid base64");
    const paths = [
      ...value.references.map((f) => f.path),
      ...(value.files ?? []).map((f) => f.path),
    ];
    if (new Set(paths).size !== paths.length) issue("Duplicate package path");
    if (
      value.roles.includes("planning") &&
      value.files?.some((file) => file.executable || file.path.startsWith("scripts/"))
    )
      issue("Skills requiring scripts are Build-only");
    if (new Set(value.roles).size !== value.roles.length) issue("Duplicate role", ["roles"]);
    if (new Set(value.references.map((r) => r.path)).size !== value.references.length)
      issue("Duplicate reference path", ["references"]);
    if (
      value.instructions.length + value.references.reduce((s, ref) => s + ref.body.length, 0) >
      48_000
    )
      issue("Skill instructions and references exceed 48000 characters");
  });

export type SkillContent = z.infer<typeof skillContentInput>;

export const skillRevisionInput = z.object({
  id: z.uuid(),
  revision: posInt,
  content: skillContentInput,
  digest: sha256Hex,
  published: z.boolean(),
});

export type SkillRevision = z.infer<typeof skillRevisionInput>;

export function skillInstructionText(revisions: SkillRevision[]) {
  return revisions
    .map((revision) =>
      [
        `Approved Skill: ${revision.content.name}, revision ${revision.revision}, identity ${revision.id}.`,
        revision.content.instructions,
        ...revision.content.references.map((ref) => `Reference ${ref.path}:\n${ref.body}`),
      ].join("\n\n"),
    )
    .join("\n\n");
}

export const skillScopeInput = z.enum(["system", "project", "personal"]);

export type SkillScope = z.infer<typeof skillScopeInput>;

export function libraryChoiceKey(
  scope: "system" | "project" | "personal",
  contextId: string,
  userId: string,
  role: "planning" | "build",
) {
  return `${scope}:${contextId}:${userId}:${role}`;
}

const choiceState = z.enum(["inherit", "enable", "disable", "required"]);

export const skillLibrarySaveInput = z.strictObject({
  libraryId: z.uuid(),
  revisionId: z.uuid(),
  expectedRevision: nonNegInt,
  scope: skillScopeInput,
  projectId: z.uuid().optional(),
  content: skillContentInput,
});

export const skillChoiceInput = z.strictObject({
  libraryId: z.uuid(),
  scope: skillScopeInput,
  projectId: z.uuid().optional(),
  role: skillRoleInput,
  state: choiceState,
  revisionId: z.uuid().optional(),
  expectedVersion: nonNegInt,
});

export const skillChoiceView = z.object({
  libraryId: z.uuid(),
  scope: skillScopeInput,
  role: skillRoleInput,
  state: choiceState,
  revisionId: z.uuid(),
  version: z.number(),
});

export type LibraryChoice = z.infer<typeof skillChoiceView>;

const libraryEntryInput = z.object({
  id: z.uuid(),
  scope: skillScopeInput,
  ownerId: z.uuid().nullable(),
  projectId: z.uuid().nullable(),
  revisions: z.array(skillRevisionInput),
  editable: z.boolean(),
  cover: libraryCoverState.nullable().optional(),
});

export type SkillLibraryEntry = z.infer<typeof libraryEntryInput>;

export const skillLibraryView = z.object({
  sharedVersions: z.array(skillRevisionInput),
  entries: z.array(libraryEntryInput),
  choices: z.array(skillChoiceView),
  canManageProject: z.boolean(),
  canManageSystem: z.boolean(),
});

export type SkillLibraryView = z.infer<typeof skillLibraryView>;

// A choice only affects this library identity. Untouched identities continue to inherit.
// The revision is exact; a newer publication never changes an existing choice.
export const resolveLibraryChoice = (
  choices: LibraryChoice[],
  libraryId: string,
  role: "planning" | "build",
  personal = true,
) => resolveScopedChoice(choices, libraryId, role, personal);

export function librarySkillAssignments(
  entries: SkillLibraryEntry[],
  choices: LibraryChoice[],
  role: "planning" | "build",
  personal = true,
) {
  const assignments = entries.flatMap((entry) => {
    if (!personal && entry.scope === "personal") return [];
    const choice = resolveLibraryChoice(choices, entry.id, role, personal);
    if (!choice || choice.state === "disable") return [];
    const revision = entry.revisions.find((item) => item.id === choice.revisionId);
    if (!revision?.published || !revision.content.roles.includes(role))
      throw new Error("An enabled skill version is unavailable");
    return [{ revisionId: revision.id, required: choice.state === "required" }];
  });
  if (assignments.length > 16) throw new Error("At most 16 skills can be enabled per role");
  return assignments;
}

export function librarySkillsAvailable(
  entries: SkillLibraryEntry[],
  choices: LibraryChoice[],
  role: "planning" | "build",
  personal = true,
) {
  try {
    librarySkillAssignments(entries, choices, role, personal);
    return true;
  } catch {
    return false;
  }
}

const mcpScope = z.enum(["personal", "project", "system"]);

const mcpRole = z.enum(["planning", "build"]);

// Public unicast only. The server pins the checked address on the actual TLS request.
export function publicMCPAddress(value: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (v4) {
    const [a = 0, b = 0, c = 0, d = 0] = v4.slice(1).map(Number);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  // Accept global unicast, excluding documentation and transition mechanisms.
  if (!value.includes(":")) return false;
  let ip: string;
  try {
    ip = new URL(`https://[${value}]/`).hostname.slice(1, -1);
  } catch {
    return false;
  }
  const segments = ip.split(":");
  const first = Number.parseInt(segments[0] || "", 16);
  const second = Number.parseInt(segments[1] || "0", 16);
  return (
    segments[0]?.length === 4 &&
    first >= 0x2000 &&
    first <= 0x3fff &&
    first !== 0x2002 &&
    first !== 0x3fff &&
    !(first === 0x2001 && (second < 0x200 || second === 0x0db8))
  );
}

// Stored definitions stay readable; only new saves must name a public host.
function publicMCPHost(value: string) {
  const url = new URL(value);
  if (url.port) return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return false;
  if (/^[\d.]+$/.test(host) || host.includes(":")) return publicMCPAddress(host);
  return host.includes(".") && !/\.(localhost|local|localdomain|internal|home\.arpa)$/i.test(host);
}

export const mcpEndpoint = z
  .url()
  .max(2048)
  .superRefine((value, context) => {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      [...url.searchParams.keys()].some((key) =>
        /token|secret|password|api.?key|authorization/i.test(key),
      )
    )
      context.addIssue({
        code: "custom",
        message: "Use an HTTPS endpoint without credentials, secret query parameters or a fragment",
      });
  });

export const mcpDefinition = z.strictObject({
  name: trimmed(100),
  description: trimmedOpt(2000),
  endpoint: mcpEndpoint,
  provider: z.enum(["custom", "sentry", "datadog"]),
  authentication: z.enum(["oauth", "bearer", "none"]),
  roles: z
    .array(mcpRole)
    .min(1)
    .max(2)
    .refine((roles) => new Set(roles).size === roles.length),
});

export const mcpTool = z.strictObject({
  name: nonEmpty(128).regex(/^[a-zA-Z0-9_.-]+$/),
  description: z.string().max(8000),
  inputSchema: z.object({ type: z.literal("object") }).catchall(z.unknown()),
  digest: sha256Hex,
  readOnlyHint: z.boolean(),
});

export const mcpRevision = z.object({
  id: z.uuid(),
  revision: posInt,
  content: mcpDefinition,
  digest: z.string(),
});

export const mcpSaveContent = mcpDefinition.refine((d) => publicMCPHost(d.endpoint), {
  path: ["endpoint"],
  message: "Use a public HTTPS endpoint on port 443, not a local or private network address",
});

export const mcpSaveInput = z.strictObject({
  libraryId: z.uuid(),
  revisionId: z.uuid(),
  expectedRevision: nonNegInt,
  scope: mcpScope,
  projectId: z.uuid().optional(),
  content: mcpSaveContent,
});

export const mcpChoiceInput = z.strictObject({
  libraryId: z.uuid(),
  revisionId: z.uuid(),
  scope: mcpScope,
  projectId: z.uuid().optional(),
  role: mcpRole,
  state: z.enum(["inherit", "enable", "disable", "required"]),
  expectedVersion: nonNegInt,
});

const mcpChoice = mcpChoiceInput.omit({ expectedVersion: true, projectId: true }).extend({
  version: z.int(),
});

const mcpConnectionView = z.object({
  id: z.uuid(),
  revisionId: z.uuid(),
  state: z.enum(["disconnected", "authorizing", "review", "ready", "reconnect", "revoked"]),
  version: nonNegInt,
  tools: z.array(mcpTool).max(256),
  allowedTools: z.array(z.string()).max(256),
  projectGrants: z.array(z.uuid()),
  editable: z.boolean(),
});

export const mcpLibraryView = z.object({
  canManageSystem: z.boolean(),
  canManageProject: z.boolean(),
  entries: z.array(
    z.object({
      id: z.uuid(),
      scope: mcpScope,
      ownerId: z.uuid().nullable(),
      projectId: z.uuid().nullable(),
      editable: z.boolean(),
      cover: libraryCoverState.nullable().optional(),
      revisions: z.array(mcpRevision),
      connection: mcpConnectionView.nullable(),
    }),
  ),
  choices: z.array(mcpChoice),
});

export const mcpConnectInput = z.strictObject({
  commandId: z.uuid(),
  revisionId: z.uuid(),
  expectedVersion: nonNegInt,
  token: trimmed(16000)
    .refine((value) => !/[\r\n]/.test(value))
    .optional(),
});

export const mcpReviewInput = z.strictObject({
  expectedVersion: nonNegInt,
  tools: z
    .array(z.strictObject({ name: z.string(), digest: z.string() }))
    .min(1)
    .max(256),
});

export type MCPDefinition = z.infer<typeof mcpDefinition>;

export type MCPTool = z.infer<typeof mcpTool>;

export type MCPChoice = z.infer<typeof mcpChoice>;

export type MCPLibraryView = z.infer<typeof mcpLibraryView>;

export type MCPRole = z.infer<typeof mcpRole>;

export type MCPAssignment = {
  connectionId: string;
  credentialEpoch: string;
  revisionId: string;
  policyVersion: number;
  tools: MCPTool[];
  required: boolean;
};

export const resolveMCPChoice = (
  choices: MCPChoice[],
  libraryId: string,
  role: MCPRole,
  personal = true,
) => resolveScopedChoice(choices, libraryId, role, personal);

export function validateMCPSelection(
  available: MCPTool[],
  selected: Array<{ name: string; digest: string }>,
) {
  if (
    !selected.length ||
    new Set(selected.map((tool) => tool.name)).size !== selected.length ||
    selected.some((t) => !available.some((c) => c.name === t.name && c.digest === t.digest))
  )
    throw new Error("Review the current tools before approving read-only access");
  for (const tool of available.filter((t) => selected.some((item) => item.name === t.name))) {
    try {
      z.fromJSONSchema(tool.inputSchema as Parameters<typeof z.fromJSONSchema>[0]);
    } catch {
      throw new Error(`The input schema for "${tool.name}" is not supported by the agent adapter`);
    }
  }
}

// Suggestions are definitions, never pre-authorized connections or enabled defaults.
export const recommendedMCPs: MCPDefinition[] = [
  {
    name: "Sentry",
    description:
      "Read error details and stacktraces. Use an endpoint scoped to your Sentry project.",
    endpoint: "https://mcp.sentry.dev/mcp",
    provider: "sentry",
    authentication: "oauth",
    roles: ["planning", "build"],
  },
  {
    name: "Datadog",
    description:
      "Investigate errors, logs and traces. Choose your Datadog region and a read-only account.",
    endpoint: "https://mcp.datadoghq.com/v1/mcp",
    provider: "datadog",
    authentication: "oauth",
    roles: ["planning", "build"],
  },
];
