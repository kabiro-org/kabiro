import { z } from "zod";
import {
  nonEmpty,
  nonNegInt,
  posInt,
  resolveScopedChoice,
  sha256Hex,
  trimmed,
  trimmedOpt,
} from "../schema-primitives";
import { libraryCoverState } from "./library-covers";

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
  confirmReadOnlyAccess: z.literal(true),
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
