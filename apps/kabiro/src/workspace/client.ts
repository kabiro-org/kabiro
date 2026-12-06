import { createSignal } from "solid-js";

export type LocalConnectRequest = {
  workspaceID?: string | undefined;
  projectID?: string | undefined;
  ticketID?: string | undefined;
  ticketTitle?: string | undefined;
  changeID?: string | undefined;
  label?: string | undefined;
};

const [connectState, setConnectState] = createSignal<{
  open: boolean;
  target: LocalConnectRequest | undefined;
}>({ open: false, target: undefined });

export function localConnectState() {
  return connectState();
}

export function openLocalConnect(target: LocalConnectRequest): void {
  setConnectState({ open: true, target });
}

export function closeLocalConnect(): void {
  setConnectState((current) => ({ ...current, open: false }));
}

/**
 * Browser-safe derivation matching `#domain/workspace/workspace` byte-for-byte
 * so Tickets and Cmd+K can resolve deterministic Workspace IDs without mounting Theia.
 */
export async function deriveWorkspaceID(
  kind: "personal" | "ticket",
  ownerID: string,
): Promise<string> {
  const payload = new TextEncoder().encode(`kabiro-development-workspace-v1:${kind}:${ownerID}`);
  const hashBuffer = await crypto.subtle.digest("SHA-256", payload);
  const bytes = new Uint8Array(hashBuffer);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  let hex = "";
  for (let i = 0; i < 16; i++) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
