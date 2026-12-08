import { z } from "zod";

const isPlainUrl = (url: URL, protocol: string | readonly string[], expectedPath?: string) =>
  (typeof protocol === "string" ? url.protocol === protocol : protocol.includes(url.protocol)) &&
  !url.username &&
  !url.password &&
  !url.search &&
  !url.hash &&
  (expectedPath === undefined || url.pathname === expectedPath);

// Actor callbacks use their immutable native Connector origin. The control
// plane's private HTTP backchannel is neither reachable nor admitted there.
export function substrateKabiroURL(path: string, binding: unknown) {
  const { connectorURL } = z.object({ connectorURL: z.url() }).parse(binding);
  const url = new URL(connectorURL);
  if (!isPlainUrl(url, "wss:", "/internal/runtime-connect"))
    throw new Error("Native callback requires the exact admitted WSS Connector binding");
  url.protocol = "https:";
  const callback = new URL(path, url.origin);
  if (
    !path.startsWith("/internal/") ||
    callback.origin !== url.origin ||
    !callback.pathname.startsWith("/internal/") ||
    callback.search ||
    callback.hash
  )
    throw new Error("Native callback must stay within its bound Kabiro origin");
  return callback.href;
}

// Native Actors may reach only the immutable Connector binding's admitted TLS
// destinations. Never translate Git to a legacy internal HTTP Service or host.
export function substrateRepositoryCloneURL(
  repositoryURL: string,
  binding: unknown,
  environment: Record<string, string | undefined> = process.env,
) {
  const native = z
    .object({ connectorURL: z.url(), egressHosts: z.array(z.string()).default([]) })
    .parse(binding);
  const publicURL = environment["KABIRO_FORGEJO_PUBLIC_URL"];
  const apiURL = environment["KABIRO_FORGEJO_API_URL"];
  if (!publicURL || !apiURL)
    throw new Error("Native Git requires the configured Forge HTTPS origin");
  const connector = new URL(native.connectorURL);
  const forge = new URL(publicURL);
  const repository = new URL(repositoryURL);
  if (
    !isPlainUrl(connector, "wss:", "/internal/runtime-connect") ||
    !isPlainUrl(forge, "https:", "/") ||
    Number(forge.port || 443) !== Number(connector.port || 443) ||
    ![connector.hostname, ...native.egressHosts].includes(forge.hostname)
  )
    throw new Error("Native Git requires an admitted Forge TLS origin on the pinned port");
  const parts = repository.pathname.split("/").slice(1).map(decodeURIComponent);
  if (
    !isPlainUrl(repository, ["http:", "https:"]) ||
    ![new URL(apiURL).origin, forge.origin].includes(repository.origin) ||
    parts.length !== 2 ||
    parts.some((part) => !part || part === "." || part === ".." || /[/\\\0]/.test(part))
  )
    throw new Error("Native Git repository is outside the configured Forge");
  const destination = new URL(forge.origin);
  destination.pathname = repository.pathname;
  return destination.href;
}
