import { z } from "zod";
import {
  gitCommitSha,
  nonEmpty,
  nonNegInt,
  posInt,
  safeNonNegInt,
  sha256Hex,
} from "./schema-primitives";

export type DevelopmentWorkspaceKind = "personal" | "ticket";

export type WorkspaceSourceState =
  | "create-intended"
  | "preparing"
  | "ready"
  | "paused"
  | "failed"
  | "stop-intended"
  | "stopped";

export const workspaceCommandInput = z.strictObject({
  requestID: z.uuid(),
  workspaceID: z.uuid(),
  command: nonEmpty(65_536),
  cwd: nonEmpty(4096).optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(65_536)).default({}),
});

export const workspaceCommandRead = z.strictObject({
  commandID: z.uuid(),
  stdout: safeNonNegInt.default(0),
  stderr: safeNonNegInt.default(0),
});

export type WorkspaceCommandInput = z.infer<typeof workspaceCommandInput>;

export type WorkspaceCommandRead = z.infer<typeof workspaceCommandRead>;

export const containerFilePath = nonEmpty(4096)
  .refine(
    (value) => value.startsWith("/") && !value.includes("\0") && !value.split("/").includes(".."),
    "Use an absolute Dev Container path without traversal",
  )
  .refine(
    (value) =>
      value === "/" ||
      (!value.endsWith("/") && !value.includes("//") && !value.split("/").includes(".")),
    "Use a normalized absolute Dev Container path",
  );

export const workspaceTransferInput = z
  .strictObject({
    requestID: z.uuid(),
    workspaceID: z.uuid(),
    path: containerFilePath,
    direction: z.enum(["upload", "download"]),
    version: sha256Hex.optional(),
    bytes: nonNegInt.max(128 << 20).optional(),
    sha256: sha256Hex.optional(),
  })
  .refine(
    (value) =>
      value.direction !== "upload" || (value.bytes !== undefined && value.sha256 !== undefined),
    "Upload needs byte length and SHA-256",
  );

export const containerFileMutation = z
  .strictObject({
    requestID: z.uuid(),
    workspaceID: z.uuid(),
    path: containerFilePath,
    action: z.enum(["mkdir", "delete", "rename"]),
    destination: containerFilePath.optional(),
    recursive: z.boolean().default(false),
    overwrite: z.boolean().default(false),
  })
  .refine(
    (value) => value.action !== "rename" || value.destination !== undefined,
    "Rename needs a destination",
  );

export type WorkspaceTransferInput = z.input<typeof workspaceTransferInput>;

export type ContainerFileMutation = z.input<typeof containerFileMutation>;

const gitFileEntry = z.strictObject({ path: z.string(), status: z.string().length(2) });

export const personalGitStatus = z.strictObject({
  head: gitCommitSha,
  branch: z.string(),
  files: z.array(gitFileEntry).max(1000),
  branches: z.array(z.string()).max(500).optional(),
  baseFiles: z.array(gitFileEntry).max(1000).optional(),
  commits: z
    .array(
      z.strictObject({
        sha: gitCommitSha,
        subject: z.string(),
        author: z.string(),
        relativeDate: z.string(),
      }),
    )
    .max(50)
    .optional(),
  stashes: z
    .array(z.strictObject({ index: z.string(), message: z.string() }))
    .max(50)
    .optional(),
});

const workspacePermission = z.enum(["observe", "collaborate"]);

