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
      `Use the Kabiro MCP server to read ticket ${input.ticketID}${title} via getTicket and check relevant Project Wiki pages via searchWiki.`,
    ];
    if (input.changeID && input.workspaceID)
      parts.push(
        `Active Change: ${input.changeID}. Workspace: ${input.workspaceID}. Inspect getChangeDelivery and takeOverTicketEditing if you plan to edit directly in the Workspace.`,
      );
    else if (input.workspaceID) parts.push(`Workspace: ${input.workspaceID}.`);
    parts.push("Implement the approved requirements and verify every acceptance criterion.");
    return parts.join(" ");
  }
  if (input.projectID && input.workspaceID)
    return `Use the Kabiro MCP server to inspect project ${input.projectID} (workspace ${input.workspaceID}) via listTickets and listWikiPages, then help me work on this repository.`;
  if (input.projectID)
    return `Use the Kabiro MCP server to inspect project ${input.projectID} via listTickets and listWikiPages, then help me plan or implement the next Ticket.`;
  return "Use the Kabiro MCP server (listProjects) to inspect my accessible Kabiro Projects, Tickets, and Workspaces.";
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
