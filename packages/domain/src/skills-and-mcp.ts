import { z } from "zod";
import {
  hasUnique,
  nonEmpty,
  posInt,
  resolveScopedChoice,
  trimmed,
  utf8Bytes,
} from "./schema-primitives";

export const skillRoleInput = z.enum(["planning", "build"]);
export type SkillRole = z.infer<typeof skillRoleInput>;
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
    manualOnly: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    const issue = (message: string, path?: string[]) =>
      ctx.addIssue({ code: "custom", message, ...(path ? { path } : {}) });
    if (utf8Bytes(JSON.stringify(v)) > 100_000)
      issue("Skill instruction text exceeds 100000 bytes");
    if (!hasUnique(v.roles)) issue("Duplicate role", ["roles"]);
    if (!hasUnique(v.references, (r) => r.path)) issue("Duplicate reference path", ["references"]);
    if (v.instructions.length + v.references.reduce((s, r) => s + r.body.length, 0) > 48_000)
      issue("Skill instructions and references exceed 48000 characters");
  });
export type SkillContent = z.infer<typeof skillContentInput>;

export const skillRevisionInput = z.object({
  id: z.uuid(),
  revision: posInt,
  content: skillContentInput,
});
export type SkillRevision = z.infer<typeof skillRevisionInput>;
const skillScopeInput = z.enum(["system", "project", "personal"]);
export type SkillScope = z.infer<typeof skillScopeInput>;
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

const choiceState = z.enum(["inherit", "enable", "disable"]);

export const skillLibrarySaveInput = z.strictObject({
  libraryId: z.uuid(),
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
});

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
  editable: boolean;
  current: SkillRevision;
};
export type SkillLibraryView = LibraryCapabilities & {
  entries: SkillLibraryEntry[];
  choices: LibraryChoice[];
};

const STARTER_COVERS: Readonly<Record<string, string>> = {
  "faca0001-0000-4000-8000-000000000001": "requirements-interview",
  "faca0001-0000-4000-8000-000000000002": "diagnosing-bugs",
  "faca0001-0000-4000-8000-000000000003": "verify-completion",
  "faca0001-0000-4000-8000-000000000004": "grill-me",
  "faca0001-0000-4000-8000-000000000005": "tdd",
  "faca0001-0000-4000-8000-000000000006": "code-review",
  "faca0001-0000-4000-8000-000000000007": "frontend-design",
};

export const skillCover = (id: string) =>
  `/art/skills/${STARTER_COVERS[id] ?? "personal-fallback"}.webp`;

export function skillAvailability(
  entry: SkillLibraryEntry,
  choices: LibraryChoice[],
  scope: SkillScope,
  role: SkillRole,
) {
  const scoped = choices.filter(
    (c) =>
      scope === "personal" || (scope === "project" ? c.scope !== "personal" : c.scope === "system"),
  );
  const own = scoped.find((c) => c.libraryId === entry.id && c.role === role && c.scope === scope);
  const inherited = resolveScopedChoice(
    scoped.filter((c) => c.scope !== scope),
    entry.id,
    role,
  );
  const effective = resolveScopedChoice(scoped, entry.id, role);
  const compatible = entry.current.content.roles.includes(role);
  return {
    own,
    inherited,
    compatible,
    enabled: compatible && Boolean(effective && effective.state !== "disable"),
  };
}

export function librarySkillAssignments(
  entries: SkillLibraryEntry[],
  choices: LibraryChoice[],
  role: SkillRole,
  personal = true,
) {
  const assignments = entries.flatMap((entry) => {
    if (!personal && entry.scope === "personal") return [];
    const choice = resolveScopedChoice(choices, entry.id, role, personal);
    if (!choice || choice.state === "disable") return [];
    if (!entry.current.content.roles.includes(role))
      throw new Error("An enabled skill version is unavailable");
    return [entry.id];
  });
  if (assignments.length > 16) throw new Error("At most 16 skills can be enabled per role");
  return assignments;
}

export const mcpAuthTypeInput = z.enum(["none", "bearer", "header"]);
export const mcpProviderInput = z.enum(["sentry", "datadog", "custom"]);

function parseIPv6Hextets(raw: string): number[] | null {
  const parts = raw.split("::");
  if (parts.length > 2) return null;
  const parseHalf = (s: string) => {
    if (!s) return [];
    const segs = s.split(":");
    const out: number[] = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(Number.parseInt(seg, 16));
    }
    return out;
  };
  const left = parseHalf(parts[0] ?? "");
  const right = parts.length === 2 ? parseHalf(parts[1] ?? "") : [];
  if (!left || !right) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPublicIPv6(host: string): boolean {
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice(7);
    if (mapped.includes(".")) return isPublicMCPHost(mapped);
    const parts = mapped.split(":");
    if (parts.length !== 2 || parts.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return false;
    const high = Number.parseInt(parts[0] as string, 16);
    const low = Number.parseInt(parts[1] as string, 16);
    return isPublicMCPHost(`${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`);
  }
  const h = parseIPv6Hextets(host);
  if (!h) return false;
  const [h0 = 0, h1 = 0, h2 = 0] = h;
  if ((h0 & 0xe000) !== 0x2000 || h0 === 0x2002) return false;
  if (h0 === 0x2001) {
    if (h1 === 0x0000 || h1 === 0x0db8 || (h1 >= 0x0010 && h1 <= 0x002f)) return false;
    if (h1 === 0x0002 && h2 === 0x0000) return false;
  }
  return true;
}