export const workspaceShareInput = z.strictObject({
  commandID: z.uuid(),
  workspaceID: z.uuid(),
  userID: z.uuid(),
  permission: workspacePermission.nullable(),
  expectedVersion: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

export const workspaceShareView = z.strictObject({
  workspaceID: z.uuid(),
  userID: z.uuid(),
  permission: workspacePermission.nullable(),
  version: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

export type WorkspaceShareInput = z.infer<typeof workspaceShareInput>;

export type DeveloperIDEState =
  | "create-intended"
  | "preparing"
  | "ready"
  | "failed"
  | "stop-intended"
  | "stopped";

export interface DeveloperIDEIdentity {
  readonly userID: string;
  readonly resourceID: string;
  readonly epoch: number;
  readonly serviceID: string;
  readonly namespace: string;
  readonly podName: string;
}

export function developerIDEIdentity(
  userID: string,
  epoch: number,
  resourceID: string,
): DeveloperIDEIdentity {
  if (
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(userID) ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(resourceID) ||
    !Number.isSafeInteger(epoch) ||
    epoch < 1
  )
    throw new Error("Invalid Developer IDE identity");
  return {
    userID,
    resourceID,
    epoch,
    serviceID: `editor-${resourceID}-${epoch}`,
    namespace: `kabiro-editor-${resourceID.replaceAll("-", "")}`,
    podName: `editor-${epoch}`,
  };
}

const WORKSPACE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ALLOWED_SSH_KEY_TYPES = new Set([
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
]);

export type LocalIDEKind = "vscode" | "cursor" | "zed";

export const DEFAULT_NATIVE_WORKSPACE_FOLDER = "/var/lib/kabiro/source/project";

export const DEFAULT_SSH_PORT = 2222;

export type ParsedOpenSSHPublicKey = {
  keyType: string;
  keyDataBase64: string;
  comment: string;
  normalizedPublicKey: string;
  wireBytes: Uint8Array;
};

export type UserSSHKeyView = {
  id: string;
  title: string;
  keyType: string;
  fingerprint: string;
  createdAt: string;
  lastUsedAt: string | null;
};

function normalizedWorkspaceUuid(workspaceID: string): string {
  const normalized = workspaceID.trim().toLowerCase();
  if (!WORKSPACE_UUID.test(normalized)) throw new Error("Workspace identity must be a UUID");
  return normalized;
}

function requiredSshHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed) throw new Error("SSH host is required");
  return trimmed;
}

export function localAgentPrompt(input: {
  projectID?: string | undefined;
  ticketID?: string | undefined;
  ticketTitle?: string | undefined;
  changeID?: string | undefined;
  workspaceID?: string | undefined;
}): string {
  if (input.ticketID) {
    const title = input.ticketTitle?.trim() ? ` ("${input.ticketTitle.trim()}")` : "";
    const parts = [
      `Use the Kabiro MCP server to inspect ticket ${input.ticketID}${title} via ticket({ action: "get" }) and relevant Project Wiki pages via wiki({ action: "search" }).`,
    ];
    if (input.changeID && input.workspaceID)
      parts.push(
        `Active Change: ${input.changeID}. Workspace: ${input.workspaceID}. Use delivery({ action: "status" }) and workspace({ action: "ssh" }) or workspace({ action: "takeOver" }) to work directly in the Workspace.`,
      );
    else if (input.workspaceID) parts.push(`Workspace: ${input.workspaceID}.`);
    parts.push("Implement the approved requirements and verify every acceptance criterion.");
    return parts.join(" ");
  }
  if (input.projectID && input.workspaceID)
    return `Use the Kabiro MCP server to inspect project ${input.projectID} (workspace ${input.workspaceID}) via projects({ action: "overview" }), then help me work on this repository.`;
  if (input.projectID)
    return `Use the Kabiro MCP server to inspect project ${input.projectID} via projects({ action: "overview" }), then help me plan, build, or deploy.`;
  return 'Use the Kabiro MCP server via projects({ action: "list" }) to inspect my accessible Kabiro Projects, Tickets, Agents, and Deploy Targets.';
}

export const workspaceSSHHostAlias = (workspaceID: string): string =>
  `kabiro-${normalizedWorkspaceUuid(workspaceID).replaceAll("-", "").slice(0, 12)}`;

export const workspaceSSHUsername = (workspaceID: string): string =>
  `ws-${normalizedWorkspaceUuid(workspaceID)}`;

export function parseWorkspaceSSHUsername(username: string): string | null {
  const trimmed = username.trim().toLowerCase();
  const candidate = trimmed.startsWith("ws-") ? trimmed.slice(3) : trimmed;
  return WORKSPACE_UUID.test(candidate) ? candidate : null;
}

export function workspaceSSHCommand(options: {
  host: string;
  port: number;
  workspaceID: string;
}): string {
  const host = requiredSshHost(options.host);
  const user = workspaceSSHUsername(options.workspaceID);
  const port = Math.trunc(options.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("SSH port must be between 1 and 65535");
  return port === 22 ? `ssh ${user}@${host}` : `ssh -p ${port} ${user}@${host}`;
}

const IDE_URL_PREFIXES: Record<LocalIDEKind, string> = {
  vscode: "vscode://vscode-remote/ssh-remote+",
  cursor: "cursor://vscode-remote/ssh-remote+",
  zed: "zed://ssh/",
};

export function workspaceLocalIDEURL(
  ide: LocalIDEKind,
  options: {
    host: string;
    port: number;
    workspaceID: string;
    remoteFolder?: string | undefined;
  },
): string {
  const host = requiredSshHost(options.host);
  const user = workspaceSSHUsername(options.workspaceID);
  const port = Math.trunc(options.port);
  const authority = port === 22 ? `${user}@${host}` : `${user}@${host}:${port}`;
  const rawFolder = options.remoteFolder?.trim() || DEFAULT_NATIVE_WORKSPACE_FOLDER;
  const folder = rawFolder.startsWith("/") ? rawFolder : `/${rawFolder}`;
  return `${IDE_URL_PREFIXES[ide]}${authority}${folder}`;
}

export function workspaceSSHConfigBlock(options: {
  host: string;
  port: number;
  workspaceID: string;
}): string {
  const host = requiredSshHost(options.host);
  const alias = workspaceSSHHostAlias(options.workspaceID);
  const port = Math.trunc(options.port);
  return [
    `# kabiro-managed-start:${alias}`,
    `Host ${alias}`,
    `  HostName ${host}`,
    `  User ${workspaceSSHUsername(options.workspaceID)}`,
    ...(port !== 22 ? [`  Port ${port}`] : []),
    "  ServerAliveInterval 15",
    "  ServerAliveCountMax 3",
    `# kabiro-managed-end:${alias}`,
  ].join("\n");
}

function decodeBase64Strict(value: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0)
    throw new Error("SSH public key contains invalid base64 data");
  return Uint8Array.from(atob(value), (ch) => ch.charCodeAt(0));
}

export function parseOpenSSHPublicKey(raw: string): ParsedOpenSSHPublicKey {
  const singleLine = raw.trim();
  if (!singleLine || singleLine.includes("\n") || singleLine.includes("\r"))
    throw new Error(
      "Paste a single-line OpenSSH public key (for example from ~/.ssh/id_ed25519.pub)",
    );
  if (singleLine.length > 16_384) throw new Error("SSH public key is too large");
  const parts = singleLine.split(/\s+/);
  if (parts.length < 2)
    throw new Error("SSH public key must include a key type and base64 key payload");
  const [keyType = "", keyDataBase64 = "", ...rest] = parts;
  if (!ALLOWED_SSH_KEY_TYPES.has(keyType))
    throw new Error(
      `Unsupported SSH key type "${keyType}". Use ed25519, RSA, ECDSA, or FIDO/SK OpenSSH keys.`,
    );
  const wireBytes = decodeBase64Strict(keyDataBase64);
  if (wireBytes.length < 16) throw new Error("SSH public key payload is truncated");
  const innerLen = new DataView(
    wireBytes.buffer,
    wireBytes.byteOffset,
    wireBytes.byteLength,
  ).getUint32(0, false);
  if (innerLen === 0 || innerLen > 128 || 4 + innerLen > wireBytes.length)
    throw new Error("SSH public key header is malformed");
  if (new TextDecoder().decode(wireBytes.subarray(4, 4 + innerLen)) !== keyType)
    throw new Error("SSH public key type does not match its wire payload");
  return {
    keyType,
    keyDataBase64,
    comment: rest.join(" ").trim(),
    normalizedPublicKey: `${keyType} ${keyDataBase64}`,
    wireBytes,
  };
}

export async function computeOpenSSHFingerprint(wireBytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(wireBytes));
  let binary = "";
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return `SHA256:${btoa(binary).replace(/=+$/, "")}`;
}

export class UTF8TextPageError extends Error {}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const invalidEncoding = "UTF-8 text page contains invalid encoding; use a binary file transfer";

export function decodeUTF8Text(content: Uint8Array): string {
  try {
    return decoder.decode(content);
  } catch {
    throw new UTF8TextPageError(invalidEncoding);
  }
}

function utf8LeadByteWidth(first: number): number {
  if (first < 0x80) return 1;
  if (first >= 0xc2 && first <= 0xdf) return 2;
  if (first >= 0xe0 && first <= 0xef) return 3;
  if (first >= 0xf0 && first <= 0xf4) return 4;
  return 0;
}

function isOverlongOrSurrogatePair(first: number, second: number): boolean {
  if (first === 0xe0 && second < 0xa0) return true;
  if (first === 0xed && second >= 0xa0) return true;
  if (first === 0xf0 && second < 0x90) return true;
  return first === 0xf4 && second >= 0x90;
}

function validatedUtf8SequenceWidth(bytes: Uint8Array, cursor: number): number {
  const first = bytes[cursor] ?? 0;
  const width = utf8LeadByteWidth(first);
  if (!width || cursor + width > bytes.length) throw new UTF8TextPageError(invalidEncoding);
  for (let index = 1; index < width; index++) {
    if (((bytes[cursor + index] ?? 0) & 0xc0) !== 0x80)
      throw new UTF8TextPageError(invalidEncoding);
  }
  if (width >= 3 && isOverlongOrSurrogatePair(first, bytes[cursor + 1] ?? 0)) {
    throw new UTF8TextPageError(invalidEncoding);
  }
  return width;
}

function assertTextPageBounds(bytes: Uint8Array, offset: number, limit: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length)
    throw new UTF8TextPageError("UTF-8 text page offset exceeds file size");
  if (!Number.isSafeInteger(limit) || limit <= 0)
    throw new UTF8TextPageError("UTF-8 text page limit must be positive");
  if (offset > 0 && offset < bytes.length && ((bytes[offset] ?? 0) & 0xc0) === 0x80)
    throw new UTF8TextPageError("UTF-8 text page offset must be a character boundary");
}

