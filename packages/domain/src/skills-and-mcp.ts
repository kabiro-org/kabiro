import { z } from "zod";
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

export type SkillInvocationView = {
  skills: Array<{ id: string; key: string; name: string; description: string }>;
  conflicts: string[];
};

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
              (p) =>
                !p.split("/").some((part) => part === "." || part === "..") && p !== "SKILL.md",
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
          const u = new URL(value);
          return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash;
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
        (f) =>
          f.encoding === "base64" &&
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(f.body),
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
      value.files?.some((f) => f.executable || f.path.startsWith("scripts/"))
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
});
export type SkillRevision = z.infer<typeof skillRevisionInput>;

export const skillScopeInput = z.enum(["system", "project", "personal"]);
export type SkillScope = z.infer<typeof skillScopeInput>;

export const NIL_UUID = "00000000-0000-0000-0000-000000000000";
export type LibraryCapabilities = { canManageSystem: boolean; canManageProject: boolean };

export const canManageLibraryScope = (
  access: LibraryCapabilities,
  scope: SkillScope,
  projectId?: string,
) =>
  scope === "system"
    ? access.canManageSystem
    : scope === "project"
      ? Boolean(projectId) && access.canManageProject
      : true;

export const canEditLibraryEntry = (
  entry: { scope: string; ownerId: string | null },
  userId: string,
  access: LibraryCapabilities,
) =>
  entry.scope === "personal"
    ? entry.ownerId === userId
    : entry.scope === "system"
      ? access.canManageSystem
      : access.canManageProject;

export const isLibraryChoiceVisible = (
  choice: { scope: string; contextId: string; userId: string },
  userId: string,
  projectId?: string,
) =>
  choice.scope === "system" ||
  (choice.contextId === (projectId ?? NIL_UUID) &&
    (choice.scope === "project" || (choice.scope === "personal" && choice.userId === userId)));

export function buildLibraryChoiceRecord<
  T extends "inherit" | "enable" | "disable" | "required",
>(input: {
  scope: SkillScope;
  contextId: string;
  userId: string;
  role: SkillRole;
  state: T;
  revisionId?: string | null;
  version?: number;
  createdBy: string;
  createdAt?: string | undefined;
  now?: string;
}) {
  const now = input.now ?? new Date().toISOString();
  return {
    scope: input.scope,
    contextId: input.contextId,
    userId: input.userId,
    role: input.role,
    state: input.state,
    revisionId: input.revisionId ?? null,
    version: input.version ?? 0,
    createdBy: input.createdBy,
    createdAt: input.createdAt ?? now,
    updatedAt: now,
  };
}

export function canonicalJSON(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJSON(item)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export const libraryChoiceKey = (
  scope: SkillScope,
  contextId: string,
  userId: string,
  role: SkillRole,
) => `${scope}:${contextId}:${userId}:${role}`;

const choiceState = z.enum(["inherit", "enable", "disable", "required"]);
const librarySaveBase = {
  libraryId: z.uuid(),
  revisionId: z.uuid(),
  expectedRevision: nonNegInt,
  scope: skillScopeInput,
  projectId: z.uuid().optional(),
};
const libraryChoiceBase = {
  libraryId: z.uuid(),
  scope: skillScopeInput,
  projectId: z.uuid().optional(),
  role: skillRoleInput,
  state: choiceState,
};

export const skillLibrarySaveInput = z.strictObject({
  ...librarySaveBase,
  content: skillContentInput,
});
export const skillChoiceInput = z.strictObject(libraryChoiceBase);

export type LibraryChoice = {
  libraryId: string;
  scope: SkillScope;
  role: SkillRole;
  state: z.infer<typeof choiceState>;
};

export type SkillLibraryEntry = {
  id: string;
  scope: SkillScope;
  ownerId: string | null;
  projectId: string | null;
  current: SkillRevision;
  editable: boolean;
  cover?: LibraryCover | null;
};

export type SkillLibraryView = LibraryCapabilities & {
  entries: SkillLibraryEntry[];
  choices: LibraryChoice[];
};

export const resolveLibraryChoice: (
  choices: readonly LibraryChoice[],
  libraryId: string,
  role: SkillRole,
  personal?: boolean,
) => LibraryChoice | undefined = resolveScopedChoice;

export function librarySkillAssignments(
  entries: SkillLibraryEntry[],
  choices: LibraryChoice[],
  role: SkillRole,
  personal = true,
) {
  const assignments = entries.flatMap((entry) => {
    if (!personal && entry.scope === "personal") return [];
    const choice = resolveLibraryChoice(choices, entry.id, role, personal);
    if (!choice || choice.state === "disable") return [];
    if (!entry.current.content.roles.includes(role))
      throw new Error("An enabled skill version is unavailable");
    return [{ revisionId: entry.current.id, required: choice.state === "required" }];
  });
  if (assignments.length > 16) throw new Error("At most 16 skills can be enabled per role");
  return assignments;
}

export function librarySkillsAvailable(
  entries: SkillLibraryEntry[],
  choices: LibraryChoice[],
  role: SkillRole,
  personal = true,
) {
  try {
    librarySkillAssignments(entries, choices, role, personal);
    return true;
  } catch {
    return false;
  }
}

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
    const u = new URL(value);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.hash ||
      [...u.searchParams.keys()].some((k) =>
        /token|secret|password|api.?key|authorization/i.test(k),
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
    .array(skillRoleInput)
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

export const mcpSaveInput = z.strictObject({ ...librarySaveBase, content: mcpSaveContent });

export const mcpChoiceInput = z.strictObject({
  ...libraryChoiceBase,
  revisionId: z.uuid(),
  expectedVersion: nonNegInt,
});

export type MCPChoice = Omit<z.infer<typeof mcpChoiceInput>, "expectedVersion" | "projectId"> & {
  version: number;
};

export type MCPLibraryView = {
  canManageSystem: boolean;
  canManageProject: boolean;
  entries: Array<{
    id: string;
    scope: z.infer<typeof skillScopeInput>;
    ownerId: string | null;
    projectId: string | null;
    editable: boolean;
    cover?: z.infer<typeof libraryCoverState> | null | undefined;
    current: z.infer<typeof mcpRevision>;
    connection: {
      id: string;
      revisionId: string;
      state: "authorizing" | "ready" | "reconnect" | "revoked";
      version: number;
      tools: z.infer<typeof mcpTool>[];
      allowedTools: string[];
      projectGrants: string[];
      editable: boolean;
    } | null;
  }>;
  choices: MCPChoice[];
};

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
export type MCPRole = SkillRole;
export type MCPAssignment = {
  connectionId: string;
  credentialEpoch: string;
  revisionId: string;
  policyVersion: number;
  tools: MCPTool[];
  required: boolean;
};

export const resolveMCPChoice: (
  choices: readonly MCPChoice[],
  libraryId: string,
  role: MCPRole,
  personal?: boolean,
) => MCPChoice | undefined = resolveScopedChoice;

export function validateMCPSelection(
  available: MCPTool[],
  selected: Array<{ name: string; digest: string }>,
) {
  if (
    !selected.length ||
    new Set(selected.map((t) => t.name)).size !== selected.length ||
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