/** URL parsing canonicalizes numeric IPv4 spellings before the host check. */
export function isPublicMCPHost(raw: string): boolean {
  const host = raw
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (host.includes(":")) return isPublicIPv6(host);
  if (!host.includes(".") || /(?:^|\.)(localhost|local|internal|svc|cluster\.local)$/.test(host))
    return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a = 0, b = 0] = host.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  return true;
}

export const mcpDefinitionInput = z
  .strictObject({
    key: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/),
    name: trimmed(100),
    description: trimmed(500),
    provider: mcpProviderInput,
    endpoint: z
      .url()
      .max(2000)
      .refine((raw) => {
        const url = new URL(raw);
        return (
          url.protocol === "https:" &&
          !url.username &&
          !url.password &&
          !url.hash &&
          isPublicMCPHost(url.hostname)
        );
      }, "Use a public HTTPS MCP endpoint without embedded credentials"),
    roles: z.array(skillRoleInput).min(1).max(2),
    authType: mcpAuthTypeInput,
    authHeader: z
      .string()
      .max(100)
      .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (!hasUnique(v.roles))
      ctx.addIssue({ code: "custom", message: "Duplicate role", path: ["roles"] });
    if (
      v.authType === "header" &&
      (!v.authHeader ||
        /^(host|cookie|connection|content-length|transfer-encoding|origin|proxy-authorization)$/i.test(
          v.authHeader,
        ))
    )
      ctx.addIssue({
        code: "custom",
        message: "Choose a valid authentication header",
        path: ["authHeader"],
      });
  });
export type MCPDefinition = z.infer<typeof mcpDefinitionInput>;
export const mcpSaveInput = z.strictObject({
  libraryId: z.uuid(),
  scope: skillScopeInput,
  projectId: z.uuid().optional(),
  content: mcpDefinitionInput,
  secret: z
    .string()
    .trim()
    .min(1)
    .max(16000)
    .regex(/^[^\r\n]+$/)
    .nullable()
    .optional(),
});
export const mcpChoiceInput = skillChoiceInput.clone();
export type MCPLibraryEntry = Omit<SkillLibraryEntry, "current"> & {
  current: { id: string; revision: number; content: MCPDefinition };
  hasSecret: boolean;
  cover: string;
};
export type MCPLibraryView = LibraryCapabilities & {
  entries: MCPLibraryEntry[];
  choices: LibraryChoice[];
};

const MCP_ART = [
  "ascending-forms",
  "balanced-blocks",
  "braided-loop",
  "branching-paths",
  "carved-aperture",
  "converging-lines",
  "dovetail-joint",
  "folded-planes",
  "folded-triangles",
  "interlocking-loops",
  "joined-ends",
  "nested-arches",
  "offset-discs",
  "offset-windows",
  "open-folio",
  "open-passage",
  "orbital-bands",
  "paired-conduits",
  "patchwork-fields",
  "river-confluence",
  "root-system",
  "spanning-bridge",
  "spiral-cut",
  "split-prism",
  "stacked-horizons",
  "terraced-steps",
  "turning-planes",
  "wave-rhythm",
  "woven-lattice",
  "woven-ribbons",
] as const;
export function mcpCover(id: string, provider: string): string {
  if (provider === "sentry" || provider === "datadog") return `/art/mcp/${provider}.webp`;
  if (!id) return "/art/mcp/custom.webp";
  let hash = 0;
  for (const ch of id) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) >>> 0;
  return `/art/library/${MCP_ART[hash % MCP_ART.length]}-mcp.webp`;
}
export const recommendedMCPs: MCPDefinition[] = [
  {
    key: "sentry",
    name: "Sentry",
    description: "Investigate errors and issues with Sentry tools.",
    provider: "sentry",
    endpoint: "https://mcp.sentry.dev/mcp",
    roles: ["planning", "build"],
    authType: "bearer",
  },
  {
    key: "datadog",
    name: "Datadog",
    description: "Investigate infrastructure and service signals with Datadog tools.",
    provider: "datadog",
    endpoint: "https://mcp.datadoghq.com/api/unstable/mcp-server/mcp",
    roles: ["planning", "build"],
    authType: "header",
    authHeader: "DD-API-KEY",
  },
  {
    key: "custom-mcp",
    name: "Custom connection",
    description: "Connect a remote MCP server using HTTPS and an optional token.",
    provider: "custom",
    endpoint: "",
    roles: ["planning", "build"],
    authType: "none",
  },
];
