import { createRoot, createSignal, runWithOwner } from "solid-js";
import { formatUuidV5 } from "#domain/schema-primitives";

export type LocalConnectRequest = {
  workspaceID?: string | undefined;
  projectID?: string | undefined;
  ticketID?: string | undefined;
  ticketTitle?: string | undefined;
  changeID?: string | undefined;
  label?: string | undefined;
};

type ConnectState = { open: boolean; target: LocalConnectRequest | undefined };
let connectSignals: ReturnType<typeof createSignal<ConnectState>> | undefined;
function getConnectSignals() {
  connectSignals ??= runWithOwner(null, () =>
    createRoot(() => createSignal<ConnectState>({ open: false, target: undefined })),
  );
  return connectSignals;
}

export const localConnectState = (): ConnectState => getConnectSignals()[0]();
export const openLocalConnect = (target: LocalConnectRequest): void => {
  getConnectSignals()[1]({ open: true, target });
};
export const closeLocalConnect = (): void => {
  getConnectSignals()[1]((current) => ({ ...current, open: false }));
};

/** Browser-safe workspace UUID derivation matching `#domain/digests` byte-for-byte. */
export async function deriveWorkspaceID(
  kind: "personal" | "ticket",
  ownerID: string,
): Promise<string> {
  const payload = new TextEncoder().encode(`kabiro-development-workspace-v1:${kind}:${ownerID}`);
  return formatUuidV5(new Uint8Array(await crypto.subtle.digest("SHA-256", payload)));
}
