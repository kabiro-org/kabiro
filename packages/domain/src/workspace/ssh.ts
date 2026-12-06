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
export type LocalEditorChoice = LocalIDEKind | "terminal";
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
    if (input.changeID && input.workspaceID) {
      parts.push(
        `Active Change: ${input.changeID}. Workspace: ${input.workspaceID}. Inspect getChangeDelivery and takeOverTicketEditing if you plan to edit directly in the Workspace.`,
      );
    } else if (input.workspaceID) {
      parts.push(`Workspace: ${input.workspaceID}.`);
    }
    parts.push("Implement the approved requirements and verify every acceptance criterion.");
    return parts.join(" ");
  }
  if (input.projectID && input.workspaceID) {
    return `Use the Kabiro MCP server to inspect project ${input.projectID} (workspace ${input.workspaceID}) via listTickets and listWikiPages, then help me work on this repository.`;
  }
  if (input.projectID) {
    return `Use the Kabiro MCP server to inspect project ${input.projectID} via listTickets and listWikiPages, then help me plan or implement the next Ticket.`;
  }
  return "Use the Kabiro MCP server (listProjects) to inspect my accessible Kabiro Projects, Tickets, and Workspaces.";
}

export function workspaceSSHHostAlias(workspaceID: string): string {
  const normalized = workspaceID.trim().toLowerCase();
  if (!WORKSPACE_UUID.test(normalized)) {
    throw new Error("Workspace identity must be a UUID");
  }
  return `kabiro-${normalized.replaceAll("-", "").slice(0, 12)}`;
}

export function workspaceSSHUsername(workspaceID: string): string {
  const normalized = workspaceID.trim().toLowerCase();
  if (!WORKSPACE_UUID.test(normalized)) {
    throw new Error("Workspace identity must be a UUID");
  }
  return `ws-${normalized}`;
}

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
  const host = options.host.trim();
  if (!host) throw new Error("SSH host is required");
  const user = workspaceSSHUsername(options.workspaceID);
  const port = Math.trunc(options.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("SSH port must be between 1 and 65535");
  }
  return port === 22 ? `ssh ${user}@${host}` : `ssh -p ${port} ${user}@${host}`;
}

export function workspaceLocalIDEURL(
  ide: LocalIDEKind,
  options: {
    host: string;
    port: number;
    workspaceID: string;
    remoteFolder?: string | undefined;
  },
): string {
  const host = options.host.trim();
  if (!host) throw new Error("SSH host is required");
  const user = workspaceSSHUsername(options.workspaceID);
  const port = Math.trunc(options.port);
  const authority = port === 22 ? `${user}@${host}` : `${user}@${host}:${port}`;
  const rawFolder = options.remoteFolder?.trim() || DEFAULT_NATIVE_WORKSPACE_FOLDER;
  const folder = rawFolder.startsWith("/") ? rawFolder : `/${rawFolder}`;
  switch (ide) {
    case "vscode":
      return `vscode://vscode-remote/ssh-remote+${authority}${folder}`;
    case "cursor":
      return `cursor://vscode-remote/ssh-remote+${authority}${folder}`;
    case "zed":
      return `zed://ssh/${authority}${folder}`;
  }
}

export function workspaceSSHConfigBlock(options: {
  host: string;
  port: number;
  workspaceID: string;
}): string {
  const host = options.host.trim();
  if (!host) throw new Error("SSH host is required");
  const alias = workspaceSSHHostAlias(options.workspaceID);
  const user = workspaceSSHUsername(options.workspaceID);
  const port = Math.trunc(options.port);
  const lines = [
    `# kabiro-managed-start:${alias}`,
    `Host ${alias}`,
    `  HostName ${host}`,
    `  User ${user}`,
  ];
  if (port !== 22) lines.push(`  Port ${port}`);
  lines.push(
    "  ServerAliveInterval 15",
    "  ServerAliveCountMax 3",
    `# kabiro-managed-end:${alias}`,
  );
  return lines.join("\n");
}

function decodeBase64Strict(value: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new Error("SSH public key contains invalid base64 data");
  }
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64NoPad(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=+$/, "");
}

export function parseOpenSSHPublicKey(raw: string): ParsedOpenSSHPublicKey {
  const singleLine = raw.trim();
  if (!singleLine || singleLine.includes("\n") || singleLine.includes("\r")) {
    throw new Error(
      "Paste a single-line OpenSSH public key (for example from ~/.ssh/id_ed25519.pub)",
    );
  }
  if (singleLine.length > 16_384) {
    throw new Error("SSH public key is too large");
  }
  const parts = singleLine.split(/\s+/);
  if (parts.length < 2) {
    throw new Error("SSH public key must include a key type and base64 key payload");
  }
  const keyType = parts[0] ?? "";
  const keyDataBase64 = parts[1] ?? "";
  const comment = parts.slice(2).join(" ").trim();
  if (!ALLOWED_SSH_KEY_TYPES.has(keyType)) {
    throw new Error(
      `Unsupported SSH key type "${keyType}". Use ed25519, RSA, ECDSA, or FIDO/SK OpenSSH keys.`,
    );
  }
  const wireBytes = decodeBase64Strict(keyDataBase64);
  if (wireBytes.length < 16) {
    throw new Error("SSH public key payload is truncated");
  }
  const view = new DataView(wireBytes.buffer, wireBytes.byteOffset, wireBytes.byteLength);
  const innerLen = view.getUint32(0, false);
  if (innerLen === 0 || innerLen > 128 || 4 + innerLen > wireBytes.length) {
    throw new Error("SSH public key header is malformed");
  }
  const innerType = new TextDecoder().decode(wireBytes.subarray(4, 4 + innerLen));
  if (innerType !== keyType) {
    throw new Error("SSH public key type does not match its wire payload");
  }
  return {
    keyType,
    keyDataBase64,
    comment,
    normalizedPublicKey: `${keyType} ${keyDataBase64}`,
    wireBytes,
  };
}

export async function computeOpenSSHFingerprint(wireBytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(wireBytes.byteLength);
  copy.set(wireBytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return `SHA256:${encodeBase64NoPad(new Uint8Array(digest))}`;
}