/**
 * Offsets and limits count bytes. An offset must start a character. Return only
 * complete UTF-8 characters within the requested window, deferring a split tail
 * to nextOffset. Reject malformed text, including a truncated character at EOF,
 * and a budget that cannot fit the next character. Never return a stalled page.
 * Validation needs at most three bytes beyond the requested end.
 */
export function utf8TextPage(bytes: Uint8Array, offset: number, limit: number) {
  assertTextPageBounds(bytes, offset, limit);
  const end = offset + Math.min(limit, bytes.length - offset);
  let cursor = offset;
  while (cursor < end) {
    const width = validatedUtf8SequenceWidth(bytes, cursor);
    if (cursor + width > end) break;
    cursor += width;
  }
  if (cursor === offset && offset < bytes.length)
    throw new UTF8TextPageError(
      "UTF-8 text page limit cannot fit the next character; increase limit",
    );
  return {
    content: decodeUTF8Text(bytes.subarray(offset, cursor)),
    nextOffset: cursor < bytes.length ? cursor : null,
  };
}

const writerPersonSchema = z.object({ id: z.uuid(), name: z.string() });

export const writerViewSchema = z.object({
  state: z.enum(["unassigned", "human", "agent-preparing", "agent", "handoff"]),
  epoch: posInt,
  canWrite: z.boolean(),
  stopPending: z.boolean().optional(),
  yours: z.boolean(),
  commandID: z.uuid().nullable(),
  actor: z
    .object({
      kind: z.enum(["human", "agent"]),
      user: writerPersonSchema.nullable(),
      delegated: z.boolean(),
      workState: z.string().nullable(),
    })
    .nullable(),
  requester: writerPersonSchema.nullable(),
  presence: z
    .object({ idle: z.boolean(), secondsSinceEdit: nonNegInt.nullable(), connected: z.boolean() })
    .nullable()
    .default(null),
  handoffKind: z.enum(["takeover", "release"]).default("takeover"),
});

export type WriterView = z.infer<typeof writerViewSchema>;
