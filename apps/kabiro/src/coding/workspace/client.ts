import { createSignal } from "solid-js";

export type LocalConnectRequest = {
  workspaceID?: string | undefined;
  projectID?: string | undefined;
  ticketID?: string | undefined;
  ticketTitle?: string | undefined;
  changeID?: string | undefined;
  label?: string | undefined;
};

type ConnectState = {
  open: boolean;
  target: LocalConnectRequest | undefined;
};

const CLOSED_CONNECT_STATE: ConnectState = { open: false, target: undefined };
let connectSignal: ReturnType<typeof createSignal<ConnectState>> | undefined;

function getConnectSignal() {
  connectSignal ??= createSignal<ConnectState>(CLOSED_CONNECT_STATE);
  return connectSignal;
}

export function localConnectState(): ConnectState {
  if (typeof window === "undefined" && !connectSignal) return CLOSED_CONNECT_STATE;
  return getConnectSignal()[0]();
}

export function openLocalConnect(target: LocalConnectRequest): void {
  getConnectSignal()[1]({ open: true, target });
}

export function closeLocalConnect(): void {
  getConnectSignal()[1]((current) => ({ ...current, open: false }));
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
